import { describe, expect, test } from 'vitest'

import {
	cloudflareKVDriver,
	CloudflareKVError,
	cloudflareKVRestNamespace,
	withKVRetries,
} from '../../src/drivers/cloudflare.js'
import { defined } from '../../src/utils/invariant.js'
import { workersKVNamespace } from '../helpers/workers-kv.js'
import { rejectKey, restAPI, restOptions as opts, scripted } from './cloudflare-fakes.js'

// @lat: [[tests#Unit tests#Cloudflare REST bulk requests]]
describe('REST bulk calls', () => {
	test('a batch reads its keys in one request and writes its changes in one or two', async () => {
		const api = restAPI()
		const d = cloudflareKVDriver({ ...opts, fetch: api.fetch })
		await d.exec([
			['set', 'old', 'x'],
			['set', 'keep', 'y'],
		])
		api.calls.length = 0
		const out = await d.exec([
			['sadd', 'idx', '1', '2'],
			['zadd', 'z', 1, '1'],
			['incrby', 'n', 5],
			['set', 'doc', '{}', { ex: 3600 }],
			['set', 'tiny', 'v', { ex: 5 }],
			['del', 'old'],
			['get', 'keep'],
			['get', 'missing'],
		])
		expect(out).toStrictEqual([2, 1, 5, 'OK', 'OK', 1, 'y', null])
		expect(api.routes().toSorted()).toStrictEqual(['bulk delete', 'bulk get', 'bulk put'])
		const read = api.bodyOf('bulk get') as {
			keys: string[]
			type: string
		}
		expect(read.type).toBe('text')
		expect(read.keys.toSorted()).toStrictEqual([
			'doc',
			'idx',
			'keep',
			'missing',
			'n',
			'old',
			'tiny',
			'z',
		])
		const written = api.bodyOf('bulk put') as {
			expiration_ttl?: number
			key: string
		}[]
		const entry = (key: string) =>
			defined(
				written.find((e) => e.key === key),
				`the bulk write of ${key}`,
			)
		expect(written.map((e) => e.key).toSorted()).toStrictEqual(['doc', 'idx', 'n', 'tiny', 'z'])
		expect(entry('doc').expiration_ttl).toBeGreaterThanOrEqual(3599)
		// Cloudflare's minimum
		expect(entry('tiny').expiration_ttl).toBe(60)
		expect(entry('idx').expiration_ttl).toBeUndefined()
		expect(api.bodyOf('bulk delete')).toStrictEqual(['old'])
		expect(api.data.has('old')).toBe(false)
	})

	test('a batch that changes nothing sends no write at all', async () => {
		const api = restAPI()
		const d = cloudflareKVDriver({ ...opts, fetch: api.fetch })
		await d.exec([['sadd', 's', 'a']])
		api.calls.length = 0
		await d.exec([
			['sadd', 's', 'a'],
			['srem', 's', 'nope'],
			['del', 'missing'],
		])
		expect(api.routes()).toStrictEqual(['bulk get'])
	})

	test("reads, writes and deletes are split to Cloudflare's per-request limits", async () => {
		const api = restAPI()
		const ns = withKVRetries(cloudflareKVRestNamespace({ ...opts, fetch: api.fetch }), opts)
		const keys = Array.from({ length: 250 }, (_, i) => `k${i}`)
		await ns.putMany(keys.map((key) => ({ key, value: key })))
		await expect(ns.getMany(keys)).resolves.toStrictEqual(keys)
		expect(
			api.calls
				.filter((c) => c.route === 'bulk get')
				.map((c) => (c.body as { keys: string[] }).keys.length),
		).toStrictEqual([100, 100, 50])

		const many = Array.from({ length: 25_000 }, (_, i) => ({ key: `m${i}`, value: '1' }))
		api.calls.length = 0
		await ns.putMany(many)
		expect(api.calls.map((c) => (c.body as unknown[]).length)).toStrictEqual([10_000, 10_000, 5000])
		api.calls.length = 0
		await ns.deleteMany(many.map((e) => e.key))
		expect(api.calls.map((c) => (c.body as unknown[]).length)).toStrictEqual([10_000, 10_000, 5000])
		expect(api.data.size).toBe(250)
	})

	test('large values are split so no write request comes near the 100 MB limit', async () => {
		const api = restAPI()
		const ns = withKVRetries(cloudflareKVRestNamespace({ ...opts, fetch: api.fetch }), opts)
		// 8 MB each, counted at 3 bytes per character to be safe
		const big = 'x'.repeat(8 * 1024 * 1024)
		await ns.putMany(Array.from({ length: 6 }, (_, i) => ({ key: `big${i}`, value: big })))
		const sizes = api.calls.map((c) => JSON.stringify(c.body).length)
		expect(sizes.length).toBeGreaterThan(1)
		for (const size of sizes) {
			expect(size).toBeLessThan(100 * 1024 * 1024)
		}
		expect(api.data.size).toBe(6)
	})

	test('keys a bulk write reports as unsuccessful are retried, and only those', async () => {
		const api = restAPI({ reject: rejectKey('b', 2) })
		const ns = withKVRetries(cloudflareKVRestNamespace({ ...opts, fetch: api.fetch }), opts)
		await ns.putMany([
			{ key: 'a', value: '1' },
			{ key: 'b', value: '2' },
			{ key: 'c', value: '3' },
		])
		expect(api.calls.map((c) => (c.body as { key: string }[]).map((e) => e.key))).toStrictEqual([
			['a', 'b', 'c'],
			['b'],
			['b'],
		])
		expect([...api.data.keys()].toSorted()).toStrictEqual(['a', 'b', 'c'])
	})

	test('keys that keep failing end in an error naming them', async () => {
		const api = restAPI({ reject: rejectKey('stuck') })
		const ns = withKVRetries(cloudflareKVRestNamespace({ ...opts, fetch: api.fetch }), {
			retries: 2,
			retryDelayMs: 1,
		})
		const error = await ns.deleteMany(['fine', 'stuck']).catch((error_: unknown) => error_)
		expect(error).toBeInstanceOf(CloudflareKVError)
		expect((error as CloudflareKVError).message).toMatch(
			/bulk delete failed for 1 key\(s\): stuck/u,
		)
		// First try + 2 retries
		expect(api.calls).toHaveLength(3)
	})

	test('a rate-limited bulk request is retried as a whole', async () => {
		const fetch = scripted([
			async () => new Response('slow down', { status: 429 }),
			async () => Response.json({ result: { values: { a: '1', b: null } }, success: true }),
		])
		const ns = withKVRetries(cloudflareKVRestNamespace({ ...opts, fetch: fetch.fn }), opts)
		await expect(ns.getMany(['a', 'b'])).resolves.toStrictEqual(['1', null])
		expect(fetch.calls()).toBe(2)
	})

	test('a bulk write Cloudflare rejects outright (400) is not retried', async () => {
		const fetch = scripted([
			async () =>
				new Response(
					'{"errors":[{"code":10034,"message":"Expiration TTL must be at least 60."}]}',
					{ status: 400 },
				),
		])
		const ns = withKVRetries(cloudflareKVRestNamespace({ ...opts, fetch: fetch.fn }), opts)
		await expect(ns.putMany([{ expirationTtl: 5, key: 'k', value: 'v' }])).rejects.toThrow(
			/at least 60/u,
		)
		expect(fetch.calls()).toBe(1)
	})

	test('read-your-writes skips the bulk read for keys this process just wrote', async () => {
		const api = restAPI()
		const d = cloudflareKVDriver({ ...opts, fetch: api.fetch, readYourWrites: {} })
		await d.exec([
			['set', 'a', '1'],
			['set', 'gone', 'x'],
		])
		await d.exec([['del', 'gone']])
		api.data.set('a', { value: JSON.stringify({ t: 'str', v: 'stale edge copy' }) })
		api.calls.length = 0
		await expect(
			d.exec([
				['get', 'a'],
				['get', 'gone'],
				['get', 'other'],
			]),
		).resolves.toStrictEqual(['1', null, null])
		expect(api.calls).toStrictEqual([
			{ body: { keys: ['other'], type: 'text' }, route: 'bulk get' },
		])
	})

	test('when the bulk delete fails, the bulk write that succeeded is still remembered', async () => {
		const api = restAPI({ reject: rejectKey('old') })
		const d = cloudflareKVDriver({ ...opts, fetch: api.fetch, readYourWrites: {}, retries: 0 })
		api.data.set('old', { value: JSON.stringify({ t: 'str', v: 'x' }) })
		await expect(
			d.exec([
				['set', 'new', 'v'],
				['del', 'old'],
			]),
		).rejects.toThrow(/bulk delete failed/u)
		api.data.set('new', { value: JSON.stringify({ t: 'str', v: 'stale edge copy' }) })
		await expect(d.exec([['get', 'new']])).resolves.toStrictEqual(['v'])
	})

	test('a failed bulk write forgets every key it tried, so none serves an older remembered value', async () => {
		// Writes of `b` fail; `a` in the same bulk write is stored
		const api = restAPI({ reject: rejectKey('b') })
		const d = cloudflareKVDriver({ ...opts, fetch: api.fetch, readYourWrites: {}, retries: 0 })
		await d.exec([['set', 'a', '1']])
		await expect(
			d.exec([
				['set', 'a', '2'],
				['set', 'b', '2'],
			]),
		).rejects.toThrow(/bulk put failed/u)
		api.calls.length = 0
		await expect(
			d.exec([
				['get', 'a'],
				['get', 'b'],
			]),
		).resolves.toStrictEqual(['2', null])
		expect(api.routes()).toStrictEqual(['bulk get'])
	})

	test('key listing reads the listed keys in bulk and drops expired ones', async () => {
		let t = 1_000_000
		const ns = workersKVNamespace()
		const d = cloudflareKVDriver({ binding: ns, now: () => t, readYourWrites: false })
		await d.exec([
			['set', 'p:live', 'v'],
			['set', 'p:short', 'v', { ex: 5 }],
			['set', 'p:other', 'v'],
		])
		t += 10_000
		const before = ns.requests
		const keys = await d.keys('p:')
		expect(keys.toSorted()).toStrictEqual(['p:live', 'p:other'])
		// List and one multi-key get; Cloudflare removes the expired key itself
		expect(ns.requests - before).toBe(2)
	})
})
