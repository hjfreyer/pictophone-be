import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src";
import { deltaShard, keyShard } from "../src/layout";

// Each test leaves behind what a crash at some point in a seal would, then
// checks that the next one to come along sorts it out.

let db: string;
let store: Store;
beforeEach(() => {
  db = crypto.randomUUID();
  store = new Store(env, db);
});

const keys = Array.from({ length: 12 }, (_, i) => `k${i}`);

/** Stops a seal of `x` partway, with every key locked, as if its object had died. */
async function crashedSeal(phase: "preparing" | "committed") {
  await store.put({ id: "x", type: "T", body: null });
  for (const key of keys) {
    await keyShard(env, db, key).prepare({ delta: "x", attempt: 1 }, [], [[key, '"new"']]);
  }
  const replaced = JSON.stringify(keys.map((key) => [key, null]));
  await runInDurableObject(deltaShard(env, db, "x"), async (_, state) => {
    state.storage.sql.exec(
      `UPDATE deltas SET phase = ?, attempt = 1, result = '"done"', reads = '[]', replaced = ?,
       overtook = '[]' WHERE id = 'x'`,
      phase, replaced,
    );
    await state.storage.setAlarm(Date.now() + 60_000);
  });
}

const locks = (key: string) =>
  runInDurableObject(keyShard(env, db, key), (_, state) =>
    state.storage.sql.exec("SELECT * FROM intents WHERE key = ?", key).toArray().length,
  );

const sealWith = (id: string, value: string) =>
  store.seal(id, { reads: new Map(), writes: new Map(keys.map((k) => [k, value])), result: id });

describe("a crash before the commit", () => {
  it("is undone by the next seal that wants the keys", async () => {
    await crashedSeal("preparing");
    await store.put({ id: "y", type: "T", body: null });
    expect(await sealWith("y", "other")).toEqual({ ok: true });
    for (const key of keys) expect((await store.get(key)).version).toBe("y");
    expect((await store.getDelta("x")).sealed).toBeUndefined();
  });

  it("is invisible to readers", async () => {
    await crashedSeal("preparing");
    for (const key of keys) expect((await store.get(key)).version).toBeNull();
  });

  it("is undone by the alarm if nobody comes", async () => {
    await crashedSeal("preparing");
    expect(await runDurableObjectAlarm(deltaShard(env, db, "x"))).toBe(true);
    for (const key of keys) expect(await locks(key)).toBe(0);
  });

  it("leaves the delta free to be sealed again", async () => {
    await crashedSeal("preparing");
    expect(await sealWith("x", "again")).toEqual({ ok: true });
    for (const key of keys) expect((await store.get(key)).value).toBe("again");
  });
});

describe("a crash after the commit", () => {
  it("is finished by whoever reads the keys", async () => {
    await crashedSeal("committed");
    for (const key of keys) {
      expect(await store.get(key)).toEqual({ value: "new", version: "x" });
      expect((await store.get(key, ["x"])).value).toBe("new");
    }
  });

  it("is finished by the alarm if nobody comes", async () => {
    await crashedSeal("committed");
    await runDurableObjectAlarm(deltaShard(env, db, "x"));
    for (const key of keys) expect(await locks(key)).toBe(0);
    for (const key of keys) expect((await store.get(key)).value).toBe("new");
  });

  it("makes a rival's read stale", async () => {
    await crashedSeal("committed");
    await store.put({ id: "y", type: "T", body: null });
    const reads = new Map([["k0", null]]);
    expect(await store.seal("y", { reads, writes: new Map(), result: null })).toEqual({
      ok: false, why: "stale", moved: ["k0"],
    });
  });
});

it("ignores a prepare that arrives after its attempt was given up", async () => {
  await crashedSeal("preparing");
  await sealWith("x", "again");
  await keyShard(env, db, "k0").prepare({ delta: "x", attempt: 1 }, [], [["k0", '"late"']]);
  expect((await store.get("k0")).value).toBe("again");
  expect(await locks("k0")).toBe(0);
});

it("keeps everything when objects are evicted", async () => {
  await store.put({ id: "x", type: "T", body: null });
  await sealWith("x", "kept");
  await evictDurableObject(keyShard(env, db, "k0"));
  await evictDurableObject(deltaShard(env, db, "x"));
  expect(await store.get("k0", ["x"])).toEqual({ value: "kept", version: "x" });
});
