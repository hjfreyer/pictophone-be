import { DurableObject } from "cloudflare:workers";
import { dbOf, deltaShard, groupByKeyShard, keyShardAt } from "./layout";
import type {
  Attempt, DeltaId, DeltaRecord, Key, Prepared, SealOutcome, Verdict, Version,
} from "./types";

/** How long after a crash a seal waits to be cleaned up, if nobody meets it first. */
const RECOVERY_MS = 30_000;

type Row = {
  id: DeltaId;
  type: string;
  body: string;
  after: string;
  /**
   * pending -> preparing -> committed -> applied, or preparing -> pending when
   * an attempt is aborted. The step to `committed` is the moment a seal happens.
   */
  phase: "pending" | "preparing" | "committed" | "applied";
  attempt: number;
  result: string | null;
  reads: string | null;
  replaced: string | null;
  overtook: string | null;
};

/** The deltas whose ids hash here. Each one is also its own transaction record. */
export class DeltaShard extends DurableObject<Env> {
  /**
   * Seals this instance is driving. An unfinished seal that is not in here was
   * interrupted by a crash.
   */
  private driving = new Map<DeltaId, number>();
  private sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS deltas (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        body TEXT NOT NULL,
        after TEXT NOT NULL,
        phase TEXT NOT NULL DEFAULT 'pending',
        attempt INTEGER NOT NULL DEFAULT 0,
        result TEXT,
        reads TEXT,
        replaced TEXT,
        overtook TEXT
      );
      CREATE INDEX IF NOT EXISTS unfinished ON deltas (phase) WHERE phase <> 'applied';
    `);
  }

  /** Stores a delta. Storing the same one again does nothing. */
  async put(delta: DeltaRecord): Promise<void> {
    const missing = await this.idsFailing(delta.after, "has");
    if (missing.length > 0) throw new Error(`Unknown deltas in after: ${missing.join(", ")}`);

    const after = JSON.stringify(delta.after);
    this.sql.exec(
      "INSERT INTO deltas (id, type, body, after) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
      delta.id, delta.type, delta.body, after,
    );
    const row = this.row(delta.id)!;
    if (row.type !== delta.type || row.body !== delta.body || row.after !== after) {
      throw new Error(`Delta ${delta.id} already exists with different content`);
    }
  }

  has(id: DeltaId): boolean {
    return this.row(id) !== undefined;
  }

  isSealed(id: DeltaId): boolean {
    const phase = this.row(id)?.phase;
    return phase === "committed" || phase === "applied";
  }

  read(ids: DeltaId[]): DeltaRecord[] {
    return ids.flatMap((id) => {
      const row = this.row(id);
      return row ? [toRecord(row)] : [];
    });
  }

  pending(): DeltaRecord[] {
    return this.sql
      .exec<Row>("SELECT * FROM deltas WHERE phase IN ('pending', 'preparing')")
      .toArray()
      .map(toRecord);
  }

  sealedIds(): DeltaId[] {
    return this.sql
      .exec<{ id: DeltaId }>("SELECT id FROM deltas WHERE phase IN ('committed', 'applied')")
      .toArray()
      .map((row) => row.id);
  }

  /**
   * Two-phase commit over the shards holding the keys: lock and check them all,
   * commit here with one local write, then have them apply it. Locks refuse
   * instead of waiting, so seals cannot deadlock.
   */
  async seal(
    id: DeltaId, reads: [Key, Version][], writes: [Key, string][], result: string,
  ): Promise<SealOutcome<string>> {
    const row = this.row(id);
    if (!row) throw new Error(`No such delta: ${id}`);
    if (this.isSealed(id)) return { ok: false, why: "already-sealed", result: row.result! };
    if (this.driving.has(id)) return { ok: false, why: "busy", keys: [] };

    const attempt = row.attempt + 1;
    this.driving.set(id, attempt);
    try {
      const missing = await this.idsFailing(JSON.parse(row.after), "isSealed");
      if (missing.length > 0) return { ok: false, why: "after-unsealed", missing };

      // The keys are recorded first so that recovery knows which shards to tell.
      this.sql.exec(
        "UPDATE deltas SET phase = 'preparing', attempt = ?, reads = ?, replaced = ? WHERE id = ?",
        attempt, JSON.stringify(reads), JSON.stringify(writes.map(([key]) => [key, null])), id,
      );
      await this.ensureAlarm();

      const prepared = await this.prepare({ delta: id, attempt }, reads, writes);
      if (!prepared.ok) {
        await this.abort(id);
        return prepared.moved.length > 0
          ? { ok: false, why: "stale", moved: prepared.moved }
          : { ok: false, why: "busy", keys: prepared.busy };
      }

      this.sql.exec(
        `UPDATE deltas SET phase = 'committed', result = ?, replaced = ?, overtook = ?
         WHERE id = ?`,
        result, JSON.stringify([...prepared.replaced]), JSON.stringify(prepared.overtook), id,
      );
      await this.apply(id);
      return { ok: true };
    } finally {
      this.driving.delete(id);
    }
  }

  /**
   * Tells a key shard what became of an attempt whose lock it is holding. Only
   * the instance driving an attempt can commit it, so if nothing is driving it
   * and it isn't committed, it never will be.
   */
  verdict({ delta, attempt }: Attempt): Verdict {
    const row = this.row(delta);
    if (row?.attempt === attempt) {
      if (this.isSealed(delta)) return "committed";
      if (this.driving.get(delta) === attempt) return "undecided";
    }
    return "aborted";
  }

  /** Finishes or undoes seals that a crash or a lost call interrupted. */
  async alarm(): Promise<void> {
    const rows = this.sql
      .exec<Row>("SELECT * FROM deltas WHERE phase IN ('preparing', 'committed')")
      .toArray()
      .filter((row) => !this.driving.has(row.id));
    for (const { id, phase } of rows) {
      await (phase === "committed" ? this.apply(id) : this.abort(id));
    }
    const { left } = this.sql
      .exec<{ left: number }>(
        "SELECT count(*) AS left FROM deltas WHERE phase IN ('preparing', 'committed')",
      )
      .one();
    if (left > 0) await this.ensureAlarm();
  }

  private async prepare(
    attempt: Attempt, reads: [Key, Version][], writes: [Key, string][],
  ): Promise<Prepared> {
    const db = dbOf(this.ctx.id.name);
    const readsAt = groupByKeyShard(reads, ([key]) => key);
    const writesAt = groupByKeyShard(writes, ([key]) => key);
    const shards = [...new Set([...readsAt.keys(), ...writesAt.keys()])];
    const answers = await Promise.allSettled(
      shards.map((shard) =>
        keyShardAt(this.env, db, shard).prepare(
          attempt, readsAt.get(shard) ?? [], writesAt.get(shard) ?? [],
        ),
      ),
    );

    const replaced = new Map<Key, Version>();
    const overtook = new Set<DeltaId>();
    const moved: Key[] = [];
    const busy: Key[] = [];
    for (const answer of answers) {
      if (answer.status === "rejected") {
        await this.abort(attempt.delta);
        throw answer.reason;
      }
      if (answer.value.ok) {
        for (const [key, version] of answer.value.replaced) replaced.set(key, version);
        for (const reader of answer.value.overtook) overtook.add(reader);
      } else {
        moved.push(...answer.value.moved);
        busy.push(...answer.value.busy);
      }
    }
    if (moved.length + busy.length > 0) return { ok: false, moved, busy };
    return { ok: true, replaced, overtook: [...overtook] };
  }

  /** A lock whose release is lost is harmless: whoever meets it asks for a verdict. */
  private async abort(id: DeltaId): Promise<void> {
    const row = this.row(id)!;
    if (row.phase !== "preparing") return;
    this.sql.exec("UPDATE deltas SET phase = 'pending' WHERE id = ?", id);
    const attempt = { delta: id, attempt: row.attempt };
    await Promise.allSettled(this.shardsOf(row).map((shard) => shard.release(attempt)));
  }

  /** The delta is already sealed, so if a shard can't be reached the alarm tries again. */
  private async apply(id: DeltaId): Promise<void> {
    const row = this.row(id)!;
    const attempt = { delta: id, attempt: row.attempt };
    const answers = await Promise.allSettled(
      this.shardsOf(row).map((shard) => shard.apply(attempt)),
    );
    if (answers.every((answer) => answer.status === "fulfilled")) {
      this.sql.exec("UPDATE deltas SET phase = 'applied' WHERE id = ?", id);
    }
  }

  private shardsOf(row: Row) {
    const db = dbOf(this.ctx.id.name);
    const touched: [Key, Version][] = [...JSON.parse(row.reads!), ...JSON.parse(row.replaced!)];
    return [...groupByKeyShard(touched, ([key]) => key).keys()]
      .map((shard) => keyShardAt(this.env, db, shard));
  }

  /** The ids that fail a check made by the shard each one lives in. */
  private async idsFailing(ids: DeltaId[], check: "has" | "isSealed"): Promise<DeltaId[]> {
    const db = dbOf(this.ctx.id.name);
    const passed = await Promise.all(
      ids.map(async (id): Promise<boolean> => deltaShard(this.env, db, id)[check](id)),
    );
    return ids.filter((_, i) => !passed[i]);
  }

  private async ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + RECOVERY_MS);
    }
  }

  private row(id: DeltaId): Row | undefined {
    return this.sql.exec<Row>("SELECT * FROM deltas WHERE id = ?", id).toArray()[0];
  }
}

function toRecord(row: Row): DeltaRecord {
  const { id, type, body } = row;
  const record: DeltaRecord = { id, type, body, after: JSON.parse(row.after) };
  if (row.phase === "committed" || row.phase === "applied") {
    record.seal = {
      result: row.result!,
      reads: new Map(JSON.parse(row.reads!)),
      replaced: new Map(JSON.parse(row.replaced!)),
      overtook: JSON.parse(row.overtook!),
    };
  }
  return record;
}
