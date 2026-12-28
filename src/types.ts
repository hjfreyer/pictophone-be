export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type DeltaId = string;
export type Key = string;

/** The delta that last wrote a key, or null if nothing has. */
export type Version = DeltaId | null;

/** A delta as an integrator sees it. */
export interface Delta {
  id: DeltaId;
  type: string;
  body: Json;
  /** Deltas that must be sealed before this one. */
  after: DeltaId[];
  sealed?: { result: Json };
}

/** What running a delta's handler produced. */
export interface Resolution {
  /** Every key the handler read, with the version it saw. */
  reads: Map<Key, Version>;
  writes: Map<Key, Json>;
  result: Json;
}

export type SealOutcome<R = Json> =
  | { ok: true }
  /** These keys are no longer at the version that was read. */
  | { ok: false; why: "stale"; moved: Key[] }
  /** Another seal is in flight on these keys, or on this delta if there are none. */
  | { ok: false; why: "busy"; keys: Key[] }
  | { ok: false; why: "already-sealed"; result: R }
  | { ok: false; why: "after-unsealed"; missing: DeltaId[] };

/** A sealed delta and its place in the dependency graph. */
export interface HistoryEntry {
  delta: Delta & { sealed: { result: Json } };
  reads: Map<Key, Version>;
  /** Each key written, with the version it replaced. */
  replaced: Map<Key, Version>;
  /** Deltas that read one of those replaced versions, and so come before this one. */
  overtook: DeltaId[];
}

/** Sent to a websocket when a watched key is first watched, and when it changes. */
export interface KeyChanged {
  key: Key;
  version: Version;
}

/** Sent by a websocket client. */
export type WatchRequest = { watch: Key[] } | { unwatch: Key[] };

// What travels between the objects. Values are JSON text there: storage never
// looks inside them.

export interface DeltaRecord {
  id: DeltaId;
  type: string;
  body: string;
  after: DeltaId[];
  /** Present once sealed. */
  seal?: {
    result: string;
    reads: Map<Key, Version>;
    replaced: Map<Key, Version>;
    overtook: DeltaId[];
  };
}

/** Names one attempt to seal one delta. Attempt numbers are never reused. */
export interface Attempt {
  delta: DeltaId;
  attempt: number;
}

export type Verdict = "committed" | "aborted" | "undecided";

export type Prepared =
  | { ok: true; replaced: Map<Key, Version>; overtook: DeltaId[] }
  | { ok: false; moved: Key[]; busy: Key[] };

/** A key's place in its own line of versions. `seq` counts writes to that key only. */
export interface KeyPosition {
  key: Key;
  seq: number;
  version: Version;
}
