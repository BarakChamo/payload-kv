import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { getKV } from '../../src/index.js'
import { getService } from '../../src/service.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const

beforeAll(async () => {
	t = await setupTestPayload()
})

afterAll(async () => {
	await t?.cleanup()
})
afterEach(() => {
	vi.useRealTimers()
})

const reserve = async (data: Record<string, unknown>) =>
	t.payload.create({
		collection: 'reservations',
		data: { code: `R-${Math.random().toString(36).slice(2, 8)}`, ...data },
		...O,
	})

describe('KV collections', () => {
	test('no database table/collection is created for KV collections', async () => {
		const db = t.payload.db as unknown as {
			collections?: Record<string, unknown>
			tables?: Record<string, unknown>
		}
		if (db.tables) {
			expect(Object.keys(db.tables)).not.toContain('reservations')
			expect(Object.keys(db.tables)).toContain('posts')
		}
		if (db.collections) {
			expect(db.collections).not.toHaveProperty('reservations')
		}
	})

	test('CRUD through the Local API', async () => {
		const created = await reserve({
			code: 'CRUD-1',
			meta: { priority: 2, source: 'web' },
			seats: 2,
			tags: ['vip', 'early'],
		})
		expect(created).toMatchObject({
			code: 'CRUD-1',
			id: expect.any(String),
			meta: { priority: 2, source: 'web' },
			seats: 2,
			status: 'held',
			tags: ['vip', 'early'],
		})
		expect(Date.parse(created.expiresAt as string) - Date.now()).toBeGreaterThan(890_000)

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
		).rejects.toThrow()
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
		expect(
			(
				await t.payload.find({
					collection: 'reservations',
					where: { code: { equals: `${long}y` } },
					...O,
				})
			).totalDocs,
		).toBe(0)
		await expect(reserve({ code: long })).rejects.toThrow()
		// A value starting with "!" never collides with "no value"
		await reserve({ code: '!null' })
		expect(
			(
				await t.payload.find({
					collection: 'reservations',
					where: { code: { equals: '!null' } },
					...O,
				})
			).totalDocs,
		).toBe(1)
	})

	test('review regressions: ids that do not exist, duplicate ids, unique numbers, empty `in`', async () => {
		const real = await reserve({ code: 'REG-REAL' })
		expect(
			(
				await t.payload.count({
					collection: 'reservations',
					where: { id: { equals: 'does-not-exist' } },
					...O,
				})
			).totalDocs,
		).toBe(0)
		expect(
			(
				await t.payload.count({
					collection: 'reservations',
					where: { id: { in: [real.id, 'nope-1', 'nope-2'] } },
					...O,
				})
			).totalDocs,
		).toBe(1)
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
		).rejects.toThrow()
		const inA = await t.payload.find({
			collection: 'presence',
			where: { room: { equals: 'a' } },
			...O,
		})
		expect(inA.docs.map((d) => d.id)).toContain('dup-1')
		expect(
			(await t.payload.find({ collection: 'presence', where: { room: { equals: 'b' } }, ...O }))
				.totalDocs,
		).toBe(0)

		// Unique on a number field (range-indexed)
		await t.payload.create({ collection: 'presence', data: { room: 'u', seq: 5 }, ...O })
		await expect(
			t.payload.create({ collection: 'presence', data: { room: 'u', seq: 5 }, ...O }),
		).rejects.toThrow()
		await t.payload.create({ collection: 'presence', data: { room: 'u', seq: 6 }, ...O })

		// `in: []` matches nothing (Redis rejects a SUNION without keys)
		expect(
			(await t.payload.find({ collection: 'reservations', where: { status: { in: [] } }, ...O }))
				.totalDocs,
		).toBe(0)
		expect(
			(await t.payload.count({ collection: 'reservations', where: { status: { in: [] } }, ...O }))
				.totalDocs,
		).toBe(0)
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
			).rejects.toThrow(/maxScan/)
		} finally {
			options.maxScan = previous
		}
		const tricky = await t.payload.create({
			collection: 'presence',
			data: { id: 'org:m:42:e:x', room: 'r' },
			...O,
		})
		await getKV(t.payload).reindexCollection('presence')
		expect((await t.payload.findByID({ collection: 'presence', id: tricky.id, ...O })).room).toBe(
			'r',
		)
	})

	test('validation and unique constraints still apply', async () => {
		await expect(
			t.payload.create({ collection: 'reservations', data: { seats: 1 } as never, ...O }),
		).rejects.toThrow()
		await reserve({ code: 'UNIQUE-1' })
		await expect(reserve({ code: 'UNIQUE-1' })).rejects.toThrow()
	})

	test('find: filters (indexed and scanned), sort, pagination, nested and hasMany fields', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Event' },
			...O,
		})
		for (let i = 1; i <= 7; i++) {
			await reserve({
				code: `F-${i}`,
				meta: { priority: i % 3, source: i % 2 ? 'web' : 'app' },
				post: post.id,
				seats: i,
				status: i <= 4 ? 'held' : 'confirmed',
				tags: i === 3 ? ['vip'] : [],
			})
		}
		const base = { collection: 'reservations' as const, limit: 100, ...O }
		const codes = async (args: Record<string, unknown>) =>
			((await t.payload.find({ ...base, ...args })).docs as unknown as { code: string }[]).map(
				(d) => d.code,
			)
		const scoped = (w: Record<string, unknown>): any => ({
			and: [{ post: { equals: post.id } }, w],
		})

		expect(
			(await codes({ where: scoped({ status: { equals: 'confirmed' } }) })).toSorted(),
		).toStrictEqual(['F-5', 'F-6', 'F-7'])
		await expect(
			codes({ sort: '-seats', where: scoped({ seats: { greater_than: 4 } }) }),
		).resolves.toStrictEqual(['F-7', 'F-6', 'F-5'])
		await expect(
			codes({ sort: 'seats', where: scoped({ seats: { less_than_equal: 2 } }) }),
		).resolves.toStrictEqual(['F-1', 'F-2'])
		expect(
			(await codes({ where: scoped({ 'meta.source': { equals: 'app' } }) })).toSorted(),
		).toStrictEqual(['F-2', 'F-4', 'F-6'])
		await expect(codes({ where: scoped({ tags: { contains: 'vip' } }) })).resolves.toStrictEqual([
			'F-3',
		])
		await expect(codes({ where: scoped({ code: { like: 'f-7' } }) })).resolves.toStrictEqual([
			'F-7',
		])
		expect(
			(
				await codes({
					where: scoped({ or: [{ seats: { equals: 1 } }, { status: { equals: 'confirmed' } }] }),
				})
			).toSorted(),
		).toStrictEqual(['F-1', 'F-5', 'F-6', 'F-7'])
		expect((await codes({ where: scoped({ seats: { in: '2,3' } }) })).toSorted()).toStrictEqual([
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

	test('bulk update and delete by where', async () => {
		for (let i = 0; i < 3; i++) {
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
		expect(
			(
				await t.payload.find({
					collection: 'reservations',
					where: { status: { equals: 'cancelled' } },
					...O,
				})
			).totalDocs,
		).toBe(0)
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
		if (t.kv === 'upstash') {
			// Real Redis expires keys on its own clock — wait it out is too slow; delete the key to simulate expiry
			await t.driver.exec([['del', `${t.prefix}:v1:c:reservations:d:${doc.id}`]])
		}
		await expect(
			t.payload.findByID({ collection: 'reservations', id: doc.id, ...O }),
		).rejects.toThrow()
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
			['sismember', `${t.prefix}:v1:c:reservations:e:status:held`, String(doc.id)],
		])
		expect(member).toBe(0)
		expect(keep.id).toBeTruthy()
	})

	test('prune removes expired index entries', async () => {
		vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
		const doc = await reserve({ code: 'PRUNE-1' })
		vi.setSystemTime(Date.now() + 901_000)
		if (t.kv === 'upstash') {
			await t.driver.exec([['del', `${t.prefix}:v1:c:reservations:d:${doc.id}`]])
		}
		const { removed } = await getKV(t.payload).prune()
		expect(removed).toBeGreaterThanOrEqual(1)
		const [score] = await t.driver.exec([
			['zscore', `${t.prefix}:v1:c:reservations:all`, String(doc.id)],
		])
		expect(score).toBeNull()
	})

	test('access control (read access returning a where) and REST', async () => {
		const mine = await t.api('POST', '/reservations', {
			as: 'alice',
			body: { code: 'REST-ALICE', user: t.users.alice.id },
		})
		expect(mine.status).toBe(201)
		const { doc } = await mine.json()
		await t.api('POST', '/reservations', {
			as: 'bob',
			body: { code: 'REST-BOB', user: t.users.bob.id },
		})

		const asAlice = await (await t.api('GET', '/reservations?limit=100', { as: 'alice' })).json()
		expect(asAlice.docs.map((d: { code: string }) => d.code)).toStrictEqual(['REST-ALICE'])
		expect((await t.api('GET', `/reservations/${doc.id}`, { as: 'bob' })).status).toBe(404)
		expect((await t.api('GET', `/reservations/${doc.id}`, { as: 'alice' })).status).toBe(200)
		expect(
			(await t.api('PATCH', `/reservations/${doc.id}`, { as: 'alice', body: { seats: 9 } })).status,
		).toBe(403)
		const patched = await t.api('PATCH', `/reservations/${doc.id}`, {
			as: 'admin',
			body: { seats: 9 },
		})
		expect((await patched.json()).doc.seats).toBe(9)
		expect((await t.api('DELETE', `/reservations/${doc.id}`, { as: 'admin' })).status).toBe(200)
	})

	test('GraphQL queries and mutations', async () => {
		const { data, errors } = await t.graphql(
			`mutation { createReservation(data: { code: "GQL-1", seats: 3 }) { id code seats status } }`,
			{
				as: 'admin',
			},
		)
		expect(errors).toBeUndefined()
		expect(data.createReservation).toMatchObject({ code: 'GQL-1', seats: 3, status: 'held' })
		const list = await t.graphql(
			`{ Reservations(where: { code: { equals: "GQL-1" } }) { totalDocs docs { code } } }`,
			{ as: 'admin' },
		)
		expect(list.data.Reservations).toMatchObject({ docs: [{ code: 'GQL-1' }], totalDocs: 1 })
	})
})

