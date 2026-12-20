# Changelog

## 0.6.1 (2026-12-20)

### Performance

- **Count-synced sets** (`sync: { mode: 'count' }`): a document's first `add`, `remove` or `toggle` no longer costs a database read and a second KV call. The set's base count is written when the document is created (one small KV write after the commit), so every member write is one call. Documents created before this release, or before you turned count mode on, still pay that cost once.
- `kv.pipeline` restores the counts of several count-synced sets after a KV loss in parallel instead of one after another.
- No change to existing operations: the benchmark's round trips, KV commands and database calls are the same as in 0.5.0 for every operation it measured. [Performance](docs/performance.md) now lists `getMany`, `hasMany`, `pipeline` and count-synced writes.

## 0.6.0 (2026-12-20)

### Features

- **`getMany` / `hasMany`** read one KV field, or check set membership, for a list of ids in one KV round trip, returning a `Map` keyed by the ids you passed. With `overrideAccess: true` they make no database query (ids aren't checked to exist); with access enforced they run one query for all ids and leave out the ones the user can't read. Local API only. See [Many documents at once](docs/atomic-api.md#many-documents-at-once).
- **`kv.pipeline([...ops])`** sends several writes (`incr`, `set`, `clear`, `add`, `remove`, `toggle`, `push`), on any documents and collections, as one atomic batch in one round trip. Every op is access-checked and validated before anything is written, and the results come back in order. Ops can't use each other's results. Local API only. See [Several writes in one round trip](docs/atomic-api.md#several-writes-in-one-round-trip).
- **`sync: { mode: 'count' }`** on a `kvSet` with `expose: 'count'` keeps a number in the snapshot column instead of every member id, so a set with tens of thousands of members no longer writes a huge row on each sync. After a KV loss the count is restored on the first read or write; membership is not, so earlier members read as absent and can be added again. Switching an existing field's mode changes the column type and needs a migration on SQL databases. See [Count-only sets](docs/sync.md#count-only-sets).
- **Recipes** for two patterns that need no plugin API: a dedupe or idempotency key with a TTL on the plugin's driver, and long-lived cached documents with live KV values on top. See [Recipes](docs/recipes.md).

### Fixes

- `has`, `members`, `ttl` and `list` now go through the read batcher, like `get`. Calls made in the same tick share one round trip instead of one request each.

## 0.5.0 (2026-12-09)

### Features

- **`jobs: false`** registers neither the `payload-kv-sync` nor the `payload-kv-prune` job task, so Payload doesn't add its jobs collection and global to your database. Run sync and prune from your own cron (`getKV(payload).sync()` / `.prune()` or `/api/_kv/sync` / `/api/_kv/prune`). It can't be combined with `sync.schedule`. See [Configuration](docs/configuration.md).
- **`setIf` / `clearIf`** write or remove a `kvValue` only if its stored value is the one you expect, in one atomic step, returning `{ updated, current }`. Two devices can't both claim a lease, and a device that lost it can't release the new owner's. Also over REST (`/setIf`, `/clearIf`) and GraphQL. See [Leases and conditional writes](docs/atomic-api.md#leases-and-conditional-writes).
- **`touch`** restarts a `kvValue`'s expiry (its own `ttl`, or one you pass) with a single `EXPIRE`, without rewriting the value. Also over REST and GraphQL.
- **`skipKVOnAuth: 'local'`** also skips KV fields when the Local API reads an auth collection with `overrideAccess` and no user, as Better Auth does on every session lookup. Per call, `context: { skipKV: true | false }` skips or forces KV reads. See [Skipping KV reads](docs/configuration.md#skipping-kv-reads).

### Fixes

- Next.js production builds with Turbopack no longer fail with "Export createLocalReq doesn't exist in target module". The plugin reads the exports that exist in only one Payload major with `Reflect.get`. CI now builds the dev app against the published `dist/` on Payload 3 and 4.
- With no driver configured in production, database documents load with empty KV fields instead of failing the whole read. Writing KV values, the atomic API and KV collections still fail, and the missing variables are still logged at startup.

## 0.4.0 (2026-12-08)

### Features

- **`memoryDriver({ file })`** keeps the memory driver's data in a JSON file, so local development keeps KV data across restarts without a Redis server or container, with one file per checkout or worktree. The file is saved shortly after each write and when the process exits, replaced atomically, and never overwritten when it can't be read. See [Drivers](docs/drivers.md#memory).

## 0.3.0 (2026-12-08)

### Changes you might notice

- **Numeric ids in KV collections are returned as numbers.** A KV collection with a `number` id field used to return ids as strings (`'42'`) from `find`, `findByID`, `create`, `update` and `delete`, and in `kvJoin` values. They are now numbers, as from a database. Code that compared them as strings needs updating. Stored data doesn't change.
- **`kvJoin` tie order.** Documents with equal sort values are now ordered by id the same way whatever the reader's access, so users with Where-based access see the same order as admins.

### Fixes

- `reindexCollection` no longer leaves stale index entries when a document is updated during the rebuild. Each batch is written only if its documents are unchanged; changed ones are reloaded and retried.
- `reindex` of an attached field no longer empties the index while it rebuilds, reads values in batches, and indexes a value changed during the rebuild at its latest value (it used to keep the old score).
- Cloudflare: the driver no longer deletes expired keys when it reads or lists them. Cloudflare removes them itself, and a stale read from its edge cache could delete a newer write from another instance.
- The memory and Cloudflare drivers' `INCRBYFLOAT` refuses an empty or space-padded value and an infinite result, as Redis does.

## 0.2.1 (2026-12-08)

### Changes you might notice

- **Ties in KV sorts** now keep Payload's default order (the collection's `defaultSort`, else newest first) on every path. Before, the database-first path could order them differently.
- **`INCRBY` on the memory and Cloudflare drivers** refuses a non-integer increment or stored value, as Redis does, instead of producing a float.
- **REST**: a `limit` or `offset` that isn't a non-negative integer is a 400 (was a 500), and an id the collection could never hold is a 404.

### Fixes

- `find` with `pagination: false` and a `limit` now returns at most `limit` documents, as Payload does, on KV collections and on the database-first query path.
- Numeric custom ids in KV collections sort numerically on the index path.
- The leaderboard path falls back to the general path when a stale index entry ranks before the page, so pages no longer come back short.
- A failing command in a batched read rejects only its own callers; the other reads in the batch still resolve.
- The memory and Cloudflare drivers apply the rest of a batch when one command fails, then throw, matching a Redis pipeline. Sorted-set members named like `__proto__` or `constructor` work.
- `vercelKVDriver()` takes its URL and token from one complete credential pair.

## 0.2.0 (2026-12-08)

### Changes you might notice

- **Set members under enforced access.** `add`, `remove` and `toggle` with a `member` other than the current user now get a 403 whenever access is enforced. Before, the check only ran with an explicit `overrideAccess: false`, so it was skipped for Payload 4 Local API calls that left `overrideAccess` unset. Calls without a user that name a `member` are refused too. Calls with access overridden can still name any member.
- **`unique` in KV collections** must be on a top-level field without `hasMany`. Configs with `unique` inside a named group, tab, array or block, or on a `hasMany` field, now fail when the config is built. Before, those values were never checked.
- **Index keys of long multibyte values.** Index values are now hashed when they're over 200 UTF-8 bytes, not 200 characters, so Cloudflare's 512-byte key limit is never exceeded. ASCII values keep their keys. In KV collections, multibyte text of roughly 67 to 200 characters (accents, CJK, emoji) in an indexed or `kvJoin` field gets new index keys: run `getKV(payload).reindexCollection(slug)` after upgrading. Indexes of KV fields on database documents aren't affected.
- **`find` with `pagination: false` on a KV collection** is now held to `maxScan`, like every other path.
- **Indexed `kvValue` fields with a `defaultValue`** now match filters and sort as that default when no value is stored, as they already read.

### Fixes

- **KV collections:**
  - Creating a document with the id of one that expired but wasn't pruned yet left the old document's index entries in place. Queries could return the new document for the old values, `unique` could fail falsely, and a Where access rule could return another user's document. The old entries are now removed in the same atomic write.
  - With `refreshTTLOnUpdate`, an update retried after a concurrent one could roll the expiry back to the value it first read.
  - Cleanup of missing documents and prune could remove the index entries of a document created again (or updated) under the same id in the meantime. Both are now guarded.
  - A backlog of expired documents made plain list pages fail with a `maxScan` error, and one page load could clean up three chunks. Totals for `maxScan` now count live documents, and a page load cleans up at most one chunk.
- **Write-behind sync:**
  - A sync run that failed after taking ids from the dirty set lost them. They now go back.
  - A read during a sync run could restore a value that had just been cleared, from the snapshot the run was about to replace.
- **Fields:**
  - After a rolled-back save, later reads in the same request still saw the unsaved values, and saving the same values again was skipped as unchanged.
  - With `cacheTTL`, a read that a write overtook could cache the old value for the full TTL.
- **Upstash:**
  - When Redis's script cache had been flushed, an atomic batch could be applied twice: Redis runs the other commands of a `MULTI` even when one fails with `NOSCRIPT`, and the batch was then resent. Atomic batches now always send scripts as `EVAL`.
  - A timed-out `SET NX` was retried, and the retry's reply made restoring a value from its snapshot skip the index update. Batches holding `SET NX` are no longer retried.
- **Cloudflare:** after a write failed part-way, this process kept serving older remembered values for keys that had been written, for up to 65 seconds. Those keys are now read from Cloudflare again.

## 0.1.8 (2026-12-05)

### Changes you might notice

- **Error names.** Errors now carry their own `name`, as Payload asks of `APIError` subclasses: `KVError` (was `APIError`), `KVQueryError` (was `APIError`), `CloudflareKVError` and the memory and Cloudflare drivers' `WrongTypeError` (both were `Error`). `instanceof` checks are unaffected. GraphQL clients can see the new names in error extensions.
- **The in-memory fallback warning goes through Payload's logger** once Payload starts, instead of `console.warn` while the config is built. It appears when no `driver` is passed and no Upstash or Vercel KV credentials are set, in development and tests.
- **`kvCounter` with a non-integer `min`, `max` or `defaultValue`** (without `float: true`) throws a `TypeError` instead of an `Error`, with the same message.

### Development

- **Tooling, from the shared boilerplate:**
  - [oxfmt](https://oxc.rs/docs/guide/usage/formatter) formats the repo (tabs, 100 columns).
  - [oxlint](https://oxc.rs/docs/guide/usage/linter) replaces ESLint, with type-aware rules and the boilerplate's strict preset. Every finding was fixed. The few rules that don't fit are turned off in `.oxlintrc.json` with the reason, and three single lines carry a disable comment explaining why.
  - [rumdl](https://github.com/rvben/rumdl) lints the Markdown.
  - [knip](https://knip.dev) finds unused files, exports and dependencies.
  - TypeScript 7 typechecks and builds. The published type declarations are equivalent, and the exported API is unchanged.
- **One command for everything:** `npm run check` runs format, lint, Markdown, knip, typecheck, unit and integration tests and the build. `npm run check:static` runs the static checks alone, and is what CI's new quality job runs. `npm run fix` applies every fixer.
- **Pre-commit hook:** `npm run setup:hooks` turns on format, lint and Markdown checks for staged files.
- **CI:** a quality job, and unit tests on Node 22.
- **Large modules split by responsibility.** These now stay under 300 lines and a complexity of 20:
  - the plugin setup;
  - the KV collection store;
  - the query rewriting;
  - the atomic API;
  - the Redis command engine;
  - the Cloudflare and Upstash drivers;
  - the biggest test files.

## 0.1.7 (2026-12-05)

### Improvements

- **Cloudflare KV uses bulk requests.**
  - Over the REST API, a batch's reads go out as one bulk read (split at Cloudflare's 100-key limit), and its changes as one bulk write and one bulk delete (split at 10,000 keys).
  - A batch is now two or three HTTP requests instead of one per key, well within Cloudflare's API limit of 1,200 requests per 5 minutes.
  - Keys that a bulk write reports as unwritten are retried on their own.
  - In a Worker, reads use the binding's multi-key `get`, which counts as one subrequest. Older runtimes without it fall back to a read per key.
  - Listing keys also reads them in bulk.
  - Billing is unchanged, because Cloudflare bills per key.

## 0.1.6 (2026-12-04)

### Fixes

- **Cloudflare KV retries rate limits.** Calls that Cloudflare answers with 429 (about one write per second per key) or a server or network error are retried with exponential backoff and jitter, or after `Retry-After`. Before, the first 429 failed the whole batch, possibly after some of its keys were already written. The daily free-plan quota and client errors are never retried. Options: `retries` (default 3) and `retryDelayMs` (default 250). REST failures are thrown as `CloudflareKVError`, with the HTTP status.

## 0.1.5 (2026-12-04)

### Fixes

- **KV collections stay consistent under concurrent writes.** Creates, updates and deletes are checked and applied in one atomic step (a Lua script on Redis). Two updates racing on one document could leave it in two index sets, so filtered queries returned the wrong documents; now the loser is re-applied to the latest version. Two creates can no longer both claim one id or `unique` value. Creates also drop the separate "id taken?" and uniqueness round trips.
- **Counters keep full precision.** Counters of 1e14 or more, and float counters, were rounded to 14 significant digits by the Redis script (and stored that way when clamped).
- **Integer counters refuse fractions.** `set(2.5)` on an integer counter made every later `incr` fail; `min`, `max` and `defaultValue` are checked when the config is built.
- **`endpoints: false` on a collection stays off.** Adding the KV routes turned the collection's REST API back on.
- **`sync.schedule` runs with a standard setup.** The task was scheduled on a `payload-kv` queue that `jobs.autoRun` doesn't process; it now uses `default` (`sync.queue` to change).
- **`hidden: true` KV fields are hidden.** Payload strips hidden fields before field hooks run, so the KV value was still returned (and read).
- **Atomic API:** `user` passed with `req` no longer changes the caller's `req.user`; a partial `req` (`{ transactionID }`, `{ user }`) is kept instead of replaced; field `access.read` gets the document.
- **Maintenance endpoints:** a session can only trigger `/api/_kv/sync` and `/api/_kv/prune` with `POST`, and only for users allowed into the admin panel (`access.admin`). The cron secret is compared in constant time.
- **Pruning is bounded.** Expired documents are cleaned up 500 at a time, with removals grouped into one command per index key (thousands of commands became tens), and a page load cleans up at most one chunk.
- **Upstash:** requests time out (`timeout`, default 10s) and are retried with backoff when that's safe (`retries`, default 2; never for increments, pushes or scripts).
- **Cloudflare KV:** writes that don't change a key are skipped (each write is billed), and TTLs under 60s are stored with Cloudflare's 60s minimum instead of no expiration, so the key is removed.

### Docs

- [SECURITY.md](SECURITY.md): how to report a vulnerability privately, and what counts.
- Cloudflare KV's limits stated accurately: no fixed propagation deadline, about one write per second per key, and collection-wide index keys.
- Atomic operations write immediately, even inside a transaction.

### CI

- E2E tests run in Playwright's container image, which already has the browser and its system packages. The apt install it replaces sometimes took 15 minutes on a slow mirror.

## 0.1.4 (2026-12-04)

### Docs

- A new README: what payload-kv is, a four-step quick start, and a short section per feature.
- Reference docs moved to [`docs/`](docs/README.md): fields, the atomic API (Local, REST and GraphQL), querying, KV collections, write-behind sync, drivers, configuration and performance.
- [CONTRIBUTING.md](CONTRIBUTING.md) with the development setup.
- A live test against hosted Upstash and Cloudflare KV: a save that leaves KV values unchanged writes nothing.

## 0.1.3 (2026-12-04)

### Added

- **Driver from the environment.** `kvPlugin()` needs no `driver` when `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` (or Vercel's `KV_REST_API_URL` + `KV_REST_API_TOKEN`) are set.
  - In development and tests it falls back to the in-memory driver, with a warning.
  - Anywhere else, the config still loads, the missing variables are logged at startup, and KV operations fail with an error naming them.
- **Durations.** `ttl`, `cacheTTL` and `verifyDocuments.cacheTTL` accept strings such as `'15m'`, `'2h'` or `'7d'` as well as seconds. Invalid values fail when the config is built.
- **Payload field options on KV fields:**
  - All KV fields: `hooks`, `hidden` and `custom`.
  - `kvValue` also gets `required`, `validate`, `access.create`/`access.update`, and `hasMany` for selects.
  - `kvValue` now gets its field type's built-in validation. Payload skips validation of virtual fields that have no validator.
- **Typed configuration.** `custom: { kv }` is type-checked and autocompleted through Payload's `CollectionCustom`. `getKV()` calls autocomplete collection slugs.
- `upstashDriver()` also reads `KV_REST_API_URL` / `KV_REST_API_TOKEN`.

### Fixed

- **Document updates rewrote every `kvValue`.** Payload passes the whole document, so an update that only touched `title` used to:
  - rewrite every `kvValue` and its index entry,
  - restart value TTLs,
  - overwrite concurrent `kv.set`s with the value read at the start of the request.

  Unchanged values are now left alone.

- **Hook order.** A KV field's own `afterRead` hooks ran before the KV value was loaded; they now receive it. A value they transform for display isn't written back by unrelated saves.

### Performance

- Atomic operations with access enforced make one id-only database count, applying read and update access, instead of a full `find` plus a `count`. The result is cached per request, so GraphQL aliases on the same document share it.
- Access checks are cached for the request and cleared by any document update or delete in it. A custom `writeAccess` runs after the existence check, so a missing document is a 404.
- `kvJoin` to a TTL collection: the expiry check costs no extra round trip unless expired documents are waiting to be pruned. `find` with KV fields is back to one round trip on the Local API, REST and GraphQL.
- KV collection creates skip the "id taken?" lookup for ids the plugin generated.

### Docs

- GraphQL: pass `select: true` so only the KV fields in the query are read.

## 0.1.2 (2026-12-04)

### Docs

- Example: [rate limiting](examples/rate-limiting).
- The example tests run on every database in the test matrix (`TEST_DB`).

## 0.1.1 (2026-12-03)

### Fixed

- `refreshTTLOnUpdate` now restarts the TTL when a document is updated through Payload. Payload passes the whole document to the adapter, so the unchanged expiry looked like an explicit one and the TTL was never refreshed. An update that sets a different expiry still keeps it.

### Docs

- Example: [last login and device limits](examples/device-limits).

## 0.1.0 (2026-12-01)

First release. Supports Payload 4 (beta) and Payload 3 (≥ 3.94) from one package, on Postgres, SQLite and MongoDB.

### KV fields on database documents

- `kvCounter`, `kvValue` (with TTL), `kvList`, `kvSet`, `kvSetHas`, `kvRef` and `kvJoin`: virtual fields with normal Payload types, readable through the Local API, REST and GraphQL, with `depth`, `select` and field access.
- Reads are batched per operation. Identical reads are sent once, single-key reads merge into multi-key commands (`MGET`, `ZMSCORE`, `SMISMEMBER`), and large batches are split into parallel requests.
- KV fields are skipped while Payload resolves `req.user` (`skipKVOnAuth`), and when field read access denies them.
- Optional per-field in-memory cache (`cacheTTL`).
- `kvValue` writes from document saves are applied after the database transaction commits, and dropped on rollback.
- Write-behind sync to hidden snapshot columns (`sync`), with hydrate-on-miss, a Payload jobs task and a cron endpoint.

### Atomic API

- `getKV(payload)` (`incr`, `set`, `clear`, `push`, `list`, `remove`, `add`, `toggle`, `has`, `members`, `ttl`), REST endpoints and a GraphQL `kv` mutation, all with access control (`writeAccess`).
- Every write is one atomic server-side operation (Lua scripts on Redis), including `min`/`max` clamping, index updates and dirty marks.

### Queries on KV fields

- `where` and `sort` on indexed fields, mixed with database conditions, `and`/`or` and access control.
- Small results become id constraints, resolved in one round trip. Large results run database-first instead of sending huge `IN` lists (`query.inListThreshold`). Sorting with no other filter reads the page straight from the index (leaderboard path).

### Collections stored in KV

- Mark with `custom: { kv }`. Full Payload collections: admin UI, hooks, access control, validation, `unique`, `findDistinct`, bulk operations, relationships (`kvRef` / `kvJoin` from database collections).
- Indexes (equality and range), TTL with lazy cleanup and `prune`, `reindexCollection`.
- Queries are planned against the indexes (`SINTER` / `SUNION` / `ZRANGEBYSCORE`, one pipeline). When the indexes answer the filter, only the requested page is loaded, and `count` loads nothing.

### Drivers

- **Upstash** (REST over `fetch`, edge-safe, read-your-writes for global databases, `EVALSHA` scripts).
- **Vercel KV**.
- **Cloudflare Workers KV** (binding or REST API; emulated structures need `allowNonAtomic`; read-your-writes for this process's writes).
- **Memory.**
- `payloadKVAdapter` / `builtinKV` back Payload's built-in `payload.kv`.

### Verified

- Payload 4 and 3 × SQLite / Postgres / MongoDB × memory / Redis / Cloudflare, plus e2e of the admin UI.
- Hosted Upstash (full integration suite) and hosted Cloudflare (driver checks and end-to-end). See `TESTING.md`.
