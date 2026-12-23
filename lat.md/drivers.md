# Drivers

A driver connects the plugin to a KV store through a small Redis-shaped contract. Each driver ships as its own entry point so apps bundle only the one they use.

## Driver contract

[[src/drivers/types.ts#KVDriver]] is a name, capabilities, `exec` (run commands in one round trip, optionally atomically) and `keys` (list keys by prefix).

Commands are Redis-shaped tuples ([[src/drivers/types.ts#KVCommand]]), plus two plugin-specific ones: `script` (named scripts like `incr`) and `guarded` (writes that run only if every [[src/drivers/types.ts#KVGuard]] holds).

[[src/drivers/types.ts#KVCapabilities]] declares `atomic`, `consistency` and `minTTLSeconds`. The plugin checks `atomic` before allowing counters, lists, sets and indexes.

## Driver selection

Without a `driver` option, [[src/resolve-driver.ts#resolveDriver]] picks one from the environment, failing safe in production.

1. **Upstash** when `UPSTASH_REDIS_REST_*` or Vercel's `KV_REST_API_*` URL and token are set.
2. **Memory** when `NODE_ENV` is `development` or `test`, with a warning ([[src/resolve-driver.ts#MEMORY_FALLBACK]]).
3. **Unconfigured** anywhere else, including an unset `NODE_ENV`. The config still loads so builds and type generation work, KV field reads of database documents come back empty ([[read-path#Skipped reads]]). Every other KV operation fails with [[src/resolve-driver.ts#NO_DRIVER]].

The third rule exists so production data is never silently kept in process memory.

## Upstash and Vercel KV

[[src/drivers/upstash.ts#upstashDriver]] speaks Upstash's REST protocol over `fetch`, with no SDK, so it runs on Node, the edge and serverless. [[src/drivers/upstash.ts#vercelKVDriver]] is the same driver with Vercel's variable names.

- Batches use `/pipeline`; atomic batches use `/multi-exec`.
- Pipelines send scripts as `EVALSHA`, re-running only the scripts that hit `NOSCRIPT` as `EVAL` (so they run after the rest of the pipeline). Atomic batches always send `EVAL`, because Redis still applies a `MULTI`'s other commands when one fails with `NOSCRIPT`, so the batch can't be resent.
- **Read-your-writes:** the `upstash-sync-token` is passed along, so global read replicas never serve state older than this process's last write.
- **Retries** cover network errors, timeouts, 429 and 5xx, but only for batches safe to repeat. Increments, list pushes, `SPOP`, scripts and `SET NX` are sent once ([[src/drivers/upstash-commands.ts#isRepeatable]]), because a timed-out request may still have applied.

## Cloudflare Workers KV

[[src/drivers/cloudflare.ts#cloudflareKVDriver]] runs on a Worker binding or over the REST API. Workers KV has no atomic operations, so its capabilities say `atomic: false`.

Counters, lists, sets and indexes are emulated by read-modify-write, and need `allowNonAtomic: true`. Batches are serialized within a process; other instances can race and lose updates.

- **Read-your-writes** (default 65s): measured edge caching kept overwrites invisible for about 52s, so the driver serves its own recent writes locally. A failed write forgets every key it tried, since some may have been written.
- **Retries:** 429, 5xx and network errors are retried with backoff and jitter ([[src/drivers/cloudflare-retries.ts#isRetryableKVError]]). The free plan's daily quota and client errors are not.
- **Cost:** each batch reads each key once and writes back only changed keys. REST batches use bulk read, write and delete; [[src/drivers/cloudflare-rest.ts#cloudflareKVRestNamespace]] wraps the REST API as a namespace.
- **TTLs** under Cloudflare's 60-second minimum are honored at read time and stored with the minimum. Expired entries read as missing but are never deleted by the driver: Cloudflare removes them, and an edge-cached stale read could otherwise delete another instance's newer write.
- Cloudflare limits writes to one key to about one per second. Every counter increment also rewrites shared index and sync keys, so busy counters hit that limit collection-wide.

Failures carry their HTTP status in [[src/drivers/cloudflare-types.ts#CloudflareKVError]]. The intended use is TTL values, cached blobs and lookups by id; Upstash is recommended for counters and indexed queries.

## Memory and the command engine

[[src/drivers/memory.ts#memoryDriver]] runs every command in process memory, for tests and local development. Data does not cross processes, and survives a restart only with `file` ([[drivers#Memory and the command engine#Persistence]]).

Both the memory and Cloudflare drivers run commands through the JavaScript engine from [[src/drivers/engine.ts#createEngine]], which implements strings, lists, sets, sorted sets, scripts and `guarded` over a value store. On real Redis the same scripts run as Lua ([[src/drivers/scripts.ts#LUA_SCRIPTS]]). Unit tests check that both agree. Like a Redis pipeline, a batch with a failing command still applies the others, then throws the first error; `INCRBY` refuses non-integer values as Redis does.

### Persistence

With `file`, [[src/drivers/memory-file.ts#fileStore]] keeps the data in one JSON file, so local development survives restarts without a Redis server or container: one file per worktree.

The file is read on first use, saved [[src/drivers/memory-file.ts#SAVE_DELAY_MS]] after a write and synchronously on process exit, and replaced atomically. Expired entries are dropped. A file that can't be read fails every operation and is never overwritten, so its data isn't lost. One process per file: two processes would overwrite each other's writes.

The plugin's development fallback stays file-free, so it never writes into a project unasked. The dev app saves next to its SQLite file (`dev.db` → `dev.db-kv.json`), so both are kept and reset together.

## Built-in Payload KV

`builtinKV: true` backs Payload's own `payload.kv` store with the same driver, through [[src/builtin.ts#payloadKVAdapter]]. The adapter can also be used without the plugin.

## Key layout

Every key lives under `{prefix}:v1:` from [[src/keys.ts#createKeys]], so the layout can be versioned and several environments can share one database with different prefixes.

- `f:{slug}:{id}:{field}` — an attached field's value, counter, list or set.
- `b:{slug}:{id}:{field}` — a count-synced set's base count; missing or `~{survivors}` until initialised from its snapshot ([[sync#Count-only set snapshots]]).
- `i:{slug}:{field}` — a field's sorted-set index; `d:{slug}:{field}` — its sync dirty set; `s:{slug}:{field}` — ids a sync round has in flight; `p:{slug}` — the count of rounds popping ids.
- `c:{slug}:…` — KV collection documents, indexes, join indexes, manifests and expiry.
- `kv:{key}` — Payload's built-in KV.

Index keys contain values, so they are encoded to printable characters (Cloudflare rejects control characters). Values over [[src/keys.ts#MAX_KEY_VALUE_LENGTH]] UTF-8 bytes are hashed to stay under Cloudflare's 512-byte key limit; queries on hashed values are never treated as exact, so a hash collision cannot return a wrong document.

Changing key encoding changes stored keys, so it needs a migration or reindex.
