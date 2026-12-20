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

## Count-only set snapshots

`sync: { mode: 'count' }` on a `kvSet` ([[src/fields.ts#isCountSnapshot]]) snapshots only the member count into a `number` column, for sets too big to copy.

The count is a stored base plus `SCARD` ([[src/set-count.ts]]). The base key (`b:{slug}:{id}:{field}`, [[drivers#Key layout]]) holds a number once initialised. Missing, or holding the `~{survivors}` mark, it means "not initialised yet, or lost", never zero; Lua and the JavaScript engine both treat any non-number that way.

Syncing `SCARD` alone would be wrong: after a loss, the first new member makes it 1 and the next sync would overwrite the restored count.

### Initialising the base

The base is set by the atomic `set_base` script ([[src/set-count.ts#setBaseCommand]]): base = max(0, snapshot − survivors), then the index entry is re-scored, so it also repairs a missing or stale one.

`set_base` marks the document dirty only when it initialises a count that differs from the snapshot, meaning members changed while the base was lost; a clean restore and a call that finds the base set mark nothing. So a change made while the base was uninitialised is synced however the base gets restored.

- **On a write.** `set_member` sees the base is not initialised: it changes the member but writes no score and no dirty mark, records the members that survived (`~{SCARD}`, first writer only), and flags its reply. The write's follow-up step reads the snapshot column (one database read in the caller's `req`; a missing document or column counts as 0) and runs `set_base` ([[src/api/members.ts#initBase]]). If that fails, it is logged and the write still returns its result: the base stays uninitialised and the next read or write retries. Concurrent first writers share one survivor mark, so each new member counts once. A crash before `set_base` leaves the document clean, so sync keeps the snapshot and the next write retries. `kv.pipeline` runs these steps together after its one round trip: `set_base` is atomic and only the first of two on one set initialises it.
- **On a read.** [[src/field-read.ts#reseedSet]] runs `set_base` when the snapshot is above 0 and the read finds the count empty (for indexed sets, the index entry missing or 0), or, for unindexed sets, the base not initialised ([[src/set-count.ts#readSetCount]] already `GET`s it). Indexed reads stay one `ZMSCORE`, so a base lost on its own is restored by the next write. The pending guards of [[sync#Hydrate on miss]] apply. A snapshot of 0 or none restores nothing, so reading zero-count documents costs no scripts.

A created document gets its base when it is created ([[src/adapter.ts#applyDocumentWrites]]: `SET base NX` after the commit, 0 or the count in a snapshot it was created with), so its first write is one script. Documents from before count mode take the write path above once.

### Writes, sync and maintenance

`clear` deletes the members and sets the base to 0, so a later write does not restore the snapshot. Document delete removes the base key. Reindex scores `SCARD` + base and does not initialise bases.

Sync reads `SCARD` + base ([[src/set-count.ts#readCountSnapshot]]), not the index, and writes a count column only when that field is dirty for the document and its base is initialised ([[src/sync.ts#writeSnapshots]]); otherwise the column keeps its value. A dirty sibling field therefore never overwrites a count snapshot.

### Limits

Lost members stay lost: `has` and `kvSetHas` read false for them, they can be added again and counted twice, and removing one changes nothing. With only part of the keys lost, the count is approximate.

Config validation ([[src/field-defs.ts#validateSnapshot]]) allows the mode only on a `kvSet` with `expose: 'count'`. An array snapshot from members mode decodes as its length ([[src/set-count.ts#countOf]]), which only happens on MongoDB.

## TTL values cannot sync

A `kvValue` with a `ttl` cannot be synced: hydrate-on-miss would bring expired values back. This is rejected at config time.
