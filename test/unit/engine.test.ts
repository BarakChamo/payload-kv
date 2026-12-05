import { describe, expect, test } from 'vitest'

import { cloudflareKVDriver } from '../../src/drivers/cloudflare.js'
import { memoryDriver } from '../../src/drivers/memory.js'
import type { KVDriver } from '../../src/drivers/types.js'
import { normalizeReply, toRedisArgs } from '../../src/drivers/upstash.js'
import { ReadBatcher } from '../../src/service.js'

/**
 * @description A tiny in-memory Workers KV namespace (the real one is exercised with Miniflare in
 * the int suite).
 */
const fakeNamespace = () => {
	const map = new Map<string, string>()
	return {
		delete: async (k: string) => void map.delete(k),
		get: async (k: string) => map.get(k) ?? null,
		list: async ({ prefix = '' }: { prefix?: string }) => ({
			keys: [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
			list_complete: true,
		}),
		put: async (k: string, v: string) => void map.set(k, v),
	}
}

const drivers: [string, (now: () => number) => KVDriver][] = [
	['memory', (now) => memoryDriver({ now })],
	['cloudflare (emulated)', (now) => cloudflareKVDriver({ binding: fakeNamespace(), now })],
]

describe.each(drivers)('command engine: %s', (_name, make) => {
	test('strings, counters, ttl', async () => {
		let clock = 1_000_000
		const d = make(() => clock)
		expect(await d.exec([['get', 'a']])).toEqual([null])
		expect(
			await d.exec([
				['set', 'a', 'x'],
				['get', 'a'],
			]),
		).toEqual(['OK', 'x'])
		expect(
			await d.exec([
				['set', 'a', 'y', { nx: true }],
				['get', 'a'],
			]),
		).toEqual([null, 'x'])
		expect(
			await d.exec([
				['incrby', 'n', 5],
				['incrby', 'n', -2],
				['incrbyfloat', 'n', 0.5],
			]),
		).toEqual([5, 3, 3.5])
		expect(await d.exec([['mget', 'a', 'missing', 'n']])).toEqual([['x', null, '3.5']])
		await d.exec([['set', 't', 'v', { ex: 10 }]])
		expect((await d.exec([['pttl', 't']]))[0]).toBe(10_000)
		clock += 10_001
		expect(
			await d.exec([
				['get', 't'],
				['exists', 't'],
				['pttl', 't'],
			]),
		).toEqual([null, 0, -2])
		await d.exec([
			['set', 'p', 'v', { pxat: clock + 50 }],
			['persist', 'p'],
		])
		clock += 100
		expect(
			await d.exec([
				['get', 'p'],
				['pttl', 'p'],
			]),
		).toEqual(['v', -1])
		expect(await d.exec([['del', 'a', 'p', 'nope']])).toEqual([2])
	})

	test('lists', async () => {
		const d = make(Date.now)
		await d.exec([
			['lpush', 'l', 'a', 'b'],
			['rpush', 'l', 'z'],
			['lpush', 'l', 'c'],
		])
		expect(
			await d.exec([
				['lrange', 'l', 0, -1],
				['llen', 'l'],
			]),
		).toEqual([['c', 'b', 'a', 'z'], 4])
		expect(
			await d.exec([
				['lrange', 'l', 1, 2],
				['lrange', 'l', -2, -1],
				['lrange', 'l', 10, 20],
			]),
		).toEqual([['b', 'a'], ['a', 'z'], []])
		await d.exec([['ltrim', 'l', 0, 2]])
		expect(await d.exec([['lrange', 'l', 0, -1]])).toEqual([['c', 'b', 'a']])
		expect(
			await d.exec([
				['lrem', 'l', 1, 'b'],
				['lrange', 'l', 0, -1],
			]),
		).toEqual([1, ['c', 'a']])
	})

	test('sets', async () => {
		const d = make(Date.now)
		expect(
			await d.exec([
				['sadd', 's', 'a', 'b', 'a'],
				['sadd', 's', 'b'],
				['scard', 's'],
			]),
		).toEqual([2, 0, 2])
		expect(
			await d.exec([
				['sismember', 's', 'a'],
				['smismember', 's', 'a', 'x'],
				['srem', 's', 'a', 'x'],
			]),
		).toEqual([1, [1, 0], 1])
		expect(await d.exec([['smembers', 's']])).toEqual([['b']])
		await d.exec([['srem', 's', 'b']])
		expect(await d.exec([['exists', 's']])).toEqual([0])
	})

	test('sorted sets', async () => {
		const d = make(Date.now)
		await d.exec([
			['zadd', 'z', 5, 'a'],
			['zadd', 'z', 1, 'b'],
			['zadd', 'z', 10, 'c'],
			['zincrby', 'z', 2, 'b'],
		])
		expect(
			await d.exec([
				['zscore', 'z', 'b'],
				['zmscore', 'z', 'a', 'nope'],
				['zcard', 'z'],
			]),
		).toEqual([3, [5, null], 3])
		expect(
			await d.exec([
				['zrange', 'z', 0, -1],
				['zrange', 'z', 0, 0, { rev: true }],
			]),
		).toEqual([['b', 'a', 'c'], ['c']])
		expect(
			await d.exec([
				['zrangebyscore', 'z', 3, 5],
				['zrangebyscore', 'z', '(3', '+inf'],
				['zrangebyscore', 'z', '-inf', '+inf', { count: 2, offset: 1, rev: true }],
				['zcount', 'z', '-inf', '(10'],
			]),
		).toEqual([['b', 'a'], ['a', 'c'], ['a', 'b'], 2])
		expect(
			await d.exec([
				['zrem', 'z', 'a', 'x'],
				['zrange', 'z', 0, -1],
			]),
		).toEqual([1, ['b', 'c']])
	})

	test('wrong types and keys()', async () => {
		const d = make(Date.now)
		await d.exec([
			['set', 'pre:a', '1'],
			['sadd', 'pre:b', 'x'],
			['set', 'other', '1'],
		])
		await expect(d.exec([['lpush', 'pre:a', 'x']])).rejects.toThrow(/WRONGTYPE/)
		expect((await d.keys('pre:')).sort()).toEqual(['pre:a', 'pre:b'])
	})
})

describe('memory driver', () => {
	test('batches are atomic and counted', async () => {
		const d = memoryDriver()
		await Promise.all(Array.from({ length: 100 }, () => d.exec([['incrby', 'c', 1]])))
		expect(await d.exec([['get', 'c']])).toEqual(['100'])
		expect(d.roundTrips).toBe(101)
		d.flush()
		expect(await d.exec([['get', 'c']])).toEqual([null])
	})
})

describe('upstash protocol', () => {
	test('commands translate to raw Redis arguments', () => {
		expect(toRedisArgs(['set', 'k', 'v', { ex: 10, nx: true }])).toEqual([
			'SET',
			'k',
			'v',
			'EX',
			10,
			'NX',
		])
		expect(toRedisArgs(['set', 'k', 'v', { pxat: 123 }])).toEqual(['SET', 'k', 'v', 'PXAT', 123])
		expect(
			toRedisArgs(['zrangebyscore', 'z', 1, '+inf', { count: 5, offset: 2, rev: true }]),
		).toEqual(['ZREVRANGEBYSCORE', 'z', '+inf', 1, 'LIMIT', 2, 5])
		expect(toRedisArgs(['zrange', 'z', 0, -1, { rev: true }])).toEqual([
			'ZRANGE',
			'z',
			0,
			-1,
			'REV',
		])
		expect(toRedisArgs(['incrby', 'k', 2])).toEqual(['INCRBY', 'k', 2])
		expect(normalizeReply(['zscore', 'z', 'a'], '1.5')).toBe(1.5)
		expect(normalizeReply(['zmscore', 'z', 'a', 'b'], ['2', null])).toEqual([2, null])
	})

	test('uses /pipeline and /multi-exec with bearer auth', async () => {
		const { upstashDriver } = await import('../../src/drivers/upstash.js')
		const calls: { body: unknown; url: string }[] = []
		const fetchMock = (async (url: string, init: RequestInit) => {
			calls.push({ body: JSON.parse(String(init.body)), url })
			expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok')
			return new Response(JSON.stringify([{ result: 'OK' }, { result: '7' }]))
		}) as unknown as typeof fetch
		const d = upstashDriver({ fetch: fetchMock, token: 'tok', url: 'https://redis.example/' })
		await d.exec([
			['set', 'a', '1'],
			['get', 'a'],
		])
		await d.exec(
			[
				['set', 'a', '1'],
				['get', 'a'],
			],
			{ atomic: true },
		)
		expect(calls.map((c) => c.url)).toEqual([
			'https://redis.example/pipeline',
			'https://redis.example/multi-exec',
		])
		expect(calls[0]!.body).toEqual([
			['SET', 'a', '1'],
			['GET', 'a'],
		])
	})

	test('surfaces Redis errors', async () => {
		const { upstashDriver } = await import('../../src/drivers/upstash.js')
		const d = upstashDriver({
			fetch: (async () =>
				new Response(JSON.stringify([{ error: 'WRONGTYPE' }]))) as unknown as typeof fetch,
			token: 't',
			url: 'https://x',
		})
		await expect(d.exec([['get', 'a']])).rejects.toThrow(/WRONGTYPE/)
		expect(() => upstashDriver({ token: '', url: '' })).toThrow(/requires/)
	})
})

describe('read batcher', () => {
	test('coalesces reads in the same tick into one round trip and dedupes', async () => {
		const d = memoryDriver()
		await d.exec([
			['set', 'a', '1'],
			['set', 'b', '2'],
		])
		const before = d.roundTrips
		const b = new ReadBatcher(d)
		const results = await Promise.all([
			b.load(['get', 'a']),
			b.load(['get', 'b']),
			b.load(['get', 'a']),
			b.load(['scard', 's']),
		])
		expect(results).toEqual(['1', '2', '1', 0])
		expect(d.roundTrips - before).toBe(1)
	})

	test('rejects every waiter when the batch fails', async () => {
		const d: KVDriver = {
			capabilities: { atomic: true, consistency: 'strong', minTTLSeconds: 0 },
			exec: async () => {
				throw new Error('down')
			},
			keys: async () => [],
			name: 'x',
		}
		const b = new ReadBatcher(d)
		await expect(Promise.all([b.load(['get', 'a']), b.load(['get', 'b'])])).rejects.toThrow('down')
	})
})
