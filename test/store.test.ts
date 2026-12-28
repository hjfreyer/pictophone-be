import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { Store, type Json, type Key, type Version } from "../src";

let store: Store;
beforeEach(() => {
  store = new Store(env, crypto.randomUUID());
});

/** Puts and seals a delta in one go. */
async function write(
  id: string, writes: Record<Key, Json>, reads: Record<Key, Version> = {}, after: string[] = [],
) {
  await store.put({ id, type: "T", body: null, after });
  return store.seal(id, {
    reads: new Map(Object.entries(reads)), writes: new Map(Object.entries(writes)), result: id,
  });
}

/** Enough keys that they are spread over several shards. */
const manyKeys = Array.from({ length: 20 }, (_, i) => `k${i}`);

describe("put", () => {
  it("makes an id if there is none, and stores the delta", async () => {
    const id = await store.put({ type: "T", body: { a: [1, null] } });
    expect(await store.getDelta(id)).toEqual({ id, type: "T", body: { a: [1, null] }, after: [] });
  });

  it("accepts the same delta twice but not a different one", async () => {
    await store.put({ id: "x", type: "T", body: { a: 1, b: 2 } });
    await store.put({ id: "x", type: "T", body: { b: 2, a: 1 } });
    await expect(store.put({ id: "x", type: "T", body: 2 })).rejects.toThrow("different content");
  });

  it("requires everything in after to exist", async () => {
    await expect(store.put({ type: "T", body: 1, after: ["nope"] })).rejects.toThrow("nope");
    await expect(store.put({ id: "x", type: "T", body: 1, after: ["x"] })).rejects.toThrow("x");
  });
});

describe("seal", () => {
  it("applies writes across shards and versions them by the delta", async () => {
    const written = await write("x", Object.fromEntries(manyKeys.map((key) => [key, key])));
    expect(written).toEqual({ ok: true });
    for (const key of manyKeys) {
      expect(await store.get(key)).toEqual({ value: key, version: "x" });
    }
    expect((await store.getDelta("x")).sealed).toEqual({ result: "x" });
  });

  it("refuses a stale read, names it, and changes nothing", async () => {
    await write("x", { a: 1 });
    expect(await write("y", { b: 1, c: 1 }, { a: null, d: null })).toEqual({
      ok: false, why: "stale", moved: ["a"],
    });
    expect(await store.get("b")).toEqual({ value: undefined, version: null });
    expect((await store.getDelta("y")).sealed).toBeUndefined();
    expect(await write("y", { b: 1 }, { a: "x" })).toEqual({ ok: true });
  });

  it("happens once per delta", async () => {
    await write("x", { a: 1 });
    expect(await write("x", { a: 2 })).toEqual({ ok: false, why: "already-sealed", result: "x" });
    expect((await store.get("a")).value).toBe(1);
  });

  it("waits for everything in after", async () => {
    await store.put({ id: "x", type: "T", body: null });
    expect(await write("y", {}, {}, ["x"])).toEqual({
      ok: false, why: "after-unsealed", missing: ["x"],
    });
    await write("x", {});
    expect(await write("y", {}, {}, ["x"])).toEqual({ ok: true });
  });

  it("lets exactly one of several rivals build on a version", async () => {
    const rivals = Array.from({ length: 10 }, (_, i) => `r${i}`);
    const seals = await Promise.all(
      rivals.map((id) => write(id, { a: id, [`only-${id}`]: 1 }, { a: null, b: null })),
    );
    const winners = rivals.filter((_, i) => seals[i]!.ok);
    expect(winners.length).toBeLessThanOrEqual(1);
    for (const id of rivals) {
      expect((await store.get(`only-${id}`)).version).toBe(winners.includes(id) ? id : null);
    }
  });

  it("does not let two seals each miss the other's write", async () => {
    await Promise.all([write("x", { a: 1 }, { b: null }), write("y", { b: 1 }, { a: null })]);
    const versions = [(await store.get("a")).version, (await store.get("b")).version];
    expect(versions).toContain(null);
  });

  it("lets seals that only read a key in common go ahead together", async () => {
    await write("x", { shared: 1 });
    const seals = await Promise.all(
      manyKeys.map((key) => write(`w-${key}`, { [key]: 1 }, { shared: "x" })),
    );
    expect(seals.every((seal) => seal.ok)).toBe(true);
  });
});

describe("pending", () => {
  it("lists what is not sealed, from every shard", async () => {
    for (const id of manyKeys) await store.put({ id, type: "T", body: null });
    await write("k3", {});
    const ids = (await store.pending()).map((delta) => delta.id).sort();
    expect(ids).toEqual(manyKeys.filter((id) => id !== "k3").sort());
  });
});

describe("cuts", () => {
  it("reads a key as of a delta, however much later it changes", async () => {
    await write("x1", { a: 1 });
    await write("x2", { a: 2 }, { a: "x1" });
    await write("x3", { a: 3 }, { a: "x2" });
    expect((await store.get("a", ["x2"])).value).toBe(2);
    expect((await store.get("a", ["x1", "x2"])).value).toBe(2);
    expect((await store.get("a")).value).toBe(3);
  });

  it("does not see deltas the cut never depended on", async () => {
    await write("x", { a: 1 });
    await write("y", { b: 1 });
    expect(await store.get("a", ["y"])).toEqual({ value: undefined, version: null });
    expect((await store.get("a", ["x", "y"])).value).toBe(1);
  });

  it("follows after edges and overwrites, not only reads", async () => {
    await write("x", { a: 1 });
    await write("y", { b: 1 }, {}, ["x"]);
    await write("z", { b: 2 });
    expect((await store.get("a", ["z"])).value).toBe(1);
  });

  it("includes deltas that read what the cut overwrote", async () => {
    // x saw b before y wrote it, so x comes before y, and "as of y" must say so.
    await write("x", { a: "b was empty" }, { b: null });
    await write("y", { b: 1 });
    expect((await store.get("a", ["y"])).value).toBe("b was empty");
    expect((await store.history()).map((entry) => entry.delta.id)).toEqual(["x", "y"]);
  });

  it("refuses a cut that names an unsealed delta", async () => {
    await store.put({ id: "x", type: "T", body: null });
    await expect(store.get("a", ["x"])).rejects.toThrow("not sealed");
  });
});
