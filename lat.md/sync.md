# Write-behind sync

`sync: true` on a KV field keeps a periodically updated copy in a hidden database column, for backups, SQL reporting and recovery after a Redis flush or eviction.

The snapshot column is named `{name}Snapshot` ([[src/fields.ts#snapshotName]]). KV stays the source of truth; the snapshot is a lagging copy.

## Sync run

[[src/sync.ts#syncAll]] copies dirty values into snapshot columns, one collection at a time, in rounds.

1. Every KV write adds the document id to a per-field dirty set, inside the same atomic write ([[src/service.ts#KVService#markDirty]]).
2. A round pops a batch of dirty ids with `SPOP`, so parallel runs never process the same id twice.
3. It reads every synced field of those documents in one pipeline, and their `updatedAt` in one database query.
4. It writes one update per document covering all its synced fields, `sync.concurrency` at a time, keeping `updatedAt` unchanged because a snapshot is not an edit.

Ids whose update fails go back into the dirty sets for the next run. If anything else in the round throws after the pop, every popped id goes back before the error is rethrown.

While a round runs, its ids are in flight: they sit in a per-field in-flight set (`keys.syncing`, 1h expiry refreshed each round) until their snapshots are written. A per-collection counter (`keys.popping`, 60s expiry) covers the moment between `SPOP` and adding the ids to that set. Both exist for [[sync#Hydrate on miss]].

## Triggers

A sync runs from a Payload job, a cron endpoint, or application code.

- The `payload-kv-sync` job task, scheduled on `sync.queue` when `sync.schedule` is set. `jobs: false` registers no tasks and rejects `sync.schedule`.
- `/api/_kv/sync` with `Authorization: Bearer <secret>` (`sync.secret`, default `CRON_SECRET`), as `GET` for Vercel Cron or `POST`. Logged-in users with admin panel access may also `POST` it.
- `getKV(payload).sync()`.

## Hydrate on miss

When a synced key is missing from KV, reads serve the snapshot and re-seed the key with `SET NX`, so a newer value written meanwhile is never overwritten.

[[src/service.ts#KVService#reseed]] does the re-seed. It is on by default and turned off per field with `hydrateOnMiss: false`.

The snapshot is used only when the document is not dirty, not in flight, and no round is popping ids for the collection. Otherwise KV is authoritative and an empty value was cleared on purpose, or the snapshot is about to be replaced. The three checks go out in the read's existing batch.

Two gaps remain. A sync process that dies mid-round leaves its ids in flight, so they don't hydrate until the in-flight set expires, and their dirty marks are lost. A reader that loaded its snapshot before a whole round finished can still restore a stale value.

## TTL values cannot sync

A `kvValue` with a `ttl` cannot be synced: hydrate-on-miss would bring expired values back. This is rejected at config time.
