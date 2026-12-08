import { bindingWithBulkGet, cloudflareKVRestNamespace } from './cloudflare-rest.js'
import { withKVRetries } from './cloudflare-retries.js'
import type { KVBulkPut, KVNamespaceLike } from './cloudflare-types.js'
import { createEngine } from './engine.js'
import type { StoredEntry } from './engine.js'
import type { KVDriver } from './types.js'

export { bindingWithBulkGet, cloudflareKVRestNamespace } from './cloudflare-rest.js'
export { isRetryableKVError, withKVRetries } from './cloudflare-retries.js'
export { CloudflareKVError } from './cloudflare-types.js'
export type { KVBulkOps, KVBulkPut, KVNamespaceLike } from './cloudflare-types.js'

type CommonOptions = {
	/**
	 * @description How often a KV call is retried when Cloudflare answers with a rate limit (429: about one write
	 * per second per key) or a server error, with exponential backoff and jitter (or `Retry-After`).
	 * Every KV call is safe to repeat (puts write a whole value). The daily free-plan quota is never
	 * retried. Default `3`.
	 */
	retries?: number
	/**
	 * @description First retry delay in milliseconds; each retry doubles it (capped at 2s). Default
	 * `250`.
	 */
	retryDelayMs?: number
	/**
	 * @description Read-your-writes: remember this process's writes for `seconds` and serve reads of those keys
	 * locally. Cloudflare caches KV reads at the edge (~60s), so without it an overwrite can stay
	 * invisible to the next read for up to a minute. Writes from other instances are still seen only
	 * after Cloudflare's cache expires. Default `{ seconds: 65, maxKeys: 10000 }`; `false` disables.
	 */
	readYourWrites?: { maxKeys?: number; seconds?: number } | false
}

export type CloudflareKVDriverOptions = CommonOptions &
	(
		| {
				/** @description Cloudflare account id (REST API mode). */
				accountId: string
				/** @description API token with Workers KV Storage edit permission. */
				apiToken: string
				/** @description Override the API base (tests). */
				apiBaseUrl?: string
				fetch?: typeof fetch
				namespaceId: string
		  }
		| {
				/**
				 * @description A Workers KV namespace binding (when running on Workers / OpenNext /
				 * Miniflare).
				 */
				binding: KVNamespaceLike
				now?: () => number
		  }
	)

/**
 * @description Cloudflare KV rejects TTLs under 60s; shorter TTLs are enforced on read, and stored
 * with 60s.
 */
const CF_MIN_TTL_MS = 60_000

const parse = (raw: null | string): StoredEntry | undefined => {
	if (raw === null) {
		return undefined
	}
	try {
		const parsed: unknown = JSON.parse(raw)
		return typeof parsed === 'object' && parsed !== null && 't' in parsed
			? (parsed as StoredEntry)
			: { t: 'str', v: raw }
	} catch {
		return { t: 'str', v: raw }
	}
}

/**
 * @description Cloudflare Workers KV. KV has no atomic counters, lists or sorted sets, so payload-kv emulates
 * them with read-modify-write on JSON values. That is **not atomic** and KV is eventually
 * consistent across locations: concurrent increments can be lost. Features that need atomicity
 * require `allowNonAtomic: true` on the plugin.
 */
