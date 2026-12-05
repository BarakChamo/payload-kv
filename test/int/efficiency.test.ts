import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { getKV } from '../../src/index.js'
import { getService } from '../../src/service.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

/**
 * @description Efficiency guarantees: round trips, command shapes, documents loaded and database calls.
 * (Correctness of the same paths is covered by fields/query/collections tests; here the point is
 * *how* the data is read.)
 */
let t: TestContext
const O = { overrideAccess: true } as const
const P = (s: string) => `${t.prefix}:v1:${s}`

/** @description Database calls by method:collection while `fn` runs. */
const dbCalls = async <T>(
	fn: () => Promise<T>,
): Promise<{ calls: Record<string, unknown[]>; result: T }> => {
	const db = t.payload.db as unknown as Record<string, (args: any) => unknown>
	const calls: Record<string, unknown[]> = {}
	const originals: Record<string, (args: any) => unknown> = {}
	for (const m of ['count', 'find', 'findOne', 'updateOne']) {
		originals[m] = db[m]!
		db[m] = function (this: unknown, args: { collection?: string }) {
			;(calls[`${m}:${args?.collection}`] ??= []).push(args)
			return originals[m]!.call(this, args)
		}
	}
	try {
		return { calls, result: await fn() }
	} finally {
		Object.assign(db, originals)
	}
}

const mgetKeys = () =>
	t.stats.commands.filter((c) => c[0] === 'mget').reduce((n, c) => n + c.length - 1, 0)

beforeAll(async () => {
	t = await setupTestPayload()
})

afterAll(async () => {
	await t?.cleanup()
})
afterEach(() => {
	vi.useRealTimers()
	getService(t.payload).options.query = {}
})

describe('reading KV fields on database documents', () => {
	test('a page reads every scalar field with one MGET and set counts with one ZMSCORE, in one round trip', async () => {
		const kv = getKV(t.payload)
		for (let i = 0; i < 30; i++) {
			const p = await t.payload.create({
				collection: 'posts',
				data: { category: 'news', score: i, title: `Page ${i}` } as never,
				...O,
			})
			await kv.incr({ by: i, collection: 'posts', field: 'views', id: p.id, ...O })
			if (i % 2) {
				await kv.add({ collection: 'posts', field: 'likes', id: p.id, member: 'u', ...O })
			}
		}
		t.resetStats()
		const res = await t.payload.find({
			collection: 'posts',
			limit: 30,
			select: { banner: true, likes: true, score: true, views: true } as never,
			where: { category: { equals: 'news' } },
			...O,
		})
		expect(res.docs).toHaveLength(30)
		expect(t.stats.trips).toBe(1)
		expect(t.stats.byOp).toStrictEqual({ mget: 1, zmscore: 1 })
		expect(mgetKeys()).toBe(90) // Views, score, banner × 30
		expect(res.docs.filter((d) => (d as unknown as { likes: number }).likes === 1)).toHaveLength(15)
	})

	test('fields the user may not read are not read from KV', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { secretNote: 'x', title: 'Hidden' },
			...O,
		})
		const secretKey = P(`f:posts:${post.id}:secretNote`)
		t.resetStats()
		await t.api('GET', `/posts/${post.id}`, { as: 'editor' })
		expect(JSON.stringify(t.stats.commands)).not.toContain(secretKey)
		t.resetStats()
		const asAdmin = await (await t.api('GET', `/posts/${post.id}`, { as: 'admin' })).json()
		expect(asAdmin.secretNote).toBe('x')
		expect(JSON.stringify(t.stats.commands)).toContain(secretKey)
	})

	test('authenticating a request does not read KV fields of the user (skipKVOnAuth)', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Auth' },
			...O,
		})
		t.resetStats()
		await t.api('GET', `/posts/${post.id}?depth=0`, { as: 'alice' })
		// Users have a kvJoin (reservations); it must not be resolved for req.user
		expect(JSON.stringify(t.stats.commands)).not.toContain(':j:user:')
		// Regular reads of users (including /me, which re-reads the user) still resolve it
		const user = await t.payload.findByID({ collection: 'users', id: t.users.alice.id, ...O })
		expect(user).toHaveProperty('reservations')
	})

	test('cacheTTL serves repeated reads from memory; writes through this process invalidate', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Cached' },
			...O,
		})
		const kv = getKV(t.payload)
		await kv.incr({ by: 3, collection: 'posts', field: 'impressions', id: post.id, ...O })
		const read = async () =>
			(
				(await t.payload.findByID({
					collection: 'posts',
					id: post.id,
					select: { impressions: true } as never,
					...O,
				})) as unknown as { impressions: number }
			).impressions
		await expect(read()).resolves.toBe(3)
		// Another instance writes directly: this process keeps serving the cached value until the TTL
		await t.driver.exec([['set', P(`f:posts:${post.id}:impressions`), '50']])
		t.resetStats()
		await expect(read()).resolves.toBe(3)
		expect(t.stats.trips).toBe(0)
		// A write through this process invalidates
		await expect(
			kv.incr({ collection: 'posts', field: 'impressions', id: post.id, ...O }),
		).resolves.toBe(51)
		await expect(read()).resolves.toBe(51)
	})
})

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
		await expect(kv.incr({ ...base, field: 'views' })).rejects.toThrow()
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
		for (let i = 0; i < 4; i++) {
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
		const writes = t.stats.commands.filter((c) => c[0] === 'set')
		expect(writes).toHaveLength(4)
		const found = await t.payload.find({
			collection: 'posts',
			where: { category: { equals: 'life' } },
			...O,
		})
		expect(found.docs.every((d) => (d as unknown as { score: number }).score === 42)).toBe(true)
	})
})

