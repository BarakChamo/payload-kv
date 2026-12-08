import { describe, expect, onTestFinished, test, vi } from 'vitest'

import type { KVNamespaceLike } from '../../src/drivers/cloudflare.js'
import { cloudflareKVDriver } from '../../src/drivers/cloudflare.js'
import { memoryDriver } from '../../src/drivers/memory.js'
import { upstashDriver, vercelKVDriver } from '../../src/drivers/upstash.js'
import { kvCounter } from '../../src/index.js'
import { defined } from '../../src/utils/invariant.js'
import { hangingFetch, requestBody, upstashOK } from './drivers-fakes.js'

/** @description A Workers KV binding over a Map that records every billed write. */
const recordingBinding = () => {
	const data = new Map<string, string>()
	const puts: {
		key: string
		options?: { expiration?: number; expirationTtl?: number } | undefined
	}[] = []
	const deletes: string[] = []
	const binding: KVNamespaceLike = {
		delete: async (key) => {
			deletes.push(key)
			data.delete(key)
		},
		get: async (key) => data.get(key) ?? null,
		list: async ({ prefix = '' }) => ({
			keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
			list_complete: true,
		}),
		put: async (key, value, options) => {
			puts.push({ key, options })
			data.set(key, value)
		},
	}
	return { binding, deletes, puts }
}

/** @description A unique guard on `e:code:A` for document `id`. */
const uniqueCode = (id: string) => ({
	docPrefix: 'doc:',
	id,
	key: 'e:code:A',
	type: 'unique' as const,
})

// @lat: [[tests#Unit tests#Guarded writes]]
describe('guarded writes (engine)', () => {
	test('writes run only when every guard holds, and report the failed guards', async () => {
		const d = memoryDriver()
		// Key must not exist: passes, writes
		await expect(
			d.exec([
				[
					'guarded',
					[{ key: 'doc:1', type: 'equals', value: null }],
					[
						['set', 'doc:1', 'v1'],
						['sadd', 'idx', '1'],
					],
				],
			]),
		).resolves.toStrictEqual([[]])
		// Stale expectation: nothing is written
		await expect(
			d.exec([
				['guarded', [{ key: 'doc:1', type: 'equals', value: 'v0' }], [['set', 'doc:1', 'v2']]],
			]),
		).resolves.toStrictEqual([[0]])
		await expect(d.exec([['get', 'doc:1']])).resolves.toStrictEqual(['v1'])
		// Current value: passes
		await expect(
			d.exec([
				['guarded', [{ key: 'doc:1', type: 'equals', value: 'v1' }], [['set', 'doc:1', 'v2']]],
			]),
		).resolves.toStrictEqual([[]])
	})

	test('unique guards ignore the document itself and members whose document is gone', async () => {
		const d = memoryDriver()
		await d.exec([
			['sadd', 'e:code:A', '1', 'ghost'],
			['set', 'doc:1', '{}'],
		])
		// Itself + a stale entry
		await expect(d.exec([['guarded', [uniqueCode('1')], []]])).resolves.toStrictEqual([[]])
		// Taken by doc 1
		await expect(d.exec([['guarded', [uniqueCode('2')], []]])).resolves.toStrictEqual([[0]])
		await d.exec([['zadd', 'z:seq', 7, '1']])
		await expect(
			d.exec([
				['guarded', [{ docPrefix: 'doc:', id: '2', key: 'z:seq', score: 7, type: 'unique' }], []],
			]),
		).resolves.toStrictEqual([[0]])
		await expect(
			d.exec([
				['guarded', [{ docPrefix: 'doc:', id: '2', key: 'z:seq', score: 8, type: 'unique' }], []],
			]),
		).resolves.toStrictEqual([[]])
	})
})

// @lat: [[tests#Unit tests#Cloudflare minimal writes]]
describe('cloudflare driver', () => {
	test('TTLs under 60s are stored with the 60s minimum (so Cloudflare still removes the key)', async () => {
		const { binding, puts } = recordingBinding()
		const d = cloudflareKVDriver({ binding })
		await d.exec([['set', 'short', 'v', { ex: 5 }]])
		await d.exec([['set', 'long', 'v', { ex: 3600 }]])
		await d.exec([['set', 'forever', 'v']])
		const ttl = (key: string) => puts.find((p) => p.key === key)?.options?.expirationTtl
		expect(ttl('short')).toBe(60)
		expect(ttl('long')).toBeGreaterThanOrEqual(3599)
		expect(ttl('forever')).toBeUndefined()
	})

	test('commands that change nothing are not written (each write is billed)', async () => {
		const { binding, deletes, puts } = recordingBinding()
		const d = cloudflareKVDriver({ binding, readYourWrites: false })
		await d.exec([
			['sadd', 's', 'a'],
			['zadd', 'z', 1, 'a'],
			['set', 'k', 'v'],
		])
		expect(puts).toHaveLength(3)
		await d.exec([
			['sadd', 's', 'a'],
			['zadd', 'z', 1, 'a'],
			['set', 'k', 'v'],
			['srem', 's', 'nope'],
			['zrem', 'z', 'nope'],
			['del', 'missing'],
		])
		expect(puts).toHaveLength(3)
		expect(deletes).toHaveLength(0)
		await d.exec([['sadd', 's', 'b']])
		expect(puts).toHaveLength(4)
	})

	test('expired entries read as missing but are never deleted (a stale read could hit a fresh write)', async () => {
		const { binding, deletes } = recordingBinding()
		let clock = 1_000_000
		const d = cloudflareKVDriver({ binding, now: () => clock, readYourWrites: false })
		await d.exec([['set', 'lock', 'old', { ex: 5 }]])
		clock += 6000
		await expect(d.exec([['get', 'lock']])).resolves.toStrictEqual([null])
		await expect(d.keys('')).resolves.toStrictEqual([])
		// Cloudflare removes it through expirationTtl
		expect(deletes).toHaveLength(0)
	})
})

