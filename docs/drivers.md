# Drivers

A driver connects payload-kv to a KV store. Each one ships as its own entry point, so you only bundle the one you use.

| Driver                         | Import                                                 | Atomic | Use it for                                          |
| ------------------------------ | ------------------------------------------------------ | ------ | --------------------------------------------------- |
| Upstash Redis                  | `upstashDriver()` from `payload-kv/upstash`            | ✅     | Everything. The recommended default                 |
| Vercel KV / Upstash for Vercel | `vercelKVDriver()` from `payload-kv/vercel`            | ✅     | The same, through Vercel's Marketplace integration  |
| Cloudflare Workers KV          | `cloudflareKVDriver(...)` from `payload-kv/cloudflare` | ❌     | TTL values, cached blobs, documents looked up by id |
| Memory                         | `memoryDriver()` from `payload-kv/memory`              | ✅     | Tests and local development                         |

## Picking one automatically

Without a `driver` option, `kvPlugin()` picks one from the environment:

1. **Upstash** when `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are set, or Vercel's `KV_REST_API_URL` and `KV_REST_API_TOKEN` (which the Upstash for Vercel integration sets). When both pairs are set, the one with both its URL and token wins.
2. **Memory** when `NODE_ENV` is `development` or `test`, with a warning. That's enough for local development and CI.
3. **Nothing** anywhere else, including production and an unset `NODE_ENV`. The config still loads, so builds and type generation work. The missing variables are logged at startup. Database documents still load, with their KV fields left empty, so pages that show them keep working. Writing KV values, the atomic API and KV collections fail with an error naming the variables, so your data is never silently kept in memory. A KV field saved with a document is written after the database commit, so that failure is logged rather than thrown.

Pass `driver` yourself for Cloudflare, an Upstash database other than the default one, or anything else.

## Upstash Redis

```ts
import { upstashDriver } from 'payload-kv/upstash'

kvPlugin({ driver: upstashDriver({ url, token }) }) // both default to the env vars above
```

- REST over `fetch`, so it runs on Node, the edge and serverless, with no SDK to install.
- Batches use `/pipeline`, atomic writes use `/multi-exec`, and write scripts are Lua. Pipelines send them as `EVALSHA` once Redis knows them, falling back to `EVAL` if the script cache was flushed. Atomic batches always send `EVAL`: inside `MULTI`, Redis still runs the other commands when one fails with `NOSCRIPT`, so the batch could be neither resent nor rolled back.
- **Read-your-writes** (`readYourWrites`, default `true`). The driver passes Upstash's `upstash-sync-token` along, as the official SDK does, so global databases with read replicas never serve state older than this process's last write.
- Works with any server that speaks the Upstash REST protocol, such as [serverless-redis-http](https://github.com/hiett/serverless-redis-http) in front of your own Redis.
- **Timeouts and retries.** A request is aborted after `timeout` (default 10s). Network errors, timeouts, 429s and 5xx responses are retried with backoff (`retries`, default 2), but only for batches that are safe to repeat: increments, list pushes, `SPOP`, `SET NX` and scripts are sent once, because a request that timed out may still have been applied.
- Options: `url`, `token`, `readYourWrites`, `timeout`, `retries`, and `fetch` (for instrumentation).

## Vercel KV

```ts
import { vercelKVDriver } from 'payload-kv/vercel'

kvPlugin({ driver: vercelKVDriver() }) // reads KV_REST_API_URL / KV_REST_API_TOKEN
```

The same protocol and options as Upstash: Vercel KV is Upstash for Vercel.

## Cloudflare Workers KV

```ts
import { cloudflareKVDriver } from 'payload-kv/cloudflare'

// in a Worker, with a KV namespace binding
kvPlugin({ driver: cloudflareKVDriver({ binding: env.KV }), allowNonAtomic: true })

