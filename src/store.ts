import { allDeltaShards, allKeyShards, deltaShard, keyShard } from "./layout";
import { inOrder } from "./order";
import type {
  Delta, DeltaId, DeltaRecord, HistoryEntry, Json, Key, Resolution, SealOutcome, Version,
} from "./types";

type SealedRecord = DeltaRecord & { seal: NonNullable<DeltaRecord["seal"]> };

/**
 * The storage API an integrator is written against. It holds no state, so make
 * as many as you like.
 *
 * There is no global order. A cut is a set of sealed deltas together with
 * everything they come after, named by its newest members: "as of [x]" means x
 * and its past.
 */
export class Store {
  constructor(
    private env: Pick<Env, "DELTAS" | "KEYS">,
    private db: string,
  ) {}

  /** Records a delta. Safe to retry if you choose the id. */
  async put(delta: {
    id?: DeltaId; type: string; body: Json; after?: DeltaId[];
  }): Promise<DeltaId> {
    const { id = crypto.randomUUID(), type, body, after = [] } = delta;
    await deltaShard(this.env, this.db, id).put({
      id, type, body: encode(body), after: [...new Set(after)].sort(),
    });
    return id;
  }

  async getDelta(id: DeltaId): Promise<Delta> {
    const [record] = await this.records([id]);
    return toDelta(record!);
  }

  /** Every delta put before this call and not yet sealed, in no particular order. */
  async pending(): Promise<Delta[]> {
    const shards = await Promise.all(
      allDeltaShards(this.env, this.db).map((shard) => shard.pending()),
    );
    return shards.flat().map(toDelta);
  }

  /** Every key that some websocket is watching. */
  async watched(): Promise<Key[]> {
    const shards = await Promise.all(
      allKeyShards(this.env, this.db).map((shard) => shard.watched()),
    );
    return shards.flat();
  }

  /** A key's latest sealed value, or its value as of a cut, which never changes. */
  async get(key: Key, asOf?: DeltaId[]): Promise<{ value: Json | undefined; version: Version }> {
    const shard = keyShard(this.env, this.db, key);
    const { value, version } = asOf
      ? await shard.getNewest(key, await this.writersWithin(key, asOf))
      : await shard.get(key);
    return { value: value === undefined ? undefined : JSON.parse(value), version };
  }

  /**
   * Makes a delta part of history, if every key it read is still at the version
   * it saw. A refusal changes nothing.
   */
  async seal(id: DeltaId, { reads, writes, result }: Resolution): Promise<SealOutcome> {
    const outcome = await deltaShard(this.env, this.db, id).seal(
      id, [...reads], [...writes].map(([key, value]) => [key, encode(value)]), encode(result),
    );
    if (!outcome.ok && outcome.why === "already-sealed") {
      return { ...outcome, result: JSON.parse(outcome.result) };
    }
    return outcome;
  }

  /**
   * The sealed deltas in a cut, or all of them, each after everything it depends
   * on. Deltas that never met can come out in either order. Loads it all at once.
   */
  async history(asOf?: DeltaId[]): Promise<HistoryEntry[]> {
    const start = asOf ?? (
      await Promise.all(allDeltaShards(this.env, this.db).map((shard) => shard.sealedIds()))
    ).flat();
    const past = new Map<DeltaId, SealedRecord>();
    await this.walkPast(start, (record) => {
      past.set(record.id, record);
      return true;
    });
    return inOrder(past, dependencies).map((record) => ({
      delta: { ...toDelta(record), sealed: { result: JSON.parse(record.seal.result) } },
      reads: record.seal.reads,
      replaced: record.seal.replaced,
      overtook: record.seal.overtook,
    }));
  }

  /** Deltas in a cut that wrote a key, leaving out some that others replaced. */
  private async writersWithin(key: Key, cut: DeltaId[]): Promise<DeltaId[]> {
    const writers: DeltaId[] = [];
    await this.walkPast(cut, ({ id, seal }) => {
      if (!seal.replaced.has(key)) return true;
      writers.push(id);
      return false; // Anything further back wrote an older version.
    });
    return writers;
  }

  /** Visits a cut from its newest members back, going past a delta if `visit` returns true. */
  private async walkPast(cut: DeltaId[], visit: (record: SealedRecord) => boolean): Promise<void> {
    const seen = new Set(cut);
    let frontier = [...seen];
    while (frontier.length > 0) {
      const next: DeltaId[] = [];
      for (const record of await this.records(frontier)) {
        if (!isSealed(record)) throw new Error(`Delta ${record.id} is not sealed`);
        if (!visit(record)) continue;
        for (const id of dependencies(record)) {
          if (!seen.has(id)) next.push(id);
          seen.add(id);
        }
      }
      frontier = next;
    }
  }

  private async records(ids: DeltaId[]): Promise<DeltaRecord[]> {
    const byShard = Map.groupBy(ids, (id) => deltaShard(this.env, this.db, id).id.toString());
    const found = await Promise.all(
      [...byShard.values()].map((some) => deltaShard(this.env, this.db, some[0]!).read(some)),
    );
    const records = found.flat();
    if (records.length < ids.length) {
      const known = new Set(records.map((record) => record.id));
      throw new Error(`No such delta: ${ids.filter((id) => !known.has(id)).join(", ")}`);
    }
    return records;
  }
}

/** Everything a sealed delta directly comes after. */
function dependencies({ after, seal }: SealedRecord): DeltaId[] {
  const versions = [...seal.reads.values(), ...seal.replaced.values()];
  return [...after, ...seal.overtook, ...versions.filter((version) => version !== null)];
}

function isSealed(record: DeltaRecord): record is SealedRecord {
  return record.seal !== undefined;
}

function toDelta({ id, type, body, after, seal }: DeltaRecord): Delta {
  const delta: Delta = { id, type, body: JSON.parse(body), after };
  if (seal) delta.sealed = { result: JSON.parse(seal.result) };
  return delta;
}

/** JSON with sorted object keys, so equal values are equal text. */
function encode(value: Json): string {
  const text = JSON.stringify(value, (_, inner) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)))
      : inner,
  );
  if (text === undefined) throw new TypeError("Not a JSON value");
  return text;
}
