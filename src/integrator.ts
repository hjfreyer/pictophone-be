import { inOrder } from "./order";
import type { Store } from "./store";
import type { Delta, DeltaId, Json, Key, Resolution, Version } from "./types";

export interface Tx {
  read(key: Key): Promise<Json | undefined>;
  write(key: Key, value: Json): void;
}

/** Must be deterministic, and touch state only through `tx`. */
export type Handler = (delta: Delta, tx: Tx) => Json | Promise<Json>;

export interface Schema {
  handlers: Record<string, Handler>;
  /**
   * False only if the delta can't write the key in any state. Lets fresh reads
   * and watched keys seal less. Without it, any delta might write any key.
   */
  mightTouch?(delta: Delta, key: Key): boolean;
}

/** Runs an application's handlers on top of a Store. Keeps no state of its own. */
export class Integrator {
  constructor(
    private store: Store,
    private schema: Schema,
  ) {}

  /**
   * Records a delta, and seals it if it might change a key someone is watching.
   * Otherwise it has no effect until something needs it sealed.
   *
   * If this throws, the delta may be recorded but not sealed. Choose the id
   * yourself so that you can safely call again.
   */
  async append(delta: Parameters<Store["put"]>[0]): Promise<DeltaId> {
    const id = await this.store.put(delta);
    // This looks for watched keys after recording the delta, and a new watcher
    // looks for pending deltas after subscribing. So one always finds the other.
    const watched = await this.store.watched();
    if (this.mightTouchAny(await this.store.getDelta(id), watched)) await this.outcome(id);
    return id;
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
    let latest = asOf ? [] : await this.latest(keys);
    for (let attempt = 0; !asOf && attempt < 5; attempt++) {
      // If nothing moved between two looks, the first is a consistent cut, and
      // there is no need to walk back through history to find the values.
      const again = await this.latest(keys);
      if (again.every(({ version }, i) => version === latest[i]!.version)) {
        const values = new Map(keys.map((key, i) => [key, latest[i]!.value]));
        return { values, asOf: cutOf(latest) };
      }
      latest = again;
    }
    const cut = asOf ?? cutOf(latest);
    const values = await Promise.all(
      keys.map(async (key) => [key, (await this.store.get(key, cut)).value] as const),
    );
    return { values: new Map(values), asOf: cut };
  }

  /** Like `read`, but includes every delta appended before the call. */
  async readFresh(keys: Key[]): ReturnType<Integrator["read"]> {
    await this.catchUp(keys);
    return this.read(keys);
  }

  /** Seals every pending delta that might write one of these keys. */
  async catchUp(keys: Key[]): Promise<void> {
    const errors: unknown[] = [];
    for (const delta of await this.store.pending()) {
      if (!this.mightTouchAny(delta, keys)) continue;
      // One delta that can't be sealed shouldn't hold up the others.
      await this.outcome(delta.id).catch((error) => errors.push(error));
    }
    if (errors.length > 0) throw new AggregateError(errors, "Some deltas could not be sealed");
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

  private latest(keys: Key[]) {
    return Promise.all(keys.map((key) => this.store.get(key)));
  }

  private mightTouchAny(delta: Delta, keys: Key[]): boolean {
    const { mightTouch } = this.schema;
    return mightTouch ? keys.some((key) => mightTouch(delta, key)) : keys.length > 0;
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

function cutOf(latest: { version: Version }[]): DeltaId[] {
  return [...new Set(latest.map(({ version }) => version))].filter((id) => id !== null);
}
