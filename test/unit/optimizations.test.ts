import { describe, expect, test } from 'vitest'

import { cloudflareKVDriver } from '../../src/drivers/cloudflare.js'
import { memoryDriver } from '../../src/drivers/memory.js'
import { LUA_SCRIPTS } from '../../src/drivers/scripts.js'
import type { KVCommand, KVDriver } from '../../src/drivers/types.js'
import { upstashDriver } from '../../src/drivers/upstash.js'
import { defined } from '../../src/utils/invariant.js'
import { fakeNamespace, upstashMockServer } from './drivers-fakes.js'

// @lat: [[tests#Unit tests#Atomic scripts]]
describe.each([
	['memory', () => memoryDriver()],
	['cloudflare (emulated)', () => cloudflareKVDriver({ binding: fakeNamespace() })],
] as [string, () => KVDriver][])('engine: new commands and scripts (%s)', (_name, make) => {
	test('sinter / sunion / spop', async () => {
		const d = make()
		await d.exec([
			['sadd', 'a', '1', '2', '3'],
			['sadd', 'b', '2', '3', '4'],
			['sadd', 'c', '3', '9'],
		])
		const [inter, union, empty] = (await d.exec([
			['sinter', 'a', 'b', 'c'],
			['sunion', 'a', 'c'],
			['sinter', 'a', 'missing'],
		])) as string[][]
		expect(inter).toStrictEqual(['3'])
		expect(defined(union, 'SUNION reply').toSorted()).toStrictEqual(['1', '2', '3', '9'])
		expect(empty).toStrictEqual([])
		const [popped] = (await d.exec([['spop', 'a', 2]])) as [string[]]
		expect(popped).toHaveLength(2)
		await expect(
			d.exec([
				['scard', 'a'],
				['spop', 'missing', 5],
			]),
		).resolves.toStrictEqual([1, []])
	})

	test('incr script: increments, clamps, sets an absolute index score, marks dirty', async () => {
		const d = make()
		await expect(
			d.exec([['script', 'incr', ['v', 'idx', 'dirty'], ['doc1', 5, 0, '', '']]]),
		).resolves.toStrictEqual(['5'])
		await expect(
			d.exec([['script', 'incr', ['v', 'idx', 'dirty'], ['doc1', 200, 0, 0, 100]]]),
		).resolves.toStrictEqual(['100'])
		await expect(
			d.exec([['script', 'incr', ['v', 'idx', ''], ['doc1', -500, 0, 0, 100]]]),
		).resolves.toStrictEqual(['0'])
		await expect(
			d.exec([
				['get', 'v'],
				['zscore', 'idx', 'doc1'],
				['smembers', 'dirty'],
			]),
		).resolves.toStrictEqual(['0', 0, ['doc1']])
		await expect(
			d.exec([['script', 'incr', ['f', '', ''], ['doc1', 1.5, 1, '', '']]]),
		).resolves.toStrictEqual(['1.5'])
	})

	test('set_member script: add / remove / toggle keep the count index in step', async () => {
		const d = make()
		const run = async (member: string, mode: string) =>
			d.exec([['script', 'set_member', ['s', 'idx', 'dirty'], ['doc', member, mode]]])
		await expect(run('u1', 'add')).resolves.toStrictEqual([[1, 1]])
		await expect(run('u1', 'add')).resolves.toStrictEqual([[0, 1]])
		await expect(run('u2', 'toggle')).resolves.toStrictEqual([[1, 1]])
		await expect(d.exec([['zscore', 'idx', 'doc']])).resolves.toStrictEqual([2])
		await expect(run('u2', 'toggle')).resolves.toStrictEqual([[1, 0]])
		await expect(run('u9', 'remove')).resolves.toStrictEqual([[0, 0]])
		await expect(
			d.exec([
				['zscore', 'idx', 'doc'],
				['smembers', 's'],
			]),
		).resolves.toStrictEqual([1, ['u1']])
	})

	test('set_member / set_base: a count-synced set counts only once its base is initialised', async () => {
		const d = make()
		const run = async (member: string, base = 'base') =>
			d.exec([['script', 'set_member', ['s', 'idx', 'dirty', base], ['doc', member, 'add']]])
		const setBase = async (snapshot: number, dirty = 'dirty') =>
			d.exec([['script', 'set_base', ['s', 'idx', 'base', dirty], ['doc', snapshot]]])
		// No base: the member is added, but no score or dirty mark, and the reply says so
		await expect(run('u1')).resolves.toStrictEqual([[1, 1, 1]])
		await expect(run('u2')).resolves.toStrictEqual([[1, 1, 1]])
		await expect(
			d.exec([
				['get', 'base'],
				['zscore', 'idx', 'doc'],
				['smembers', 'dirty'],
			]),
		).resolves.toStrictEqual(['~0', null, []])
		// The base is the snapshot minus the members that survived the loss (none here)
		await expect(setBase(50)).resolves.toStrictEqual([52])
		await expect(
			d.exec([
				['get', 'base'],
				['zscore', 'idx', 'doc'],
				['smembers', 'dirty'],
			]),
		).resolves.toStrictEqual(['50', 52, ['doc']])
		await expect(run('u3')).resolves.toStrictEqual([[1, 1]])
		await expect(d.exec([['zscore', 'idx', 'doc']])).resolves.toStrictEqual([53])
		// Once set, set_base keeps the base and only re-scores (repairs a lost index entry)
		await d.exec([['zrem', 'idx', 'doc']])
		await expect(setBase(10, '')).resolves.toStrictEqual([53])
		await expect(d.exec([['zscore', 'idx', 'doc']])).resolves.toStrictEqual([53])
		// '' (not count mode) ignores the base
		await expect(run('u4', '')).resolves.toStrictEqual([[1, 1]])
		await expect(d.exec([['zscore', 'idx', 'doc']])).resolves.toStrictEqual([4])
	})

	test('set_base subtracts the members that survived the loss of the base', async () => {
		const d = make()
		await d.exec([['sadd', 's', 'a', 'b', 'c']])
		// Read path: no marker, so the live SCARD are the survivors
		await expect(
			d.exec([['script', 'set_base', ['s', '', 'base', ''], ['doc', 50]]]),
		).resolves.toStrictEqual([50])
		await expect(d.exec([['get', 'base']])).resolves.toStrictEqual(['47'])
		// Write path: the first write marked 3 survivors; later adds count on top
		await d.exec([
			['del', 'base'],
			['script', 'set_member', ['s', '', '', 'base'], ['doc', 'd', 'add']],
			['script', 'set_member', ['s', '', '', 'base'], ['doc', 'e', 'add']],
		])
		await expect(
			d.exec([['script', 'set_base', ['s', '', 'base', ''], ['doc', 50]]]),
		).resolves.toStrictEqual([52])
		// Never below 0
		await d.exec([['del', 'base']])
		await expect(
			d.exec([['script', 'set_base', ['s', '', 'base', ''], ['doc', 1]]]),
		).resolves.toStrictEqual([5])
	})

	test('set_base marks dirty only when it initialises a count that differs from the snapshot', async () => {
		const d = make()
		const setBase = async (snapshot: number) =>
			d.exec([['script', 'set_base', ['s', '', 'base', 'dirty'], ['doc', snapshot]]])
		const dirty = async () => d.exec([['smembers', 'dirty']])
		// A clean restore (count == snapshot) is not a change
		await expect(setBase(5)).resolves.toStrictEqual([5])
		await expect(dirty()).resolves.toStrictEqual([[]])
		// A numeric base: only re-scores, marks nothing
		await d.exec([['sadd', 's', 'a']])
		await expect(setBase(5)).resolves.toStrictEqual([6])
		await expect(dirty()).resolves.toStrictEqual([[]])
		// Members changed while the base was lost: the restored count differs, so it is synced
		await d.exec([
			['del', 'base'],
			['script', 'set_member', ['s', '', '', 'base'], ['doc', 'b', 'add']],
		])
		await expect(setBase(5)).resolves.toStrictEqual([6])
		await expect(dirty()).resolves.toStrictEqual([['doc']])
	})

	test('list_remove script removes an item by id server-side', async () => {
		const d = make()
		await d.exec([
			[
				'rpush',
				'l',
				JSON.stringify({ id: 'a', v: 1 }),
				JSON.stringify({ id: 'b', v: 2 }),
				'not json',
			],
		])
		await expect(
			d.exec([['script', 'list_remove', ['l', 'dirty'], ['doc', 'b']]]),
		).resolves.toStrictEqual([1])
		await expect(
			d.exec([['script', 'list_remove', ['l', ''], ['doc', 'zzz']]]),
		).resolves.toStrictEqual([0])
		await expect(
			d.exec([
				['lrange', 'l', 0, -1],
				['smembers', 'dirty'],
			]),
		).resolves.toStrictEqual([[JSON.stringify({ id: 'a', v: 1 }), 'not json'], ['doc']])
	})
})

