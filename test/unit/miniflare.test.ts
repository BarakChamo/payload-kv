import { setTimeout as sleep } from 'node:timers/promises'

import type { Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { cloudflareKVDriver } from '../../src/drivers/cloudflare.js'
import type { KVDriver } from '../../src/drivers/types.js'
import { workersKVNamespace } from '../helpers/workers-kv.js'

/** @description The Cloudflare driver against the real Workers KV runtime (Miniflare / workerd). */
let mf: Miniflare | undefined
let d: KVDriver

beforeAll(async () => {
	const { Miniflare: MF } = await import('miniflare')
	const instance = new MF({
		kvNamespaces: ['KV'],
		modules: true,
		script: 'export default { fetch: () => new Response("ok") }',
	})
	mf = instance
	const binding = await instance.getKVNamespace('KV')
	d = cloudflareKVDriver({ binding: binding as never })
}, 60_000)

afterAll(async () => {
	await mf?.dispose()
})

// @lat: [[tests#Unit tests#Miniflare runtime]]
describe('cloudflare driver on Miniflare', () => {
	test('strings, counters, TTL (long TTLs use native expiration)', async () => {
		await expect(
			d.exec([
				['set', 'a', 'x'],
				['get', 'a'],
				['incrby', 'n', 4],
				['incrby', 'n', 1],
			]),
		).resolves.toStrictEqual(['OK', 'x', 4, 5])
		await d.exec([['set', 't', 'v', { ex: 3600 }]])
		const [pttl] = (await d.exec([['pttl', 't']])) as [number]
		expect(pttl).toBeGreaterThan(3_590_000)
		// Below Cloudflare's 60s minimum: enforced on read
		await d.exec([['set', 'short', 'v', { ex: 1 }]])
		await sleep(1100)
		await expect(d.exec([['get', 'short']])).resolves.toStrictEqual([null])
	})

	test('lists, sets, sorted sets and scripts', async () => {
		await d.exec([
			['lpush', 'l', 'a', 'b'],
			['sadd', 's', 'x', 'y'],
			['zadd', 'z', 2, 'm'],
			['zadd', 'z', 1, 'k'],
		])
		await expect(
			d.exec([
				['lrange', 'l', 0, -1],
				['smembers', 's'],
				['zrange', 'z', 0, -1],
			]),
		).resolves.toStrictEqual([
			['b', 'a'],
			['x', 'y'],
			['k', 'm'],
		])
		await expect(
			d.exec([
				['script', 'set_member', ['s2', 'idx', ''], ['doc', 'u', 'toggle']],
				['zscore', 'idx', 'doc'],
			]),
		).resolves.toStrictEqual([[1, 1], 1])
		await expect(
			d.exec([['script', 'incr', ['c', '', ''], ['doc', 7, 0, '', 5]]]),
		).resolves.toStrictEqual(['5'])
		const keys = await d.keys('s')
		expect(keys.toSorted()).toStrictEqual(['s', 's2'])
	})

	test('a batch reads each key once and writes each changed key once', async () => {
		const ns = workersKVNamespace()
		const local = cloudflareKVDriver({ binding: ns })
		await local.exec([
			['sadd', 'idx:a', '1'],
			['sadd', 'idx:a', '2'],
			['zadd', 'z', 1, '1'],
			['zadd', 'z', 2, '2'],
			['set', 'doc', '{}'],
			['get', 'doc'],
		])
		expect(ns.operations).toStrictEqual({ reads: 3, writes: 3 })
		// The three reads go out as one multi-key get
		expect(ns.requests).toBe(4)
	})
})