describe('queries on KV fields', () => {
	const titles = async (args: Record<string, unknown>) =>
		(
			(await t.payload.find({ collection: 'posts', limit: 1000, ...O, ...args } as never))
				.docs as unknown as { title: string }[]
		).map((d) => d.title)

	test('a filter resolves in one round trip (sizes and capped id lists in the same pipeline)', async () => {
		t.resetStats()
		await titles({ where: { views: { greater_than: 25 } } })
		expect(t.stats.byOp.zcount).toBeGreaterThanOrEqual(1)
		const before = t.stats.trips
		expect(before).toBeLessThanOrEqual(2) // Resolution + page read
	})

	test('large id lists switch to database-first and return the same results', async () => {
		const service = getService(t.payload)
		const queries: Record<string, unknown>[] = [
			{ where: { views: { greater_than: 5 } } },
			{ where: { views: { less_than: 10 } } },
			{ where: { views: { not_equals: 3 } } },
			{ where: { views: { in: [1, 2, 3] } } },
			{ where: { views: { not_in: [0, 1] } } },
			{ where: { likes: { exists: true } } },
			{ where: { score: { exists: false } } },
			{ where: { and: [{ views: { greater_than_equal: 2 } }, { category: { equals: 'news' } }] } },
			{ where: { or: [{ views: { greater_than: 27 } }, { title: { equals: 'Page 0' } }] } },
			{ sort: '-views', where: { score: { greater_than: 10 } } },
			{ sort: ['views', 'title'], where: { likes: { equals: 0 } } },
		]
		const expected = []
		for (const q of queries) {
			expected.push(await titles(q))
		}
		service.options.query = { inListThreshold: 1 }
		for (let i = 0; i < queries.length; i++) {
			const got = await titles(queries[i]!)
			if (queries[i]!.sort) {
				expect(got).toStrictEqual(expected[i])
			} else {
				expect([...got].toSorted()).toStrictEqual([...expected[i]!].toSorted())
			}
		}
		const { totalDocs } = await t.payload.count({
			collection: 'posts',
			where: { views: { greater_than: 5 } },
			...O,
		})
		service.options.query = {}
		const { totalDocs: reference } = await t.payload.count({
			collection: 'posts',
			where: { views: { greater_than: 5 } },
			...O,
		})
		expect(totalDocs).toBe(reference)
	})

	test('database-first never sends a large IN list', async () => {
		getService(t.payload).options.query = { inListThreshold: 3 }
		const { calls } = await dbCalls(async () => titles({ where: { views: { greater_than: 1 } } }))
		for (const args of calls['find:posts'] ?? []) {
			const json = JSON.stringify((args as { where?: unknown }).where ?? {})
			const ids = /"in":\[([^\]]*)\]/.exec(json)?.[1]?.split(',').length ?? 0
			expect(ids).toBeLessThanOrEqual(1000)
		}
	})

	test('leaderboard: sorting by a KV field without filters reads the page from the index', async () => {
		const { calls, result } = await dbCalls(async () =>
			t.payload.find({ collection: 'posts', limit: 3, sort: '-views', ...O }),
		)
		const finds = (calls['find:posts'] ?? []) as { limit?: number; where?: unknown }[]
		expect(finds.some((f) => (f.limit ?? 0) > 1000)).toBe(false) // No candidate scan
		const general = await (async () => {
			getService(t.payload).options.query = { inListThreshold: 0 }
			// A filter that matches everything forces the general database-first path
			return t.payload.find({
				collection: 'posts',
				limit: 3,
				sort: '-views',
				where: { title: { exists: true } },
				...O,
			})
		})()
		expect(result.docs.map((d) => d.id)).toStrictEqual(general.docs.map((d) => d.id))
		expect(result.totalDocs).toBe(general.totalDocs)
		const page2 = await t.payload.find({
			collection: 'posts',
			limit: 3,
			page: 2,
			sort: '-views',
			...O,
		})
		const page2General = await t.payload.find({
			collection: 'posts',
			limit: 3,
			page: 2,
			sort: '-views',
			where: { title: { exists: true } },
			...O,
		})
		expect(page2.docs.map((d) => d.id)).toStrictEqual(page2General.docs.map((d) => d.id))
	})

	test('leaderboard falls back correctly on ties and beyond the stored region', async () => {
		// Many posts have views 0 (not stored) and likes ties: compare every page with the general path
		for (const sort of ['-likes', 'likes', '-views', 'score', '-score']) {
			for (let page = 1; page <= 4; page++) {
				const fast = await t.payload.find({ collection: 'posts', limit: 4, page, sort, ...O })
				const general = await t.payload.find({
					collection: 'posts',
					limit: 4,
					page,
					sort,
					where: { title: { exists: true } },
					...O,
				})
				expect(fast.docs.map((d) => d.id)).toStrictEqual(general.docs.map((d) => d.id))
				expect(fast.totalDocs).toBe(general.totalDocs)
			}
		}
	})
})