// @lat: [[tests#Unit tests#Upstash retries and timeouts]]
describe('upstash driver', () => {
	test('retries a failed request when the batch is safe to repeat', async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockRejectedValueOnce(new TypeError('fetch failed'))
			.mockResolvedValueOnce(new Response('busy', { status: 503 }))
			.mockResolvedValueOnce(upstashOK(['v']))
		const d = upstashDriver({ fetch, token: 't', url: 'http://upstash.test' })
		await expect(d.exec([['get', 'k']])).resolves.toStrictEqual(['v'])
		expect(fetch).toHaveBeenCalledTimes(3)
	})

	test('never retries increments, pushes, SET NX or scripts (the first attempt may have been applied)', async () => {
		for (const cmd of [
			['incrby', 'n', 1],
			['lpush', 'l', 'x'],
			['set', 'k', 'v', { nx: true }],
			['script', 'incr', ['n', '', ''], ['1', 1, 0, '', '']],
		] as const) {
			const fetch = vi
				.fn<typeof globalThis.fetch>()
				.mockRejectedValue(new TypeError('fetch failed'))
			const d = upstashDriver({ fetch, token: 't', url: 'http://upstash.test' })
			await expect(d.exec([cmd as never])).rejects.toThrow(/request failed/u)
			expect(fetch).toHaveBeenCalledTimes(1)
		}
	})

	test('aborts a request that takes longer than `timeout`', async () => {
		const d = upstashDriver({
			fetch: hangingFetch,
			retries: 0,
			timeout: 50,
			token: 't',
			url: 'http://upstash.test',
		})
		await expect(d.exec([['get', 'k']])).rejects.toThrow(/request failed/u)
	})

	test('guarded writes are sent as one script with every argument as a string', async () => {
		let body: unknown
		const d = upstashDriver({
			fetch: (async (_url: string, init?: RequestInit) => {
				body = requestBody(init)
				return upstashOK([[]])
			}) as typeof fetch,
			token: 't',
			url: 'http://upstash.test',
		})
		await expect(
			d.exec([
				[
					'guarded',
					[{ docPrefix: 'd:', id: '1', key: 'z', score: 0.1, type: 'unique' }],
					[['zadd', 'z', 0.30000000000000004, '1']],
				],
			]),
		).resolves.toStrictEqual([[]])
		const [[op, , numKeys, guards, commands]] = body as [[string, string, number, string, string]]
		expect(op).toBe('EVAL')
		expect(numKeys).toBe(0)
		expect(JSON.parse(guards)).toStrictEqual([
			{ docPrefix: 'd:', id: '1', key: 'z', score: '0.1', type: 'unique' },
		])
		expect(JSON.parse(commands)).toStrictEqual([['ZADD', 'z', '0.30000000000000004', '1']])
	})

	test('vercelKVDriver takes url and token from one complete pair', async () => {
		onTestFinished(() => {
			vi.unstubAllEnvs()
		})
		const pairs = [
			[
				{
					KV_REST_API_URL: 'http://kv.test',
					UPSTASH_REDIS_REST_TOKEN: 'u',
					UPSTASH_REDIS_REST_URL: 'http://up.test',
				},
				'http://up.test/pipeline',
				'Bearer u',
			],
			[
				{
					KV_REST_API_TOKEN: 'k',
					KV_REST_API_URL: 'http://kv.test',
					UPSTASH_REDIS_REST_TOKEN: 'u',
					UPSTASH_REDIS_REST_URL: 'http://up.test',
				},
				'http://kv.test/pipeline',
				'Bearer k',
			],
		] as const
		for (const [vars, url, auth] of pairs) {
			for (const k of [
				'KV_REST_API_URL',
				'KV_REST_API_TOKEN',
				'UPSTASH_REDIS_REST_URL',
				'UPSTASH_REDIS_REST_TOKEN',
			]) {
				vi.stubEnv(k, (vars as Record<string, string>)[k])
			}
			const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(upstashOK(['v']))
			await vercelKVDriver({ fetch }).exec([['get', 'k']])
			const [calledUrl, init] = defined(fetch.mock.calls[0], 'a request')
			expect([
				calledUrl,
				(defined(init, 'request options').headers as Record<string, string>).authorization,
			]).toStrictEqual([url, auth])
		}
	})
})

// @lat: [[tests#Unit tests#Integer counter bounds]]
describe('counters', () => {
	test('integer counters reject non-integer bounds when the config is built', () => {
		expect(() => kvCounter({ name: 'n', min: 0.5 })).toThrow(/min must be an integer/u)
		expect(() => kvCounter({ name: 'n', max: 1.5 })).toThrow(/max must be an integer/u)
		expect(() => kvCounter({ float: true, max: 1.5, name: 'n' })).not.toThrow()
	})
})
