# Testing

No accounts or long-lived services are needed:
- Databases are throwaway: SQLite temp files, `embedded-postgres`, and `mongodb-memory-server` (a replica set, so transactions run).
- KV backends:
  - memory: in-process.
  - upstash: a real Redis behind Upstash's REST protocol (`serverless-redis-http`, via `npm run redis:up`), or, with `KV_LIVE=1`, the hosted database in `UPSTASH_REDIS_REST_URL`/`_TOKEN`.
  - cloudflare: the Cloudflare driver on an in-process Workers KV namespace for the integration matrix, and on the real Workers runtime (Miniflare) in `test/unit/miniflare.test.ts`.

| Suite | What it covers |
|---|---|
| `test/unit` (110) | Redis command engine (memory and emulated Cloudflare) incl. `SINTER`/`SUNION`/`SPOP` and the atomic scripts; Upstash protocol (`EVALSHA` with `EVAL` fallback for pipelines and MULTI, `upstash-sync-token`, timeouts and retries only for repeatable batches, guarded writes); read batcher coalescing (`MGET`/`ZMSCORE`/`SMISMEMBER`, dedupe, chunking); agreement of both KV-condition strategies for every operator; `where`/sort/pagination evaluator; key schema; config validation; Cloudflare driver on the real Workers runtime (Miniflare) incl. one read and one write per key per batch, no writes for unchanged keys, and TTLs under Cloudflare's minimum; Cloudflare retries (429, 5xx and network errors for the binding and REST, `Retry-After`, backoff, no retries for the daily quota or client errors, counters and their indexes staying together under per-key rate limits); Cloudflare bulk requests (one bulk read and one bulk write or delete per batch over REST, chunking at 100 / 10,000 keys and by size, retrying only the keys a bulk write reports as failed, multi-key `get` on the binding with a fallback for older runtimes, read-your-writes, bulk key listing) |
| `test/int/fields` | Defaults, kvValue writes through documents, guards against counter overwrites, batching, `select`, field access, `depth`, REST and GraphQL reads, delete cleanup, rollback discarding KV writes |
| `test/int/atomic` | incr under concurrency, set/clear, lists (trim, paging, remove), sets and `likedByMe`, access rules, REST endpoints, GraphQL mutation |
| `test/int/query` | Every supported operator on indexed KV fields, REST coercion, `and`/`or` mixed with SQL, access control, `count`, KV sort with pagination and tie-breaks, reindex |
| `test/int/collections` | KV collections: CRUD, validation and `unique`, indexed and scanned filters, `findDistinct`, bulk operations, TTL, prune, Where access over REST, GraphQL, relationships both ways |
| `test/int/efficiency` | **How** data is read: one round trip and one `MGET` per page, set counts from the index, fields denied by access and auth lookups not read, `cacheTTL`, one command per atomic write, existence cache, clamped counters, one batch per transaction; database-first equals the id-list path for 11 query shapes and never sends large `IN` lists; leaderboard equals the general path on every page incl. ties; index-only pages load only the page, `SINTER`, `or` unions, counts load nothing, exact totals with unpruned expired docs, updates reuse Payload's read and write only changed index entries, `kvJoin` access intersection without loads, `reindexCollection`; sync merges fields per document and retries failures |
| `test/int/hardening` | Concurrent updates, creates and deletes on KV collections keep indexes consistent and `unique` atomic; counter precision past 1e14 and for floats; integer counters refuse fractions; `endpoints: false`, `hidden`, the sync job's queue, `req.user` isolation and partial `req`s, `access.read` with the document, maintenance endpoint auth; bounded, grouped prune |
| `test/int/join-access` | `kvJoin` when the KV collection's access can't be answered by indexes (batched windowed loading) |
| `test/int/sync` | Write-behind snapshots (`updatedAt` untouched), hydrate-on-miss, jobs task, cron endpoint auth, `payload.kv` on the driver |
| `test/e2e` (Playwright) | Admin list showing and sorting by KV counters, atomic REST from the browser session, editing a document with KV fields, KV collection create/list/edit/delete in the admin, kvRef population |
| `test/bench` (`npm run test:bench`) | Round trips, commands and database calls for common operations (numbers in [docs/performance.md](docs/performance.md)) |

## Results (2026-12-05, release 0.1.7)