describe('KV collections', () => {
	const ids: string[] = []
	beforeAll(async () => {
		for (let i = 0; i < 120; i++) {
			const r = await t.payload.create({
				collection: 'reservations',
				data: {
					code: `EFF-${i}`,
					meta: { source: i % 2 ? 'web' : 'app' },
					seats: i % 6,
					status: i % 3 ? 'held' : 'confirmed',
					user: i % 4 ? t.users.alice.id : t.users.bob.id,
				} as never,
				...O,
			})
			ids.push(String(r.id))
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
		expect(t.stats.byOp.mget ?? 0).toBe(0)
	})

	test('counts and pages exclude documents that expired but are not cleaned up yet', async () => {
		vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
		const before = (await t.payload.count({ collection: 'reservations', ...O })).totalDocs
		await t.payload.create({
			collection: 'reservations',
			data: {
				code: 'EXP-SOON',
				expiresAt: new Date(Date.now() + 120_000).toISOString(),
				status: 'held',
			} as never,
			...O,
		})
		expect((await t.payload.count({ collection: 'reservations', ...O })).totalDocs).toBe(before + 1)
		vi.setSystemTime(Date.now() + 121_000)
		if (t.kv === 'upstash') {
			await t.driver.exec([['del', `${P('c:reservations:d:')}never`]]) // Redis expires on its own clock: nothing to simulate here
			return
		}
		expect((await t.payload.count({ collection: 'reservations', ...O })).totalDocs).toBe(before)
		const held = await t.payload.find({
			collection: 'reservations',
			depth: 0,
			limit: 1000,
			where: { status: { equals: 'held' } },
			...O,
		})
		expect(held.docs.map((d) => (d as unknown as { code: string }).code)).not.toContain('EXP-SOON')
		expect(held.totalDocs).toBe(held.docs.length)
	})

	test('updates reuse the document Payload just read and skip unchanged unique checks', async () => {
		t.resetStats()
		await t.payload.update({
			collection: 'reservations',
			data: { seats: 5 },
			depth: 0,
			id: ids[0]!,
			...O,
		})
		expect(mgetKeys()).toBe(1) // Payload's read; the write reuses it
		expect(t.stats.byOp.smembers ?? 0).toBe(0) // Unique `code` unchanged: not re-checked
		// Only the changed index entry (seats) and the document are written
		const writes = t.stats.commands
			.filter((c) => c[0] !== 'mget')
			.map((c) => `${c[0]} ${String(c[1]).split(':v1:')[1]}`)
		expect(writes).toStrictEqual([`set c:reservations:d:${ids[0]}`, 'zadd c:reservations:z:seats'])
	})

	test('kvJoin with index-answerable access intersects in Redis (no document loads)', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Joined (eff)' },
			...O,
		})
		for (let i = 0; i < 12; i++) {
			await t.payload.create({
				collection: 'reservations',
				data: {
					code: `J-EFF-${i}`,
					post: post.id,
					user: i % 3 ? t.users.bob.id : t.users.alice.id,
				} as never,
				...O,
			})
		}
		t.resetStats()
		const asAlice = await (await t.api('GET', `/posts/${post.id}?depth=0`, { as: 'alice' })).json()
		expect(asAlice.reservations).toHaveLength(4)
		// The reservations themselves were never loaded to check access
		expect(JSON.stringify(t.stats.commands)).not.toContain(':c:reservations:d:')
		const asAdmin = await (await t.api('GET', `/posts/${post.id}?depth=1`, { as: 'admin' })).json()
		const codes = asAdmin.reservations.map((r: { code: string }) => r.code)
		expect(codes).toHaveLength(10) // KvJoin limit
		expect(codes[0]).toBe('J-EFF-11') // Newest first
	})

	test('reindex rebuilds collection indexes from the stored documents', async () => {
		const before = await t.payload.count({
			collection: 'reservations',
			where: { status: { equals: 'held' } },
			...O,
		})
		const keys = await t.driver.keys(P('c:reservations:e:status:'))
		await t.driver.exec([['del', ...keys]])
		expect(
			(
				await t.payload.count({
					collection: 'reservations',
					where: { status: { equals: 'held' } },
					...O,
				})
			).totalDocs,
		).toBe(0)
		const { documents } = await getKV(t.payload).reindexCollection('reservations')
		await expect(getKV(t.payload).reindexCollection('posts')).rejects.toThrow(/not a KV collection/)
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

describe('write-behind sync', () => {
	test('one database update per document for all its dirty fields; failures are retried next run', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Sync merge' },
			...O,
		})
		const kv = getKV(t.payload)
		await kv.sync() // Drain anything earlier tests left dirty
		await kv.incr({ by: 4, collection: 'posts', field: 'views', id: post.id, ...O })
		await kv.push({
			collection: 'posts',
			field: 'comments',
			id: post.id,
			item: { body: 'hi' },
			...O,
		})

		const db = t.payload.db as unknown as { updateOne: (a: unknown) => Promise<unknown> }
		const original = db.updateOne
		let failOnce = true
		db.updateOne = async function updateOne(this: unknown, args: unknown) {
			if (failOnce) {
				failOnce = false
				throw new Error('database unavailable')
			}
			return original.call(this, args)
		}
		try {
			expect((await kv.sync()).synced).toBe(0)
		} finally {
			db.updateOne = original
		}
		const { calls, result } = await dbCalls(async () => kv.sync())
		expect(result.synced).toBe(2)
		expect(calls['updateOne:posts']).toHaveLength(1)
		const row = (await t.payload.db.findOne({
			collection: 'posts',
			where: { id: { equals: post.id } },
		})) as Record<string, unknown>
		expect(row).toMatchObject({ viewsSnapshot: 4 })
		expect((row.commentsSnapshot as { body: string }[])[0]!.body).toBe('hi')
	})
})

