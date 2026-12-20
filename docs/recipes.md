# Recipes

Patterns that need no plugin feature of their own: a few lines on top of the driver or the [atomic API](atomic-api.md).

## Claim a key once, with a TTL

Deduplication and idempotency guards ("count this view once per viewer every 5 minutes", "run this webhook once") need a flag shared by every instance, not a document. One `SET key value NX EX seconds` on the driver you pass to `kvPlugin()` does it in one round trip: the first caller across all instances gets `true`, everyone else gets `false` until the key expires.

```ts
import type { KVDriver } from 'payload-kv'

export const createClaims = (driver: KVDriver, prefix = 'app:claim') => {
	if (!driver.capabilities.atomic) {
		throw new Error(
			`claimOnce needs an atomic KV driver; "${driver.name}" can let two callers both claim a key.`,
		)
	}
	return {
		/**
		 * @description True the first time `key` is claimed within `ttlSeconds`, false while the claim
		 * lives.
		 */
		async claimOnce(key: string, ttlSeconds: number): Promise<boolean> {
			const [reply] = await driver.exec([
				['set', `${prefix}:${key}`, '1', { ex: ttlSeconds, nx: true }],
			])
			return reply === 'OK'
		},
	}
}
```

Create the driver yourself and hand the same one to the plugin and to `createClaims`, so one connection serves both. The [rate limiting example](../examples/rate-limiting) shares its driver the same way.

```ts
import { kvPlugin } from 'payload-kv'
import { upstashDriver } from 'payload-kv/upstash'

const driver = upstashDriver()
const { claimOnce } = createClaims(driver)

export default buildConfig({ plugins: [kvPlugin({ driver })] /* ... */ })
```

Counting a view at most once per viewer every 5 minutes:

```ts
const viewerKey = req.user?.id ?? deviceId
if (await claimOnce(`view:${episodeId}:${viewerKey}`, 300)) {
	await getKV(payload).incr({
		collection: 'episodes',
		id: episodeId,
		field: 'views',
		overrideAccess: true,
	})
}
```

- **Key names.** The plugin stores everything under `{prefix}:v1:` (`pkv:v1:` by default, or your `prefix` option), including Payload's own `payload.kv` when `builtinKV` is on. Use a different first segment, such as `app:claim:`, so your keys can never collide with the plugin's.
- **Drivers.** Upstash and Vercel KV run `SET NX` as one atomic command, so exactly one caller wins. The memory driver is atomic too, but only within one process. Cloudflare Workers KV has no atomic operations: two instances can both claim the same key, and a key one instance just created can read as missing on another for up to a minute. The check above refuses it; use a Redis-backed driver for this.
- **Timeouts.** The Upstash driver never retries `SET NX`, because a request that timed out may still have been applied. If `claimOnce` throws, the key may or may not be claimed; decide whether that request counts.

## Cached documents with live KV values

Long-lived caches (CDN, ISR, Next.js `'use cache'`, or a document cache such as `payload-cache`) suit catalogue pages that only change on publish. Counters and likes change all the time, and atomic KV writes like `incr` and `toggle` don't save the document or run its hooks. So nothing invalidates the cached copy, and KV values cached with it stay as they were when it was cached.

Cache the documents without their KV values, then read the values fresh on each request:

```ts
import { getKV } from 'payload-kv'

// Cached for hours; invalidated on publish
const getEpisodes = async () => {
	const { docs } = await payload.find({
		collection: 'episodes',
		where: { series: { equals: seriesId } },
		context: { skipKV: true }, // no KV reads; KV fields are left out of the documents
	})
	return docs
}

// Per request: one KV round trip for every episode
export const episodesWithCounts = async (viewerId?: number | string) => {
	const docs = await getEpisodes() // from your cache
	const ids = docs.map((doc) => doc.id)
	const kv = getKV(payload)
	const at = { collection: 'episodes', ids, overrideAccess: true } as const

	const [views, likes, likedByMe] = await Promise.all([
		kv.getMany({ ...at, field: 'views' }),
		kv.getMany({ ...at, field: 'likes' }), // a kvSet reads as its member count
		viewerId === undefined ? undefined : kv.hasMany({ ...at, field: 'likes', member: viewerId }),
	])

	return docs.map((doc) => ({
		...doc,
		views: views.get(doc.id),
		likes: likes.get(doc.id),
		likedByMe: likedByMe?.get(doc.id) ?? false,
	}))
}
```

- With `context: { skipKV: true }`, KV fields (including `kvSetHas` fields such as `likedByMe`) are missing from the documents, not `0` or `null`, and the read sends nothing to KV. It applies to populated documents too. `kvRef` fields are stored in your database and still read. See [Skipping KV reads](configuration.md#skipping-kv-reads).
- `getMany` and `hasMany` take a field and a list of ids and return a `Map` keyed by the ids as you passed them. Values are what `kv.get()` returns for that field. They're Local API only.
- With `overrideAccess: true` they make no database queries, and calls in the same tick share one KV round trip, so the three reads above cost one. Ids aren't checked to exist, which is fine here because they came from the database.
- With access enforced (`overrideAccess: false` with `req` or `user`; on Payload 3, `req` or `user` alone still overrides access), they run one database query for all the ids and leave out ids the user can't read.
- Keep the cached documents free of anything viewer-specific: `likedByMe` belongs in the per-request overlay, never in the cache.
