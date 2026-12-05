import { createEngine } from './engine.js'
import type { StoredEntry } from './engine.js'
import type { KVDriver } from './types.js'

/** @description The subset of a Workers KV namespace binding that payload-kv uses. */
export type KVNamespaceLike = {
	delete(key: string): Promise<void>
	get(key: string, type: 'text'): Promise<null | string>
	list(options: { cursor?: string; limit?: number; prefix?: string }): Promise<{
		cursor?: string
		keys: { name: string }[]
		list_complete: boolean
	}>
	put(
		key: string,
		value: string,
		options?: { expiration?: number; expirationTtl?: number },
	): Promise<void>
}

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

/**
 * @description A failed Cloudflare REST API call, with its HTTP status (0: the request never got a
 * response).
 */
export class CloudflareKVError extends Error {
	public constructor(
		message: string,
		public readonly status: number,
		public readonly retryAfterMs?: number,
	) {
		super(message)
	}
}

/**
 * @description The free plan's daily operation quota: retrying won't help until it resets (00:00
 * UTC).
 */
const QUOTA = /free usage limit|\b10048\b/i

/**
 * @description Whether a failed KV call may succeed if tried again: rate limits (429), server errors and
 * network failures. Never the daily free-plan quota, nor client errors such as an invalid key.
 */
export const isRetryableKVError = (error: unknown): boolean => {
	const message = error instanceof Error ? error.message : String(error)
	if (QUOTA.test(message)) {
		return false
	}
	if (error instanceof CloudflareKVError) {
		return error.status === 0 || error.status === 429 || error.status >= 500
	}
	// Workers binding errors carry the cause in the message, e.g. "KV PUT failed: 429 Too Many Requests"
	return /\b429\b|too many requests/i.test(message)
}

