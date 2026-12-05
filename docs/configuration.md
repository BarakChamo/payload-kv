# Configuration

Every option has a default; `kvPlugin()` with no arguments is a complete setup once your KV store's environment variables are set.

```ts
kvPlugin({
	driver, // default: Upstash / Vercel KV from env vars; in-memory in development and tests
	prefix: 'pkv', // key namespace: {prefix}:v1:…
	collections: {}, // KV collections by slug (or use custom: { kv } on the collection)
	allowNonAtomic: false, // required for counters, lists, sets and indexes on Cloudflare KV
	endpoints: true, // REST endpoints for the atomic API
	graphQL: true, // the `kv` GraphQL mutation
	builtinKV: false, // back Payload's own payload.kv with the driver
	verifyDocuments: true, // existence check for atomic ops with overrideAccess, or { cacheTTL: '30s' } / false
	skipKVOnAuth: true, // don't read KV fields while Payload loads req.user
	query: { maxIndexIds: 10_000, maxSortCandidates: 10_000, inListThreshold: 1000 },
	sync: {
		batchSize: 500,
		concurrency: 10,
		queue: 'default',
		schedule: undefined,
		secret: process.env.CRON_SECRET,
	},
	disabled: false, // keep the schema (snapshot and ref columns) but do nothing else
})
```

| Option                 | Default              | See                                                                                                                                                                                                    |
| ---------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `driver`               | from the environment | [Drivers](drivers.md#picking-one-automatically)                                                                                                                                                        |
| `prefix`               | `'pkv'`              | Namespace for every key. Give each environment that shares a Redis database (preview, staging, production) its own prefix                                                                              |
| `collections`          | `{}`                 | [Collections stored in KV](kv-collections.md)                                                                                                                                                          |
| `allowNonAtomic`       | `false`              | [Cloudflare Workers KV](drivers.md#cloudflare-workers-kv)                                                                                                                                              |
| `endpoints`, `graphQL` | `true`               | [REST and GraphQL](atomic-api.md#rest)                                                                                                                                                                 |
| `builtinKV`            | `false`              | [Payload's built-in KV](drivers.md#payloads-built-in-kv)                                                                                                                                               |
| `verifyDocuments`      | `true`               | [Access control](atomic-api.md#access-control)                                                                                                                                                         |
| `skipKVOnAuth`         | `true`               | Payload runs a full `findByID` of the user on every authenticated request. This skips KV fields during that lookup, so `req.user` and login/`me` responses don't include KV fields of auth collections |
| `query.*`              | see above            | [Querying](querying.md#limits-and-maintenance)                                                                                                                                                         |
| `sync.*`               | see above            | [Write-behind sync](sync.md#options)                                                                                                                                                                   |
| `disabled`             | `false`              | Turn the plugin off without a schema change: KV fields read as their defaults                                                                                                                          |

Durations (`cacheTTL`, `ttl`, `verifyDocuments.cacheTTL`) take seconds or strings like `'15m'`; see [Durations](fields.md#durations).

## Payload 3 and 4

One package supports Payload 3 (≥ 3.94) and Payload 4 (beta). Differences are feature-detected, never read from version numbers:

- `forceSelect` (v3) vs the `select` function (v4)
- `createLocalReq` vs `createPayloadRequest`
- the Local API's `overrideAccess` default (v3 `true`, v4 `false`)
- the v4 `validate` operation
- versions, which v4 turns on by default (the plugin turns them off for KV collections)

The whole test suite runs on both versions.
