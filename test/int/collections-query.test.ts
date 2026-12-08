import type { CollectionConfig, Where } from 'payload'
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { getKV } from '../../src/index.js'
import { expireOnServer, findFixture, reserver } from '../helpers/kv-collections.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const
const reserve = reserver(() => t)

// A KV collection with numeric custom ids
const Tickets: CollectionConfig = {
	slug: 'tickets',
	access: { create: () => true, read: () => true },
	custom: { kv: true },
	fields: [{ name: 'id', type: 'number' }],
}

beforeAll(async () => {
	t = await setupTestPayload({ collections: (collections) => [...collections, Tickets] })
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

/** @description The ids, as numbers, of the tickets a find with these arguments returns. */
const ticketIDs = async (args: Record<string, unknown>) => {
	const res = await t.payload.find({ collection: 'tickets' as never, ...O, ...args })
	return (res.docs as { id: number | string }[]).map((d) => Number(d.id))
}

afterEach(() => {
	vi.useRealTimers()
})

// @lat: [[tests#Integration tests#KV collection queries]]
describe('KV collections', () => {
	test('find: filters (indexed and scanned), sort, pagination, nested and hasMany fields', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Event' },
			...O,
		})
		for (let i = 1; i <= 7; i += 1) {
			await reserve(findFixture(i, post.id))
		}
		const base = { collection: 'reservations' as const, limit: 100, ...O }
		const codes = async (args: Record<string, unknown>) => {
			const res = await t.payload.find({ ...base, ...args })
			return (res.docs as unknown as { code: string }[]).map((d) => d.code)
		}
		const sortedCodes = async (args: Record<string, unknown>) => {
			const list = await codes(args)
			return list.toSorted()
		}
		const scoped = (w: Where): Where => ({
			and: [{ post: { equals: post.id } }, w],
		})

		await expect(
			sortedCodes({ where: scoped({ status: { equals: 'confirmed' } }) }),
		).resolves.toStrictEqual(['F-5', 'F-6', 'F-7'])
		await expect(
			codes({ sort: '-seats', where: scoped({ seats: { greater_than: 4 } }) }),
		).resolves.toStrictEqual(['F-7', 'F-6', 'F-5'])
		await expect(
			codes({ sort: 'seats', where: scoped({ seats: { less_than_equal: 2 } }) }),
		).resolves.toStrictEqual(['F-1', 'F-2'])
		await expect(
			sortedCodes({ where: scoped({ 'meta.source': { equals: 'app' } }) }),
		).resolves.toStrictEqual(['F-2', 'F-4', 'F-6'])
		await expect(codes({ where: scoped({ tags: { contains: 'vip' } }) })).resolves.toStrictEqual([
			'F-3',
		])
		await expect(codes({ where: scoped({ code: { like: 'f-7' } }) })).resolves.toStrictEqual([
			'F-7',
		])
		await expect(
			sortedCodes({
				where: scoped({ or: [{ seats: { equals: 1 } }, { status: { equals: 'confirmed' } }] }),
			}),
		).resolves.toStrictEqual(['F-1', 'F-5', 'F-6', 'F-7'])
		await expect(sortedCodes({ where: scoped({ seats: { in: '2,3' } }) })).resolves.toStrictEqual([
			'F-2',
			'F-3',
		])

		const page = await t.payload.find({
			...base,
			limit: 3,
			page: 2,
			sort: 'seats',
			where: scoped({}),
		})
		expect(page.docs.map((d) => (d as unknown as { code: string }).code)).toStrictEqual([
			'F-4',
			'F-5',
			'F-6',
		])
		expect(page).toMatchObject({ hasNextPage: true, page: 2, totalDocs: 7, totalPages: 3 })

		const { totalDocs } = await t.payload.count({
			collection: 'reservations',
			where: scoped({ status: { equals: 'held' } }),
			...O,
		})
		expect(totalDocs).toBe(4)

		const distinct = await t.payload.findDistinct({
			collection: 'reservations',
			field: 'status',
			where: scoped({}),
			...O,
		} as never)
		expect(
			(distinct as unknown as { values: { status: string }[] }).values.map((v) => v.status),
		).toStrictEqual(['confirmed', 'held'])

		// Default sort is newest first, paged directly from the sorted set
		const newest = await t.payload.find({ collection: 'reservations', limit: 2, ...O })
		expect(newest.docs.map((d) => (d as unknown as { code: string }).code)).toStrictEqual([
			'F-7',
			'F-6',
		])
	})

	test('numeric ids sort numerically on every path', async () => {
		for (let id = 1; id <= 12; id += 1) {
			const created = await t.payload.create({
				collection: 'tickets' as never,
				data: { id } as never,
				...O,
			})
			// Returned as numbers, as from a database
			expect((created as { id: unknown }).id).toBe(id)
		}
		const one = await t.payload.findByID({ collection: 'tickets' as never, id: 3, ...O })
		expect((one as { id: unknown }).id).toBe(3)
		const all = await t.payload.find({ collection: 'tickets' as never, limit: 3, ...O })
		expect((all.docs as { id: unknown }[]).every((d) => typeof d.id === 'number')).toBe(true)
		// More candidates than a direct load: ordered by the index
		await expect(ticketIDs({ limit: 3, sort: 'id' })).resolves.toStrictEqual([1, 2, 3])
		await expect(ticketIDs({ limit: 3, sort: '-id' })).resolves.toStrictEqual([12, 11, 10])
		// Few candidates: loaded and sorted in memory
		await expect(
			ticketIDs({ sort: 'id', where: { id: { in: [10, 9, 2] } } }),
		).resolves.toStrictEqual([2, 9, 10])
		// As Payload: `pagination: false` still honors a limit, on every path
		for (const args of [{ sort: 'id' }, { sort: '-createdAt' }, { sort: '-id', where: {} }]) {
			const res = await t.payload.find({
				collection: 'tickets' as never,
				limit: 2,
				pagination: false,
				...O,
				...args,
			})
			expect(res).toMatchObject({ limit: 2, totalDocs: 2, totalPages: 1 })
		}
		await expect(ticketIDs({ limit: 2, pagination: false, sort: 'id' })).resolves.toStrictEqual([
			1, 2,
		])
	})

	test('bulk update and delete by where', async () => {
		for (let i = 0; i < 3; i += 1) {
			await reserve({ code: `BULK-${i}`, seats: 50 + i })
		}
		const res = await t.payload.update({
			collection: 'reservations',
			data: { status: 'cancelled' },
			where: { seats: { greater_than_equal: 50 } },
			...O,
		})
		expect(res.docs).toHaveLength(3)
		expect(res.docs.every((d) => (d as unknown as { status: string }).status === 'cancelled')).toBe(
			true,
		)
		const cancelled = await t.payload.find({
			collection: 'reservations',
			where: { status: { equals: 'cancelled' } },
			...O,
		})
		expect(cancelled.totalDocs).toBe(3)
		await t.payload.delete({
			collection: 'reservations',
			where: { status: { equals: 'cancelled' } },
			...O,
		})
		const remaining = await t.payload.find({
			collection: 'reservations',
			where: { status: { equals: 'cancelled' } },
			...O,
		})
		expect(remaining.totalDocs).toBe(0)
	})

	test('TTL: documents expire and disappear from queries and indexes', async () => {
		vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
		const doc = await reserve({ code: 'TTL-1', status: 'held' })
		const keep = await reserve({
			code: 'TTL-KEEP',
			expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
			status: 'held',
		})
		vi.setSystemTime(Date.now() + 901_000)
		await expireOnServer(t, doc.id)
		await expect(
			t.payload.findByID({ collection: 'reservations', id: doc.id, ...O }),
		).rejects.toThrow('Not Found')
		const held = await t.payload.find({
			collection: 'reservations',
			where: { status: { equals: 'held' } },
			...O,
			limit: 1000,
		})
		const codes = held.docs.map((d) => (d as unknown as { code: string }).code)
		expect(codes).not.toContain('TTL-1')
		expect(codes).toContain('TTL-KEEP')
		// The lazy cleanup removed index entries of the expired doc
		const [member] = await t.driver.exec([
			['sismember', `${t.prefix}:v1:c:reservations:e:status:held`, doc.id],
		])
		expect(member).toBe(0)
		expect(keep.id).toBeTypeOf('string')
	})

	test('prune removes expired index entries', async () => {
		vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
		const doc = await reserve({ code: 'PRUNE-1' })
		vi.setSystemTime(Date.now() + 901_000)
		await expireOnServer(t, doc.id)
		const { removed } = await getKV(t.payload).prune()
		expect(removed).toBeGreaterThanOrEqual(1)
		const [score] = await t.driver.exec([['zscore', `${t.prefix}:v1:c:reservations:all`, doc.id]])
		expect(score).toBeNull()
	})
})
