# Write-behind sync

KV is fast, but it isn't your database. Turn on `sync` for a field and the plugin keeps a periodically updated copy of it in a hidden database column. That gives you backups, SQL reporting, and recovery if Redis is flushed or evicts the key.

```ts
kvCounter({ name: 'views', sync: true })
kvPlugin({ sync: { schedule: '*/5 * * * *' } }) // every 5 minutes, via Payload jobs
```

## How it works

`sync: true` (or `sync: { field, hydrateOnMiss }`, plus `mode` for sets: see [Count-only sets](#count-only-sets)) adds a hidden snapshot column named `{name}Snapshot` to the collection. Then:

1. Every KV write marks the document dirty.
2. A sync run copies the current values into the snapshot columns, without touching `updatedAt`.
   - Dirty ids are taken atomically (`SPOP`), so parallel runs never double up.
   - Each document gets one update covering all its synced fields; updates run `sync.concurrency` at a time (default 10).
   - Failed updates go back to the dirty set for the next run.
3. If a key is missing from Redis (a flush or an eviction), reads serve the snapshot and re-seed the key (`SET NX`). Turn this off with `hydrateOnMiss: false`.
   - A value that was cleared on purpose is never brought back: the snapshot is only used when the document has no pending change and no sync run is copying it at that moment.
   - If a sync run fails part-way, every id it took goes back to the dirty set.

A `kvValue` with a `ttl` can't be synced: the snapshot would bring expired values back.

## Count-only sets

By default a synced `kvSet` snapshots every member id as a JSON array. For a big set that only shows its count (likes on a viral post), that row gets huge. Snapshot just the count instead:

```ts
kvSet({ name: 'likes', expose: 'count', index: true, sync: { mode: 'count' } })
```

- The snapshot column is a `number`, and a sync run writes the current count.
- `mode: 'count'` needs `expose: 'count'` (the default) and only works on `kvSet`; anything else fails when the config is built.

**After a Redis loss** the count is restored from the snapshot, whichever comes first:

- **The first read** of the document restores it (and its index entry, so `where` and `sort` work). For an indexed set, a read only notices a loss when the index entry is gone or 0; if only the base count was lost, the next write restores it.
- **The first write** (`add`, `remove`, `toggle`, also in `kv.pipeline`) restores it before counting itself. That costs one extra database read (the snapshot) and one extra KV call, once per document per loss (per op in a pipeline). A document created after you turn count mode on gets its base when it is created, so its first write costs one call like any other. A document from before does the same as after a loss, once, with its stored count.
- **If that restore fails** (say the database read throws), the write still succeeds and returns its result; the failure is logged and the next read or write tries again, paying the extra read again until it works.

New members then count on top, and the next sync keeps the restored count. A sync never writes a count it hasn't restored.

**What it gives up:**

- **Membership is not restored.** `has`, `kvSetHas` and `members` don't know members added before the loss, so such a member can be added again (and counted twice), and removing one changes nothing.
- **Partial losses give an approximate count.** If Redis loses only some of a document's keys, the count is rebuilt as the snapshot minus the members that survived, so changes since the last sync may be off.

**Switching modes.** Run a sync before switching an existing field. The snapshot column changes between JSON and number, which on Postgres and SQLite needs a migration that won't carry the old values over; on MongoDB, an array left over from `'members'` mode is read as its length. Switching from `'count'` back to `'members'` drops any restored counts (only real members are counted again) and leaves the base keys behind in KV.

## Running it

Pick whichever fits your hosting:

- **Payload jobs:** `sync: { schedule: '*/5 * * * *' }` in the plugin options schedules the `payload-kv-sync` task on the `default` queue, the one `jobs.autoRun` and `/api/payload-jobs/run` process. Set `sync.queue` to use another (and run that queue). You can also queue the task yourself. With `jobs: false` the task isn't registered: use one of the options below.
- **Serverless cron:** call `/api/_kv/sync` with `Authorization: Bearer $CRON_SECRET`, as `GET` (what Vercel Cron sends) or `POST`. The secret defaults to `CRON_SECRET`; set `sync.secret` to use another. Logged-in users who may open the admin panel (the admin user collection's `access.admin`) can also `POST` it.
- **Your own code:** `await getKV(payload).sync()`.

## Options

| Option             | Default                   |                                                                |
| ------------------ | ------------------------- | -------------------------------------------------------------- |
| `sync.schedule`    | —                         | Cron expression for the `payload-kv-sync` job task             |
| `sync.queue`       | `'default'`               | Job queue the scheduled task runs on                           |
| `sync.batchSize`   | 500                       | Documents per batch                                            |
| `sync.concurrency` | 10                        | Parallel database updates                                      |
| `sync.secret`      | `process.env.CRON_SECRET` | Bearer secret accepted by `/api/_kv/sync` and `/api/_kv/prune` |
