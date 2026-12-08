import { describe, expect, test } from 'vitest'

import { upstashDriver } from '../../src/drivers/upstash.js'
import { defined } from '../../src/utils/invariant.js'

/** @description The Upstash driver against a real database. Needs UPSTASH_REDIS_REST_URL / _TOKEN. */
const { UPSTASH_REDIS_REST_TOKEN: token, UPSTASH_REDIS_REST_URL: url } = process.env

// @lat: [[tests#Live services#Live Upstash driver]]
describe.skipIf(!url || !token)('upstash driver (live)', () => {
	test('commands, Lua scripts (EVAL then EVALSHA, cjson), MULTI and read-your-writes', async () => {
		const seen: (null | string)[] = []
		const d = upstashDriver({
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				seen.push(
					(init?.headers as Record<string, string> | undefined)?.['upstash-sync-token'] ?? null,
				)
				return fetch(input, init)
			},
			token,
			url,
		})
		const p = `live${Date.now().toString(36)}`
		try {
			await expect(
				d.exec([
					['set', `${p}:a`, 'x'],
					['get', `${p}:a`],
					['incrby', `${p}:n`, 4],
				]),
			).resolves.toStrictEqual(['OK', 'x', 4])
			// Scripts: first EVAL, then EVALSHA (same results)
			for (let i = 0; i < 2; i += 1) {
				await d.exec([
					['script', 'incr', [`${p}:c`, `${p}:idx`, `${p}:dirty`], ['doc', 7, 0, 0, 10]],
				])
			}
			await expect(
				d.exec([
					['get', `${p}:c`],
					['zscore', `${p}:idx`, 'doc'],
					['smembers', `${p}:dirty`],
				]),
			).resolves.toStrictEqual(['10', 10, ['doc']])
			await expect(
				d.exec([['script', 'set_member', [`${p}:s`, `${p}:si`, ''], ['doc', 'u1', 'toggle']]]),
			).resolves.toStrictEqual([[1, 1]])
			await d.exec([['rpush', `${p}:l`, JSON.stringify({ id: 'a' }), JSON.stringify({ id: 'b' })]])
			// Cjson in Lua
			await expect(
				d.exec([['script', 'list_remove', [`${p}:l`, ''], ['doc', 'a']]]),
			).resolves.toStrictEqual([1])
			// Atomic MULTI with a script
			await expect(
				d.exec(
					[
						['script', 'incr', [`${p}:m`, '', ''], ['doc', 1.5, 1, '', '']],
						['get', `${p}:m`],
					],
					{ atomic: true },
				),
			).resolves.toStrictEqual(['1.5', '1.5'])
			// New set commands
			await d.exec([
				['sadd', `${p}:x`, '1', '2'],
				['sadd', `${p}:y`, '2', '3'],
			])
			const [inter, union] = (await d.exec([
				['sinter', `${p}:x`, `${p}:y`],
				['sunion', `${p}:x`, `${p}:y`],
			])) as string[][]
			expect(inter).toStrictEqual(['2'])
			expect([...defined(union, 'SUNION result')].toSorted()).toStrictEqual(['1', '2', '3'])
			const written = await d.keys(`${p}:`)
			expect(written.length).toBeGreaterThanOrEqual(10)
			// Sync token round-trips
			expect(seen.some(Boolean)).toBe(true)
		} finally {
			const keys = await d.keys(`${p}:`)
			if (keys.length > 0) {
				await d.exec([['del', ...keys]])
			}
		}
	})
})
