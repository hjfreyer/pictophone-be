import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Integrator, Store, type Json, type Key, type KeyChanged } from "../src";
import { keyShard } from "../src/layout";
import { initial, KEYS, table } from "./table";

let db: string;
let store: Store;
beforeEach(() => {
  db = crypto.randomUUID();
  store = new Store(env, db);
});

const call = (action: string, body?: Json) =>
  exports.default.fetch(`http://demo/db/${db}/${action}`, {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });

type Described = { id: string; type: string; body: Json; result: Json };
async function act(type: string, body: Json, after: string[] = []) {
  const response = await call("append", { id: crypto.randomUUID(), type, body, after });
  expect(response.status).toBe(200);
  return response.json<Described>();
}
const pending = async () => (await call("pending")).json<Described[]>();
async function read(...keys: Key[]) {
  const response = await call(`read?${keys.map((key) => `key=${key}`).join("&")}`);
  return (await response.json<{ values: Record<Key, Json> }>()).values;
}

async function watch(...keys: Key[]) {
  const response = await exports.default.fetch(`http://demo/db/${db}/watch`, {
    headers: { Upgrade: "websocket" },
  });
  const ws = response.webSocket!;
  ws.accept();
  const heard = new Map<Key, string | null>();
  ws.addEventListener("message", ({ data }) => {
    const { key, version } = JSON.parse(data as string) as KeyChanged;
    heard.set(key, version);
  });
  ws.send(JSON.stringify({ watch: keys }));
  await vi.waitFor(() => expect(heard.size).toBe(keys.length));
  return { ws, heard };
}

describe("sealing for watched keys", () => {
  it("leaves deltas pending while nobody is watching", async () => {
    expect((await act("Eat", { p: "p1" })).result).toBeNull();
    expect(await pending()).toHaveLength(1);
  });

  it("seals a new delta that might change a watched key, and tells the watcher", async () => {
    const { heard } = await watch("f1.holder");
    const eat = await act("Eat", { p: "p1" });
    expect(eat.result).toEqual({ ok: true });
    await vi.waitFor(() => expect(heard.get("f1.holder")).toBe(eat.id));
  });

  it("leaves a delta that can't change a watched key pending", async () => {
    await watch("p1.wants");
    expect((await act("Eat", { p: "p1" })).result).toBeNull();
  });

  it("seals what a watched delta comes after, even if it can't change a watched key", async () => {
    const { heard } = await watch("p1.wants");
    const eat = await act("Eat", { p: "p1" });
    const change = await act("SetForks", { p: "p1", forks: ["f3"] }, [eat.id]);
    await vi.waitFor(() => expect(heard.get("p1.wants")).toBe(change.id));
    expect(await pending()).toEqual([]);
  });

  it("seals what was already pending when a key is first watched", async () => {
    const change = await act("SetForks", { p: "p1", forks: ["f3"] });
    const unrelated = await act("Eat", { p: "p2" });
    const { heard } = await watch("p1.wants");
    await vi.waitFor(() => expect(heard.get("p1.wants")).toBe(change.id));
    expect((await pending()).map(({ id }) => id)).toEqual([unrelated.id]);
  });

  it("goes back to being lazy when the watcher leaves", async () => {
    const { ws } = await watch("f1.holder");
    ws.close(1000);
    await vi.waitFor(async () => expect(await store.watched()).toEqual([]));
    expect((await act("Eat", { p: "p1" })).result).toBeNull();
  });

  it("isn't held up by a delta whose handler throws", async () => {
    const broken = await store.put({ id: "broken", type: "NoSuchType", body: {} });
    const eat = await act("Eat", { p: "p1" });
    const { heard } = await watch("f1.holder");
    await vi.waitFor(() => expect(heard.get("f1.holder")).toBe(eat.id));
    expect((await pending()).map(({ id }) => id)).toEqual([broken]);
  });

  it("never misses a delta appended while a key is being watched", async () => {
    for (let round = 0; round < 15; round++) {
      db = crypto.randomUUID();
      const [{ heard }, eat] = await Promise.all([
        watch("f1.holder"),
        act("Eat", { p: "p1" }),
      ]);
      await vi.waitFor(() => expect(heard.get("f1.holder")).toBe(eat.id));
    }
  });
});

