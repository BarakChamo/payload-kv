---
lat:
  require-code-mention: true
---

# Tests

Test specs for payload-kv. Tests check both results and cost: round trips, command counts and database calls are asserted, not just returned values.

Each leaf section below is one spec, referenced by exactly one `// @lat:` comment on the `describe` block (or standalone test) that covers it. CI's quality job runs `lat check`, so a spec without its test fails the build.

Every suite except the live one runs on throwaway services: SQLite files, embedded Postgres, an in-memory MongoDB replica set, and KV in memory, on a local Redis behind the Upstash REST protocol, or on an in-process Workers KV namespace. `TEST_DB` and `TEST_KV` select the combination ([[test/helpers/env.ts]]), and [[scripts/test-payload3.sh]] reruns the suites on Payload 3. [[TESTING.md]] lists what CI runs and the last full local run. CI covers every database on the memory driver for both Payload versions, but Upstash and Cloudflare only on some combinations ([[.github/workflows/ci.yml]]).

_Inferred:_ the matrix exists because the plugin patches database adapters and emulates Redis, and either can diverge per backend.

`TEST_KV=memory-file` runs the suites on a memory driver saving to a temporary file; teardown reloads the file and checks it holds the same keys and saves identically ([[test/helpers/driver.ts]]).

TTL tests fake `Date` on the memory and Cloudflare drivers; on Redis, expiry is simulated by deleting the key.

## Unit tests

Drivers, engines, the batcher, the `where` evaluator and config validation, tested in isolation under [[test/unit]].

### Command engine

