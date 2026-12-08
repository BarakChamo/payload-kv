import { describe, expect, test } from 'vitest'

import type { KVNamespaceLike } from '../../src/drivers/cloudflare.js'
import {
	cloudflareKVDriver,
	CloudflareKVError,
	isRetryableKVError,
	withKVRetries,
} from '../../src/drivers/cloudflare.js'
import { defined } from '../../src/utils/invariant.js'
import {
	failing,
	flakyBinding,
	perKeyWriteLimit,
	quota,
	rateLimited,
} from './cloudflare-binding-fakes.js'
import { httpError as error, ok, restAPI, scriptedRest as rest } from './cloudflare-fakes.js'

// Tiny delays keep the suite fast; the backoff itself is tested separately
const fast = { readYourWrites: false as const, retryDelayMs: 1 }

// @lat: [[tests#Unit tests#Cloudflare retry classification]]
describe('which errors are retried', () => {
	test('rate limits, server errors and network failures are; the daily quota and client errors are not', () => {
		expect(isRetryableKVError(rateLimited())).toBe(true)
		expect(isRetryableKVError(new Error('Too Many Requests'))).toBe(true)
		expect(isRetryableKVError(new CloudflareKVError('x', 429))).toBe(true)
		expect(isRetryableKVError(new CloudflareKVError('x', 503))).toBe(true)
		expect(isRetryableKVError(new CloudflareKVError('network', 0))).toBe(true)

		expect(isRetryableKVError(quota())).toBe(false)
		expect(isRetryableKVError(new CloudflareKVError('… free usage limit …', 429))).toBe(false)
		expect(isRetryableKVError(new CloudflareKVError('bad key', 400))).toBe(false)
		expect(isRetryableKVError(new CloudflareKVError('forbidden', 403))).toBe(false)
		expect(isRetryableKVError(new Error('KV PUT failed: 400 Invalid key'))).toBe(false)
	})
})

// @lat: [[tests#Unit tests#Cloudflare binding retries]]
describe('Workers binding', () => {
	test('a write rate-limited twice succeeds on the third attempt', async () => {
		const kv = flakyBinding(failing(['put'], rateLimited, 2))
		const d = cloudflareKVDriver({ binding: kv.binding, ...fast })
		await expect(d.exec([['set', 'k', 'v']])).resolves.toStrictEqual(['OK'])
		expect(kv.count('put', 'k')).toBe(3)
		await expect(d.exec([['get', 'k']])).resolves.toStrictEqual(['v'])
	})

	test('reads, deletes and key listing are retried too', async () => {
		const kv = flakyBinding(failing(['delete', 'get', 'list'], rateLimited, 1))
		const d = cloudflareKVDriver({ binding: kv.binding, ...fast })
		await d.exec([
			['set', 'p:a', 'x'],
			['set', 'p:b', 'y'],
		])
		await expect(d.exec([['get', 'p:a']])).resolves.toStrictEqual(['x'])
		await expect(d.keys('p:')).resolves.toStrictEqual(['p:a', 'p:b'])
		await d.exec([['del', 'p:a']])
		expect(kv.count('delete', 'p:a')).toBe(2)
		expect(kv.count('list')).toBe(2)
		expect(kv.data.has('p:a')).toBe(false)
	})

	test('the daily free-plan quota fails right away (no point retrying until it resets)', async () => {
		const kv = flakyBinding(failing(['put'], quota))
		const d = cloudflareKVDriver({ binding: kv.binding, ...fast })
		await expect(d.exec([['set', 'k', 'v']])).rejects.toThrow(/free usage limit/u)
		expect(kv.count('put', 'k')).toBe(1)
	})

	test('other errors fail right away', async () => {
		const kv = flakyBinding(failing(['put'], () => new Error('KV PUT failed: 400 Invalid key')))
		const d = cloudflareKVDriver({ binding: kv.binding, ...fast })
		await expect(d.exec([['set', 'k', 'v']])).rejects.toThrow(/Invalid key/u)
		expect(kv.count('put', 'k')).toBe(1)
	})

	test('gives up after `retries` and reports the error', async () => {
		const kv = flakyBinding(failing(['put'], rateLimited))
		await expect(
			cloudflareKVDriver({ binding: kv.binding, ...fast }).exec([['set', 'a', 'v']]),
		).rejects.toThrow(/429/u)
		// Default: 3 retries
		expect(kv.count('put', 'a')).toBe(4)
		await expect(
			cloudflareKVDriver({ binding: kv.binding, ...fast, retries: 1 }).exec([['set', 'b', 'v']]),
		).rejects.toThrow(/429/u)
		expect(kv.count('put', 'b')).toBe(2)
		await expect(
			cloudflareKVDriver({ binding: kv.binding, ...fast, retries: 0 }).exec([['set', 'c', 'v']]),
		).rejects.toThrow(/429/u)
		expect(kv.count('put', 'c')).toBe(1)
	})

	test('a burst of increments under per-key rate limits keeps the counter, its index and the sync mark together', async () => {
		// Cloudflare allows ~1 write/s per key: here the first write of each key in every batch is refused
		const limit = perKeyWriteLimit(rateLimited)
		const kv = flakyBinding(limit.failures)
		const d = cloudflareKVDriver({ binding: kv.binding, ...fast })
		for (let i = 1; i <= 5; i += 1) {
			limit.startBatch(i)
			// Two documents sharing the collection-wide index and dirty keys
			const id = String(i % 2)
			// Documents 1, 0, 1, 0, 1: each increment returns that document's new count
			await expect(
				d.exec([
					[
						'script',
						'incr',
						[`f:posts:${id}:views`, 'i:posts:views', 'd:posts:views'],
						[id, 1, 0, '', ''],
					],
				]),
			).resolves.toStrictEqual([String(Math.ceil(i / 2))])
		}
		await expect(
			d.exec([
				['get', 'f:posts:1:views'],
				['get', 'f:posts:0:views'],
				['zmscore', 'i:posts:views', '1', '0'],
				['smembers', 'd:posts:views'],
			]),
		).resolves.toStrictEqual(['3', '2', [3, 2], ['1', '0']])
		// The limit really was hit
		expect(kv.calls.some((c) => !c.ok)).toBe(true)
	})
})