export const cloudflareKVDriver = (options: CloudflareKVDriverOptions): KVDriver => {
	const ns = withKVRetries(
		'binding' in options ? bindingWithBulkGet(options.binding) : cloudflareKVRestNamespace(options),
		options,
	)
	const now = ('now' in options ? options.now : undefined) ?? (() => Date.now())
	const ryw =
		options.readYourWrites === false
			? undefined
			: { maxKeys: 10_000, seconds: 65, ...options.readYourWrites }
	/**
	 * @description This process's recent writes: key → value written (undefined = deleted) and until
	 * when to trust it.
	 */
	const recent = new Map<string, { raw: null | string; until: number }>()
	const remember = (key: string, raw: null | string) => {
		if (!ryw) {
			return
		}
		// Re-insert to keep Map order = recency
		recent.delete(key)
		recent.set(key, { raw, until: Date.now() + ryw.seconds * 1000 })
		if (recent.size > ryw.maxKeys) {
			const oldest = recent.keys().next()
			if (!oldest.done) {
				recent.delete(oldest.value)
			}
		}
	}
	/**
	 * @description Runs a write; if it fails, drops `keys` from read-your-writes so they are read from
	 * Cloudflare again (some may have been written, so a remembered older value can't be trusted).
	 */
	const forgetOnFailure = async (keys: string[], write: () => Promise<unknown>) => {
		try {
			await write()
		} catch (error) {
			for (const key of keys) {
				recent.delete(key)
			}
			throw error
		}
	}
	/**
	 * @description This process's recent write of `key` (null: deleted), or undefined when there's
	 * none to trust.
	 */
	const recentHit = (key: string): null | string | undefined => {
		const hit = recent.get(key)
		if (hit) {
			if (hit.until > Date.now()) {
				return hit.raw
			}
			recent.delete(key)
		}
		return undefined
	}
	const getRaw = async (key: string): Promise<null | string> => {
		const hit = recentHit(key)
		return hit === undefined ? ns.get(key, 'text') : hit
	}
	const toPut = (key: string, entry: StoredEntry): KVBulkPut => {
		// A relative TTL (not an absolute expiration) so clock skew can't push it under Cloudflare's
		// minimum. Shorter TTLs are stored with the minimum: reads already treat the key as gone at
		// its exact expiry (`e`), and Cloudflare removes it shortly after.
		const put: KVBulkPut = { key, value: JSON.stringify(entry) }
		if (entry.e !== undefined) {
			put.expirationTtl = Math.max(CF_MIN_TTL_MS / 1000, Math.ceil((entry.e - now()) / 1000))
		}
		return put
	}
	const engine = createEngine(
		{
			delete: async (key) => {
				await forgetOnFailure([key], async () => ns.delete(key))
				remember(key, null)
			},
			get: async (key) => parse(await getRaw(key)),
			getMany: async (keys) => {
				const raws = keys.map((key) => recentHit(key))
				const missing = keys.filter((_, i) => raws[i] === undefined)
				if (missing.length > 0) {
					const fetched = await ns.getMany(missing)
					let j = 0
					for (const [i, raw] of raws.entries()) {
						if (raw === undefined) {
							raws[i] = fetched[j]
							j += 1
						}
					}
				}
				return raws.map((raw) => parse(raw ?? null))
			},
			list: async (prefix) => {
				const out: string[] = []
				let cursor: string | undefined
				do {
					const page = await ns.list({ ...(cursor === undefined ? {} : { cursor }), prefix })
					out.push(...page.keys.map((k) => k.name))
					cursor = page.list_complete ? undefined : page.cursor
				} while (cursor)
				return out
			},
			put: async (key, entry) => {
				const put = toPut(key, entry)
				await forgetOnFailure([key], async () =>
					ns.put(key, put.value, put.expirationTtl ? { expirationTtl: put.expirationTtl } : {}),
				)
				remember(key, put.value)
			},
			// A batch's changes go out as one bulk write and one bulk delete (REST API), instead of a
			// request per key: Cloudflare's API allows 1,200 requests per 5 minutes per token.
			writeMany: async (puts, deletes) => {
				const entries = puts.map(([key, entry]) => toPut(key, entry))
				const keys = entries.map((e) => e.key)
				const [wrote, deleted] = await Promise.allSettled([
					entries.length > 0 ? forgetOnFailure(keys, async () => ns.putMany(entries)) : undefined,
					deletes.length > 0
						? forgetOnFailure(deletes, async () => ns.deleteMany(deletes))
						: undefined,
				])
				if (wrote.status === 'fulfilled') {
					for (const e of entries) {
						remember(e.key, e.value)
					}
				}
				if (deleted.status === 'fulfilled') {
					for (const key of deletes) {
						remember(key, null)
					}
				}
				for (const result of [wrote, deleted]) {
					if (result.status === 'rejected') {
						throw result.reason
					}
				}
			},
		},
		now,
		// Cloudflare removes expired keys itself (expirationTtl); a stale edge read must not delete a newer write
		{ deleteExpired: false },
	)
	// Batches run one at a time within this process so emulated structures (index sets, counters)
	// are not clobbered by concurrent read-modify-writes. Other isolates/instances can still race.
	let queue: Promise<unknown> = Promise.resolve()
	const serial = async <T>(fn: () => Promise<T>): Promise<T> => {
		const result = queue.then(fn)
		queue = result.catch(() => null)
		return result
	}
	return {
		capabilities: { atomic: false, consistency: 'eventual', minTTLSeconds: 60 },
		exec: async (commands) => serial(async () => engine.exec(commands)),
		keys: async (prefix) => serial(async () => engine.keys(prefix)),
		name: 'cloudflare-kv',
	}
}
