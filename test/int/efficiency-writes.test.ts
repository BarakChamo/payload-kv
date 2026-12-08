import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { getKV } from '../../src/index.js'
import { getService } from '../../src/service.js'
import { defined } from '../../src/utils/invariant.js'
import { efficiencyTools, failNextUpdate } from '../helpers/efficiency.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

/**
 * @description Efficiency guarantees: round trips, command shapes, documents loaded and database calls.
 * (Correctness of the same paths is covered by fields/query/collections tests; here the point is
 * *how* the data is read.)
 */
let t: TestContext
const O = { overrideAccess: true } as const
const { P, dbCalls, opCount } = efficiencyTools(() => t)

beforeAll(async () => {
	t = await setupTestPayload()
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

afterEach(() => {
	vi.useRealTimers()
	getService(t.payload).options.query = {}
})

/** @description KV writes (del / set / zadd / zrem) since the last stats reset. */
const writes = () => t.stats.commands.filter((c) => ['del', 'set', 'zadd', 'zrem'].includes(c[0]))

// @lat: [[tests#Efficiency tests#Atomic write cost]]
describe('atomic writes', () => {
	test('incr / toggle / list remove are one command each; existence is cached for overrideAccess', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Atomic' },
			...O,
		})
		const kv = getKV(t.payload)
		const base = { collection: 'posts', id: post.id, ...O }
		const first = await dbCalls(async () => kv.incr({ ...base, field: 'views' }))
		expect(first.calls['count:posts']).toHaveLength(1)
		t.resetStats()
		const second = await dbCalls(async () => kv.incr({ ...base, field: 'views' }))
		expect(second.calls['count:posts']).toBeUndefined()
		expect(t.stats).toMatchObject({ byOp: { script: 1 }, trips: 1 })

		t.resetStats()
		await expect(kv.toggle({ ...base, field: 'likes', member: 'u1' })).resolves.toBe(true)
		expect(t.stats).toMatchObject({ byOp: { script: 1 }, trips: 1 })
		await expect(kv.get({ ...base, field: 'likes' })).resolves.toBe(1)

		const item = await kv.push({ ...base, field: 'comments', item: { body: 'x' } })
		t.resetStats()
		await expect(kv.remove({ ...base, field: 'comments', member: item.id })).resolves.toBe(true)
		expect(t.stats).toMatchObject({ byOp: { script: 1 }, trips: 1 })

		// Deleting the document clears the existence cache
		await t.payload.delete({ collection: 'posts', id: post.id, ...O })
		await expect(kv.incr({ ...base, field: 'views' })).rejects.toThrow('Not Found')
	})

	test('counter min/max are applied atomically and the index holds the clamped value', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Stock' },
			...O,
		})
		const kv = getKV(t.payload)
		const base = { collection: 'posts', field: 'stock', id: post.id, ...O }
		await expect(kv.incr({ ...base, by: 150 })).resolves.toBe(100)
		await expect(kv.incr({ ...base, by: -30 })).resolves.toBe(70)
		await expect(kv.incr({ ...base, by: -500 })).resolves.toBe(0)
		const [score] = await t.driver.exec([['zscore', P('i:posts:stock'), String(post.id)]])
		expect(score).toBe(0)
		await Promise.all(Array.from({ length: 20 }, async () => kv.incr({ ...base, by: 10 })))
		await expect(kv.get(base)).resolves.toBe(100)
	})

	test('document writes held for a transaction go out as one atomic batch at commit', async () => {
		for (let i = 0; i < 4; i += 1) {
			await t.payload.create({
				collection: 'posts',
				data: { category: 'life', title: `Bulk ${i}` } as never,
				...O,
			})
		}
		t.resetStats()
		const res = await t.payload.update({
			collection: 'posts',
			data: { score: 42 },
			where: { category: { equals: 'life' } },
			...O,
		})
		expect(res.docs).toHaveLength(4)
		const sets = t.stats.commands.filter((c) => c[0] === 'set')
		expect(sets).toHaveLength(4)
		const found = await t.payload.find({
			collection: 'posts',
			where: { category: { equals: 'life' } },
			...O,
		})
		expect(found.docs.every((d) => (d as unknown as { score: number }).score === 42)).toBe(true)
	})
})