describe('document updates', () => {
	const writes = () => t.stats.commands.filter((c) => ['del', 'set', 'zadd', 'zrem'].includes(c[0]))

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
			).resolves.toBeLessThanOrEqual(before!)

			// REST (the admin form submits every field) behaves the same
			t.resetStats()
			const doc = (await (
				await t.api('GET', `/posts/${post.id}`, { as: 'admin' })
			).json()) as Record<string, unknown>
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

test('KV collection create: the id and unique values are checked inside the write (one round trip)', async () => {
	t.resetStats()
	await t.payload.create({
		collection: 'reservations',
		data: { code: 'GEN-ID-1', status: 'held' } as never,
		...O,
	})
	expect(t.stats.byOp.exists ?? 0).toBe(0)
	expect(t.stats.byOp.smembers ?? 0).toBe(0)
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
	).rejects.toThrow()
})

describe('access-checked atomic operations', () => {
	test('one database count per document per request, shared by GraphQL aliases', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { published: true, title: 'aliases' },
			...O,
		})
		const { calls, result } = await dbCalls(async () =>
			t.graphql(
				`mutation { a: kv(collection: "posts", id: "${post.id}", field: "views", op: "incr", by: 1)
                    b: kv(collection: "posts", id: "${post.id}", field: "views", op: "incr", by: 2)
                    c: kv(collection: "posts", id: "${post.id}", field: "score", op: "get") }`,
				{ as: 'editor' },
			),
		)
		expect(result.errors).toBeUndefined()
		expect(result.data.b).toBe(3)
		// One count for the writes (read + update access), one for the read; no `find` operations
		expect(
			Object.keys(calls)
				.filter((k) => k.endsWith(':posts'))
				.toSorted(),
		).toStrictEqual(['count:posts'])
		expect(calls['count:posts']).toHaveLength(2)
	})

	test('a write in the same request clears cached access (GraphQL: incr, delete, incr)', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { published: true, title: 'to delete' },
			...O,
		})
		const result = await t.graphql(
			`mutation { a: kv(collection: "posts", id: "${post.id}", field: "views", op: "incr", by: 1)
                  d: deletePost(id: ${JSON.stringify(post.id)}) { id }
                  b: kv(collection: "posts", id: "${post.id}", field: "views", op: "incr", by: 1) }`,
			{ as: 'admin' },
		)
		expect(result.data.a).toBe(1)
		expect(result.data.b).toBeNull()
		expect(result.errors?.map((e: { path: string[] }) => e.path[0])).toStrictEqual(['b'])
	})

	test('a missing document is a 404 before a custom writeAccess runs', async () => {
		// `likes` has writeAccess: signed-in users
		expect((await t.api('POST', '/posts/999999/kv/likes/toggle', { as: 'alice' })).status).toBe(404)
	})

	test('404 for documents hidden by a read Where, 403 when readable but not updatable', async () => {
		const draft = await t.payload.create({
			collection: 'posts',
			data: { published: false, title: 'draft' },
			...O,
		})
		const live = await t.payload.create({
			collection: 'posts',
			data: { published: true, title: 'live' },
			...O,
		})
		expect((await t.api('GET', `/posts/${draft.id}/kv/views`, { as: 'alice' })).status).toBe(404)
		expect((await t.api('GET', `/posts/${live.id}/kv/views`, { as: 'alice' })).status).toBe(200)
		expect(
			(await t.api('POST', `/posts/${live.id}/kv/score/set`, { as: 'alice', body: { value: 1 } }))
				.status,
		).toBe(403)
		expect(
			(await t.api('POST', `/posts/${live.id}/kv/score/set`, { as: 'editor', body: { value: 1 } }))
				.status,
		).toBe(200)
	})
})
