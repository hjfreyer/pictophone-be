import { evictDurableObject, listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import { Store, type Key, type KeyChanged, type Version, type WatchRequest } from "../src";
import { keyShard } from "../src/layout";

let db: string;
let store: Store;
beforeEach(() => {
  db = crypto.randomUUID();
  store = new Store(env, db);
});

async function connect() {
  const response = await exports.default.fetch(`http://dolt/db/${db}/watch`, {
    headers: { Upgrade: "websocket" },
  });
  const ws = response.webSocket!;
  ws.accept();
  const received: KeyChanged[] = [];
  ws.addEventListener("message", ({ data }) => {
    received.push(JSON.parse(data as string));
  });
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", ({ code }) => resolve(code)),
  );
  return {
    ws, received, closed,
    send: (request: WatchRequest) => ws.send(JSON.stringify(request)),
    latest: (): Record<Key, Version> =>
      Object.fromEntries(received.map(({ key, version }) => [key, version])),
  };
}

async function write(id: string, ...keys: Key[]) {
  await store.put({ id, type: "T", body: null });
  const writes = new Map(keys.map((key) => [key, id]));
  expect(await store.seal(id, { reads: new Map(), writes, result: null })).toEqual({ ok: true });
}

const subscribers = (key: Key) =>
  runInDurableObject(keyShard(env, db, key), (_, state) =>
    state.storage.sql.exec("SELECT * FROM subscriptions WHERE key = ?", key).toArray(),
  );

it("says where watched keys are, then when they change, whatever shard they are in", async () => {
  const client = await connect();
  await write("x", "a", "b");
  client.send({ watch: ["a", "b", "c"] });
  await vi.waitFor(() => expect(client.latest()).toEqual({ a: "x", b: "x", c: null }));
  await write("y", "b", "c", "unwatched");
  await vi.waitFor(() => expect(client.latest()).toEqual({ a: "x", b: "y", c: "y" }));
  expect(client.received).toHaveLength(5);
});

it("tells every client", async () => {
  const clients = await Promise.all([connect(), connect(), connect()]);
  for (const client of clients) client.send({ watch: ["a"] });
  await vi.waitFor(async () => expect(await subscribers("a")).toHaveLength(3));
  await write("x", "a");
  for (const client of clients) {
    await vi.waitFor(() => expect(client.latest()).toEqual({ a: "x" }));
  }
});

it("stops after unwatch", async () => {
  const client = await connect();
  client.send({ watch: ["a", "b"] });
  client.send({ unwatch: ["a"] });
  await vi.waitFor(async () => {
    expect(await subscribers("b")).toHaveLength(1);
    expect(await subscribers("a")).toHaveLength(0);
  });
  await write("x", "a", "b");
  await vi.waitFor(() => expect(client.latest().b).toBe("x"));
  expect(client.latest().a).not.toBe("x");
});

it("still hears about changes after the socket's object hibernates", async () => {
  const client = await connect();
  client.send({ watch: ["a"] });
  await vi.waitFor(() => expect(client.latest()).toEqual({ a: null }));
  for (const id of await listDurableObjectIds(env.WATCHERS)) {
    await evictDurableObject(env.WATCHERS.get(id));
  }
  await write("x", "a");
  await vi.waitFor(() => expect(client.latest()).toEqual({ a: "x" }));
});

it("sends news again if the first delivery was lost", async () => {
  const client = await connect();
  client.send({ watch: ["a"] });
  await vi.waitFor(() => expect(client.latest()).toEqual({ a: null }));
  // A version that arrived without anyone being told.
  await runInDurableObject(keyShard(env, db, "a"), async (_, state) => {
    state.storage.sql.exec("INSERT INTO versions VALUES ('a', 1, 'x', '1')");
    await state.storage.setAlarm(Date.now() + 60_000);
  });
  await runDurableObjectAlarm(keyShard(env, db, "a"));
  await vi.waitFor(() => expect(client.latest()).toEqual({ a: "x" }));
});

it("forgets a client that disconnects, and stores nothing for it", async () => {
  const client = await connect();
  client.send({ watch: ["a"] });
  await vi.waitFor(async () => expect(await subscribers("a")).toHaveLength(1));
  const [row] = await subscribers("a");
  client.ws.close(1000, "bye");
  await vi.waitFor(async () => expect(await subscribers("a")).toHaveLength(0));
  const watcher = env.WATCHERS.get(env.WATCHERS.idFromString(row!.watcher as string));
  const tables = await runInDurableObject(watcher, (_, state) =>
    state.storage.sql.exec("SELECT * FROM sqlite_master WHERE name = 'watched'").toArray(),
  );
  expect(tables).toEqual([]);
});

it("forgets a client it can no longer reach", async () => {
  const gone = env.WATCHERS.newUniqueId().toString();
  await keyShard(env, db, "a").subscribe(gone, ["a"]);
  await write("x", "a");
  await vi.waitFor(async () => expect(await subscribers("a")).toHaveLength(0));
});

it("closes the socket on a message it doesn't understand", async () => {
  const client = await connect();
  client.ws.send("hello");
  expect(await client.closed).toBe(1008);
});