Payload 4 = 4.0.0-beta.12; Payload 3 = 3.94.2 (via `scripts/test-payload3.sh`).

| | Payload 4 | Payload 3 |
|---|---|---|
| typecheck + lint + build | ✅ | ✅ (typecheck) |
| unit | ✅ 110/110 | ✅ 95/95 (0.1.6) |
| int · SQLite · memory | ✅ 121/121 | ✅ 121/121 |
| int · Postgres · memory | ✅ 121/121 | ✅ 121/121 |
| int · MongoDB · memory | ✅ 121/121 | ✅ 121/121 |
| int · SQLite · Redis (Upstash protocol) | ✅ 121/121 | — |
| int · Postgres · Redis (Upstash protocol) | ✅ 121/121 | — |
| int · MongoDB · Redis (Upstash protocol) | ✅ 121/121 | — |
| int · SQLite · Cloudflare driver | ✅ 121/121 | — |
| int · Postgres · Cloudflare driver | ✅ 121/121 | — |
| int · MongoDB · Cloudflare driver | ✅ 121/121 | — |
| e2e · memory KV | ✅ 5/5 | ✅ 5/5 |

The Lua scripts ran on real Redis 7 (behind `serverless-redis-http`). Hosted Upstash and Cloudflare were verified too; see Hosted services below. Vercel KV uses the same Upstash REST protocol and driver.

## Hosted services (live suites)

`npm run test:live` runs the driver checks against real services, and `TEST_KV=upstash|cloudflare npm run test:live` adds a small end-to-end Payload app. Credentials come from `.env`:
- `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_KV_NAMESPACE_ID`

Tests use random key prefixes and delete their keys afterwards. Cloudflare's free plan allows about 1,000 KV writes per day; when that quota is used up, Cloudflare answers `429 … free usage limit`, and the live tests report a skip with that reason instead of failing. Hosted services are used only when asked for: the live project sets `KV_LIVE=1`, and `KV_LIVE=1 TEST_KV=upstash npm run test:int` runs the whole integration matrix against hosted Upstash. Without `KV_LIVE=1`, tests always use the local backends even when `.env` has credentials. The same works for Cloudflare, but the matrix would use up the free plan's daily KV writes.

Results on 2026-12-05: the live suites pass on both services, with nothing skipped. Upstash: 7/7. Cloudflare: 7/7, including the bulk read, write and delete endpoints (past the 100-key read limit), a batch taking exactly one bulk read and one bulk write, and the end-to-end Payload app.

Results on 2026-12-01:
- **Upstash** (database `payload-kv-tests`, us-east-1): driver checks pass, covering commands, Lua scripts via `EVAL` then `EVALSHA`, `cjson`, scripts inside MULTI, `SINTER`/`SUNION`, and the sync token. End-to-end passes 2/2, and the **full integration suite passes 72/72** against it (`KV_LIVE=1 TEST_KV=upstash npm run test:int`, about 7 minutes).
- **Cloudflare** (namespace `payload-kv-tests`, REST API): driver checks pass. End-to-end passes 2/2.
- **Found by the live runs, now fixed and covered by tests:**
  - Cloudflare's edge rejected index keys containing control characters. Keys are now printable, and long values are hashed to respect the 512-byte key limit.
  - Cloudflare caches reads, so an overwrite was invisible for about 52s. The driver now has read-your-writes.

## Notes

- The local `serverless-redis-http` proxy runs every request on one shared Redis connection, so the test helper serializes requests to it. Hosted Upstash isolates requests and isn't serialized.
- The Cloudflare integration matrix uses an in-process namespace with the Workers KV API (`test/helpers/workersKV.ts`). Miniflare's Node proxy opens a new local connection for every KV call, and the matrix makes enough calls to exhaust local ports. The real runtime is covered by `test/unit/miniflare.test.ts`; `CF_MINIFLARE=1` runs the whole matrix on Miniflare if you want it.
- The memory and Cloudflare TTL tests fake the clock (`vi.useFakeTimers({ toFake: ['Date'] })`). With Redis, expiry is simulated by deleting the key.
- Local servers run behind portless: the dev app at `payload-kv.localhost`, e2e at `payload-kv-e2e.localhost`, Redis at `srh.payload-kv.localhost`. In CI or with `PORTLESS=0`, plain ports are used.