const sleep = async (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** @description One write in a bulk put. */
export type KVBulkPut = {
	expirationTtl?: number
	key: string
	value: string
}

/**
 * @description Bulk calls, where the backend has them. The REST API has all three; a Workers binding has
 * multi-key `get` only. Each call stays within Cloudflare's per-request limits (see `BULK`).
 */
export type KVBulkOps = {
	/** @description Deletes keys; returns the keys Cloudflare reported as not deleted. */
	deleteMany(keys: string[]): Promise<string[]>
	/** @description Reads keys; `null` for missing ones, in the order asked. */
	getMany(keys: string[]): Promise<(null | string)[]>
	/** @description Writes values; returns the keys Cloudflare reported as not written. */
	putMany(entries: KVBulkPut[]): Promise<string[]>
}

/**
 * @description A namespace whose bulk calls are chunked to Cloudflare's limits and retried; they
 * throw on failure.
 */
export type RetryingKVNamespace = KVNamespaceLike & {
	deleteMany(keys: string[]): Promise<void>
	getMany(keys: string[]): Promise<(null | string)[]>
	putMany(entries: KVBulkPut[]): Promise<void>
}

/**
 * @description Cloudflare's bulk limits: 100 keys per read, 10,000 keys per write or delete, and 100 MB per
 * write request (chunks stay well under it). Every key is still billed as its own operation.
 */
const BULK = { bytes: 50 * 1024 * 1024, read: 100, write: 10_000 }

const chunkBy = <T>(
	items: T[],
	max: number,
	size: (item: T) => number = () => 0,
	maxSize = Infinity,
): T[][] => {
	const chunks: T[][] = []
	let current: T[] = []
	let bytes = 0
	for (const item of items) {
		const itemSize = size(item)
		if (current.length > 0 && (current.length >= max || bytes + itemSize > maxSize)) {
			chunks.push(current)
			current = []
			bytes = 0
		}
		current.push(item)
		bytes += itemSize
	}
	if (current.length > 0) {
		chunks.push(current)
	}
	return chunks
}

/**
 * @description Wraps a namespace so each call is retried on rate limits and transient failures, and adds bulk
 * calls (falling back to one call per key where the namespace has none). A bulk write that
 * reports some keys as unwritten is retried for those keys only.
 */
export const withKVRetries = (
	ns: KVNamespaceLike & Partial<KVBulkOps>,
	options: {
		retries?: number
		retryDelayMs?: number
		sleep?: (ms: number) => Promise<unknown>
	} = {},
): RetryingKVNamespace => {
	const retries = Math.max(0, options.retries ?? 3)
	const base = Math.max(0, options.retryDelayMs ?? 250)
	const wait = options.sleep ?? sleep
	const backoff = (attempt: number) => Math.min(2000, base * 2 ** attempt) * (0.5 + Math.random())
	const retrying = async <T>(fn: () => Promise<T>): Promise<T> => {
		for (let attempt = 0; ; attempt++) {
			try {
				return await fn()
			} catch (error) {
				if (attempt >= retries || !isRetryableKVError(error)) {
					throw error
				}
				const retryAfter = error instanceof CloudflareKVError ? error.retryAfterMs : undefined
				await wait(retryAfter ?? backoff(attempt))
			}
		}
	}
	/** @description Runs a bulk write, then retries just the keys it reports as failed. */
	const bulkWrite = async <T>(
		what: string,
		items: T[],
		keyOf: (item: T) => string,
		call: (items: T[]) => Promise<string[]>,
	) => {
		let pending = items
		for (let attempt = 0; ; attempt++) {
			const failed = new Set(await retrying(async () => call(pending)))
			if (failed.size === 0) {
				return
			}
			pending = pending.filter((item) => failed.has(keyOf(item)))
			if (attempt >= retries) {
				const sample = [...failed].slice(0, 5).join(', ')
				throw new CloudflareKVError(
					`[payload-kv] Cloudflare KV bulk ${what} failed for ${failed.size} key(s): ${sample}`,
					207,
				)
			}
			await wait(backoff(attempt))
		}
	}
	const single: KVNamespaceLike = {
		delete: async (key) => retrying(async () => ns.delete(key)),
		get: async (key, type) => retrying(async () => ns.get(key, type)),
		list: async (listOptions) => retrying(async () => ns.list(listOptions)),
		put: async (key, value, putOptions) => retrying(async () => ns.put(key, value, putOptions)),
	}
	const putOptions = (e: KVBulkPut) =>
		e.expirationTtl ? { expirationTtl: e.expirationTtl } : undefined
	return {
		...single,
		async deleteMany(keys) {
			const { deleteMany } = ns
			if (!deleteMany) {
				await Promise.all(keys.map(async (key) => single.delete(key)))
				return
			}
			await Promise.all(
				chunkBy(keys, BULK.write).map(async (chunk) =>
					bulkWrite(
						'delete',
						chunk,
						(k) => k,
						async (c) => deleteMany.call(ns, c),
					),
				),
			)
		},
		async getMany(keys) {
			const { getMany } = ns
			if (!getMany) {
				return Promise.all(keys.map(async (key) => single.get(key, 'text')))
			}
			const chunks = await Promise.all(
				chunkBy(keys, BULK.read).map(async (chunk) =>
					retrying(async () => getMany.call(ns, chunk)),
				),
			)
			return chunks.flat()
		},
		async putMany(entries) {
			const { putMany } = ns
			if (!putMany) {
				await Promise.all(entries.map(async (e) => single.put(e.key, e.value, putOptions(e))))
				return
			}
			const chunks = chunkBy(
				entries,
				BULK.write,
				(e) => e.key.length + e.value.length * 3 + 64,
				BULK.bytes,
			)
			await Promise.all(
				chunks.map(async (chunk) =>
					bulkWrite(
						'put',
						chunk,
						(e) => e.key,
						async (c) => putMany.call(ns, c),
					),
				),
			)
		},
	}
}

/**
 * @description Adds multi-key reads to a Workers KV binding (`get(keys[])`, up to 100 keys, one subrequest).
 * Runtimes without it (they'd treat the array as one key) fall back to a read per key.
 */
export const bindingWithBulkGet = (
	binding: KVNamespaceLike,
): KVNamespaceLike & Pick<KVBulkOps, 'getMany'> => {
	let native = true
	const multiGet = binding.get as unknown as (keys: string[], type: 'text') => Promise<unknown>
	return {
		delete: async (key) => binding.delete(key),
		get: async (key, type) => binding.get(key, type),
		async getMany(keys) {
			if (native) {
				try {
					const found = await multiGet.call(binding, keys, 'text')
					if (
						found instanceof Map ||
						(found &&
							typeof (found as Map<string, unknown>).get === 'function' &&
							typeof (found as Map<string, unknown>).has === 'function')
					) {
						const map = found as Map<string, null | string>
						return keys.map((key) => map.get(key) ?? null)
					}
				} catch (error) {
					if (!(error instanceof TypeError)) {
						throw error
					}
				}
				native = false
			}
			return Promise.all(keys.map(async (key) => binding.get(key, 'text')))
		},
		list: async (listOptions) => binding.list(listOptions),
		put: async (key, value, putOptions) => binding.put(key, value, putOptions),
	}
}

/** @description Builds a namespace-like client on top of the Cloudflare REST API. */
export const cloudflareKVRestNamespace = (options: {
	accountId: string
	apiBaseUrl?: string
	apiToken: string
	fetch?: typeof fetch
	namespaceId: string
}): KVBulkOps & KVNamespaceLike => {
	const base = `${options.apiBaseUrl ?? 'https://api.cloudflare.com/client/v4'}/accounts/${options.accountId}/storage/kv/namespaces/${options.namespaceId}`
	const rawFetch = options.fetch ?? fetch
	const doFetch = async (url: string, init: RequestInit): Promise<Response> => {
		try {
			return await rawFetch(url, init)
		} catch (error) {
			throw new CloudflareKVError(
				`[payload-kv] Cloudflare KV request failed: ${(error as Error)?.message ?? error}`,
				0,
			)
		}
	}
	const fail = async (what: string, res: Response): Promise<never> => {
		// Retry-After in seconds, when Cloudflare sends one (capped: a request shouldn't hang for long)
		const header = res.headers?.get?.('retry-after')
		const seconds =
			header === null || header === undefined || header === '' ? Number.NaN : Number(header)
		const retryAfterMs =
			Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds, 10) * 1000 : undefined
		throw new CloudflareKVError(
			`[payload-kv] Cloudflare KV ${what} failed (${res.status}): ${await res.text()}`,
			res.status,
			retryAfterMs,
		)
	}
	const headers = { authorization: `Bearer ${options.apiToken}` }
	const json = { ...headers, 'content-type': 'application/json' }
	const enc = encodeURIComponent
	/** @description Keys a bulk write or delete reports as not done (Cloudflare asks to retry those). */
	const unsuccessful = async (res: Response): Promise<string[]> => {
		const body = (await res.json()) as { result?: { unsuccessful_keys?: string[] } | null }
		return body.result?.unsuccessful_keys ?? []
	}
	return {
		async delete(key) {
			const res = await doFetch(`${base}/values/${enc(key)}`, { headers, method: 'DELETE' })
			if (!res.ok && res.status !== 404) {
				await fail('delete', res)
			}
		},
		async deleteMany(keys) {
			const res = await doFetch(`${base}/bulk/delete`, {
				body: JSON.stringify(keys),
				headers: json,
				method: 'POST',
			})
			if (!res.ok) {
				await fail('bulk delete', res)
			}
			return unsuccessful(res)
		},
		async get(key) {
			const res = await doFetch(`${base}/values/${enc(key)}`, { headers })
			if (res.status === 404) {
				return null
			}
			if (!res.ok) {
				await fail('get', res)
			}
			return res.text()
		},
		async getMany(keys) {
			const res = await doFetch(`${base}/bulk/get`, {
				body: JSON.stringify({ keys, type: 'text' }),
				headers: json,
				method: 'POST',
			})
			if (!res.ok) {
				await fail('bulk get', res)
			}
			const body = (await res.json()) as { result?: { values?: Record<string, unknown> } | null }
			const values = body.result?.values ?? {}
			// Missing keys come back as null
			return keys.map((key) => {
				const value = values[key]
				return value === null || value === undefined
					? null
					: typeof value === 'string'
						? value
						: JSON.stringify(value)
			})
		},
		async list({ cursor, limit = 1000, prefix }) {
			const params = new URLSearchParams({ limit: String(limit) })
			if (prefix) {
				params.set('prefix', prefix)
			}
			if (cursor) {
				params.set('cursor', cursor)
			}
			const res = await doFetch(`${base}/keys?${params}`, { headers })
			if (!res.ok) {
				await fail('list', res)
			}
			const body = (await res.json()) as {
				result: { name: string }[]
				result_info?: { cursor?: string }
			}
			const next = body.result_info?.cursor
			return { cursor: next || undefined, keys: body.result, list_complete: !next }
		},
		async put(key, value, putOptions = {}) {
			const params = new URLSearchParams()
			if (putOptions.expiration) {
				params.set('expiration', String(putOptions.expiration))
			}
			if (putOptions.expirationTtl) {
				params.set('expiration_ttl', String(putOptions.expirationTtl))
			}
			const qs = params.size > 0 ? `?${params}` : ''
			const res = await doFetch(`${base}/values/${enc(key)}${qs}`, {
				body: value,
				headers,
				method: 'PUT',
			})
			if (!res.ok) {
				await fail('put', res)
			}
		},
		async putMany(entries) {
			const body = entries.map((e) =>
				e.expirationTtl
					? { expiration_ttl: e.expirationTtl, key: e.key, value: e.value }
					: { key: e.key, value: e.value },
			)
			const res = await doFetch(`${base}/bulk`, {
				body: JSON.stringify(body),
				headers: json,
				method: 'PUT',
			})
			if (!res.ok) {
				await fail('bulk put', res)
			}
			return unsuccessful(res)
		},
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
	const now = ('now' in options && options.now) || (() => Date.now())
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
		recent.delete(key) // Re-insert to keep Map order = recency
		recent.set(key, { raw, until: Date.now() + ryw.seconds * 1000 })
		if (recent.size > ryw.maxKeys) {
			recent.delete(recent.keys().next().value!)
		}
	}
	const getRaw = async (key: string): Promise<null | string> => {
		const hit = recentHit(key)
		return hit === undefined ? ns.get(key, 'text') : hit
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
	const parse = (raw: null | string): StoredEntry | undefined => {
		if (raw === null) {
			return undefined
		}
		try {
			const parsed = JSON.parse(raw) as StoredEntry
			return parsed && typeof parsed === 'object' && 't' in parsed ? parsed : { t: 'str', v: raw }
		} catch {
			return { t: 'str', v: raw }
		}
	}
	const toPut = (key: string, entry: StoredEntry): KVBulkPut => {
		// A relative TTL (not an absolute expiration) so clock skew can't push it under Cloudflare's
		// Minimum. Shorter TTLs are stored with the minimum: reads already treat the key as gone at
		// Its exact expiry (`e`), and Cloudflare removes it shortly after.
		const put: KVBulkPut = { key, value: JSON.stringify(entry) }
		if (entry.e !== undefined) {
			put.expirationTtl = Math.max(CF_MIN_TTL_MS / 1000, Math.ceil((entry.e - now()) / 1000))
		}
		return put
	}
	const engine = createEngine(
		{
			delete: async (key) => {
				await ns.delete(key)
				remember(key, null)
			},
			get: async (key) => parse(await getRaw(key)),
			getMany: async (keys) => {
				const raws = keys.map(recentHit)
				const missing = keys.filter((_, i) => raws[i] === undefined)
				if (missing.length > 0) {
					const fetched = await ns.getMany(missing)
					let j = 0
					raws.forEach((raw, i) => {
						if (raw === undefined) {
							raws[i] = fetched[j++]
						}
					})
				}
				return raws.map((raw) => parse(raw ?? null))
			},
			list: async (prefix) => {
				const out: string[] = []
				let cursor: string | undefined
				do {
					const page = await ns.list({ cursor, prefix })
					out.push(...page.keys.map((k) => k.name))
					cursor = page.list_complete ? undefined : page.cursor
				} while (cursor)
				return out
			},
			put: async (key, entry) => {
				const put = toPut(key, entry)
				await ns.put(key, put.value, put.expirationTtl ? { expirationTtl: put.expirationTtl } : {})
				remember(key, put.value)
			},
			// A batch's changes go out as one bulk write and one bulk delete (REST API), instead of a
			// Request per key: Cloudflare's API allows 1,200 requests per 5 minutes per token.
			writeMany: async (puts, deletes) => {
				const entries = puts.map(([key, entry]) => toPut(key, entry))
				const [wrote, deleted] = await Promise.allSettled([
					entries.length > 0 ? ns.putMany(entries) : undefined,
					deletes.length > 0 ? ns.deleteMany(deletes) : undefined,
				])
				if (wrote.status === 'fulfilled') {
					entries.forEach((e) => {
						remember(e.key, e.value)
					})
				}
				if (deleted.status === 'fulfilled') {
					deletes.forEach((key) => {
						remember(key, null)
					})
				}
				for (const result of [wrote, deleted]) {
					if (result.status === 'rejected') {
						throw result.reason
					}
				}
			},
		},
		now,
	)
	// Batches run one at a time within this process so emulated structures (index sets, counters)
	// Are not clobbered by concurrent read-modify-writes. Other isolates/instances can still race.
	let queue: Promise<unknown> = Promise.resolve()
	const serial = async <T>(fn: () => Promise<T>): Promise<T> => {
		const result = queue.then(fn)
		queue = result.catch(() => {})
		return result
	}
	return {
		capabilities: { atomic: false, consistency: 'eventual', minTTLSeconds: 60 },
		exec: async (commands) => serial(async () => engine.exec(commands)),
		keys: async (prefix) => serial(async () => engine.keys(prefix)),
		name: 'cloudflare-kv',
	}
}