// @lat: [[tests#Unit tests#Upstash scripts and read-your-writes]]
describe('upstash driver: scripts and read-your-writes', () => {
	test('first call EVAL, then EVALSHA; NOSCRIPT falls back to EVAL (pipeline and multi)', async () => {
		const server = upstashMockServer()
		const d = upstashDriver({ fetch: server.fetchMock, token: 't', url: 'https://r.example' })
		const cmd: KVCommand = ['script', 'incr', ['a', '', ''], ['1', 1, 0, '', '']]
		await expect(d.exec([cmd])).resolves.toStrictEqual(['ok-eval'])
		const first = defined(defined(server.calls[0], 'first request').body[0], 'first command')
		expect(first[0]).toBe('EVAL')
		expect(first[1]).toBe(LUA_SCRIPTS.incr)
		await expect(d.exec([cmd])).resolves.toStrictEqual(['ok-sha'])
		const second = defined(defined(server.calls[1], 'second request').body[0], 'second command')
		expect(second[0]).toBe('EVALSHA')

		server.flushScripts()
		await expect(d.exec([['get', 'x'], cmd])).resolves.toStrictEqual(['OK', 'ok-eval'])
		// The pipeline retried only the failed script
		expect(defined(server.calls.at(-1), 'retry request').body).toStrictEqual([
			['EVAL', LUA_SCRIPTS.incr, 3, 'a', '', '', '1', 1, 0, '', ''],
		])

		// Redis applies a MULTI's other commands even when its EVALSHA fails, so an atomic batch never
		// sends EVALSHA: a resend would apply the increment twice
		server.flushScripts()
		const calls = server.calls.length
		await expect(d.exec([['incrby', 'n', 1], cmd], { atomic: true })).resolves.toStrictEqual([
			'OK',
			'ok-eval',
		])
		expect(server.calls.slice(calls).map((c) => c.path)).toStrictEqual(['/multi-exec'])
		expect(server.applied.filter((c) => c[0] === 'INCRBY')).toHaveLength(1)
		await expect(d.exec([['incrby', 'n', 1], cmd], { atomic: true })).resolves.toStrictEqual([
			'OK',
			'ok-eval',
		])
		expect(server.applied.filter((c) => c[0] === 'INCRBY')).toHaveLength(2)
	})

	test('sends back the latest upstash-sync-token (unless disabled)', async () => {
		const server = upstashMockServer()
		const d = upstashDriver({ fetch: server.fetchMock, token: 't', url: 'https://r.example' })
		await d.exec([['get', 'a']])
		await d.exec([['get', 'a']])
		await d.exec([['get', 'a']])
		expect(server.calls.map((c) => c.headers['upstash-sync-token'])).toStrictEqual([
			undefined,
			't1',
			't2',
		])

		const off = upstashMockServer()
		const d2 = upstashDriver({
			fetch: off.fetchMock,
			readYourWrites: false,
			token: 't',
			url: 'https://r.example',
		})
		await d2.exec([['get', 'a']])
		await d2.exec([['get', 'a']])
		expect(off.calls.map((c) => c.headers['upstash-sync-token'])).toStrictEqual([
			undefined,
			undefined,
		])
	})
})

// @lat: [[tests#Unit tests#ULID ordering]]
describe('review regressions', () => {
	test('ULIDs stay strictly increasing on random-part overflow and when the clock goes backwards', async () => {
		const { setULIDState, ulid } = await import('../../src/utils/ulid.js')
		const A = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
		const time = (id: string) => {
			let ms = 0
			for (const c of id.slice(0, 10)) {
				ms = ms * 32 + A.indexOf(c)
			}
			return ms
		}
		const t0 = 1_800_000_000_000
		// The largest possible id for t0: the next id in the same millisecond must move to t0 + 1
		setULIDState(
			t0,
			Array.from({ length: 16 }, () => 31),
		)
		const overflowed = ulid(t0)
		expect(time(overflowed)).toBe(t0 + 1)
		// A clock going backwards never produces a smaller id
		const backwards = ulid(t0 - 10_000)
		expect([backwards, overflowed].toSorted()).toStrictEqual([overflowed, backwards])
		expect(time(backwards)).toBe(t0 + 1)
		const ids = Array.from({ length: 2000 }, () => ulid(t0 + 5))
		expect(ids.toSorted()).toStrictEqual(ids)
		expect(new Set(ids).size).toBe(ids.length)
	})
})
