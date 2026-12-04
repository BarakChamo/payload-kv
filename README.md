# payload-kv

[![CI](https://github.com/BarakChamo/payload-kv/actions/workflows/ci.yml/badge.svg)](https://github.com/BarakChamo/payload-kv/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/payload-kv.svg)](https://www.npmjs.com/package/payload-kv) [![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Keep high-churn and short-lived data in a serverless KV store (Upstash Redis, Vercel KV, Cloudflare KV) while it behaves like ordinary Payload data. It works with the Local API, REST, GraphQL, access control, `depth` population, `select`, and `where`/`sort`.

Works with **Payload 4 (beta) and Payload 3 (≥ 3.94)** from the same package, on Postgres, SQLite and MongoDB.

```ts
// a post lives in Postgres; its likes, views and comment feed live in Redis
const post = await payload.findByID({ collection: 'posts', id, depth: 1 })
// → { title, views: 1203, likes: 87, likedByMe: true, comments: [...latest 10], reservations: [...KV docs] }

await getKV(payload).incr({ collection: 'posts', id, field: 'views' }) // no database write
const top = await payload.find({ collection: 'posts', sort: '-views', where: { views: { greater_than: 100 } } })
```

## Why

Counters, likes, comment feeds, presence, carts, holds and reservations change constantly, or expire. Writing every change to Postgres means row locks, version churn, `updatedAt` noise and slow writes. payload-kv keeps that data in Redis and attaches it to your database documents, or stores whole collections in KV. Your API stays the same.

## Install

```bash
npm i payload-kv
```

```ts
import { kvCounter, kvJoin, kvList, kvPlugin, kvRef, kvSet, kvSetHas, kvValue } from 'payload-kv'
import { upstashDriver } from 'payload-kv/upstash'

export default buildConfig({
  collections: [
    {
      slug: 'posts',
      fields: [
        { name: 'title', type: 'text' },
        kvCounter({ name: 'views', index: true, sync: true }),
        kvSet({ name: 'likes', index: true, writeAccess: ({ req }) => Boolean(req.user) }),
        kvSetHas({ name: 'likedByMe', set: 'likes' }),
        kvList({ name: 'comments', fields: [{ name: 'body', type: 'textarea' }], max: 500, readLimit: 10 }),
        kvValue({ name: 'banner', type: 'text', ttl: '1h' }),
        kvRef({ name: 'pinnedReservation', relationTo: 'reservations' }),
        kvJoin({ name: 'reservations', collection: 'reservations', on: 'post' }),
      ],
    },
    {
      slug: 'reservations', // stored only in KV
      custom: { kv: { ttl: '15m', indexes: ['status', 'post'] } }, // typed: autocompletes
      fields: [
        { name: 'code', type: 'text', unique: true },
        { name: 'status', type: 'select', options: ['held', 'confirmed'] },
        { name: 'post', type: 'relationship', relationTo: 'posts' },
      ],
    },
  ],
  plugins: [kvPlugin()], // Upstash / Vercel KV from the environment (see Drivers)
})
```

**Durations.** Anywhere a TTL or cache time is set, use seconds (`900`) or a string with a unit: `'30s'`, `'15m'`, `'2h'`, `'7d'`, `'1w'`.

## Drivers

| Driver | Import | Atomic | Notes |
|---|---|---|---|
| Upstash Redis | `upstashDriver({ url?, token?, readYourWrites? })` from `payload-kv/upstash` | ✅ | REST over `fetch`, edge/serverless-safe, no SDK. Batches use `/pipeline`, atomic writes use `/multi-exec`, and write scripts are Lua (`EVALSHA`). `readYourWrites` (default `true`) passes Upstash's sync token for global databases. |
| Vercel KV / Upstash for Vercel | `vercelKVDriver()` from `payload-kv/vercel` | ✅ | Same protocol; reads `KV_REST_API_URL` / `KV_REST_API_TOKEN`. |
| Cloudflare Workers KV | `cloudflareKVDriver({ binding })` or `({ accountId, namespaceId, apiToken })` from `payload-kv/cloudflare` | ❌ | Counters, lists, sets and indexes are emulated with read-modify-write and need `allowNonAtomic: true`. Batches are serialized within a process, but other instances can race. See the note below. |
| Memory | `memoryDriver()` from `payload-kv/memory` | ✅ | Tests and local development. |

**Cloudflare KV consistency (measured on a real account).** Cloudflare caches KV reads at the edge:
- Over the REST API, a new key was readable after about 0.7s, but an overwrite stayed invisible for about 52s.
- The driver therefore keeps **read-your-writes**: what this process wrote is remembered for 65s and served locally, so a single instance always sees its own writes (`readYourWrites: { seconds, maxKeys }` or `false`).
- Writes from other instances or isolates can take up to about a minute to show up, and concurrent writers to the same key can lose updates.
- Use Cloudflare KV for TTL values, cached blobs and documents looked up by id; use Upstash for counters, feeds, likes and anything queried through indexes across instances.

**Picking a driver.** Without a `driver` option, `kvPlugin()` chooses one from the environment:
- **Upstash** when `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are set, or Vercel's `KV_REST_API_URL` and `KV_REST_API_TOKEN`, which the Upstash for Vercel integration sets.
- **Memory** when `NODE_ENV` is `development` or `test`, with a warning. That's enough for local development and CI.
- **Nothing** anywhere else, including production and an unset `NODE_ENV`. The config still loads, so builds and type generation work. The missing variables are logged at startup, and every KV operation fails with an error naming them, so data is never silently kept in memory.

`upstashDriver()` reads the same variables. When both pairs are set, the one with both its URL and token wins.

Pass `driver` explicitly for Cloudflare, a non-default Upstash database, or anything else.

A driver is a small object (`exec(commands, { atomic })`, `keys(prefix)`, `capabilities`), so adding others (ioredis, Valkey, DynamoDB…) is straightforward.

## Fields on database documents

All KV fields are Payload `virtual` fields: no column, normal types (generated TS types, GraphQL and the admin UI work as usual). They must be top level, or inside rows, collapsibles or unnamed tabs.

| Factory | Reads as | Change it with |
|---|---|---|
| `kvCounter({ name, index?, sync?, float?, min?, max?, defaultValue?, cacheTTL? })` | `number` | `incr`, `set`, `clear` |
| `kvValue({ name, type, ttl?, index?, options? })` | the field type (`text`, `number`, `date`, `checkbox`, `select`, `json`, …) | document create/update (`data.banner = '…'`), or `set`/`clear` |
| `kvList({ name, fields, max?, readLimit? })` | newest `readLimit` items (array, each with `id` and `createdAt`) | `push`, `remove`, page with `list` |
| `kvSet({ name, expose?: 'count' \| 'members', index? })` | member count (or members) | `add`, `remove`, `toggle`, `has`, `members` |
| `kvSetHas({ name, set })` | `true` when the current user is in the set | — |
| `kvRef({ name, relationTo, hasMany? })` | relationship to a KV collection (populates with `depth`) | document create/update |
| `kvJoin({ name, collection, on, limit?, sort? })` | KV docs whose `on` field points here (populates with `depth`, read access applied) | — |

**Payload field options work as usual.**
- Every KV field takes `label`, `admin`, `access.read`, `hidden`, `custom` and `hooks`. Its own `afterRead` hooks receive the KV value.
- `kvValue` is written through documents, so it also takes:
  - `required` and `validate`, with the field type's built-in validation (email format, select options) applied by default. As on any Payload field, a custom `validate` replaces the built-in one, including the `required` check.
  - `access.create` and `access.update`.
  - `hasMany` for selects.

**Reads are batched.** Every KV read issued while Payload resolves a `find` (all docs, all fields) goes out together; see [Performance](#performance). Fields left out by `select`, and fields the user may not read, aren't read.

**Hot fields.** `cacheTTL: 1` (seconds) on a field keeps values in process memory. Writes made through the same process invalidate them; writes from other instances show up after the TTL.

**Writes and transactions.**
- `kvValue` writes made through document create/update are held until the database transaction commits, and dropped if it rolls back. Reads in the same request see them right away.
- Payload submits the whole document on every update, and the admin form re-submits every field. Values that didn't change, as the document showed them after the field's own `afterRead` hooks, aren't written. So an update that only touches `title` sends nothing to KV, a value's TTL keeps running, and a concurrent `kv.set` isn't overwritten with the stale value. Counters, sets and lists are never overwritten by document saves (the admin form re-submits stale values); change them through the atomic API instead.

**Delete** removes a document's KV keys and index entries after the commit.

### Atomic API

```ts
import { getKV } from 'payload-kv'
const kv = getKV(payload)

await kv.incr({ collection: 'posts', id, field: 'views', by: 1 })
await kv.toggle({ collection: 'posts', id, field: 'likes', req })            // the current user
await kv.push({ collection: 'posts', id, field: 'comments', item: { body: 'Nice!' }, req })
const page = await kv.list({ collection: 'posts', id, field: 'comments', offset: 10, limit: 10 })
await kv.set({ collection: 'posts', id, field: 'banner', value: 'Sale' })
await kv.get({ collection: 'posts', id, field: 'views' })
```

`overrideAccess` defaults to the installed Payload's Local API default (v3 `true`, v4 `false`). With access enforced:
- the document must be readable by the user, and
- writes need the field's `writeAccess` (default: the collection's `update` access).
- Users can only add or remove **themselves** in sets.
- The check is one id-only database count that applies the read access, plus the update access for writes. Both may be Where rules. A custom `writeAccess` runs after it, so it only sees documents the user can read.
  - It's cached for the request, so several GraphQL aliases on one document cost one count. A document write in the same request (update or delete) clears the cache.
  - The result is a 404 when the document is missing or hidden by a read rule, and a 403 when it's readable but not writable.

Every write is one atomic command:
- `incr` runs as a server-side script: increment, `min`/`max` clamp, index update, dirty mark.
- So do `add`/`remove`/`toggle` (with the member-count index) and removing a list item.

When access is overridden, the existence check is a cheap id count, remembered for 30 seconds:
- `verifyDocuments: { cacheTTL }` changes how long.
- `verifyDocuments: false` skips the check.
- Deleting the document clears its entry; other instances may keep it for up to the TTL.

**REST** (enforces access):

```
GET  /api/posts/:id/kv/views
GET  /api/posts/:id/kv/comments?offset=0&limit=20
GET  /api/posts/:id/kv/likes?member=<userId>
POST /api/posts/:id/kv/views/incr      { "by": 1 }
POST /api/posts/:id/kv/{set|clear|push|remove|add|toggle}
```

**GraphQL:** `mutation { kv(collection: "posts", id: "1", field: "views", op: "incr", by: 1) }`. Ops: `get`, `incr`, `set`, `clear`, `push`, `list`, `add`, `remove`, `toggle`, `has`.

### Querying KV fields

Add `index: true` (counters, `kvSet` counts, number/date values) and the field works in `where` and `sort`, mixed with database conditions, in `and`/`or`, over REST, GraphQL and the Local API, with access control:

```ts
payload.find({ collection: 'posts', where: { category: { equals: 'news' }, likes: { greater_than: 10 } }, sort: '-views' })
```

- **Filters.** Documents without a stored value count as the field's default (`0` for counters and sets). Operators: `equals`, `not_equals`, `in`, `not_in`, `exists`, `greater_than(_equal)`, `less_than(_equal)`.
  - **Small results:** one round trip sizes each condition (`ZCOUNT`) and fetches its ids (capped). The condition becomes an `id IN (…)` / `id NOT IN (…)` constraint.
  - **Large results** (more than `query.inListThreshold`, default 1000): the query runs database-first instead of sending a huge `IN` list. Matching ids come from one id-only database query with access applied, KV scores for all of them from one pipeline, and filtering and paging happen in memory. `count` is answered the same way without any id list. Bounded by `query.maxSortCandidates` (default 10k).
  - Conditions inside `or` always become id constraints, guarded by `query.maxIndexIds` (default 10k).
- **Sort.** A KV field must be the first sort key; the remaining keys break ties.
  - **With other filters (database-first):** candidates come from the database, are ordered by KV score, and only the page is loaded.
  - **With no other filter and unrestricted read access (leaderboard path):** the page is read straight from the Redis index, with one small database query to confirm the ids and one count. It falls back to the general path when equal scores straddle a page boundary or the page reaches documents without a stored value.
  - `totalDocs` and the page fields are exact in every path.
- `getKV(payload).reindex({ collection, field })` rebuilds an index.

### Write-behind sync (durability)

`sync: true` (or `{ field, hydrateOnMiss }`) adds a hidden snapshot column, `{name}Snapshot`, to the database collection:
- Every KV write marks the document dirty.
- `getKV(payload).sync()`, the `payload-kv-sync` job task, or `POST /api/_kv/sync` (with `Authorization: Bearer $CRON_SECRET`, or as an admin) copies values into those columns without touching `updatedAt`.
  - Dirty ids are taken atomically (`SPOP`).
  - Each document gets one update covering all its synced fields; updates run `sync.concurrency` at a time (default 10).
  - Failed updates go back to the dirty set for the next run.
- If a key is missing from Redis (flush or eviction), the snapshot is served and the key is re-seeded (`SET NX`).
- `sync: { schedule: '*/5 * * * *' }` in plugin options schedules the task with Payload jobs.

## Collections stored in KV

Mark a collection with `custom: { kv: true | options }`, or list it in `kvPlugin({ collections: { slug: options } })`. It's a normal Payload collection: admin UI, hooks, access control (including Where results), validation, `unique`, REST/GraphQL/Local API, `depth`, `select`, `findDistinct`, bulk update/delete.

| Option | Default | |
|---|---|---|
| `ttl` | — | A duration (`900`, `'15m'`, `'7d'`; adds an editable `expiresAt` field), or `{ field: 'someDate' }` to expire at a date of your own |
| `refreshTTLOnUpdate` | `false` | Restart a duration TTL on every update (sessions, presence) |
| `indexes` | fields with `index`/`unique` | Equality index (text/select/checkbox/relationship) or range index (number/date) |
| `maxScan` | 10000 | Refuse queries that would scan more unindexed docs |

**How it works.** The plugin wraps your database adapter. KV collections are left out of the SQL/Mongo schema and their operations go to a KV store:
- one JSON value per document;
- sorted-set and set indexes;
- an expiry index;
- documents written atomically with their index updates.
- Queries are planned against the indexes:
  - Equality conditions are intersected in Redis (`SINTER`); `in` lists are unioned (`SUNION`).
  - Ranges use `ZRANGEBYSCORE`; `or` branches made only of indexed conditions are unioned.
  - All lookups of a query go out in one pipeline.
- **Index-only plans.** When the indexes answer the whole filter (including access rules like `user = me`) and the sort key is indexed (`createdAt`, `id`, or a range-indexed field), ids are ordered by their index scores and **only the requested page is loaded**. `count` loads no documents at all.
- Small candidate sets are loaded in one `MGET`. Anything else falls back to loading candidates and evaluating Payload's full `where` semantics in memory, guarded by `maxScan`.
- With no filter, the default sort (`-createdAt`) pages straight from Redis; totals exclude expired documents that haven't been cleaned up yet.
- Within one request, an update or delete reuses the document Payload just read instead of reading it again. Unchanged `unique` values aren't re-checked, and only changed index entries are written.
- `kvJoin` keeps its own sorted index per referenced document, so a join reads exactly `limit` ids in one command. When the KV collection's read access is a Where that the indexes can answer, the join intersects with it through one `ZMSCORE`, without loading any documents.
- After adding an index or a `kvJoin` to existing data, rebuild with `getKV(payload).reindexCollection('reservations')`.
- Expired documents disappear immediately. Their index entries are cleaned up lazily, or by `prune()` / the `payload-kv-prune` task / `POST /api/_kv/prune`.

**Relationships**
- KV → database: normal `relationship` fields.
- Database → KV: `kvRef` (stored id, no foreign key) and `kvJoin` (reverse lookup).
- Plain `relationship`/`upload`/`join` fields from database collections to KV collections are rejected, because the database would need a foreign key to a table that doesn't exist.
- `users → reservations (KV) → post (Postgres) → views (KV)` resolves in one `depth: 2` query.

`custom.kv` is typed: Payload's `CollectionCustom` is augmented, so your editor checks the options and autocompletes them. `getKV()` calls autocomplete collection slugs from your generated types.

**Not supported on KV collections:** versions/drafts, auth, uploads, localized fields, `join` fields, querying through relationships (`post.title`). Payload 4 turns versions on by default; the plugin turns them off for KV collections. Hooks on KV collections run as usual. Payload still opens (empty) database transactions around KV-collection writes; pass `disableTransaction: true` in hot Local API paths.

## Performance

Measured with `npm run test:bench` (in-memory driver; command counts are what Upstash bills):

| Operation | Round trips | KV commands | Notes |
|---|---|---|---|
| `find` 100 posts, every KV field (Local, REST or GraphQL) | 1 | 202 (was 800) | 1 `MGET` for all scalar fields, 1 `ZMSCORE` for indexed set counts, 1 `LRANGE` per list and 1 `ZRANGE` per `kvJoin` |
| `find` 100 posts, `select: { views }` | 1 | 1 | |
| `where: { views: { greater_than: 90 } }` | 1 | 2 | |
| `sort: '-views'`, page of 10 | 2 | 3 | leaderboard path, no candidate scan |
| Users list with `kvJoin` under a Where access rule | 2 | 5 (was 8 trips) | no documents loaded |
| KV collection `count`, 2,000 docs | 1 | 2 (was 2,000 docs loaded) | |
| KV collection `status = held`, page of 10 | 3–4 | 8 | loads 10 documents (was ~1,500) |
| KV collection update by id | 2 + 1 write | 3 (was 15) | reuses Payload's read, writes only changed index entries |
| `incr`, `toggle`, list `remove` | 1 | 1 | atomic script (was 2–3 round trips) |
| Sync 100 dirty documents | 2 | 1 `MGET` + list reads | one database update per document, run in parallel |
| Document update that doesn't change KV values | 0 | 0 (was 6) | unchanged values aren't rewritten |
| `incr` with access enforced, Where rules on read and update | 1 | 1 | plus one database count (was a `find` and a `count`) |
| GraphQL mutation with 10 `kv` aliases on one document | 10 | 10 | one database count in total (was 10 `find`s) |
| KV collection create (generated id, no `unique` fields) | 1 | 1 write batch | (was 2: no "id taken?" check) |

How reads stay cheap:
- **One request per batch.** KV reads issued while Payload resolves an operation are collected until the current event-loop turn ends, then sent in one pipeline.
- **Shared and merged.** Identical reads (also across concurrent requests) are sent once. `GET`s merge into `MGET`, `ZSCORE`s on one key into `ZMSCORE`, and `SISMEMBER`s into `SMISMEMBER`. Batches over 1,000 commands are split into parallel requests.
- **Skipped when unneeded.** Payload loads `req.user` on every authenticated request; KV fields of auth collections are skipped during that lookup (`skipKVOnAuth`). Fields the current user isn't allowed to read aren't read.
- **Select only what you show.** With REST (`?select[title]=true`) and the Local API (`select`), KV fields that aren't selected cost nothing. **GraphQL** only narrows reads to the fields in your query when you pass Payload's `select: true` argument (`Posts(select: true) { docs { title views } }`). Without it, every KV field of every document is read.
- **Expiry checks for free.** A `kvJoin` to a collection with a TTL checks, in the same round trip, whether any expired document is still waiting to be pruned. Only then does it filter the page by expiry, which costs one more round trip.
- **New KV documents** with ids the plugin generated skip the "is this id taken?" lookup.
- **Read-your-writes on Upstash.** Upstash's `upstash-sync-token` is passed along, so global databases with read replicas never serve state older than this process's last write (same as the official SDK; `readYourWrites: false` turns it off).
- **Scripts.** Write scripts are sent as `EVALSHA` once Redis knows them, falling back to `EVAL` if its script cache was flushed.
- **Cloudflare KV.** Each batch reads every key it touches once, in parallel, and writes back only the keys that changed, so billed KV operations are one read and at most one write per distinct key.

## Examples

- [Last login and device limits](examples/device-limits): track when each user last signed in, and allow at most 3 connected devices per account within a rolling 1-hour window, as streaming services do.
- [Rate limiting](examples/rate-limiting): sliding-window limits on sign-in (per IP), writes and custom endpoints (per user), with `RateLimit-*` headers, temporary blocks that admins can see and lift, and a per-user throttle count. One atomic Redis round trip per check, on the same driver as the plugin.

Each example has its own README and end-to-end tests: `npx vitest run --project int examples`.

## Payload's built-in KV

`kvPlugin({ builtinKV: true })` backs `payload.kv` with the same driver instead of the `payload-kv` database collection. Or use `config.kv = payloadKVAdapter(driver)`.

## Options

```ts
kvPlugin({
  driver,                 // default: Upstash / Vercel KV from env vars; in-memory in development/test
  prefix: 'pkv',          // key namespace: {prefix}:v1:…
  collections: {},        // KV collections
  allowNonAtomic: false,  // needed for Cloudflare KV counters/lists/sets/indexes
  endpoints: true,        // REST endpoints for the atomic API
  graphQL: true,          // `kv` mutation
  builtinKV: false,       // back payload.kv with the driver
  verifyDocuments: true,  // or { cacheTTL: '30s' } / false
  skipKVOnAuth: true,     // don't read KV fields while Payload loads req.user
  query: { maxIndexIds: 10_000, maxSortCandidates: 10_000, inListThreshold: 1000 },
  sync: { batchSize: 500, concurrency: 10, schedule: undefined, secret: process.env.CRON_SECRET },
  disabled: false,        // keep the schema (snapshot/ref columns) but do nothing else
})
```

## Payload 3 vs 4

Version-dependent behavior is feature-detected, with no version parsing:
- `forceSelect` (v3) vs the `select` function (v4)
- `createLocalReq` vs `createPayloadRequest`
- the Local API `overrideAccess` default
- the v4 `validate` operation
- default-on versions in v4

The whole suite runs on both versions (`scripts/test-payload3.sh`).

## Development

Local servers run behind [portless](https://portless.sh), so there are no fixed ports to collide with other projects:

```bash
bun install
npm run dev                      # http://payload-kv.localhost/admin (SQLite + in-memory KV)
npm run dev:direct -- --port 3000   # without portless
npm run redis:up                 # Redis + Upstash REST proxy → http://srh.payload-kv.localhost
KV_DRIVER=local npm run dev      # dev app on that Redis
npm test                         # unit + integration
TEST_DB=postgres|mongodb TEST_KV=upstash|cloudflare npm run test:int
npm run test:e2e                 # free port, published as http://payload-kv-e2e.localhost
scripts/test-payload3.sh all     # the same against Payload 3
```

- The first `portless` run starts its proxy. The default mode serves HTTPS on 443 and asks for `sudo` once to trust its local CA; `portless proxy start --unprivileged` needs no `sudo` and serves plain HTTP.
- `PORTLESS=0` turns portless off everywhere. Tests then use `http://127.0.0.1:8079` for Redis, and e2e uses `E2E_PORT` or a free port.
- In CI, portless is skipped automatically.
- Set `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN` to run the same suites against a real Upstash database.

See [TESTING.md](./TESTING.md) for the test matrix.

## License

MIT