describe('relationships between database and KV documents', () => {
	test('KV → database: relationship fields populate with depth', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { score: 5, title: 'Concert' },
			...O,
		})
		await getKV(t.payload).incr({ by: 7, collection: 'posts', field: 'views', id: post.id, ...O })
		const r = await reserve({ code: 'REL-1', post: post.id, user: t.users.alice.id })
		const found = await t.payload.findByID({ collection: 'reservations', depth: 1, id: r.id, ...O })
		expect(found.post).toMatchObject({ id: post.id, score: 5, title: 'Concert', views: 7 })
		expect(found.user).toMatchObject({ email: 'alice@example.com' })
	})

	test('database → KV: kvRef stores the id and populates', async () => {
		const r = await reserve({ code: 'REF-1', seats: 4 })
		const post = await t.payload.create({
			collection: 'posts',
			data: { pinnedReservation: r.id, title: 'Pinned' },
			...O,
		})
		const shallow = await t.payload.findByID({ collection: 'posts', depth: 0, id: post.id, ...O })
		expect(shallow.pinnedReservation).toBe(r.id)
		const deep = await t.payload.findByID({ collection: 'posts', depth: 1, id: post.id, ...O })
		expect(deep.pinnedReservation).toMatchObject({ code: 'REF-1', id: r.id, seats: 4 })
		// Query by the ref
		const byRef = await t.payload.find({
			collection: 'posts',
			where: { pinnedReservation: { equals: r.id } },
			...O,
		})
		expect(byRef.docs.map((d) => d.id)).toStrictEqual([post.id])
		// The storage column is hidden
		expect(deep).not.toHaveProperty('pinnedReservationKvRef')
		// Clearing
		const cleared = await t.payload.update({
			collection: 'posts',
			data: { pinnedReservation: null },
			id: post.id,
			...O,
		})
		expect(cleared.pinnedReservation).toBeNull()
	})

	test('kvJoin leaves out documents that expired but are not pruned yet', async () => {
		vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Join TTL' },
			...O,
		})
		await reserve({
			code: 'JT-LIVE',
			expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
			post: post.id,
		})
		await reserve({
			code: 'JT-SOON',
			expiresAt: new Date(Date.now() + 120_000).toISOString(),
			post: post.id,
		})
		expect(
			(await t.payload.findByID({ collection: 'posts', depth: 1, id: post.id, ...O })).reservations,
		).toHaveLength(2)
		vi.setSystemTime(Date.now() + 121_000)
		const after = await t.payload.findByID({ collection: 'posts', depth: 1, id: post.id, ...O })
		expect((after.reservations as { code: string }[]).map((r) => r.code)).toStrictEqual(['JT-LIVE'])
	})

	test('database → KV: kvJoin lists KV documents pointing at the document (one multi-level query)', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Joined' },
			...O,
		})
		const r1 = await reserve({ code: 'JOIN-1', post: post.id, user: t.users.bob.id })
		const r2 = await reserve({ code: 'JOIN-2', post: post.id, user: t.users.bob.id })
		await reserve({ code: 'JOIN-OTHER' })

		const ids = await t.payload.findByID({ collection: 'posts', depth: 0, id: post.id, ...O })
		expect(ids.reservations).toStrictEqual([r2.id, r1.id])

		// Users (Postgres/SQLite/Mongo) → reservations (KV) → post (database) → views (KV)
		const user = await t.payload.findByID({
			collection: 'users',
			depth: 2,
			id: t.users.bob.id,
			...O,
		})
		const codes = (user.reservations as { code: string; post?: { title: string } }[])
			.filter((r) => r.code.startsWith('JOIN-'))
			.map((r) => [r.code, r.post?.title])
		expect(codes).toStrictEqual([
			['JOIN-2', 'Joined'],
			['JOIN-1', 'Joined'],
		])

		// Access control applies to the joined KV documents
		const asAlice = await (await t.api('GET', `/posts/${post.id}?depth=1`, { as: 'alice' })).json()
		expect(asAlice.reservations).toStrictEqual([])
		const asAdmin = await (await t.api('GET', `/posts/${post.id}?depth=1`, { as: 'admin' })).json()
		expect(asAdmin.reservations.map((r: { code: string }) => r.code)).toStrictEqual([
			'JOIN-2',
			'JOIN-1',
		])
	})
})
