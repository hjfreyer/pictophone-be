# dolt

A data store where an app writes deltas and reads integrated state, built on
[Cloudflare Durable Objects](https://developers.cloudflare.com/durable-objects/).
Not related to DoltHub's Dolt database.

An early prototype. There is no authentication, so don't put real data in it.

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

Only sealing changes a key, so a watched key has to have deltas sealed for it:

- `Integrator.append` looks up which keys are watched after recording a delta, and
  seals the delta if the schema's `mightTouch` says it could write one of them.
- When a key is first watched, the `Watcher` seals pending deltas that could write
  it. For this, extend `Watcher` with your schema, as `demo/worker.ts` does.

Between them nothing is missed: each announces itself before it looks for the other.
Deltas that can't change a watched key stay pending until something needs them.

## Demo

`npm run dev` starts dining philosophers at the address it prints. Open it in two
tabs and they share a table. Untick what a tab watches to see deltas stay pending.
`demo/table.ts` has the handlers, `demo/worker.ts` the HTTP API, and `demo/public`
the page.

`npx wrangler deploy` deploys it. Anyone who has the address can play, so put
something like Cloudflare Access in front if that matters.

The deployed demo logs one line per request, with the delta and what it did. Look under
Logs for the Worker in the Cloudflare dashboard, or run `npx wrangler tail`.

## Known limits

- If a worker dies between recording a delta and sealing it, watchers hear nothing
  until the append is repeated, or something else needs the delta. The demo's page
  repeats an append that fails, with the same id.
- Every append asks all the key shards what is watched.
- The shard counts in `src/layout.ts` can't be changed once there is data.
- Reading as of a cut walks back through history until it finds who wrote the key,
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
