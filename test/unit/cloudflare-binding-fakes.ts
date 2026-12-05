import type { KVNamespaceLike } from '../../src/drivers/cloudflare.js'

/** @description A binding with no-op writes and an empty listing; `get` is the part under test. */
export const bindingWithGet = (get: KVNamespaceLike['get']): KVNamespaceLike => ({
	delete: async () => {},
	get,
	list: async () => ({ keys: [], list_complete: true }),
	put: async () => {},
})

/**
 * @description An older Workers runtime without multi-key get: an array is taken as one (missing)
 * key. Every key it is asked for is recorded in `seen`.
 */
export const singleKeyBinding = (data: Map<string, string>) => {
	const seen: unknown[] = []
	const binding = bindingWithGet(async (key: unknown) => {
		seen.push(key)
		return typeof key === 'string' ? (data.get(key) ?? null) : null
	})
	return { binding, seen }
}

/** @description A runtime that rejects an array key with a TypeError, and answers 'v' otherwise. */
export const stringKeyBinding = (): KVNamespaceLike =>
	bindingWithGet(async (key: unknown) => {
		if (typeof key !== 'string') {
			throw new TypeError('key must be a string')
		}
		return 'v'
	})

export type Op = 'delete' | 'get' | 'list' | 'put'

/**
 * @description A Workers KV binding over a Map whose calls can be made to fail: `failures(op, key, attempt)`
 * returns the error for that attempt (attempts count per op and key), or nothing to let it through.
 */
export const flakyBinding = (
	failures: (op: Op, key: string, attempt: number) => Error | undefined,
) => {
	const data = new Map<string, string>()
	const attempts = new Map<string, number>()
	const calls: { key: string; ok: boolean; op: Op }[] = []
	const attempt = (op: Op, key: string) => {
		const n = (attempts.get(`${op} ${key}`) ?? 0) + 1
		attempts.set(`${op} ${key}`, n)
		const error = failures(op, key, n)
		calls.push({ key, ok: !error, op })
		if (error) {
			throw error
		}
	}
	const binding: KVNamespaceLike = {
		delete: async (key) => {
			attempt('delete', key)
			data.delete(key)
		},
		get: async (key) => {
			attempt('get', key)
			return data.get(key) ?? null
		},
		list: async ({ prefix = '' }) => {
			attempt('list', prefix)
			return {
				keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
				list_complete: true,
			}
		},
		put: async (key, value) => {
			attempt('put', key)
			data.set(key, value)
		},
	}
	const count = (op: Op, key?: string) =>
		calls.filter((c) => c.op === op && (key === undefined || c.key === key)).length
	return { binding, calls, count, data }
}

/**
 * @description A `flakyBinding` failure plan: calls to any of `ops` fail with `error()` on their first
 * `times` attempts (every attempt by default).
 */
export const failing =
	(ops: readonly Op[], error: () => Error, times = Number.POSITIVE_INFINITY) =>
	(op: Op, _key: string, attempt: number): Error | undefined =>
		ops.includes(op) && attempt <= times ? error() : undefined

/**
 * @description A `flakyBinding` failure plan modelling Cloudflare's ~1 write/s per key: the first write
 * of each key in every batch is refused. Call `startBatch(n)` before each batch.
 */
export const perKeyWriteLimit = (error: () => Error) => {
	let batch = 0
	const seen = new Set<string>()
	const failures = (op: Op, key: string): Error | undefined => {
		if (op !== 'put' || seen.has(`${batch} ${key}`)) {
			return undefined
		}
		seen.add(`${batch} ${key}`)
		return error()
	}
	const startBatch = (n: number) => {
		batch = n
	}
	return { failures, startBatch }
}

export const rateLimited = () => new Error('KV PUT failed: 429 Too Many Requests')
export const quota = () =>
	new Error(
		'KV PUT failed: 429 {"errors":[{"code":10048,"message":"your account has reached the free usage limit for this operation for today"}]}',
	)
