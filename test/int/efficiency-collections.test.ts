import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { getKV } from '../../src/index.js'
import { getService } from '../../src/service.js'
import { defined } from '../../src/utils/invariant.js'
import { efficiencyTools } from '../helpers/efficiency.js'
import type { PostWithReservations } from '../helpers/kv-collections.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

/**
 * @description Efficiency guarantees: round trips, command shapes, documents loaded and database calls.
 * (Correctness of the same paths is covered by fields/query/collections tests; here the point is
 * *how* the data is read.)
 */
let t: TestContext
const O = { overrideAccess: true } as const
const { P, mgetKeys, opCount } = efficiencyTools(() => t)

beforeAll(async () => {
	t = await setupTestPayload()
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

afterEach(() => {
	vi.useRealTimers()
	getService(t.payload).options.query = {}
})

/** @description Reservation `i` of the seed: sources, seats, statuses and users vary with i. */
const effReservation = (ctx: TestContext, i: number) => ({
	code: `EFF-${i}`,
	meta: { source: i % 2 ? 'web' : 'app' },
	seats: i % 6,
	status: i % 3 ? 'held' : 'confirmed',
	user: i % 4 ? ctx.users.alice.id : ctx.users.bob.id,
})

/** @description Every third joined reservation belongs to alice, the rest to bob. */
const joinUser = (ctx: TestContext, i: number) => (i % 3 ? ctx.users.bob.id : ctx.users.alice.id)

/**
 * @description Runs `check` unless the store is real Redis, which expires keys on its own clock
 * (the faked Date does not move it).
 */
const unlessRedisClock = async (ctx: TestContext, check: () => Promise<void>) => {
	if (ctx.kv !== 'upstash') {
		await check()
	}
}

// @lat: [[tests#Efficiency tests#KV collection plan cost]]
describe('KV collections', () => {
	const ids: string[] = []
	/** @description The first seeded reservation. */
	const first = () => defined(ids[0], 'the first seeded reservation')
	beforeAll(async () => {
		for (let i = 0; i < 120; i += 1) {
			const r = await t.payload.create({
				collection: 'reservations',
				data: effReservation(t, i) as never,
				...O,
			})
			ids.push(r.id)
		}
	})

	test('index-only plans load just the requested page', async () => {
		t.resetStats()
		const res = await t.payload.find({
			collection: 'reservations',
			depth: 0,
			limit: 5,
			sort: 'seats',
			where: { status: { equals: 'held' } },
			...O,
		})
		expect(res.docs).toHaveLength(5)
		expect(res.totalDocs).toBeGreaterThanOrEqual(80)
		expect(mgetKeys()).toBe(5)
		expect(res.docs.map((d) => (d as unknown as { seats: number }).seats)).toStrictEqual(
			res.docs.map((d) => (d as unknown as { seats: number }).seats).toSorted((a, b) => a - b),
		)
	})

	test('two equality conditions are intersected in Redis (SINTER)', async () => {
		t.resetStats()
		const res = await t.payload.find({
			collection: 'reservations',
			depth: 0,
			limit: 3,
			where: { status: { equals: 'confirmed' }, user: { equals: t.users.bob.id } },
			...O,
		})
		expect(t.stats.byOp.sinter).toBe(1)
		expect(res.docs.every((d) => (d as unknown as { status: string }).status === 'confirmed')).toBe(
			true,
		)
		expect(res.totalDocs).toBe(10)
		// 10 candidates ≤ max(10, 2 × limit): loaded directly in one MGET instead of scoring first
		expect(mgetKeys()).toBe(10)
	})

	test('or of indexed conditions stays index-only', async () => {
		t.resetStats()
		const res = await t.payload.find({
			collection: 'reservations',
			depth: 0,
			limit: 4,
			where: { or: [{ seats: { equals: 1 } }, { seats: { equals: 2 } }] },
			...O,
		})
		expect(res.docs).toHaveLength(4)
		expect(mgetKeys()).toBe(4)
	})

	test('count never loads documents when the filter is indexed', async () => {
		t.resetStats()
		const all = await t.payload.count({ collection: 'reservations', ...O })
		const held = await t.payload.count({
			collection: 'reservations',
			where: { status: { equals: 'held' } },
			...O,
		})
		expect(all.totalDocs).toBeGreaterThanOrEqual(120)
		expect(held.totalDocs).toBeGreaterThanOrEqual(80)
		expect(opCount('mget')).toBe(0)
	})

	test('counts and pages exclude documents that expired but are not cleaned up yet', async () => {
		vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
		const { totalDocs: before } = await t.payload.count({ collection: 'reservations', ...O })
		await t.payload.create({
			collection: 'reservations',
			data: {
				code: 'EXP-SOON',
				expiresAt: new Date(Date.now() + 120_000).toISOString(),
				status: 'held',
			} as never,
			...O,
		})
		const created = await t.payload.count({ collection: 'reservations', ...O })
		expect(created.totalDocs).toBe(before + 1)
		vi.setSystemTime(Date.now() + 121_000)
		await unlessRedisClock(t, async () => {
			const after = await t.payload.count({ collection: 'reservations', ...O })
			expect(after.totalDocs).toBe(before)
			const held = await t.payload.find({
				collection: 'reservations',
				depth: 0,
				limit: 1000,
				where: { status: { equals: 'held' } },
				...O,
			})
			expect(held.docs.map((d) => (d as unknown as { code: string }).code)).not.toContain(
				'EXP-SOON',
			)
			expect(held.totalDocs).toBe(held.docs.length)
		})
	})

	test('updates reuse the document Payload just read and skip unchanged unique checks', async () => {
		t.resetStats()
		await t.payload.update({
			collection: 'reservations',
			data: { seats: 5 },
			depth: 0,
			id: first(),
			...O,
		})
		// Payload's read; the write reuses it
		expect(mgetKeys()).toBe(1)
		// Unique `code` unchanged: not re-checked
		expect(opCount('smembers')).toBe(0)
		// Only the changed index entry (seats) and the document are written
		const writes = t.stats.commands
			.filter((c) => c[0] !== 'mget')
			.map((c) => `${c[0]} ${String(c[1]).split(':v1:')[1]}`)
		expect(writes).toStrictEqual([`set c:reservations:d:${first()}`, 'zadd c:reservations:z:seats'])
	})

	test('kvJoin with index-answerable access intersects in Redis (no document loads)', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Joined (eff)' },
			...O,
		})
		for (let i = 0; i < 12; i += 1) {
			await t.payload.create({
				collection: 'reservations',
				data: {
					code: `J-EFF-${i}`,
					post: post.id,
					user: joinUser(t, i),
				} as never,
				...O,
			})
		}
		t.resetStats()
		const aliceRes = await t.api('GET', `/posts/${post.id}?depth=0`, { as: 'alice' })
		const asAlice = (await aliceRes.json()) as PostWithReservations
		expect(asAlice.reservations).toHaveLength(4)
		// The reservations themselves were never loaded to check access
		expect(JSON.stringify(t.stats.commands)).not.toContain(':c:reservations:d:')
		const adminRes = await t.api('GET', `/posts/${post.id}?depth=1`, { as: 'admin' })
		const asAdmin = (await adminRes.json()) as PostWithReservations
		const codes = asAdmin.reservations.map((r) => r.code)
		// KvJoin limit
		expect(codes).toHaveLength(10)
		// Newest first
		expect(codes[0]).toBe('J-EFF-11')
	})

	test('reindex rebuilds collection indexes from the stored documents', async () => {
		const before = await t.payload.count({
			collection: 'reservations',
			where: { status: { equals: 'held' } },
			...O,
		})
		const keys = await t.driver.keys(P('c:reservations:e:status:'))
		await t.driver.exec([['del', ...keys]])
		const emptied = await t.payload.count({
			collection: 'reservations',
			where: { status: { equals: 'held' } },
			...O,
		})
		expect(emptied.totalDocs).toBe(0)
		const { documents } = await getKV(t.payload).reindexCollection('reservations')
		await expect(getKV(t.payload).reindexCollection('posts')).rejects.toThrow(
			/not a KV collection/u,
		)
		expect(documents).toBeGreaterThan(100)
		await expect(
			t.payload.count({
				collection: 'reservations',
				where: { status: { equals: 'held' } },
				...O,
			}),
		).resolves.toStrictEqual(before)
	})
})