// @lat: [[tests#Unit tests#Cloudflare REST retries]]
describe('REST API', () => {
	test('429 and 5xx answers are retried, and succeed when the API recovers', async () => {
		const { calls, ns } = rest([() => error(429), () => error(503), () => ok()])
		await withKVRetries(ns, { retryDelayMs: 1 }).put('k', 'v')
		expect(calls).toStrictEqual(['PUT k', 'PUT k', 'PUT k'])
	})

	test('network failures are retried', async () => {
		const { calls, ns } = rest([
			() => {
				throw new TypeError('fetch failed')
			},
			() => ok('v'),
		])
		await expect(withKVRetries(ns, { retryDelayMs: 1 }).get('k', 'text')).resolves.toBe('v')
		expect(calls).toHaveLength(2)
	})

	test('the daily quota and client errors are not retried', async () => {
		const quotaBody =
			'{"result":null,"errors":[{"code":10048,"message":"your account has reached the free usage limit for this operation for today"}]}'
		const a = rest([() => error(429, quotaBody)])
		await expect(withKVRetries(a.ns, { retryDelayMs: 1 }).put('k', 'v')).rejects.toThrow(
			/free usage limit/u,
		)
		expect(a.calls).toHaveLength(1)
		const b = rest([() => error(400, 'invalid key')])
		await expect(withKVRetries(b.ns, { retryDelayMs: 1 }).put('k', 'v')).rejects.toBeInstanceOf(
			CloudflareKVError,
		)
		expect(b.calls).toHaveLength(1)
	})

	test('Retry-After is honoured (and capped)', async () => {
		const waits: number[] = []
		const sleep = async (ms: number) => {
			waits.push(ms)
		}
		const { ns } = rest([
			() => error(429, 'slow down', { 'retry-after': '2' }),
			() => error(429, 'slow down', { 'retry-after': '120' }),
			() => ok(),
		])
		await withKVRetries(ns, { sleep }).put('k', 'v')
		expect(waits).toStrictEqual([2000, 10_000])
	})

	test('a missing key is still a plain miss, not an error', async () => {
		const { calls, ns } = rest([() => error(404, 'not found')])
		await expect(withKVRetries(ns, { retryDelayMs: 1 }).get('k', 'text')).resolves.toBeNull()
		expect(calls).toHaveLength(1)
	})

	test('the driver retries over REST end to end', async () => {
		const api = restAPI({ throttleWrites: 1 })
		const d = cloudflareKVDriver({
			accountId: 'acc',
			apiToken: 'token',
			fetch: api.fetch,
			namespaceId: 'ns',
			...fast,
		})
		await expect(d.exec([['set', 'k', 'v']])).resolves.toStrictEqual(['OK'])
		expect(api.routes().filter((route) => route === 'bulk put')).toHaveLength(2)
	})
})

// @lat: [[tests#Unit tests#Retry backoff]]
describe('backoff', () => {
	test('delays double from `retryDelayMs`, with jitter, capped at 2s', async () => {
		const waits: number[] = []
		const alwaysLimited: KVNamespaceLike = {
			delete: async () => {},
			get: async () => {
				throw rateLimited()
			},
			list: async () => ({ keys: [], list_complete: true }),
			put: async () => {},
		}
		const ns = withKVRetries(alwaysLimited, {
			retries: 5,
			retryDelayMs: 400,
			sleep: async (ms) => {
				waits.push(ms)
			},
		})
		await expect(ns.get('k', 'text')).rejects.toThrow(/429/u)
		expect(waits).toHaveLength(5)
		const bases = [400, 800, 1600, 2000, 2000]
		for (const [i, ms] of waits.entries()) {
			const base = defined(bases[i], `the base delay of retry ${i + 1}`)
			expect(ms).toBeGreaterThanOrEqual(base * 0.5)
			expect(ms).toBeLessThanOrEqual(base * 1.5)
		}
	})
})
