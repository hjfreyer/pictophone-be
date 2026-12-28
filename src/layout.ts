import type { DeltaId, Key } from "./types";

// Which object holds what. Correctness never depends on this: seals compare
// per-key versions wherever the keys live. But changing a count makes existing
// data unreachable, because nothing moves it to its new object yet.
const DELTA_SHARDS = 16;
const KEY_SHARDS = 16;

type Namespaces = Pick<Env, "DELTAS" | "KEYS">;

/** Object names are "<shard>:<db>", so an object can find its siblings. */
export function dbOf(objectName: string | undefined): string {
  if (objectName === undefined) throw new Error("Shards must be addressed by name");
  return objectName.slice(objectName.indexOf(":") + 1);
}

export function deltaShard(env: Namespaces, db: string, id: DeltaId) {
  return env.DELTAS.getByName(`${hash(id) % DELTA_SHARDS}:${db}`);
}

export function allDeltaShards(env: Namespaces, db: string) {
  return Array.from({ length: DELTA_SHARDS }, (_, i) => env.DELTAS.getByName(`${i}:${db}`));
}

export function keyShardIndex(key: Key): number {
  return hash(key) % KEY_SHARDS;
}

export function keyShard(env: Namespaces, db: string, key: Key) {
  return keyShardAt(env, db, keyShardIndex(key));
}

export function keyShardAt(env: Namespaces, db: string, index: number) {
  return env.KEYS.getByName(`${index}:${db}`);
}

export function allKeyShards(env: Namespaces, db: string) {
  return Array.from({ length: KEY_SHARDS }, (_, i) => keyShardAt(env, db, i));
}

export function groupByKeyShard<T>(items: Iterable<T>, keyOf: (item: T) => Key): Map<number, T[]> {
  return Map.groupBy(items, (item) => keyShardIndex(keyOf(item)));
}

/** FNV-1a. Part of the storage layout, so it must not change. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) h = Math.imul(h ^ byte, 0x01000193);
  return h >>> 0;
}
