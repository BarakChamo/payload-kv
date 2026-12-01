# Changelog

## Unreleased: performance

### Reads
- **Read batching**
  - Identical reads in a batch are sent once; this also applies across concurrent requests.
  - `GET`s merge into `MGET`; `ZSCORE`/`ZMSCORE` on one key merge into one `ZMSCORE`; `SISMEMBER` becomes `SMISMEMBER`.
  - Batches over 1,000 commands are split into parallel requests.
  - The batch flushes on `setImmediate` where available.
- **Set counts:** indexed `kvSet` counts are read from the index, one command per page.
- **Skipped reads:** KV fields aren't read while Payload resolves `req.user` (new `skipKVOnAuth`, default `true`), or when field read access denies them.
- **Per-field cache:** `cacheTTL` keeps values in process memory.
- **`kvJoin`**
  - Keeps a sorted index per referenced document and reads exactly `limit` ids in one command.
  - Read access answered by indexes is intersected with one `ZMSCORE`; other access rules use batched, windowed loading.
  - The access result is cached per request.

### KV collections
- **Index-only plans:** filters answered by indexes, sorted by `createdAt`, `id` or a range index, load only the page's documents.
- **Planning:** equality conditions use `SINTER`, `in` lists `SUNION`, and indexed `or` branches are unioned. All lookups of a query are one pipeline.
- **Counts:** exact counts and totals without loading documents; expired documents that aren't cleaned up yet are excluded.
- **Loads:** every chunk of a load is one pipeline.
- **Updates and deletes**
  - They reuse the document read earlier in the same request.
  - Unchanged `unique` values aren't re-checked, and only changed index entries are written.
  - `deleteMany` is one atomic batch.
- `getKV(payload).reindexCollection(slug)` rebuilds a collection's indexes.

### Queries on KV fields
- Filters size and fetch ids in one round trip.
- Large id lists (more than `query.inListThreshold`, default 1000) switch to a database-first plan instead of sending huge `IN` lists; `count` is answered without an id list.
- Leaderboard fast path for sorting by a KV field with no other filter.
- Scores are fetched in one pipeline.

### Writes
- `incr` (with `min`/`max` clamping and an absolute index score), set `add`/`remove`/`toggle` (with the count index) and list item removal are each one atomic server-side script (Lua on Redis, run as `EVALSHA`).
- Writes held for a transaction are sent as one atomic batch at commit; bulk document writes are one batch.
- The existence check for `overrideAccess` calls is an id count, cached for 30 seconds (`verifyDocuments: { cacheTTL }`).
- Sync takes dirty ids atomically (`SPOP`), writes one update per document for all its synced fields, runs `sync.concurrency` updates in parallel (default 10), and retries failures on the next run.

### Drivers
- **Upstash:** passes `upstash-sync-token` for read-your-writes on global databases (`readYourWrites`, default `true`); scripts via `EVALSHA` with an `EVAL` fallback.
- **Cloudflare / memory:** each batch prefetches its keys in parallel, works on that copy and writes back only changed keys.
- New commands: `SINTER`, `SUNION`, `SPOP`, plus named atomic scripts.

### Fixes from code review
- **KV collections**
  - `count` and finds with an `id in`/`equals` filter no longer include ids that don't exist.
  - Creating a document with an existing id fails instead of overwriting it (which also left stale index entries).
  - `unique` is enforced on number and date fields.
  - `in: []` matches nothing; it used to send an invalid `SUNION` to Redis.
  - Sorted listings of a whole collection respect `maxScan`.
  - `reindexCollection` can never delete documents whose id contains `:e:`, `:m:`, and so on.
- **Synced fields:** hydrate-on-miss no longer brings back a value that was cleared or emptied on purpose; it skips documents with pending, unsynced changes. A `kvValue` with both `ttl` and `sync` is rejected.
- **`kvJoin`** leaves out documents that expired but are not pruned yet.
- **REST:** a literal `%` in a route parameter is handled, instead of returning a 500.
- **ULIDs** stay strictly increasing when the random part overflows within a millisecond, or when the clock goes backwards.

### Verified on hosted services
- Live suites for Upstash and Cloudflare (`npm run test:live`).
- Fixes found by the live runs:
  - Index keys are printable (Cloudflare rejected control characters), and long values are hashed to stay under Cloudflare's 512-byte key limit.
  - The Cloudflare driver adds read-your-writes (`readYourWrites`), because Cloudflare's edge cache kept overwrites invisible for about 52s.

### Tests
- New efficiency suite asserting round trips, command shapes, documents loaded and database calls.
- New Miniflare conformance suite for the Cloudflare driver.
- `npm run test:bench` measures common operations.

## 0.1.0

First release.

- KV fields on database documents:
  - Fields: `kvCounter`, `kvValue` (with TTL), `kvList`, `kvSet`, `kvSetHas`, `kvRef`, `kvJoin`.
  - Reads are batched into one pipeline per operation.
  - Writes from document saves are applied after the database transaction commits.
- Atomic API through `getKV(payload)`, REST endpoints and a GraphQL `kv` mutation, all with access control.
- `where` / `sort` on indexed KV fields, mixed with database conditions and access control.
- Collections stored entirely in KV (`custom: { kv }`):
  - Indexes, TTL, unique fields, full `where` semantics, `findDistinct`, bulk operations.
  - Works with the admin UI, REST, GraphQL and relationships.
- Write-behind sync to hidden snapshot columns, with hydrate-on-miss, a jobs task and a cron endpoint.
- Drivers: Upstash (REST), Vercel KV, Cloudflare Workers KV (binding or REST API), memory.
- `payloadKVAdapter` / `builtinKV` to back Payload's built-in `payload.kv`.
- Payload 3 (≥ 3.94) and Payload 4 beta from one package.
