# Changelog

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
