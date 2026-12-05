import { describe, expect, test } from 'vitest'

import { coalesce, MAX_COMMANDS_PER_REQUEST, ReadBatcher } from '../../src/batcher.js'
import { cloudflareKVDriver } from '../../src/drivers/cloudflare.js'
import { memoryDriver } from '../../src/drivers/memory.js'
import { LUA_SCRIPTS, sha1 } from '../../src/drivers/scripts.js'
import type { KVCommand, KVDriver } from '../../src/drivers/types.js'
import { upstashDriver } from '../../src/drivers/upstash.js'
import { ranges, testScore } from '../../src/query/attached.js'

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
		expect([...union!].toSorted()).toStrictEqual(['1', '2', '3', '9'])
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

describe('upstash driver: scripts and read-your-writes', () => {
	const mockServer = () => {
		const calls: { body: unknown[][]; headers: Record<string, string>; path: string }[] = []
		const known = new Set<string>()
		let token = 0
		const fetchMock = (async (url: string, init: RequestInit) => {
			const body = JSON.parse(String(init.body)) as unknown[][]
			calls.push({
				body,
				headers: init.headers as Record<string, string>,
				path: new URL(url).pathname,
			})
			const results = await Promise.all(
				body.map(async (args) => {
					if (args[0] === 'EVAL') {
						known.add(await sha1(String(args[1])))
						return { result: 'ok-eval' }
					}
					if (args[0] === 'EVALSHA') {
						return known.has(String(args[1]))
							? { result: 'ok-sha' }
							: { error: 'NOSCRIPT No matching script. Please use EVAL.' }
					}
					return { result: 'OK' }
				}),
			)
			return new Response(JSON.stringify(results), {
				headers: { 'upstash-sync-token': `t${++token}` },
			})
		}) as unknown as typeof fetch
		return {
			calls,
			fetchMock,
			flushScripts: () => {
				known.clear()
			},
		}
	}

	test('first call EVAL, then EVALSHA; NOSCRIPT falls back to EVAL (pipeline and multi)', async () => {
		const server = mockServer()
		const d = upstashDriver({ fetch: server.fetchMock, token: 't', url: 'https://r.example' })
		const cmd: KVCommand = ['script', 'incr', ['a', '', ''], ['1', 1, 0, '', '']]
		await expect(d.exec([cmd])).resolves.toStrictEqual(['ok-eval'])
		expect(server.calls[0]!.body[0]![0]).toBe('EVAL')
		expect(server.calls[0]!.body[0]![1]).toBe(LUA_SCRIPTS.incr)
		await expect(d.exec([cmd])).resolves.toStrictEqual(['ok-sha'])
		expect(server.calls[1]!.body[0]![0]).toBe('EVALSHA')

		server.flushScripts()
		await expect(d.exec([['get', 'x'], cmd])).resolves.toStrictEqual(['OK', 'ok-eval'])
		// The pipeline retried only the failed script
		expect(server.calls.at(-1)!.body).toStrictEqual([
			['EVAL', LUA_SCRIPTS.incr, 3, 'a', '', '', '1', 1, 0, '', ''],
		])

		server.flushScripts()
		await expect(d.exec([['get', 'x'], cmd], { atomic: true })).resolves.toStrictEqual([
			'OK',
			'ok-eval',
		])
		expect(server.calls.at(-1)!.path).toBe('/multi-exec')
	})

	test('sends back the latest upstash-sync-token (unless disabled)', async () => {
		const server = mockServer()
		const d = upstashDriver({ fetch: server.fetchMock, token: 't', url: 'https://r.example' })
		await d.exec([['get', 'a']])
		await d.exec([['get', 'a']])
		await d.exec([['get', 'a']])
		expect(server.calls.map((c) => c.headers['upstash-sync-token'])).toStrictEqual([
			undefined,
			't1',
			't2',
		])

		const off = mockServer()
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

describe('read batcher: coalescing', () => {
	const recording = () => {
		const d = memoryDriver()
		const sent: KVCommand[][] = []
		const exec = d.exec.bind(d)
		d.exec = async (cmds: KVCommand[], o?: { atomic?: boolean }) => {
			sent.push(cmds)
			return exec(cmds, o)
		}
		return { d, sent }
	}

	test('GETs merge into one MGET, ZSCORE/ZMSCORE on a key into one ZMSCORE, SISMEMBER into SMISMEMBER', async () => {
		const { d, sent } = recording()
		await d.exec([
			['set', 'a', '1'],
			['set', 'b', '2'],
			['zadd', 'z', 5, 'x'],
			['zadd', 'z', 7, 'y'],
			['sadd', 's', 'm1'],
		])
		sent.length = 0
		const b = new ReadBatcher(d)
		const results = await Promise.all([
			b.load(['get', 'a']),
			b.load(['get', 'b']),
			b.load(['get', 'missing']),
			b.load(['zscore', 'z', 'x']),
			b.load(['zmscore', 'z', 'y', 'x', 'nope']),
			b.load(['zscore', 'z', 'nope']),
			b.load(['sismember', 's', 'm1']),
			b.load(['sismember', 's', 'm2']),
			b.load(['scard', 's']),
		])
		expect(results).toStrictEqual(['1', '2', null, 5, [7, 5, null], null, 1, 0, 1])
		expect(sent).toHaveLength(1)
		const ops = sent[0]!.map((c) => c[0]).toSorted()
		expect(ops).toStrictEqual(['mget', 'scard', 'smismember', 'zmscore'])
		expect(b.stats).toMatchObject({ batches: 1, commandsIn: 9, commandsOut: 4 })
	})

	test('a single GET stays a GET; empty ZMSCORE resolves immediately', async () => {
		const { d, sent } = recording()
		const b = new ReadBatcher(d)
		await expect(
			Promise.all([b.load(['get', 'a']), b.load(['zmscore', 'z'])]),
		).resolves.toStrictEqual([null, []])
		expect(sent[0]!.map((c) => c[0])).toStrictEqual(['get'])
	})

	test('huge batches are split into parallel requests of at most MAX_COMMANDS_PER_REQUEST', async () => {
		const { d, sent } = recording()
		const b = new ReadBatcher(d)
		const n = MAX_COMMANDS_PER_REQUEST * 2 + 10
		const results = await Promise.all(
			Array.from({ length: n }, async (_, i) => b.load(['llen', `l${i}`])),
		)
		expect(results.every((r) => r === 0)).toBe(true)
		expect(sent.map((c) => c.length)).toStrictEqual([
			MAX_COMMANDS_PER_REQUEST,
			MAX_COMMANDS_PER_REQUEST,
			10,
		])
	})

	test('MGET is chunked by key count', () => {
		const entries = Array.from({ length: 2500 }, (_, i) => ({
			cmd: ['get', `k${i}`] as KVCommand,
			waiters: [],
		}))
		const units = coalesce(entries)
		expect(units.map((u) => [u.cmd[0], u.cmd.length - 1])).toStrictEqual([
			['mget', 1000],
			['mget', 1000],
			['mget', 500],
		])
	})
})

describe('KV condition semantics', () => {
	// The id-list path (ranges over stored scores + "missing matches") must agree with the
	// Database-first path (testScore on each document's score)
	const score = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v))
	const inRange = (s: number, [min, max]: [unknown, unknown]) => {
		const lo =
			min === '-inf'
				? -Infinity
				: typeof min === 'string' && min.startsWith('(')
					? Number(min.slice(1))
					: Number(min)
		const hi =
			max === '+inf'
				? Infinity
				: typeof max === 'string' && max.startsWith('(')
					? Number(max.slice(1))
					: Number(max)
		const loOk = typeof min === 'string' && min.startsWith('(') ? s > lo : s >= lo
		const hiOk = typeof max === 'string' && max.startsWith('(') ? s < hi : s <= hi
		return loOk && hiOk
	}
	const cases: [string, unknown][] = [
		['equals', 5],
		['equals', 0],
		['equals', null],
		['not_equals', 5],
		['not_equals', 0],
		['greater_than', 3],
		['greater_than', -1],
		['greater_than_equal', 0],
		['less_than', 5],
		['less_than', 0],
		['less_than_equal', 0],
		['in', [0, 5]],
		['in', '5,9'],
		['not_in', [0, 7]],
		['exists', true],
		['exists', 'false'],
	]
	const stored: (null | number)[] = [null, -3, 0, 5, 7, 9]

	test.each(cases)('%s %j agrees between both strategies', (op, operand) => {
		for (const dflt of [0, null]) {
			const { fail, pass } = ranges(op, operand, score)
			const missing = testScore(op, operand, null, dflt, score)
			const within = (rs: 'all' | unknown[], v: number) =>
				rs === 'all' || rs.some((r) => inRange(v, r as [unknown, unknown]))
			for (const s of stored) {
				const direct = testScore(op, operand, s, dflt, score)
				// `not_in` is "everything stored minus its fail ranges"; every other operator is its pass ranges
				const viaRanges =
					s === null ? missing : op === 'not_in' ? !within(fail, s) : within(pass, s)
				expect({ dflt, s, v: viaRanges }).toStrictEqual({ dflt, s, v: direct })
			}
		}
	})
})

describe('review regressions', () => {
	test('ULIDs stay strictly increasing on random-part overflow and when the clock goes backwards', async () => {
		const { __setULIDState, ulid } = await import('../../src/utils/ulid.js')
		const A = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
		const time = (id: string) => [...id.slice(0, 10)].reduce((n, c) => n * 32 + A.indexOf(c), 0)
		const t0 = 1_800_000_000_000
		// The largest possible id for t0: the next id in the same millisecond must move to t0 + 1
		__setULIDState(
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
		expect([...ids].toSorted()).toStrictEqual(ids)
		expect(new Set(ids).size).toBe(ids.length)
	})
})
