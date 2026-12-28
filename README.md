# dolt

A data store where an app writes deltas and reads integrated state, built on
[Cloudflare Durable Objects](https://developers.cloudflare.com/durable-objects/).
Not related to DoltHub's Dolt database.

An early prototype. There is no authentication, so don't deploy it as it stands.

## How it fits together

| Part | What it does |
|---|---|
| `Integrator` | Runs the app's handlers. Decides what to seal and when. Keeps no state. |
| `Store` | The storage API: `put`, `getDelta`, `pending`, `get`, `seal`, `history`. |
| `DeltaShard` | Object holding deltas, spread by a hash of their id. Drives each seal. |
| `KeyShard` | Object holding keys, spread by a hash of the key: versions, locks, subscriptions. |
| `Watcher` | One object per client websocket. |

Storage never runs app code. A handler's reads and writes are handed to `seal`,
which checks that every key read is still at the version it saw.

**Versions.** A key's version is the id of the delta that last wrote it. There is
no global counter, and seals that share no keys never meet, except that a seal checks
that the deltas in its `after` are sealed.

**Seals.** A seal is a two-phase commit. The delta's own object locks and checks
the keys, commits with one local write, and has the key shards apply it. Locks
refuse instead of waiting, so there are no deadlocks and the integrator retries.
Anyone who meets a lock left by a crash asks the delta what became of it. An
alarm cleans up if nobody does.

**Cuts.** A cut is a set of sealed deltas plus everything they come after, named
by its newest members. Delta Y comes after X if:

- Y lists X in `after`
- Y read or replaced a version that X wrote
- Y replaced a version that X read

The last rule is needed for a cut to be a possible past. Without it, "as of Y"
could leave out X even though X can only have happened first.

## Watching keys

Open a websocket at `/db/<name>/watch` and send `{"watch": ["key", ...]}` or
`{"unwatch": [...]}`. Each key's current version is sent straight away, then
again whenever it changes, as `{"key": "...", "version": "<delta id>"}`. Values are not
sent. Quick changes may be merged, but the latest one always arrives.

Only sealing changes a key. A delta that nobody asks about stays pending, and
watchers don't hear about it.

## Known limits

- The shard counts in `src/layout.ts` can't be changed once there is data.
- `get` as of a cut walks back through history until it finds who wrote the key,
  one round trip per step. `history` loads everything into memory.
- A key that is read by many seals and rarely written builds up a list of
  readers. The next write to it has to record them all.
- A delta whose handler throws stays pending, and fresh reads that reach it fail.
- One integrator per database. No compaction.

## Working on it

```sh
npm install
npm test            # runs against real Durable Objects, locally
npm run typecheck
npm run dev
```
