# Testing

No accounts or long-lived services are needed:

- Databases are throwaway: SQLite temp files, `embedded-postgres`, and `mongodb-memory-server` (a replica set, so transactions run).
- KV backends:
  - memory: in-process.
  - memory-file: in-process, saved to a temporary file; teardown reloads the file and checks it holds the same keys and saves identically.
  - upstash: a real Redis behind Upstash's REST protocol (`serverless-redis-http`, via `npm run redis:up`), or, with `KV_LIVE=1`, the hosted database in `UPSTASH_REDIS_REST_URL`/`_TOKEN`.
  - cloudflare: the Cloudflare driver on an in-process Workers KV namespace for the integration matrix, and on the real Workers runtime (Miniflare) in `test/unit/miniflare.test.ts`.

| Suite                                       | What it covers                                                                                                                                                                                                                               |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/unit`                                 | The Redis command engine and scripts, the read batcher, the Upstash and Cloudflare drivers (including the real Workers runtime through Miniflare), the persistent memory driver, the `where` evaluator, the key schema and config validation |
| `test/int/fields`, `field-options`          | Defaults, `kvValue` writes through documents, `select`, field access, hooks, validation, delete cleanup and rollback                                                                                                                         |
| `test/int/atomic*`, `leases`                | The atomic API over the Local API, REST and GraphQL: concurrency, access rules, `getMany`/`hasMany`, `pipeline`, `setIf`/`clearIf`/`touch`                                                                                                   |
| `test/int/query`, `reindex-races`           | `where`, `sort` and `count` on indexed KV fields, mixed with database conditions, and rebuilding an index while values change                                                                                                                |
| `test/int/collections*`, `ttl-refresh`      | KV collections: CRUD, `unique`, queries, bulk operations, expiry and pruning, access control, relationships both ways                                                                                                                        |
| `test/int/efficiency*`                      | How data is read and written: round trips, command counts and database calls for each kind of operation                                                                                                                                      |
| `test/int/hardening*`                       | Concurrent writes to KV collections, counter precision, `endpoints: false`, `req.user` isolation, partial `req`s, maintenance endpoint auth                                                                                                  |
| `test/int/join-access`                      | `kvJoin` when the KV collection's access can't be answered by indexes                                                                                                                                                                        |
| `test/int/sync*`                            | Write-behind snapshots, hydrate-on-miss, count-only sets (including recovery after a full or partial KV loss), the job task, the cron endpoint, `payload.kv` on the driver                                                                   |
| `test/int/auth-skip`, `unconfigured-driver` | Skipping KV reads on auth lookups, and running with no driver configured                                                                                                                                                                     |
| `examples/*`                                | The example apps, end to end (part of the integration suite)                                                                                                                                                                                 |
| `test/e2e` (Playwright)                     | The admin panel: sorting by KV counters, atomic REST from the browser session, editing documents with KV fields, KV collections, `kvRef` population                                                                                          |
| `test/live`                                 | The drivers and a small Payload app on hosted Upstash and Cloudflare ([below](#hosted-services-live-suites))                                                                                                                                 |
| `test/bench` (`npm run test:bench`)         | Round trips, commands and database calls for common operations (numbers in [docs/performance.md](docs/performance.md))                                                                                                                       |

[lat.md/tests.md](lat.md/tests.md) describes each group of tests in detail.

## What CI runs

On every push to `main` and every pull request ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)):

- **Static checks:** format, lint, Markdown, knip, typecheck and `lat check`.
- **Unit tests** on Node 22 and 26.
- **Integration tests:**
  - Payload 4: SQLite, Postgres and MongoDB on the memory driver, plus SQLite on the memory driver saving to a file, SQLite on Upstash (a local Redis) and SQLite on the Cloudflare driver.
  - Payload 3: SQLite, Postgres and MongoDB on the memory driver, plus Postgres on Upstash.
- **E2E** on Payload 3 and 4, with memory KV, after a production build of the dev app against `dist/`.
- **Live** suites against hosted Upstash and Cloudflare, when the repository's secrets are available (pushes, and pull requests from this repository).
- **Build** and `npm pack --dry-run`.

The full matrix below runs locally, not in CI.

## Full local run (2026-12-23, release 0.6.1)

Run on one machine, with the number of tests passed in each combination. Payload 4 = 4.0.0-beta.12; Payload 3 = 3.94.2 (the copy made by `scripts/test-payload3.sh`). A dash means the combination wasn't run.

|                                           | Payload 4         | Payload 3         |
| ----------------------------------------- | ----------------- | ----------------- |
| format + lint + knip + typecheck + build  | ✅                | ✅ (typecheck)    |
| unit                                      | ✅ 144            | ✅ 144            |
| int · SQLite · memory                     | ✅ 182, 1 skipped | ✅ 182, 1 skipped |
| int · Postgres · memory                   | ✅ 182, 1 skipped | ✅ 182, 1 skipped |
| int · MongoDB · memory                    | ✅ 182, 1 skipped | ✅ 182, 1 skipped |
| int · SQLite · memory saved to a file     | ✅ 182, 1 skipped | —                 |
| int · SQLite · Redis (Upstash protocol)   | ✅ 181, 2 skipped | —                 |
| int · Postgres · Redis (Upstash protocol) | ✅ 181, 2 skipped | ✅ 181, 2 skipped |
| int · MongoDB · Redis (Upstash protocol)  | ✅ 181, 2 skipped | —                 |
| int · SQLite · Cloudflare driver          | ✅ 181, 2 skipped | —                 |
| int · Postgres · Cloudflare driver        | ✅ 181, 2 skipped | —                 |
| int · MongoDB · Cloudflare driver         | ✅ 181, 2 skipped | —                 |
| e2e · memory KV                           | ✅ 5              | ✅ 5              |

The Lua scripts ran on real Redis 7 (behind `serverless-redis-http`). Hosted Upstash and Cloudflare weren't part of this run; see [Hosted services](#hosted-services-live-suites). Vercel KV uses the same Upstash REST protocol and driver.

## Hosted services (live suites)

`npm run test:live` runs the driver checks against real services, and `TEST_KV=upstash|cloudflare npm run test:live` adds a small end-to-end Payload app. Credentials come from `.env`:

- `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_KV_NAMESPACE_ID`

Tests use random key prefixes and delete their keys afterwards. Cloudflare's free plan allows about 1,000 KV writes per day; when that quota is used up, Cloudflare answers `429 … free usage limit`, and the live tests report a skip with that reason instead of failing. Hosted services are used only when asked for: the live project sets `KV_LIVE=1`, and `KV_LIVE=1 TEST_KV=upstash npm run test:int` runs the whole integration matrix against hosted Upstash. Without `KV_LIVE=1`, tests always use the local backends even when `.env` has credentials. The same works for Cloudflare, but the matrix would use up the free plan's daily KV writes.

Results on 2026-12-05: the live suites pass on both services, with nothing skipped. Upstash: 7/7. Cloudflare: 7/7, including the bulk read, write and delete endpoints (past the 100-key read limit), a batch taking exactly one bulk read and one bulk write, and the end-to-end Payload app.

Earlier results (2026-12-01, when the integration suite had 72 tests), kept for the issues they found:

- **Upstash** (database `payload-kv-tests`, us-east-1): driver checks pass, covering commands, Lua scripts via `EVAL` then `EVALSHA`, `cjson`, scripts inside MULTI, `SINTER`/`SUNION`, and the sync token. End-to-end passes 2/2, and the **full integration suite passes 72/72** against it (`KV_LIVE=1 TEST_KV=upstash npm run test:int`, about 7 minutes).
- **Cloudflare** (namespace `payload-kv-tests`, REST API): driver checks pass. End-to-end passes 2/2.
- **Found by the live runs, now fixed and covered by tests:**
  - Cloudflare's edge rejected index keys containing control characters. Keys are now printable, and long values are hashed to respect the 512-byte key limit.
  - Cloudflare caches reads, so an overwrite was invisible for about 52s. The driver now has read-your-writes.

## Notes

- The local `serverless-redis-http` proxy runs every request on one shared Redis connection, so the test helper serializes requests to it. Hosted Upstash isolates requests and isn't serialized.
- The Cloudflare integration matrix uses an in-process namespace with the Workers KV API (`test/helpers/workers-kv.ts`). Miniflare's Node proxy opens a new local connection for every KV call, and the matrix makes enough calls to exhaust local ports. The real runtime is covered by `test/unit/miniflare.test.ts`; `CF_MINIFLARE=1` runs the whole matrix on Miniflare if you want it.
- The memory and Cloudflare TTL tests fake the clock (`vi.useFakeTimers({ toFake: ['Date'] })`). With Redis, expiry is simulated by deleting the key.
- Local servers run behind portless: the dev app at `payload-kv.localhost`, e2e at `payload-kv-e2e.localhost`, Redis at `srh.payload-kv.localhost`. In CI or with `PORTLESS=0`, plain ports are used.