// anywhere else, over Cloudflare's REST API
kvPlugin({ driver: cloudflareKVDriver({ accountId, namespaceId, apiToken }), allowNonAtomic: true })
```

Workers KV has no atomic operations. Counters, lists, sets and indexes are emulated with read-modify-write, so they need `allowNonAtomic: true`. Batches are serialized within a process, but other instances can race.

Options: `binding` (in a Worker), or `accountId`, `namespaceId` and `apiToken` (an API token with Workers KV Storage edit permission) plus optional `fetch`; and for both, `readYourWrites`, `retries` and `retryDelayMs` (below).

**Consistency (measured on a real account).** Cloudflare caches KV reads at the edge:

- Over the REST API, a new key was readable after about 0.7s, but an overwrite stayed invisible for about 52s.
- So the driver keeps **read-your-writes**: what this process wrote is remembered for 65s and served locally, and a single instance always sees its own writes. When a write fails, the keys it tried are forgotten and read from Cloudflare again, because some of them may have been written. Tune it with `readYourWrites: { seconds, maxKeys }`, or turn it off with `false`.
- Writes from other instances or isolates usually show up within a minute, but Cloudflare gives no fixed deadline. A key read as missing can also stay "missing" for a while after another instance creates it.
- Concurrent writers to the same key can lose updates, and Cloudflare limits writes to one key to about one per second (more fail with 429). Every counter increment in a collection also rewrites the same index and sync keys, so a busy counter hits that limit across the whole collection, not just per document.

**Retries.** Every KV call that Cloudflare rate-limits (429) or fails with a server or network error is retried, 3 times by default, with exponential backoff and jitter starting at 250ms (or after `Retry-After` when Cloudflare sends one). That absorbs short bursts. It can't lift the per-key limit, so a sustained stream of increments still fails; use Upstash for busy counters. KV calls are safe to repeat, because each write stores a whole value. Two things are never retried: the free plan's daily quota ("free usage limit", which only resets at 00:00 UTC) and client errors such as an invalid key. Tune with `retries` and `retryDelayMs`. REST failures are thrown as `CloudflareKVError`, which carries the HTTP status.

**Cost.** Each batch reads every key it touches once and writes back only the keys whose value actually changed: one billed read and at most one write per distinct key. Adding a member that's already in a set, or a save that doesn't change a KV value, writes nothing.

**Bulk requests.** Over the REST API, a batch's reads go out as one bulk read (up to 100 keys per request), and its changes as one bulk write and one bulk delete (up to 10,000 keys each). A batch is then two or three HTTP requests instead of one per key, which matters because Cloudflare's API allows about 1,200 requests per 5 minutes per token. In a Worker, reads use the binding's multi-key `get`, so a batch's reads count as one subrequest (Workers allow 1,000 per invocation); writes go one call per key, because the binding has no bulk write. Billing doesn't change: Cloudflare bills every key in a bulk request. If a bulk write reports some keys as not written, the driver retries only those keys.

**TTLs** shorter than Cloudflare's 60-second minimum still work: reads treat the key as gone at its exact expiry, and it's stored with the 60-second minimum so Cloudflare removes it shortly after. The driver never deletes expired keys itself, so a stale read from Cloudflare's edge cache can't remove a newer write.

Use Cloudflare KV for TTL values, cached blobs and documents looked up by id. Use Upstash for counters, feeds, likes, and anything queried through indexes across instances.

## Memory

```ts
import { memoryDriver } from 'payload-kv/memory'
```

Every command the plugin uses, in process memory: for tests and local development. Data isn't shared between processes, and without `file` it's lost on restart.

To keep data across restarts in local development, without a Redis server or container, give it a file:

```ts
import { memoryDriver } from 'payload-kv/memory'
import { upstashDriver } from 'payload-kv/upstash'

kvPlugin({
	driver:
		process.env.NODE_ENV === 'production'
			? upstashDriver()
			: memoryDriver({ file: '.payload-kv/dev.json' }),
})
```

- The file is read on first use, saved shortly after each write and when the process exits, and replaced in one step, so a crash never leaves half a file. Expired values aren't saved.
- A relative path resolves from the working directory, so each checkout (or git worktree) started from its root gets its own data. Add the file to `.gitignore`, and delete it to start empty.
- Use one process per file: two processes writing the same file overwrite each other's changes. Scripts that only read config (type generation, migrations) don't touch it.
- A file that can't be read (not JSON, or from an incompatible version) makes every KV operation fail with an error naming it. It's never overwritten, so nothing is lost by accident.
- Node only. The memory fallback `kvPlugin()` picks in development without a driver doesn't use a file.

## Payload's built-in KV

Payload has its own small key-value store, `payload.kv`, which by default lives in a database collection. Back it with the same driver:

```ts
kvPlugin({ builtinKV: true })
// or, without the plugin:
import { payloadKVAdapter } from 'payload-kv'
buildConfig({ kv: payloadKVAdapter(driver) })
```

## Writing a driver

A driver is a small object, so adding another backend (ioredis, Valkey, DynamoDB…) is straightforward:

```ts
import type { KVDriver } from 'payload-kv'

const driver: KVDriver = {
	name: 'my-store',
	capabilities: { atomic: true, consistency: 'strong', minTTLSeconds: 1 },
	exec: async (commands, { atomic } = {}) => {
		/* run Redis-shaped commands, return one reply each */
	},
	keys: async (prefix) => {
		/* list keys starting with prefix */
	},
}
```

KV collections write through a `guarded` command (conditions checked atomically right before a batch of writes); `src/drivers/scripts.ts` has the Lua version and `src/drivers/engine.ts` a JavaScript one.
