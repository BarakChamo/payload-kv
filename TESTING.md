# Testing

No accounts or long-lived services are needed:
- Databases are throwaway: SQLite temp files, `embedded-postgres`, and `mongodb-memory-server` (a replica set, so transactions run).
- KV backends:
  - memory: in-process.
  - upstash: a real Redis behind Upstash's REST protocol (`serverless-redis-http`, via `npm run redis:up`), or a real Upstash database through `UPSTASH_REDIS_REST_URL`/`_TOKEN`.
  - cloudflare: the Cloudflare driver on an in-process Workers KV namespace for the integration matrix, and on the real Workers runtime (Miniflare) in `test/unit/miniflare.test.ts`.

| Suite | What it covers |
|---|---|
| `test/unit` (66) | Redis command engine (memory and emulated Cloudflare) incl. `SINTER`/`SUNION`/`SPOP` and the atomic scripts; Upstash protocol (`EVALSHA` with `EVAL` fallback for pipelines and MULTI, `upstash-sync-token`); read batcher coalescing (`MGET`/`ZMSCORE`/`SMISMEMBER`, dedupe, chunking); agreement of both KV-condition strategies for every operator; `where`/sort/pagination evaluator; key schema; config validation; Cloudflare driver on the real Workers runtime (Miniflare) incl. one read and one write per key per batch |
| `test/int/fields` | Defaults, kvValue writes through documents, guards against counter overwrites, batching, `select`, field access, `depth`, REST and GraphQL reads, delete cleanup, rollback discarding KV writes |
| `test/int/atomic` | incr under concurrency, set/clear, lists (trim, paging, remove), sets and `likedByMe`, access rules, REST endpoints, GraphQL mutation |
| `test/int/query` | Every supported operator on indexed KV fields, REST coercion, `and`/`or` mixed with SQL, access control, `count`, KV sort with pagination and tie-breaks, reindex |
| `test/int/collections` | KV collections: CRUD, validation and `unique`, indexed and scanned filters, `findDistinct`, bulk operations, TTL, prune, Where access over REST, GraphQL, relationships both ways |
| `test/int/efficiency` | **How** data is read: one round trip and one `MGET` per page, set counts from the index, fields denied by access and auth lookups not read, `cacheTTL`, one command per atomic write, existence cache, clamped counters, one batch per transaction; database-first equals the id-list path for 11 query shapes and never sends large `IN` lists; leaderboard equals the general path on every page incl. ties; index-only pages load only the page, `SINTER`, `or` unions, counts load nothing, exact totals with unpruned expired docs, updates reuse Payload's read and write only changed index entries, `kvJoin` access intersection without loads, `reindexCollection`; sync merges fields per document and retries failures |
| `test/int/join-access` | `kvJoin` when the KV collection's access can't be answered by indexes (batched windowed loading) |
| `test/int/sync` | Write-behind snapshots (`updatedAt` untouched), hydrate-on-miss, jobs task, cron endpoint auth, `payload.kv` on the driver |
| `test/e2e` (Playwright) | Admin list showing and sorting by KV counters, atomic REST from the browser session, editing a document with KV fields, KV collection create/list/edit/delete in the admin, kvRef population |
| `test/bench` (`npm run test:bench`) | Round trips, commands and database calls for common operations (numbers in the README) |

## Results (2026-12-01, after the performance work)

Payload 4 = 4.0.0-beta.12; Payload 3 = 3.94.2 (via `scripts/test-payload3.sh`).

| | Payload 4 | Payload 3 |
|---|---|---|
| typecheck + lint + build | ✅ | ✅ (typecheck) |
| unit | ✅ 66/66 | ✅ 66/66 |
| int · SQLite · memory | ✅ 71/71 | ✅ 71/71 |
| int · Postgres · memory | ✅ 71/71 | ✅ 71/71 |
| int · MongoDB · memory | ✅ 71/71 | ✅ 71/71 |
| int · SQLite · Redis (Upstash protocol) | ✅ 71/71 | — |
| int · Postgres · Redis (Upstash protocol) | ✅ 71/71 | ✅ 71/71 |
| int · MongoDB · Redis (Upstash protocol) | ✅ 71/71 | — |
| int · SQLite · Cloudflare driver | ✅ 71/71 | ✅ 71/71 |
| int · MongoDB · Cloudflare driver | ✅ 71/71 | — |
| e2e · memory KV | ✅ 5/5 | ✅ 5/5 |
| e2e · Redis KV | ✅ 5/5 | — |

The Lua scripts ran on real Redis 7 (behind `serverless-redis-http`). Not yet run against a hosted Upstash, Vercel KV or Cloudflare account: run `TEST_KV=upstash` with real credentials before release.

## Notes

- The local `serverless-redis-http` proxy runs every request on one shared Redis connection, so the test helper serializes requests to it. Hosted Upstash isolates requests and isn't serialized.
- The Cloudflare integration matrix uses an in-process namespace with the Workers KV API (`test/helpers/workersKV.ts`). Miniflare's Node proxy opens a new local connection for every KV call, and the matrix makes enough calls to exhaust local ports. The real runtime is covered by `test/unit/miniflare.test.ts`; `CF_MINIFLARE=1` runs the whole matrix on Miniflare if you want it.
- The memory and Cloudflare TTL tests fake the clock (`vi.useFakeTimers({ toFake: ['Date'] })`). With Redis, expiry is simulated by deleting the key.
- Local servers run behind portless: the dev app at `payload-kv.localhost`, e2e at `payload-kv-e2e.localhost`, Redis at `srh.payload-kv.localhost`. In CI or with `PORTLESS=0`, plain ports are used.
