# Write-behind sync

`sync: true` on a KV field keeps a periodically updated copy in a hidden database column, for backups, SQL reporting and recovery after a Redis flush or eviction.

The snapshot column is named `{name}Snapshot` ([[src/fields.ts#snapshotName]]). KV stays the source of truth; the snapshot is a lagging copy.

## Sync run

[[src/sync.ts#syncAll]] copies dirty values into snapshot columns, one collection at a time, in rounds.

1. Every KV write adds the document id to a per-field dirty set, inside the same atomic write ([[src/service.ts#KVService#markDirty]]).
2. A round pops a batch of dirty ids with `SPOP`, so parallel runs never process the same id twice.
3. It reads every synced field of those documents in one pipeline, and their `updatedAt` in one database query.
4. It writes one update per document covering all its synced fields, `sync.concurrency` at a time, keeping `updatedAt` unchanged because a snapshot is not an edit.

Ids whose update fails go back into the dirty sets for the next run.

## Triggers

A sync runs from a Payload job, a cron endpoint, or application code.

- The `payload-kv-sync` job task, scheduled on `sync.queue` when `sync.schedule` is set.
- `/api/_kv/sync` with `Authorization: Bearer <secret>` (`sync.secret`, default `CRON_SECRET`), as `GET` for Vercel Cron or `POST`. Logged-in users with admin panel access may also `POST` it.
- `getKV(payload).sync()`.

## Hydrate on miss

When a synced key is missing from KV, reads serve the snapshot and re-seed the key with `SET NX`, so a newer value written meanwhile is never overwritten.

[[src/service.ts#KVService#reseed]] does the re-seed. It is on by default and turned off per field with `hydrateOnMiss: false`.

## TTL values cannot sync

A `kvValue` with a `ttl` cannot be synced: hydrate-on-miss would bring expired values back. This is rejected at config time.
