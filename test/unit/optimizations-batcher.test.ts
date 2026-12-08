import { describe, expect, test } from 'vitest'

import { coalesce, MAX_COMMANDS_PER_REQUEST, ReadBatcher } from '../../src/batcher.js'
import type { KVCommand } from '../../src/drivers/types.js'
import { ranges, testScore } from '../../src/query/attached.js'
import { defined } from '../../src/utils/invariant.js'
import { recordingDriver } from './drivers-fakes.js'

/** @description A stored score as both query strategies read it. */
const score = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v))

const isExclusive = (bound: unknown): bound is string =>
	typeof bound === 'string' && bound.startsWith('(')

const boundValue = (bound: unknown, infinite: string, infinity: number): number => {
	if (bound === infinite) {
		return infinity
	}
	return isExclusive(bound) ? Number(bound.slice(1)) : Number(bound)
}

const inRange = (s: number, [min, max]: [unknown, unknown]) => {
	const lo = boundValue(min, '-inf', -Infinity)
	const hi = boundValue(max, '+inf', Infinity)
	const loOk = isExclusive(min) ? s > lo : s >= lo
	const hiOk = isExclusive(max) ? s < hi : s <= hi
	return loOk && hiOk
}

const within = (rs: 'all' | unknown[], v: number) =>
	rs === 'all' || rs.some((r) => inRange(v, r as [unknown, unknown]))

/** @description The id-list strategy's answer: ranges over stored scores plus "missing matches". */
const viaRanges = (op: string, operand: unknown, dflt: null | number, s: null | number) => {
	if (s === null) {
		return testScore(op, operand, null, dflt, score)
	}
	const { fail, pass } = ranges(op, operand, score)
	// `not_in` is "everything stored minus its fail ranges"; every other operator is its pass ranges
	return op === 'not_in' ? !within(fail, s) : within(pass, s)
}

// @lat: [[tests#Unit tests#Read batcher coalescing]]
describe('read batcher: coalescing', () => {
	test('GETs merge into one MGET, ZSCORE/ZMSCORE on a key into one ZMSCORE, SISMEMBER into SMISMEMBER', async () => {
		const { d, sent } = recordingDriver()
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
		const ops = defined(sent[0], 'the batch')
			.map((c) => c[0])
			.toSorted()
		expect(ops).toStrictEqual(['mget', 'scard', 'smismember', 'zmscore'])
		expect(b.stats).toMatchObject({ batches: 1, commandsIn: 9, commandsOut: 4 })
	})

	test('a single GET stays a GET; empty ZMSCORE resolves immediately', async () => {
		const { d, sent } = recordingDriver()
		const b = new ReadBatcher(d)
		await expect(
			Promise.all([b.load(['get', 'a']), b.load(['zmscore', 'z'])]),
		).resolves.toStrictEqual([null, []])
		expect(defined(sent[0], 'the batch').map((c) => c[0])).toStrictEqual(['get'])
	})

	test('huge batches are split into parallel requests of at most MAX_COMMANDS_PER_REQUEST', async () => {
		const { d, sent } = recordingDriver()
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

	test('a failing command rejects only its own waiters', async () => {
		const { d, sent } = recordingDriver()
		await d.exec([
			['set', 'str', 'x'],
			['set', 'b', '2'],
			['sadd', 's', 'm'],
		])
		sent.length = 0
		const b = new ReadBatcher(d)
		const results = await Promise.allSettled([
			b.load(['sismember', 'str', 'm']),
			b.load(['get', 'b']),
			b.load(['sismember', 's', 'm']),
		])
		expect(results.map((r) => (r.status === 'fulfilled' ? r.value : 'rejected'))).toStrictEqual([
			'rejected',
			'2',
			1,
		])
		expect(String((results[0] as PromiseRejectedResult).reason)).toMatch(/WRONGTYPE/u)
		// One batch, then each of its 3 commands alone
		expect(sent).toHaveLength(4)
	})
})

// @lat: [[tests#Unit tests#Condition strategies agree]]
describe('KV condition semantics', () => {
	// The id-list path (ranges over stored scores + "missing matches") must agree with the
	// database-first path (testScore on each document's score)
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
			for (const s of stored) {
				const direct = testScore(op, operand, s, dflt, score)
				expect({ dflt, s, v: viaRanges(op, operand, dflt, s) }).toStrictEqual({
					dflt,
					s,
					v: direct,
				})
			}
		}
	})
})
