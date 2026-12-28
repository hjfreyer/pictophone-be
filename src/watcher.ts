import { DurableObject } from "cloudflare:workers";
import { Integrator, type Schema } from "./integrator";
import { groupByKeyShard, keyShardAt } from "./layout";
import { Store } from "./store";
import type { Key, KeyChanged, KeyPosition, WatchRequest } from "./types";

/**
 * One client's websocket. The keys it watches can live in many shards, and a
 * socket can only live in one object, so this object holds it and the shards
 * report here. It hibernates between messages and stores nothing once closed.
 *
 * Extend it with a schema to have pending deltas sealed when a key they might
 * change is watched. Without one, watchers only hear about what others seal.
 */
export class Watcher extends DurableObject<Env> {
  protected schema?: Schema;
  private sql = this.ctx.storage.sql;
  /** Requests run one at a time, so watch and unwatch can't overtake each other. */
  private lastRequest: Promise<void> = Promise.resolve();

  /** Opens the socket. The database is named in the X-Dolt-Db header. */
  async fetch(request: Request): Promise<Response> {
    this.sql.exec("CREATE TABLE watched (key TEXT PRIMARY KEY, seq INTEGER NOT NULL)");
    const { 0: client, 1: server } = new WebSocketPair();
    server.serializeAttachment({ db: request.headers.get("X-Dolt-Db") });
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const request = parse(message);
    if (!request) return ws.close(1008, "Expected {watch: [...]} or {unwatch: [...]}");
    this.lastRequest = this.lastRequest.then(async () => {
      try {
        await ("watch" in request ? this.watch(ws, request.watch) : this.unwatch(ws, request.unwatch));
      } catch (error) {
        // The client can't tell which keys took, so have it reconnect and ask again.
        console.error(error);
        await this.shutDown(ws, 1011, "Could not update watched keys");
      }
    });
    await this.lastRequest;
    if ("watch" in request) await this.catchUp(ws, request.watch);
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.lastRequest;
    await this.shutDown(ws, 1000, "");
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  /** Called by key shards. False means the client is gone and should be forgotten. */
  changed(positions: KeyPosition[]): boolean {
    const ws = this.ctx.getWebSockets().find((ws) => ws.readyState === WebSocket.OPEN);
    if (!ws) return false;
    for (const { key, seq, version } of positions) {
      // News can arrive twice or out of order. Only pass on what is newer.
      const { rowsWritten } = this.sql.exec(
        "UPDATE watched SET seq = ? WHERE key = ? AND seq < ?", seq, key, seq,
      );
      if (rowsWritten > 0) ws.send(JSON.stringify({ key, version } satisfies KeyChanged));
    }
    return true;
  }

  private async watch(ws: WebSocket, keys: Key[]): Promise<void> {
    for (const key of keys) {
      this.sql.exec("INSERT INTO watched (key, seq) VALUES (?, -1) ON CONFLICT DO NOTHING", key);
    }
    const positions = await this.onShards(ws, keys, (shard, some) => shard.subscribe(this.id, some));
    this.changed(positions.flat());
  }

  /** Seals what was already pending. Whoever appends a delta from now on seals it themselves. */
  private async catchUp(ws: WebSocket, keys: Key[]): Promise<void> {
    if (!this.schema || ws.readyState !== WebSocket.OPEN) return;
    const store = new Store(this.env, dbFor(ws));
    await new Integrator(store, this.schema).catchUp(keys).catch((error) => console.error(error));
  }

  private async unwatch(ws: WebSocket, keys: Key[]): Promise<void> {
    for (const key of keys) this.sql.exec("DELETE FROM watched WHERE key = ?", key);
    await this.onShards(ws, keys, (shard, some) => shard.unsubscribe(this.id, some));
  }

  private async shutDown(ws: WebSocket, code: number, reason: string): Promise<void> {
    if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);
    const tables = this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'watched'").toArray();
    if (tables.length === 0) return;
    const keys = this.sql.exec<{ key: Key }>("SELECT key FROM watched").toArray().map((r) => r.key);
    await this.ctx.storage.deleteAll();
    // A shard this doesn't reach finds out the next time it has news.
    await this.onShards(ws, keys, (shard, some) => shard.unsubscribe(this.id, some)).catch(() => {});
  }

  private onShards<T>(
    ws: WebSocket, keys: Key[],
    call: (shard: ReturnType<typeof keyShardAt>, keys: Key[]) => Promise<T>,
  ): Promise<T[]> {
    const db = dbFor(ws);
    return Promise.all(
      [...groupByKeyShard(keys, (key) => key)].map(([index, some]) =>
        call(keyShardAt(this.env, db, index), some),
      ),
    );
  }

  private get id(): string {
    return this.ctx.id.toString();
  }
}

function dbFor(ws: WebSocket): string {
  return (ws.deserializeAttachment() as { db: string }).db;
}

function parse(message: string | ArrayBuffer): WatchRequest | undefined {
  if (typeof message !== "string") return undefined;
  try {
    const request = JSON.parse(message);
    const keys = request.watch ?? request.unwatch;
    const valid = Array.isArray(keys) && keys.every((key) => typeof key === "string");
    return valid ? request : undefined;
  } catch {
    return undefined;
  }
}
