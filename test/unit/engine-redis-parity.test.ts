import { describe, expect, test } from 'vitest'

import { cloudflareKVDriver } from '../../src/drivers/cloudflare.js'
import { memoryDriver } from '../../src/drivers/memory.js'
import type { KVDriver } from '../../src/drivers/types.js'
import { fakeNamespace } from './drivers-fakes.js'

const drivers: [string, () => KVDriver][] = [
	['memory', () => memoryDriver()],
	['cloudflare (emulated)', () => cloudflareKVDriver({ binding: fakeNamespace() })],
]

describe.each(drivers)('command engine matches Redis: %s', (_name, make) => {
	test.each([false, true])(
		'a failing command does not stop the rest of the batch (atomic: %s)',
		async (atomic) => {
			const d = make()
			await expect(
				d.exec(
					[
						['set', 's', 'x'],
						['sadd', 's', 'm'],
						['set', 'after', 'y'],
					],
					{ atomic },
				),
			).rejects.toThrow(/WRONGTYPE/u)
			await expect(d.exec([['mget', 's', 'after']])).resolves.toStrictEqual([['x', 'y']])
		},
	)

	test('INCRBY needs an integer stored value and increment', async () => {
		const d = make()
		for (const stored of ['1.5', '', '0x10', ' 1', '01', '1e3']) {
			await d.exec([['set', 'n', stored]])
			await expect(d.exec([['incrby', 'n', 1]])).rejects.toThrow(/not an integer/u)
		}
		await d.exec([['set', 'n', '-5']])
		await expect(d.exec([['incrby', 'n', 2]])).resolves.toStrictEqual([-3])
		await expect(d.exec([['incrby', 'n', 1.5]])).rejects.toThrow(/not an integer/u)
		await expect(
			d.exec([['script', 'incr', ['n', '', ''], ['1', '1.5', '0', '', '']]]),
		).rejects.toThrow(/not an integer/u)
		await expect(
			d.exec([['script', 'incr', ['n', '', ''], ['1', '4', '0', '', '']]]),
		).resolves.toStrictEqual(['1'])
	})

	test('INCRBYFLOAT parses stored values as Redis does', async () => {
		const d = make()
		for (const stored of ['', ' 1', '1 ', 'abc']) {
			await d.exec([['set', 'f', stored]])
			await expect(d.exec([['incrbyfloat', 'f', 1]])).rejects.toThrow(/not a valid float/u)
		}
		// Checked against Redis 7: strtold accepts these
		for (const [stored, next] of [
			['0x10', 17],
			['1e3', 1001],
			['+1', 2],
			['.5', 1.5],
		] as const) {
			await d.exec([['set', 'f', stored]])
			await expect(d.exec([['incrbyfloat', 'f', 1]])).resolves.toStrictEqual([next])
		}
		await d.exec([['set', 'f', 'Infinity']])
		await expect(d.exec([['incrbyfloat', 'f', 1]])).rejects.toThrow(/NaN or Infinity/u)
	})

	test('set_member treats a missing or non-numeric base as not initialised, and takes 3 keys as before', async () => {
		const d = make()
		const add = async (keys: string[], member: string) =>
			d.exec([['script', 'set_member', keys, ['doc', member, 'add']]])
		await expect(add(['s', 'idx', '', 'missing'], 'u1')).resolves.toStrictEqual([[1, 1, 1]])
		await d.exec([['set', 'junk', 'abc']])
		await expect(add(['s', 'idx', '', 'junk'], 'u2')).resolves.toStrictEqual([[1, 1, 1]])
		await expect(d.exec([['get', 'junk']])).resolves.toStrictEqual(['abc'])
		await expect(add(['s', 'idx', ''], 'u3')).resolves.toStrictEqual([[1, 1]])
		await expect(d.exec([['zscore', 'idx', 'doc']])).resolves.toStrictEqual([3])
		await expect(
			d.exec([['script', 'set_base', ['s', 'idx', 'junk', ''], ['doc', 5]]]),
		).resolves.toStrictEqual([5])
		// A bare mark has no survivor count (Lua's tonumber('') is nil): the live SCARD is used
		await d.exec([['set', 'mark', '~']])
		await expect(
			d.exec([['script', 'set_base', ['s', 'idx', 'mark', ''], ['doc', 10]]]),
		).resolves.toStrictEqual([10])
		// A fractional snapshot is floored before it is stored or scored
		await expect(
			d.exec([
				['script', 'set_base', ['s2', 'idx2', 'b2', ''], ['doc', '7.5']],
				['get', 'b2'],
				['zscore', 'idx2', 'doc'],
			]),
		).resolves.toStrictEqual([7, '7', 7])
	})

	test('sorted set members may be named like Object.prototype properties', async () => {
		const d = make()
		const names = ['toString', '__proto__', 'constructor']
		await expect(
			d.exec(names.map((m, i) => ['zadd', 'z', i + 1, m] as const)),
		).resolves.toStrictEqual([1, 1, 1])
		await expect(
			d.exec([
				['zcard', 'z'],
				['zscore', 'z', '__proto__'],
				['zmscore', 'z', 'toString', 'hasOwnProperty'],
				['zincrby', 'z', 10, 'constructor'],
				['zrange', 'z', 0, -1],
				['zrem', 'z', 'toString', 'valueOf'],
				['zcard', 'z'],
			]),
		).resolves.toStrictEqual([3, 2, [1, null], 13, names, 1, 2])
	})
})