Strings, counters, TTLs, lists, sets, sorted sets and wrong-type errors behave like Redis on both the memory driver and the emulated Cloudflare driver ([[drivers#Memory and the command engine]]).

### Memory driver batches

Memory driver batches run atomically, and the driver counts the commands and round trips the efficiency tests rely on.

### Persistent memory driver

With `file`, every structure and its TTL survive a restart, expired entries aren't saved, writes are saved shortly after and on process exit, and an unreadable file fails every operation without being overwritten ([[drivers#Memory and the command engine#Persistence]]).

### Upstash protocol

Commands translate to raw Redis arguments, batches go to `/pipeline` or `/multi-exec` with bearer auth, and Redis errors surface ([[drivers#Upstash and Vercel KV]]).

### Read batcher flushing

Reads in the same tick go out in one round trip and are deduplicated, and a failed batch rejects every waiter ([[read-path#Read batcher]]).

### Read batcher coalescing

`GET`s merge into `MGET`, `ZSCORE`s into `ZMSCORE`, `SISMEMBER`s into `SMISMEMBER`, and huge batches split at [[src/batcher.ts#MAX_COMMANDS_PER_REQUEST]].

### Condition strategies agree

Every operator gives the same answer whether a KV condition is resolved as an id list or evaluated database-first ([[querying#Strategy per condition]]).

### Atomic scripts

The `incr`, `set_member` and `list_remove` scripts, plus `SINTER`, `SUNION` and `SPOP`, keep values, index scores and dirty marks together on both JavaScript engines ([[atomic-api#One command per write]]).

Given a base key, `set_member` adds the base to the score, or with a missing or non-numeric base changes the member only and flags its reply; `set_base` subtracts the survivors, floors a fractional snapshot, re-scores, and marks dirty only when the count it initialised differs from the snapshot.

### Upstash scripts and read-your-writes

In pipelines, scripts go as `EVAL` first, then `EVALSHA`, falling back on `NOSCRIPT`; atomic batches always send `EVAL`. The latest `upstash-sync-token` is sent back unless disabled.

### ULID ordering

Generated ULIDs stay strictly increasing when the random part overflows and when the clock goes backwards, so ids keep sorting by creation time.

### Guarded writes

Guarded batches write only when every guard holds and report which guards failed; `unique` guards ignore the document itself and members whose document is gone ([[kv-collections#Guarded writes]]).

### Cloudflare minimal writes

The Cloudflare driver stores TTLs under 60 seconds with Cloudflare's minimum, and skips writes that change nothing because every write is billed.

### Upstash retries and timeouts

Upstash retries only batches safe to repeat, never increments, pushes or scripts; it aborts slow requests and sends guarded writes as one script.

### Integer counter bounds

An integer counter with a non-integer `min`, `max` or `defaultValue` is rejected while the config is built ([[kv-fields#Field kinds]]).

### Cloudflare retry classification

Rate limits, server errors and network failures are retried; the daily free-plan quota and client errors are not ([[drivers#Cloudflare Workers KV]]).

### Cloudflare binding retries

On a Workers binding, rate-limited reads, writes, deletes and listings are retried, and a burst of increments keeps the counter, its index and its sync mark together.

### Cloudflare REST retries

Over REST, 429, 5xx and network failures are retried, `Retry-After` is honoured and capped, and a missing key stays a plain miss.

### Retry backoff

Retry delays double from `retryDelayMs`, with jitter, capped at two seconds.

### Cloudflare REST bulk requests

A REST batch reads in one bulk request and writes in one or two, split at Cloudflare's limits; only failed keys are retried, and read-your-writes skips the bulk read.

### Workers binding bulk reads

On a Workers binding, a batch's reads go out as one multi-key `get` chunked at 100 keys, falling back to one read per key on older runtimes.

### Miniflare runtime

The Cloudflare driver works on the real Workers runtime (Miniflare): all data types, scripts, TTLs, and one read and at most one write per key per batch.

### Where evaluator

The in-memory `where` evaluator coerces REST strings, handles `exists`, nulls, arrays, groups and nesting, and refuses unknown paths and relationship traversal.

### In-memory sort and pagination

Multi-key in-memory sorting puts nulls last, defaults to `-createdAt`, and paginates with the same fields Payload returns.

### Key schema

Every key is namespaced by the prefix and versioned under `v1` ([[drivers#Key layout]]).

### Config validation

Invalid KV collection features, database relationships into KV collections, misplaced KV fields and non-atomic drivers without `allowNonAtomic` are all rejected at config time ([[overview#Plugin wiring]]).

Job tasks are registered only when needed, `jobs: false` registers none, and it rejects `sync.schedule`. `sync.mode` is accepted only on a `kvSet` exposing its count, which gets a `number` snapshot column.

### Driver selection

The driver comes from Upstash or Vercel KV credentials, falls back to memory only in development and tests, and is unconfigured elsewhere ([[drivers#Driver selection]]).

### Durations

Durations accept seconds or strings with a unit, and invalid ones throw while the config is built ([[overview#Durations]]).

### Field factories

KV fields are virtual fields that keep their Payload type and accept Payload field options such as hooks, `hidden`, `custom`, `required` and `validate`.

## Integration tests

A real Payload app per database and KV backend, exercised through the Local API, REST and GraphQL, under [[test/int]].

### Attached fields

Defaults for documents without KV data, `kvValue` writes through documents, counters protected from document overwrites, `select`, field access, `depth`, delete cleanup and rollback ([[kv-fields]]).

### Field options

A field's own `afterRead` hooks see the KV value, `required`, `validate` and `hasMany` apply to `kvValue`, and values shown through hooks are not written back by unrelated saves.

### Atomic Local API

`incr` stays correct under concurrency; set and clear, list paging and trimming, set membership and `likedByMe` work, and access and `writeAccess` apply ([[atomic-api]]).

### Conditional writes and touch

`setIf` and `clearIf` change only the value they expect, eight concurrent claims produce one winner, indexes follow, `touch` sends one `EXPIRE`, and REST and GraphQL apply update access ([[atomic-api#Conditional writes]]).

### Hidden KV fields

A `hidden` KV field sends no KV read when its documents are read, while `getKV(payload).get` still returns it ([[read-path#Skipped reads]]).

### Multi-document reads

`getMany` and `hasMany` key results by the ids as given and read defaults under `overrideAccess`; with access enforced they drop unreadable, trashed or missing ids, apply field read access and refuse collections without read access ([[atomic-api#Multi-document reads]]).

Numeric ids given both as numbers and strings are both kept only when readable, and a KV field in a read access Where fails as it does in `get`.

### Pipelined writes

`pipeline` returns each op's result as its method would, writes nothing when any op is invalid or refused, ignores per-op access options, and returns `[]` for no ops ([[atomic-api#Prepared writes and pipelines]]).

### Atomic REST

The REST endpoints apply access control, and viewers cannot touch documents they cannot read ([[atomic-api#REST and GraphQL]]).

### Atomic GraphQL

The `kv` GraphQL mutation runs atomic operations ([[atomic-api#REST and GraphQL]]).

### Set members under enforced access

With access enforced (the Payload 4 default, REST and GraphQL), a user can only add or remove themselves, and a call without a user can't name a member ([[atomic-api#Access control]]).

### REST route params

A malformed route parameter, such as a literal `%`, returns 404 instead of a server error.

### Where on KV fields

Every operator on indexed KV fields, defaults for missing values, REST coercion, `and`/`or` with SQL conditions, access control and `count` ([[querying]]).

### Sort by KV fields

KV sort with pagination and tie-breaks, the first-key rule, index updates, and `reindex` rebuilding an index ([[querying#KV sort]]).

### KV collection basics

KV collections get no database table, support CRUD, validation and `unique`, query long hashed index values, and respect `maxScan` ([[kv-collections]]).

### KV collection queries

Indexed and scanned filters, sort, pagination, bulk update and delete, TTL expiry and pruning ([[kv-collections#Query planning]], [[kv-collections#TTL and pruning]]).

### Expired and missing documents

Reusing an expired id leaves no stale index entries, cleanup and prune skip ids changed meanwhile, and a backlog of expired documents neither breaks lists nor gets pruned at once ([[kv-collections#TTL and pruning]]).

### KV collection access and APIs

Read access returning a Where applies over REST, and KV collections work through GraphQL queries and mutations.

### Cross-store relationships

Relationships from KV to the database populate with `depth`; `kvRef` and `kvJoin` work from the database to KV, and `kvJoin` hides expired documents ([[kv-collections#Relationships]]).

### Concurrent KV collection writes

Concurrent updates keep every index consistent, concurrent creates cannot both claim a `unique` value or an id, and prune works in bounded chunks ([[kv-collections#Guarded writes]]).

### Reindex during concurrent writes

An update landing mid-`reindexCollection` leaves no stale index entry, and an increment landing mid-`reindex` of a field leaves its score at the current value ([[querying#Reindexing]], [[kv-collections#Reindexing]]).

### TTL refresh on update

`refreshTTLOnUpdate` restarts a KV collection document's TTL on `payload.update`, even though Payload passes the whole document.

### Payload integration

`endpoints: false`, `hidden` fields, the sync job's default queue, `access.read` receiving the document, `req.user` isolation, partial `req`s and maintenance endpoint auth.

### Counter precision

Large and float counters keep full precision, clamped counters stay exact, and integer counters refuse fractions ([[atomic-api#One command per write]]).

### kvJoin under unindexed access

When the KV collection's access cannot be answered by indexes, `kvJoin` filters candidates with one batched `MGET` per window until the limit is filled or [[src/read-join.ts#SCAN_ROUNDS]] windows are scanned ([[kv-fields#Relationship fields]]).

### Write-behind sync

Sync fills snapshot columns without touching other data, hydrate-on-miss restores lost values but never cleared ones, and the job task and endpoint auth work ([[sync]]).

### Count-synced sets

A count-synced `kvSet` snapshots a number and restores the count, not members, on the first read after a KV loss ([[sync#Count-only set snapshots]]).

Indexed and unindexed sets are covered; `where`, `sort` and reindex stay right after a reseed, `clear` leaves a base of 0 that a later add doesn't undo, and document delete drops the base.

### Count-synced set recovery

A failed base initialisation is logged and the write (single or in a pipeline) still returns its result; a later read or write restores the base and marks the change dirty ([[sync#Count-only set snapshots#Initialising the base]]).

Also covered: a retried write with nothing to change, a dirty id synced while its base was lost, and a clean restore marking nothing dirty.

### Count-synced sets after a loss

The first write after a KV loss restores the count before counting itself, through the method and `kv.pipeline`, and concurrent first writes all count ([[sync#Count-only set snapshots#Initialising the base]]).

Also covered: a read restoring while a write lands (forced in both orders), removing a non-member, a base or index entry lost on its own, a dirty sibling field, and a crash before `set_base`; no case lowers the count or the snapshot.

### Skipping KV reads on auth

With `skipKVOnAuth: 'local'`, a Local API read of an auth collection with `overrideAccess` and no user reads no KV, a read with a user does, and `context.skipKV` forces either way ([[read-path#Skipped reads]]).

### Unconfigured driver

With no driver outside development, database documents load with empty KV fields, while the atomic API and KV collections fail and document KV writes are logged ([[drivers#Driver selection]]).

### Built-in KV

With `builtinKV: true`, `payload.kv` is stored in the KV driver instead of a database collection ([[drivers#Built-in Payload KV]]).

## Efficiency tests

These tests assert how data is read and written, because cost is a product feature: Upstash bills per command. [[test/helpers/efficiency.ts]] counts the calls.

### Read cost

A page reads every scalar field with one `MGET` and set counts with one `ZMSCORE` in one round trip; denied fields and auth lookups read nothing; `cacheTTL` works ([[read-path]]).

### Query cost

A KV filter resolves in one round trip; large id lists switch to database-first with the same results and no large `IN` list; the leaderboard path reads from the index ([[querying]]).

### Access check cost

Access checks cost one database count per document per request, shared by GraphQL aliases and cleared by writes; responses are 404 or 403 as specified ([[atomic-api#Access control]]).

### Atomic write cost

`incr`, `toggle` and list removal are one command each, clamping is atomic, existence checks are cached, and transaction-held writes go out as one batch at commit.

### Batched atomic reads

Concurrent `has` calls share one round trip (one `SMISMEMBER` per set), and `getMany` / `hasMany` over N ids cost one round trip plus no database call with `overrideAccess`, or one `find` with access enforced.

A field read rule loads documents in that query without KV reads; concurrent `list` / `members` / `ttl` and the recipe's `getMany` ×2 + `hasMany` also share one round trip.

### Pipeline cost

A pipeline of writes on several documents is one round trip with no database call once existence is cached.

### Sync cost

A sync run makes one database update per document for all its dirty fields, and retries failed updates on the next run ([[sync#Sync run]]).

### Count-synced set write cost

An add to an initialised count-synced set is one script in one round trip, a new document's first add included (its base is set on create); the first after a loss adds exactly one database read (in the request) and one more script ([[sync#Count-only set snapshots#Initialising the base]]).

Reading a page of zero-count documents (snapshot 0 or none, base set or not) is one round trip with no scripts or index writes.

### Unchanged update cost

A document update that leaves KV values alone writes nothing to KV, so their TTLs keep running ([[kv-fields#Unchanged values are not written]]).

### KV collection create cost

A KV collection create checks the id and `unique` values inside the write itself, in one round trip.

### KV collection plan cost

Index-only plans load just the requested page, equality conditions intersect in Redis, `count` loads nothing, and updates reuse Payload's read ([[kv-collections#Query planning]]).

## Admin UI and benchmark

Browser tests of the admin panel and the benchmark behind the published performance numbers.

### Admin UI

Playwright tests: the list shows and sorts KV counters, atomic REST from the browser session shows up, KV fields survive edits, KV collections work in the admin, and `kvRef` populates.

### Benchmark

Measures round trips, commands and database calls for common operations, the numbers published in [[docs/performance.md]].

## Live services

Driver checks against hosted Upstash and Cloudflare under [[test/live]], run only with `KV_LIVE=1` and the services' credentials.

### Live Upstash driver

Commands, Lua scripts (`EVAL` then `EVALSHA`, `cjson`), MULTI and read-your-writes against a hosted Upstash database.

### Live Cloudflare driver

Commands, scripts, TTLs, key listing and bulk requests past the 100-key read limit against a real Workers KV namespace.

### Live Payload app

A small Payload app runs end to end on the hosted KV service chosen with `TEST_KV`.

## Examples

End-to-end tests of the example apps under [[examples]], which double as usage documentation.

### Device limits

Last login is recorded in KV, at most the device limit connects per rolling window, logouts and idle devices free slots, and users see only their own sessions.

### Sliding-window limiter

The limiter estimates a sliding window across fixed-window boundaries in one atomic round trip, and refuses drivers that cannot count atomically.

### Rate limit rules

Sign-in is limited per IP across accounts, comment creation per user (also over GraphQL), and custom endpoints return `RateLimit-*` headers and `Retry-After`.

### Escalating blocks

Clients that keep exceeding limits are blocked everywhere for a while; blocks expire on their own, and admins can block a client by hand.