it("notices a key that is first watched while the delta is being recorded", async () => {
  const put = store.put.bind(store);
  vi.spyOn(store, "put").mockImplementation(async (delta) => {
    const watcher = env.WATCHERS.newUniqueId().toString();
    await keyShard(env, db, "f1.holder").subscribe(watcher, ["f1.holder"]);
    return put(delta);
  });
  await new Integrator(store, table).append({ type: "Eat", body: { p: "p1" } });
  expect(await store.pending()).toEqual([]);
});

describe("the table", () => {
  it("queues a blocked philosopher and feeds them when the fork is free", async () => {
    await watch(...KEYS);
    await act("Eat", { p: "p1" });
    expect((await act("Eat", { p: "p2" })).result).toEqual({ ok: false, why: "f2 is taken" });
    expect(await read("p2.state", "f2.waiting")).toEqual({
      "p2.state": "hungry", "f2.waiting": ["p2"],
    });
    expect((await act("Done", { p: "p1" })).result).toEqual({ ok: true, fed: ["p2"] });
    expect(await read("p1.state", "p2.state", "f2.holder", "f2.waiting")).toEqual({
      "p1.state": "thinking", "p2.state": "eating", "f2.holder": "p2", "f2.waiting": [],
    });
  });

  it("takes every fork from someone when one is revoked", async () => {
    await watch(...KEYS);
    await act("Eat", { p: "p1" });
    expect((await act("Revoke", { f: "f2" })).result).toEqual({ ok: true, from: "p1", fed: [] });
    expect(await read("f1.holder", "p1.state")).toEqual({
      "f1.holder": null, "p1.state": "thinking",
    });
  });

  describe("when someone changes which forks they want", () => {
    const want = async (p: string, ...forks: string[]) =>
      (await act("SetForks", { p, forks })).result;
    beforeEach(async () => {
      await watch(...KEYS);
      await act("Eat", { p: "p1" }); // Has f1 and f2.
    });

    it("lets them eat if they were waiting and their new forks are free", async () => {
      await act("Eat", { p: "p2" });
      expect(await want("p2", "f3", "f4")).toEqual({ ok: true, now: "eating", fed: [] });
      expect(await read("p2.holds", "f2.waiting", "f3.waiting")).toEqual({
        "p2.holds": ["f3", "f4"], "f2.waiting": [], "f3.waiting": [],
      });
    });

    it("moves them to the right queues if they still have to wait", async () => {
      await act("Eat", { p: "p2" });
      expect(await want("p2", "f1", "f4")).toEqual({ ok: true, now: "hungry", fed: [] });
      expect(await read("f1.waiting", "f2.waiting", "f3.waiting", "f4.waiting")).toEqual({
        "f1.waiting": ["p2"], "f2.waiting": [], "f3.waiting": [], "f4.waiting": ["p2"],
      });
      expect((await act("Done", { p: "p1" })).result).toEqual({ ok: true, fed: ["p2"] });
    });

    it("feeds whoever was waiting for a fork they gave up", async () => {
      await act("Eat", { p: "p2" });
      expect(await want("p1", "f1")).toEqual({ ok: true, now: "eating", fed: ["p2"] });
      expect(await read("p1.holds", "p2.holds")).toEqual({
        "p1.holds": ["f1"], "p2.holds": ["f2", "f3"],
      });
    });

    it("stops them eating if a new fork is taken, and feeds others with theirs", async () => {
      await act("Eat", { p: "p3" }); // Has f3 and f4.
      await act("Eat", { p: "p5" }); // Waits for f1.
      expect(await want("p1", "f1", "f3")).toEqual({ ok: true, now: "hungry", fed: ["p5"] });
      expect(await read("p1.holds", "f2.holder", "f1.waiting")).toEqual({
        "p1.holds": [], "f2.holder": null, "f1.waiting": ["p1"],
      });
    });

    it("sends them back to thinking if they want none", async () => {
      await act("Eat", { p: "p2" });
      expect(await want("p2")).toEqual({ ok: true, now: "thinking", fed: [] });
      expect(await want("p1")).toEqual({ ok: true, now: "thinking", fed: [] });
      expect(await read("f1.holder", "f2.waiting")).toEqual({
        "f1.holder": null, "f2.waiting": [],
      });
    });

    it("doesn't make them eat if they were only thinking", async () => {
      expect(await want("p3", "f4")).toEqual({ ok: true, now: "thinking", fed: [] });
    });
  });

  it("refuses deltas it doesn't know", async () => {
    for (const [type, body] of [
      ["Eat", { p: "p9" }], ["Nap", { p: "p1" }], ["Revoke", {}],
      ["SetForks", { p: "p1", forks: ["f1", "f1"] }], ["Eat", null],
    ] as [string, Json][]) {
      expect((await call("append", { id: "x", type, body })).status).toBe(400);
    }
    expect(await pending()).toEqual([]);
  });

  it("stays consistent when several clients play at once", async () => {
    const { heard } = await watch(...KEYS);
    const seats = ["p1", "p2", "p3", "p4", "p5"];
    const forks = ["f1", "f2", "f3", "f4", "f5"];
    const moves = Array.from({ length: 60 }, (_, i): [string, Json] => {
      const p = seats[(i * 7) % 5]!;
      if (i % 11 === 0) return ["Revoke", { f: forks[i % 5]! }];
      if (i % 7 === 0) return ["SetForks", { p, forks: [forks[i % 5]!, forks[(i + 2) % 5]!] }];
      return [i % 3 ? "Eat" : "Done", { p }];
    });
    let playing = true;
    const play = Promise.all(
      Array.from({ length: 4 }, async (_, client) => {
        for (let i = client; i < moves.length; i += 4) await act(...moves[i]!);
      }),
    ).finally(() => (playing = false));

    // Every read, even in the middle of it all, is a table that could exist.
    let reads = 0;
    while (playing) {
      const seen = await read(...KEYS);
      for (const p of seats) {
        const holds = seen[`${p}.holds`] as string[];
        expect(seen[`${p}.state`] === "eating").toBe(holds.length > 0);
        expect(forks.filter((f) => seen[`${f}.holder`] === p).sort()).toEqual([...holds].sort());
        const wants = seen[`${p}.wants`] as string[];
        if (holds.length > 0) expect(holds).toEqual(wants);
        if (seen[`${p}.state`] === "hungry") {
          expect(wants.some((f) => seen[`${f}.holder`] !== null)).toBe(true);
        }
        const queues = seen[`${p}.state`] === "hungry" ? [...wants].sort() : [];
        expect(forks.filter((f) => (seen[`${f}.waiting`] as string[]).includes(p))).toEqual(queues);
      }
      reads++;
    }
    await play;
    expect(reads).toBeGreaterThan(1);
    expect(await pending()).toEqual([]);

    // The watcher ends up at the latest version of every key.
    await vi.waitFor(async () => {
      for (const key of KEYS) expect(heard.get(key)).toBe((await store.get(key)).version);
    });

    // And history replays to the same results.
    const state = new Map<Key, Json>();
    for (const { delta } of await store.history()) {
      const result = await table.handlers[delta.type]!(delta, {
        read: async (key) => state.get(key),
        write: (key, value) => void state.set(key, value),
      });
      expect(result).toEqual(delta.sealed.result);
    }
    const latest = await read(...KEYS);
    for (const key of KEYS) expect(latest[key]).toEqual(state.get(key) ?? initial(key));
  });
});

it("never writes a key that mightTouch rules out", async () => {
  await watch(...KEYS);
  await act("Eat", { p: "p1" });
  await act("Eat", { p: "p2" });
  await act("Eat", { p: "p5" });
  await act("SetForks", { p: "p1", forks: ["f1", "f4"] });
  await act("SetForks", { p: "p3", forks: ["f1"] });
  await act("Eat", { p: "p3" });
  await act("Revoke", { f: "f1" });
  await act("Done", { p: "p2" });
  for (const { delta, replaced } of await store.history()) {
    for (const key of replaced.keys()) expect(table.mightTouch!(delta, key)).toBe(true);
  }
});

it("reads recent values without walking back through history", async () => {
  await watch("f1.holder");
  await act("Eat", { p: "p1" });
  const get = vi.spyOn(Store.prototype, "get");
  await new Integrator(store, table).read(["f1.holder", "f5.holder"]);
  expect(get.mock.calls.length).toBeGreaterThan(0);
  expect(get.mock.calls.every(([, asOf]) => asOf === undefined)).toBe(true);
  get.mockRestore();
});
