import { CloudflareKVError } from './cloudflare-types.js'
import type {
	KVBulkOps,
	KVBulkPut,
	KVNamespaceLike,
	RetryingKVNamespace,
} from './cloudflare-types.js'

/**
 * @description The free plan's daily operation quota: retrying won't help until it resets (00:00
 * UTC).
 */
const QUOTA = /free usage limit|\b10048\b/iu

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
	return /\b429\b|too many requests/iu.test(message)
}

const sleep = async (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms)
	})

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

const putOptions = (e: KVBulkPut) =>
	e.expirationTtl ? { expirationTtl: e.expirationTtl } : undefined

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
		for (let attempt = 0; ; attempt += 1) {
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
		for (let attempt = 0; ; attempt += 1) {
			const batch = pending
			const failed = new Set(await retrying(async () => call(batch)))
			if (failed.size === 0) {
				return
			}
			pending = batch.filter((item) => failed.has(keyOf(item)))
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
		put: async (key, value, opts) => retrying(async () => ns.put(key, value, opts)),
	}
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