// @lat: [[tests#Efficiency tests#Sync cost]]
describe('write-behind sync', () => {
	test('one database update per document for all its dirty fields; failures are retried next run', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Sync merge' },
			...O,
		})
		const kv = getKV(t.payload)
		// Drain anything earlier tests left dirty
		await kv.sync()
		await kv.incr({ by: 4, collection: 'posts', field: 'views', id: post.id, ...O })
		await kv.push({
			collection: 'posts',
			field: 'comments',
			id: post.id,
			item: { body: 'hi' },
			...O,
		})

		const restore = failNextUpdate(t)
		try {
			const failed = await kv.sync()
			expect(failed.synced).toBe(0)
		} finally {
			restore()
		}
		const { calls, result } = await dbCalls(async () => kv.sync())
		expect(result.synced).toBe(2)
		expect(calls['updateOne:posts']).toHaveLength(1)
		const row = (await t.payload.db.findOne({
			collection: 'posts',
			where: { id: { equals: post.id } },
		})) as Record<string, unknown>
		expect(row).toMatchObject({ viewsSnapshot: 4 })
		const [comment] = row.commentsSnapshot as { body: string }[]
		expect(defined(comment, 'snapshotted comment').body).toBe('hi')
	})
})

// @lat: [[tests#Efficiency tests#Unchanged update cost]]
describe('document updates', () => {
	test('an update that leaves KV values alone writes nothing to KV (and keeps their TTLs running)', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { banner: 'Sale', score: 5, title: 'upd' },
			...O,
		})
		vi.useFakeTimers({ now: Date.now() + 1_800_000, toFake: ['Date'] })
		try {
			const before = await getKV(t.payload).ttl({
				collection: 'posts',
				field: 'banner',
				id: post.id,
				...O,
			})
			t.resetStats()
			await t.payload.update({ collection: 'posts', data: { title: 'renamed' }, id: post.id, ...O })
			expect(writes()).toStrictEqual([])
			await expect(
				getKV(t.payload).ttl({ collection: 'posts', field: 'banner', id: post.id, ...O }),
			).resolves.toBeLessThanOrEqual(defined(before, 'banner TTL'))

			// REST (the admin form submits every field) behaves the same
			t.resetStats()
			const current = await t.api('GET', `/posts/${post.id}`, { as: 'admin' })
			const doc = (await current.json()) as Record<string, unknown>
			t.resetStats()
			const res = await t.api('PATCH', `/posts/${post.id}`, {
				as: 'admin',
				body: { ...doc, title: 'form save' },
			})
			expect(res.status).toBe(200)
			expect(writes()).toStrictEqual([])

			// A changed value is still written, with its index entry
			t.resetStats()
			await t.payload.update({
				collection: 'posts',
				data: { score: 6 },
				id: post.id,
				...O,
			})
			expect(writes().map((c) => c[0])).toStrictEqual(['set', 'zadd'])
		} finally {
			vi.useRealTimers()
		}
	})
})

// @lat: [[tests#Efficiency tests#KV collection create cost]]
test('KV collection create: the id and unique values are checked inside the write (one round trip)', async () => {
	t.resetStats()
	await t.payload.create({
		collection: 'reservations',
		data: { code: 'GEN-ID-1', status: 'held' } as never,
		...O,
	})
	expect(opCount('exists')).toBe(0)
	expect(opCount('smembers')).toBe(0)
	expect(t.stats.byOp.guarded).toBe(1)
	// A client-chosen id that is taken fails the same way a database unique constraint would
	await expect(
		t.payload.create({
			collection: 'reservations',
			data: { code: 'GEN-ID-2', id: 'custom-1', status: 'held' } as never,
			...O,
		}),
	).resolves.toMatchObject({ id: 'custom-1' })
	await expect(
		t.payload.create({
			collection: 'reservations',
			data: { code: 'GEN-ID-3', id: 'custom-1', status: 'held' } as never,
			...O,
		}),
	).rejects.toThrow('The following field is invalid: id')
})
