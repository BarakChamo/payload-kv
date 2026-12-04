# Drivers

A driver connects payload-kv to a KV store. Each one ships as its own entry point, so you only bundle the one you use.

| Driver | Import | Atomic | Use it for |
|---|---|---|---|
| Upstash Redis | `upstashDriver()` from `payload-kv/upstash` | ✅ | Everything. The recommended default |
| Vercel KV / Upstash for Vercel | `vercelKVDriver()` from `payload-kv/vercel` | ✅ | The same, through Vercel's Marketplace integration |
| Cloudflare Workers KV | `cloudflareKVDriver(...)` from `payload-kv/cloudflare` | ❌ | TTL values, cached blobs, documents looked up by id |
| Memory | `memoryDriver()` from `payload-kv/memory` | ✅ | Tests and local development |

## Picking one automatically

Without a `driver` option, `kvPlugin()` picks one from the environment:

1. **Upstash** when `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are set, or Vercel's `KV_REST_API_URL` and `KV_REST_API_TOKEN` (which the Upstash for Vercel integration sets). When both pairs are set, the one with both its URL and token wins.
2. **Memory** when `NODE_ENV` is `development` or `test`, with a warning. That's enough for local development and CI.
3. **Nothing** anywhere else, including production and an unset `NODE_ENV`. The config still loads, so builds and type generation work. But the missing variables are logged at startup, and every KV operation fails with an error naming them, so your data is never silently kept in memory.

Pass `driver` yourself for Cloudflare, an Upstash database other than the default one, or anything else.

## Upstash Redis

```ts
import { upstashDriver } from 'payload-kv/upstash'

kvPlugin({ driver: upstashDriver({ url, token }) }) // both default to the env vars above
```

- REST over `fetch`, so it runs on Node, the edge and serverless, with no SDK to install.
- Batches use `/pipeline`, atomic writes use `/multi-exec`, and write scripts are Lua, sent as `EVALSHA` once Redis knows them (falling back to `EVAL` if the script cache was flushed).
- **Read-your-writes** (`readYourWrites`, default `true`). The driver passes Upstash's `upstash-sync-token` along, as the official SDK does, so global databases with read replicas never serve state older than this process's last write.
- Works with any server that speaks the Upstash REST protocol, such as [serverless-redis-http](https://github.com/hiett/serverless-redis-http) in front of your own Redis.
- Options: `url`, `token`, `readYourWrites`, and `fetch` (for instrumentation).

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

**Consistency (measured on a real account).** Cloudflare caches KV reads at the edge:
- Over the REST API, a new key was readable after about 0.7s, but an overwrite stayed invisible for about 52s.
- So the driver keeps **read-your-writes**: what this process wrote is remembered for 65s and served locally, and a single instance always sees its own writes. Tune it with `readYourWrites: { seconds, maxKeys }`, or turn it off with `false`.
- Writes from other instances or isolates can take up to about a minute to show up, and concurrent writers to the same key can lose updates.

**Cost.** Each batch reads every key it touches once, in parallel, and writes back only the keys that changed: one billed read and at most one write per distinct key. Saves that don't change a KV value write nothing.

**TTLs** shorter than Cloudflare's 60-second minimum still work: the plugin enforces them itself.

Use Cloudflare KV for TTL values, cached blobs and documents looked up by id. Use Upstash for counters, feeds, likes, and anything queried through indexes across instances.

## Memory

```ts
import { memoryDriver } from 'payload-kv/memory'
```

Every command the plugin uses, in process memory: for tests and local development. Data is lost on restart and isn't shared between processes.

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
  exec: async (commands, { atomic } = {}) => { /* run Redis-shaped commands, return one reply each */ },
  keys: async (prefix) => { /* list keys starting with prefix */ },
}
```
