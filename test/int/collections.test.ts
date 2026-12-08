import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { getKV } from '../../src/index.js'
import { getService } from '../../src/service.js'
import { defined } from '../../src/utils/invariant.js'
import { reserver, storedCollections } from '../helpers/kv-collections.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const
const reserve = reserver(() => t)

beforeAll(async () => {
	t = await setupTestPayload()
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

afterEach(() => {
	vi.useRealTimers()
})

// @lat: [[tests#Integration tests#KV collection basics]]
describe('KV collections', () => {
	test('no database table/collection is created for KV collections', async () => {
		const stored = storedCollections(t)
		expect(stored).not.toContain('reservations')
		expect(stored).toContain('posts')
	})

	test('CRUD through the Local API', async () => {
		const created = await reserve({
			code: 'CRUD-1',
			meta: { priority: 2, source: 'web' },
			seats: 2,
			tags: ['vip', 'early'],
		})
		expect(created.id).toBeTypeOf('string')
		expect(created).toMatchObject({
			code: 'CRUD-1',
			meta: { priority: 2, source: 'web' },
			seats: 2,
			status: 'held',
			tags: ['vip', 'early'],
		})
		expect(Date.parse(defined(created.expiresAt, 'expiresAt')) - Date.now()).toBeGreaterThan(
			890_000,
		)

		const found = await t.payload.findByID({ collection: 'reservations', id: created.id, ...O })
		expect(found).toMatchObject({ code: 'CRUD-1', seats: 2 })

		const updated = await t.payload.update({
			collection: 'reservations',
			data: { status: 'confirmed' },
			id: created.id,
			...O,
		})
		expect(updated).toMatchObject({ code: 'CRUD-1', seats: 2, status: 'confirmed' })
		expect(updated.createdAt).toBe(created.createdAt)

		await t.payload.delete({ collection: 'reservations', id: created.id, ...O })
		await expect(
			t.payload.findByID({ collection: 'reservations', id: created.id, ...O }),
		).rejects.toThrow('Not Found')
		const keys = await t.driver.keys(`${t.prefix}:v1:c:reservations:d:${created.id}`)
		expect(keys).toStrictEqual([])
	})

	test('long indexed values (hashed index keys) still query and stay unique', async () => {
		const long = `LONG-${'x'.repeat(400)}`
		const doc = await reserve({ code: long })
		const found = await t.payload.find({
			collection: 'reservations',
			where: { code: { equals: long } },
			...O,
		})
		expect(found.docs.map((d) => d.id)).toStrictEqual([doc.id])
		const longer = await t.payload.find({
			collection: 'reservations',
			where: { code: { equals: `${long}y` } },
			...O,
		})
		expect(longer.totalDocs).toBe(0)
		// Hashing goes by UTF-8 bytes: 70 CJK characters (210 bytes) are verified, not trusted
		const { stores } = getService(t.payload) as unknown as {
			stores: Map<string, { plan: (where: unknown) => Promise<{ exact: boolean }> }>
		}
		const cjk = { code: { equals: '漢'.repeat(70) } }
		await expect(stores.get('reservations')?.plan(cjk)).resolves.toMatchObject({ exact: false })
		await expect(reserve({ code: long })).rejects.toThrow('The following field is invalid: code')
		// A value starting with "!" never collides with "no value"
		await reserve({ code: '!null' })
		const bang = await t.payload.find({
			collection: 'reservations',
			where: { code: { equals: '!null' } },
			...O,
		})
		expect(bang.totalDocs).toBe(1)
	})

	test('review regressions: ids that do not exist, duplicate ids, unique numbers, empty `in`', async () => {
		const real = await reserve({ code: 'REG-REAL' })
		const missing = await t.payload.count({
			collection: 'reservations',
			where: { id: { equals: 'does-not-exist' } },
			...O,
		})
		expect(missing.totalDocs).toBe(0)
		const some = await t.payload.count({
			collection: 'reservations',
			where: { id: { in: [real.id, 'nope-1', 'nope-2'] } },
			...O,
		})
		expect(some.totalDocs).toBe(1)
		const page = await t.payload.find({
			collection: 'reservations',
			sort: '-seats',
			where: { id: { in: [real.id, 'nope'] } },
			...O,
		})
		expect(page.docs.map((d) => d.id)).toStrictEqual([real.id])
		expect(page.totalDocs).toBe(1)

		// Creating with an id that already exists fails instead of overwriting (and corrupting indexes)
		await t.payload.create({
			collection: 'presence',
			data: { id: 'dup-1', room: 'a' },
			...O,
		})
		await expect(
			t.payload.create({ collection: 'presence', data: { id: 'dup-1', room: 'b' }, ...O }),
		).rejects.toThrow('The following field is invalid: id')
		const inA = await t.payload.find({
			collection: 'presence',
			where: { room: { equals: 'a' } },
			...O,
		})
		expect(inA.docs.map((d) => d.id)).toContain('dup-1')
		const inB = await t.payload.find({
			collection: 'presence',
			where: { room: { equals: 'b' } },
			...O,
		})
		expect(inB.totalDocs).toBe(0)

		// Unique on a number field (range-indexed)
		await t.payload.create({ collection: 'presence', data: { room: 'u', seq: 5 }, ...O })
		await expect(
			t.payload.create({ collection: 'presence', data: { room: 'u', seq: 5 }, ...O }),
		).rejects.toThrow('The following field is invalid: seq')
		await t.payload.create({ collection: 'presence', data: { room: 'u', seq: 6 }, ...O })

		// `in: []` matches nothing (Redis rejects a SUNION without keys)
		const noneFound = await t.payload.find({
			collection: 'reservations',
			where: { status: { in: [] } },
			...O,
		})
		expect(noneFound.totalDocs).toBe(0)
		const noneCounted = await t.payload.count({
			collection: 'reservations',
			where: { status: { in: [] } },
			...O,
		})
		expect(noneCounted.totalDocs).toBe(0)
	})

	test('review regressions: whole-collection index scans respect maxScan; reindex never deletes documents', async () => {
		const options = getService(t.payload).collections.get('reservations') as { maxScan: number }
		const previous = options.maxScan
		await reserve({ code: 'SCAN-1' })
		await reserve({ code: 'SCAN-2' })
		options.maxScan = 1
		try {
			await expect(
				t.payload.find({ collection: 'reservations', sort: 'seats', ...O }),
			).rejects.toThrow(/maxScan/u)
			await expect(
				t.payload.find({ collection: 'reservations', pagination: false, ...O }),
			).rejects.toThrow(/maxScan/u)
		} finally {
			options.maxScan = previous
		}
		const tricky = await t.payload.create({
			collection: 'presence',
			data: { id: 'org:m:42:e:x', room: 'r' },
			...O,
		})
		await getKV(t.payload).reindexCollection('presence')
		const kept = await t.payload.findByID({ collection: 'presence', id: tricky.id, ...O })
		expect(kept.room).toBe('r')
	})

	test('validation and unique constraints still apply', async () => {
		await expect(
			t.payload.create({ collection: 'reservations', data: { seats: 1 } as never, ...O }),
		).rejects.toThrow('The following field is invalid: Code')
		await reserve({ code: 'UNIQUE-1' })
		await expect(reserve({ code: 'UNIQUE-1' })).rejects.toThrow(
			'The following field is invalid: code',
		)
	})
})
