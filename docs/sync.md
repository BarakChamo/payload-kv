# Write-behind sync

KV is fast, but it isn't your database. Turn on `sync` for a field and the plugin keeps a periodically updated copy of it in a hidden database column. That gives you backups, SQL reporting, and recovery if Redis is flushed or evicts the key.

```ts
kvCounter({ name: 'views', sync: true })
kvPlugin({ sync: { schedule: '*/5 * * * *' } }) // every 5 minutes, via Payload jobs
```

## How it works

`sync: true` (or `sync: { field, hydrateOnMiss }`) adds a hidden snapshot column named `{name}Snapshot` to the collection. Then:

1. Every KV write marks the document dirty.
2. A sync run copies the current values into the snapshot columns, without touching `updatedAt`.
   - Dirty ids are taken atomically (`SPOP`), so parallel runs never double up.
   - Each document gets one update covering all its synced fields; updates run `sync.concurrency` at a time (default 10).
   - Failed updates go back to the dirty set for the next run.
3. If a key is missing from Redis (a flush or an eviction), reads serve the snapshot and re-seed the key (`SET NX`). Turn this off with `hydrateOnMiss: false`.

A `kvValue` with a `ttl` can't be synced: the snapshot would bring expired values back.

## Running it

Pick whichever fits your hosting:

- **Payload jobs:** `sync: { schedule: '*/5 * * * *' }` in the plugin options schedules the `payload-kv-sync` task. You can also queue it yourself.
- **Serverless cron:** call `POST /api/_kv/sync` (a `GET` works too) with `Authorization: Bearer $CRON_SECRET`, or as an admin. The secret defaults to `CRON_SECRET`, as Vercel Cron sends it; set `sync.secret` to use another.
- **Your own code:** `await getKV(payload).sync()`.

## Options

| Option | Default | |
|---|---|---|
| `sync.schedule` | — | Cron expression for the `payload-kv-sync` job task |
| `sync.batchSize` | 500 | Documents per batch |
| `sync.concurrency` | 10 | Parallel database updates |
| `sync.secret` | `process.env.CRON_SECRET` | Bearer secret accepted by `/api/_kv/sync` and `/api/_kv/prune` |
