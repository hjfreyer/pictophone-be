import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { Integrator, Store, type Json, type Key, type Schema } from "../src";
import { philosophers } from "./philosophers";

let store: Store;
let table: Integrator;
beforeEach(() => {
  store = new Store(env, crypto.randomUUID());
  table = new Integrator(store, philosophers);
});

const eat = (p: string, after?: string[]) => table.append({ type: "Eat", body: { p }, after });
const setForks = (p: string, forks: string[]) =>
  table.append({ type: "SetForks", body: { p, forks } });

/** Reruns history one delta at a time and checks every recorded result and value. */
async function expectReplayToMatch(schema: Schema) {
  const state = new Map<Key, Json>();
  for (const { delta, replaced } of await store.history()) {
    const result = await schema.handlers[delta.type]!(delta, {
      read: async (key) => state.get(key),
      write: (key, value) => void state.set(key, value),
    });
    expect(result).toEqual(delta.sealed.result);
    for (const key of replaced.keys()) {
      expect((await store.get(key, [delta.id])).value).toEqual(state.get(key));
    }
  }
  for (const [key, value] of state) expect((await store.get(key)).value).toEqual(value);
}

describe("the scenarios in the API doc", () => {
  it("1. a write and its outcome", async () => {
    expect(await table.outcome(await eat("p1"))).toEqual({ ok: true });
  });

  it("2. two conflicting writes sealed at once", async () => {
    const [a, b] = [await eat("p1"), await eat("p2")];
    const outcomes = await Promise.all([
      new Integrator(store, philosophers).outcome(a),
      new Integrator(store, philosophers).outcome(b),
    ]);
    expect(outcomes).toContainEqual({ ok: true });
    expect(outcomes).toContainEqual({ ok: false, blockedBy: ["f2"] });
  });

  it("3. a footprint that depends on state", async () => {
    await table.outcome(await eat("p1"));
    const change = await setForks("p3", ["f3", "f4"]);
    expect(await table.outcome(await eat("p3", [change]))).toEqual({ ok: true });
    expect((await table.read(["f4.holder"])).values.get("f4.holder")).toBe("p3");
  });

  it("4. several readers of the same delta", async () => {
    const id = await eat("p1");
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => table.outcome(id)));
    expect(new Set(outcomes.map((outcome) => JSON.stringify(outcome)))).toEqual(
      new Set(['{"ok":true}']),
    );
  });

  it("5. reading as of a delta", async () => {
    const ate = await eat("p1");
    expect((await table.read(["f1.holder"], [ate])).values.get("f1.holder")).toBe("p1");
    await table.outcome(await table.append({ type: "Think", body: { p: "p1" }, after: [ate] }));
    expect((await table.read(["f1.holder"], [ate])).values.get("f1.holder")).toBe("p1");
    const now = await table.read(["f1.holder", "f2.holder"]);
    expect([...now.values.values()]).toEqual([null, null]);
  });

  it("6. a fresh read seals only what might matter", async () => {
    await eat("p1");
    const unrelated = await setForks("p2", ["f8", "f9"]);
    expect((await table.read(["f1.holder"])).values.get("f1.holder")).toBeUndefined();
    expect((await table.readFresh(["f1.holder"])).values.get("f1.holder")).toBe("p1");
    expect((await store.pending()).map((delta) => delta.id)).toEqual([unrelated]);
  });

  it("7. a peek commits nothing", async () => {
    const change = await setForks("p1", ["f7"]);
    await eat("p1", [change]);
    expect((await table.peek(["f7.holder"])).get("f7.holder")).toBe("p1");
    expect(await store.pending()).toHaveLength(2);
  });
});

describe("under contention", () => {
  it("keeps a history that replays to the same results", async () => {
    const people = ["p1", "p2", "p3"];
    const ids: string[] = [];
    for (let i = 0; i < 45; i++) {
      const p = people[i % 3]!;
      const forks = [`f${(i % 5) + 1}`, `f${((i * 3) % 5) + 1}`];
      ids.push(
        await table.append(
          i % 7 === 0
            ? { type: "SetForks", body: { p, forks } }
            : { type: i % 2 ? "Eat" : "Think", body: { p } },
        ),
      );
    }
    await Promise.all(ids.map((id) => new Integrator(store, philosophers).outcome(id)));
    expect(await store.pending()).toEqual([]);
    expect(await store.history()).toHaveLength(ids.length);
    await expectReplayToMatch(philosophers);
  });

  it("moves money between accounts without losing any", async () => {
    const bank: Schema = {
      handlers: {
        async Transfer({ body }, tx) {
          const { from, to } = body as { from: string; to: string };
          const balance = async (account: string) => ((await tx.read(account)) as number) ?? 10;
          const available = await balance(from);
          if (available < 4) return false;
          tx.write(from, available - 4);
          tx.write(to, (await balance(to)) + 4);
          return true;
        },
      },
    };
    const accounts = ["a", "b", "c", "d"];
    const ids = await Promise.all(
      Array.from({ length: 40 }, (_, i) => {
        const from = accounts[i % 4]!;
        const to = accounts[(i + 1 + (i % 3)) % 4]!;
        return store.put({ type: "Transfer", body: { from, to } });
      }),
    );
    await Promise.all(ids.map((id) => new Integrator(store, bank).outcome(id)));
    const { values } = await new Integrator(store, bank).read(accounts);
    const balances = accounts.map((account) => (values.get(account) as number) ?? 10);
    expect(balances.reduce((a, b) => a + b)).toBe(40);
    expect(Math.min(...balances)).toBeGreaterThanOrEqual(0);
    await expectReplayToMatch(bank);
  });
});
