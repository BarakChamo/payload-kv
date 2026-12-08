import { beforeAll, describe, expect, test, vi } from 'vitest'

import { getKV } from '../../src/index.js'
import { defined } from '../../src/utils/invariant.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const
// KV-collection writes need no database transaction (and SQLite can't run concurrent ones)
const W = { ...O, disableTransaction: true } as const

beforeAll(async () => {
	t = await setupTestPayload()
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

const reserve = async (code: string, data: Record<string, unknown> = {}) => {
	const doc = await t.payload.create({
		collection: 'reservations',
		data: { code, status: 'held', ...data } as never,
		...W,
	})
	return doc.id
}

/** @description Three updates of one reservation's status, all at once. */
const raceStatusUpdates = async (id: number | string) =>
	Promise.all(
		(['confirmed', 'cancelled', 'held'] as const).map(async (status) =>
			t.payload.update({ collection: 'reservations', data: { status }, id, ...W }),
		),
	)

/** @description The index removals (SREM / ZREM) that touched the index key ending in `key`. */
const removalsOf = (commands: TestContext['stats']['commands'], key: string) =>
	commands.filter((c) => (c[0] === 'srem' || c[0] === 'zrem') && String(c[1]).endsWith(key))

// @lat: [[tests#Integration tests#Concurrent KV collection writes]]
describe('KV collections under concurrent writes', () => {
	test('concurrent updates leave every index consistent with the stored document', async () => {
		for (let round = 0; round < 5; round += 1) {
			const id = await reserve(`RACE-${round}`)
			await raceStatusUpdates(id)
			const stored = (await t.payload.findByID({
				collection: 'reservations',
				id,
				...O,
			})) as unknown as { status: string }
			let matches = 0
			for (const status of ['held', 'confirmed', 'cancelled']) {
				const found = await t.payload.find({
					collection: 'reservations',
					depth: 0,
					where: { and: [{ code: { equals: `RACE-${round}` } }, { status: { equals: status } }] },
					...O,
				})
				for (const doc of found.docs as unknown as { status: string }[]) {
					expect(doc.status).toBe(status)
				}
				matches += found.totalDocs
				const count = await t.payload.count({
					collection: 'reservations',
					where: { status: { equals: status } },
					...O,
				})
				const listed = await t.payload.find({
					collection: 'reservations',
					depth: 0,
					limit: 0,
					pagination: false,
					where: { status: { equals: status } },
					...O,
				})
				expect(count.totalDocs).toBe(
					listed.docs.filter((d) => (d as unknown as { status: string }).status === status).length,
				)
			}
			expect(matches).toBe(1)
			expect(['held', 'confirmed', 'cancelled']).toContain(stored.status)
		}
	})

	test('concurrent creates cannot both claim a unique value or an id', async () => {
		const sameCode = await Promise.allSettled([reserve('UNIQ-RACE'), reserve('UNIQ-RACE')])
		expect(sameCode.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
		const sameID = await Promise.allSettled([
			reserve('ID-RACE-1', { id: 'race-id' }),
			reserve('ID-RACE-2', { id: 'race-id' }),
		])
		expect(sameID.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
		// The failure is a validation error on the right field, like a database unique constraint
		const failed = defined(
			sameCode.find((r) => r.status === 'rejected'),
			'the rejected duplicate create',
		)
		expect(JSON.stringify((failed.reason as { data?: unknown }).data)).toContain('code')
	})

	test('a delete racing an update removes every index entry', async () => {
		const id = await reserve('DEL-RACE')
		await Promise.allSettled([
			t.payload.update({ collection: 'reservations', data: { status: 'confirmed' }, id, ...W }),
			t.payload.delete({ collection: 'reservations', id, ...W }),
		])
		for (const status of ['held', 'confirmed']) {
			const found = await t.payload.find({
				collection: 'reservations',
				where: { and: [{ code: { equals: 'DEL-RACE' } }, { status: { equals: status } }] },
				...O,
			})
			expect(found.totalDocs).toBe(0)
		}
	})

	test('prune works in bounded chunks and removes index entries with grouped commands', async () => {
		const codes = Array.from({ length: 620 }, (_, i) => `PRUNE-${i}`)
		vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
		try {
			for (const code of codes) {
				await reserve(code)
			}
			vi.setSystemTime(Date.now() + 901_000)
			t.resetStats()
			const { removed } = await getKV(t.payload).prune()
			expect(removed).toBeGreaterThanOrEqual(codes.length)
			// Shared index keys get one variadic removal per chunk of 500, not one command per document
			for (const key of [
				'c:reservations:all',
				'c:reservations:exp',
				'c:reservations:e:status:held',
			]) {
				const hits = removalsOf(t.stats.commands, key)
				expect(hits.length).toBeLessThanOrEqual(2)
			}
			const left = await t.payload.count({
				collection: 'reservations',
				where: { code: { like: 'PRUNE-' } },
				...O,
			})
			expect(left.totalDocs).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})
})
