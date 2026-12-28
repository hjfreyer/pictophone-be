import { DurableObject } from "cloudflare:workers";
import { dbOf, deltaShard } from "./layout";
import type { Attempt, DeltaId, Key, KeyPosition, Prepared, Version } from "./types";

const REDELIVERY_MS = 10_000;

type Stored = { seq: number; writer: DeltaId; value: string };

/** The keys that hash here: every version of each, locks held by seals, and who is watching. */
export class KeyShard extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private redeliveryScheduled = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS versions (
        key TEXT NOT NULL,
        seq INTEGER NOT NULL,
        writer TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (key, seq)
      ) WITHOUT ROWID;

      -- The deltas that read the latest version of a key. Whatever replaces that
      -- version has to come after them.
      CREATE TABLE IF NOT EXISTS readers (
        key TEXT NOT NULL,
        delta TEXT NOT NULL,
        PRIMARY KEY (key, delta)
      ) WITHOUT ROWID;

      -- A lock taken by a seal that is not finished. One with a value is a write
      -- and excludes everyone. One without is a read and only excludes writes.
      CREATE TABLE IF NOT EXISTS intents (
        key TEXT NOT NULL,
        delta TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        value TEXT,
        PRIMARY KEY (key, delta, attempt)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS intents_by_attempt ON intents (delta, attempt);

      -- \`delivered\` is the newest version the watcher has been told about.
      CREATE TABLE IF NOT EXISTS subscriptions (
        key TEXT NOT NULL,
        watcher TEXT NOT NULL,
        delivered INTEGER NOT NULL,
        PRIMARY KEY (key, watcher)
      ) WITHOUT ROWID;
    `);
  }

  /** The latest sealed value of a key. */
  async get(key: Key): Promise<{ value: string | undefined; version: Version }> {
    await this.settle([key], []);
    const latest = this.latest(key);
    return { value: latest?.value, version: latest?.writer ?? null };
  }

  /** The newest of the versions of a key that these deltas wrote. */
  async getNewest(
    key: Key, writers: DeltaId[],
  ): Promise<{ value: string | undefined; version: Version }> {
    await this.settle([key], []);
    const wanted = new Set(writers);
    const versions = this.sql.exec<Stored>(
      "SELECT seq, writer, value FROM versions WHERE key = ? ORDER BY seq DESC", key,
    );
    for (const { value, writer } of versions) {
      if (wanted.has(writer)) return { value, version: writer };
    }
    return { value: undefined, version: null };
  }

  /** Locks the keys for a seal if they are free and unmoved. Otherwise changes nothing. */
  async prepare(
    { delta, attempt }: Attempt, reads: [Key, Version][], writes: [Key, string][],
  ): Promise<Prepared> {
    const readKeys = reads.map(([key]) => key);
    const writeKeys = writes.map(([key]) => key);
    await this.settle(readKeys, writeKeys);

    // Nothing below awaits, so it all happens in one step.
    const moved = reads.filter(([key, seen]) => this.version(key) !== seen).map(([key]) => key);
    const busy = [...new Set(this.blockers(readKeys, writeKeys).map((intent) => intent.key))];
    if (moved.length + busy.length > 0) return { ok: false, moved, busy };

    const lock = (key: Key, value: string | null) =>
      this.sql.exec(
        "INSERT OR REPLACE INTO intents (key, delta, attempt, value) VALUES (?, ?, ?, ?)",
        key, delta, attempt, value,
      );
    for (const key of readKeys) lock(key, null);
    for (const [key, value] of writes) lock(key, value);
    return {
      ok: true,
      replaced: new Map(writeKeys.map((key) => [key, this.version(key)])),
      overtook: writeKeys.flatMap((key) => this.readers(key)),
    };
  }

  /** Turns a committed attempt's locks into versions. Harmless to repeat. */
  apply({ delta, attempt }: Attempt): void {
    const locks = this.sql
      .exec<{ key: Key; value: string | null }>(
        "SELECT key, value FROM intents WHERE delta = ? AND attempt = ?", delta, attempt,
      )
      .toArray();
    const written: Key[] = [];
    for (const { key, value } of locks) {
      if (value === null) {
        this.sql.exec("INSERT INTO readers (key, delta) VALUES (?, ?)", key, delta);
      } else {
        this.sql.exec(
          "INSERT INTO versions (key, seq, writer, value) VALUES (?, ?, ?, ?)",
          key, this.position(key).seq + 1, delta, value,
        );
        this.sql.exec("DELETE FROM readers WHERE key = ?", key);
        written.push(key);
      }
    }
    this.release({ delta, attempt });

    if (this.undelivered(written).size > 0) {
      // Stored in the same step as the versions, so a crash can't lose the news.
      this.scheduleRedelivery();
      this.ctx.waitUntil(this.deliver(written));
    }
  }

  /** Drops an attempt's locks. Harmless to repeat. */
  release({ delta, attempt }: Attempt): void {
    this.sql.exec("DELETE FROM intents WHERE delta = ? AND attempt = ?", delta, attempt);
  }

  /** Tells a watcher about later changes to these keys, and returns where they are now. */
  subscribe(watcher: string, keys: Key[]): KeyPosition[] {
    return keys.map((key) => {
      const position = this.position(key);
      this.sql.exec(
        "INSERT OR REPLACE INTO subscriptions (key, watcher, delivered) VALUES (?, ?, ?)",
        key, watcher, position.seq,
      );
      return position;
    });
  }

  unsubscribe(watcher: string, keys: Key[]): void {
    for (const key of keys) {
      this.sql.exec("DELETE FROM subscriptions WHERE key = ? AND watcher = ?", key, watcher);
    }
  }

  watched(): Key[] {
    return this.sql
      .exec<{ key: Key }>("SELECT DISTINCT key FROM subscriptions")
      .toArray()
      .map((row) => row.key);
  }

  async alarm(): Promise<void> {
    this.redeliveryScheduled = false;
    const watched = this.watched();
    await this.deliver(watched);
    if (this.undelivered(watched).size > 0) this.scheduleRedelivery();
  }

  private scheduleRedelivery(): void {
    if (this.redeliveryScheduled) return;
    this.redeliveryScheduled = true;
    void this.ctx.storage.setAlarm(Date.now() + REDELIVERY_MS);
  }

  private async deliver(keys: Key[]): Promise<void> {
    await Promise.allSettled(
      [...this.undelivered(keys)].map(async ([watcher, behindOn]) => {
        const positions = behindOn.map((key) => this.position(key));
        const stub = this.env.WATCHERS.get(this.env.WATCHERS.idFromString(watcher));
        if (await stub.changed(positions)) {
          for (const { key, seq } of positions) {
            this.sql.exec(
              "UPDATE subscriptions SET delivered = max(delivered, ?) WHERE key = ? AND watcher = ?",
              seq, key, watcher,
            );
          }
        } else {
          this.sql.exec("DELETE FROM subscriptions WHERE watcher = ?", watcher);
        }
      }),
    );
  }

  /** Watchers not yet told the latest version of these keys, with the ones they missed. */
  private undelivered(keys: Key[]): Map<string, Key[]> {
    const behind = keys.flatMap((key) =>
      this.sql
        .exec<{ watcher: string }>(
          "SELECT watcher FROM subscriptions WHERE key = ? AND delivered < ?",
          key, this.position(key).seq,
        )
        .toArray()
        .map(({ watcher }) => ({ watcher, key })),
    );
    const byWatcher = Map.groupBy(behind, ({ watcher }) => watcher);
    return new Map([...byWatcher].map(([watcher, missed]) => [watcher, missed.map((m) => m.key)]));
  }

  /**
   * Clears locks that block these reads and writes but whose seal is already
   * decided, by asking each delta what became of it.
   */
  private async settle(reads: Key[], writes: Key[]): Promise<void> {
    const attempts = new Map(
      this.blockers(reads, writes).map(({ delta, attempt }) => [
        `${attempt}:${delta}`, { delta, attempt },
      ]),
    );
    const db = dbOf(this.ctx.id.name);
    await Promise.all(
      [...attempts.values()].map(async (attempt) => {
        const verdict = await deltaShard(this.env, db, attempt.delta).verdict(attempt);
        if (verdict === "committed") this.apply(attempt);
        if (verdict === "aborted") this.release(attempt);
      }),
    );
  }

  private blockers(reads: Key[], writes: Key[]): (Attempt & { key: Key })[] {
    const on = (key: Key, which: string) =>
      this.sql
        .exec<{ key: Key; delta: DeltaId; attempt: number }>(
          `SELECT key, delta, attempt FROM intents WHERE key = ? ${which}`, key,
        )
        .toArray();
    return [
      ...reads.flatMap((key) => on(key, "AND value IS NOT NULL")),
      ...writes.flatMap((key) => on(key, "")),
    ];
  }

  private latest(key: Key): Stored | undefined {
    return this.sql
      .exec<Stored>(
        "SELECT seq, writer, value FROM versions WHERE key = ? ORDER BY seq DESC LIMIT 1", key,
      )
      .toArray()[0];
  }

  private readers(key: Key): DeltaId[] {
    return this.sql
      .exec<{ delta: DeltaId }>("SELECT delta FROM readers WHERE key = ?", key)
      .toArray()
      .map((row) => row.delta);
  }

  private version(key: Key): Version {
    return this.latest(key)?.writer ?? null;
  }

  private position(key: Key): KeyPosition {
    const latest = this.latest(key);
    return { key, seq: latest?.seq ?? 0, version: latest?.writer ?? null };
  }
}
