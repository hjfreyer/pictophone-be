import { inOrder } from "./order";
import type { Store } from "./store";
import type { Delta, DeltaId, Json, Key, Resolution } from "./types";

export interface Tx {
  read(key: Key): Promise<Json | undefined>;
  write(key: Key, value: Json): void;
}

/** Must be deterministic, and touch state only through `tx`. */
export type Handler = (delta: Delta, tx: Tx) => Json | Promise<Json>;

export interface Schema {
  handlers: Record<string, Handler>;
  /** False only if the delta can't write the key in any state. Lets fresh reads seal less. */
  mightTouch?(delta: Delta, key: Key): boolean;
}

/** Runs an application's handlers on top of a Store. Keeps no state of its own. */
export class Integrator {
  constructor(
    private store: Store,
    private schema: Schema,
  ) {}

  /** Records a delta. It has no effect until something needs it sealed. */
  append(delta: Parameters<Store["put"]>[0]): Promise<DeltaId> {
    return this.store.put(delta);
  }

  /** What a delta did. Seals it, and everything it comes after, if need be. */
  async outcome(id: DeltaId): Promise<Json> {
    for (let attempt = 0; ; attempt++) {
      const delta = await this.store.getDelta(id);
      if (delta.sealed) return delta.sealed.result;
      for (const earlier of delta.after) await this.outcome(earlier);

      const resolution = await this.resolve(delta, (key) => this.store.get(key));
      const sealed = await this.store.seal(id, resolution);
      if (sealed.ok) return resolution.result;
      if (sealed.why === "already-sealed") return sealed.result;
      // Someone else got there first. Wait a random moment so rivals spread out.
      await scheduler.wait(Math.random() * Math.min(2 ** attempt * 5, 500));
    }
  }

  /**
   * Reads keys as of some deltas, sealing those first. Without `asOf`, reads
   * recent sealed values that are consistent with each other. Either way the cut
   * that comes back gives the same answer forever.
   */
  async read(
    keys: Key[], asOf?: DeltaId[],
  ): Promise<{ values: Map<Key, Json | undefined>; asOf: DeltaId[] }> {
    if (asOf) for (const id of asOf) await this.outcome(id);
    const cut = asOf ?? (await this.latestCut(keys));
    const values = await Promise.all(
      keys.map(async (key) => [key, (await this.store.get(key, cut)).value] as const),
    );
    return { values: new Map(values), asOf: cut };
  }

  /** Like `read`, but includes every delta appended before the call. */
  async readFresh(keys: Key[]): ReturnType<Integrator["read"]> {
    const { mightTouch } = this.schema;
    for (const delta of await this.store.pending()) {
      if (!mightTouch || keys.some((key) => mightTouch(delta, key))) await this.outcome(delta.id);
    }
    return this.read(keys);
  }

  /** A guess at where keys will end up once pending deltas are sealed. Commits nothing. */
  async peek(keys: Key[]): Promise<Map<Key, Json | undefined>> {
    const overlay = new Map<Key, Json>();
    const lookup = async (key: Key) => ({
      value: overlay.has(key) ? overlay.get(key) : (await this.store.get(key)).value,
      version: null,
    });
    const pending = new Map((await this.store.pending()).map((delta) => [delta.id, delta]));
    for (const delta of inOrder(pending, ({ after }) => after)) {
      const { writes } = await this.resolve(delta, lookup);
      for (const [key, value] of writes) overlay.set(key, value);
    }
    const values = keys.map(async (key) => [key, (await lookup(key)).value] as const);
    return new Map(await Promise.all(values));
  }

  private async latestCut(keys: Key[]): Promise<DeltaId[]> {
    const latest = await Promise.all(keys.map((key) => this.store.get(key)));
    return [...new Set(latest.map(({ version }) => version))].filter((id) => id !== null);
  }

  /** Runs a delta's handler, remembering what it read and wrote. */
  private async resolve(delta: Delta, lookup: Store["get"]): Promise<Resolution> {
    const handler = this.schema.handlers[delta.type];
    if (!handler) throw new Error(`No handler for ${delta.type} (delta ${delta.id})`);
    const seen = new Map<Key, ReturnType<Store["get"]>>();
    const writes = new Map<Key, Json>();
    const result = await handler(delta, {
      async read(key) {
        if (writes.has(key)) return writes.get(key);
        if (!seen.has(key)) seen.set(key, lookup(key));
        return (await seen.get(key)!).value;
      },
      write: (key, value) => void writes.set(key, value),
    });
    const reads = await Promise.all(
      [...seen].map(async ([key, found]) => [key, (await found).version] as const),
    );
    return { reads: new Map(reads), writes, result };
  }
}
