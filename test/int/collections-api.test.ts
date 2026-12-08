import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { getKV } from '../../src/index.js'
import { reserver } from '../helpers/kv-collections.js'
import type { PostWithReservations } from '../helpers/kv-collections.js'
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

// @lat: [[tests#Integration tests#KV collection access and APIs]]
describe('KV collections', () => {
	test('access control (read access returning a where) and REST', async () => {
		const mine = await t.api('POST', '/reservations', {
			as: 'alice',
			body: { code: 'REST-ALICE', user: t.users.alice.id },
		})
		expect(mine.status).toBe(201)
		const { doc } = (await mine.json()) as { doc: { id: string } }
		await t.api('POST', '/reservations', {
			as: 'bob',
			body: { code: 'REST-BOB', user: t.users.bob.id },
		})

		const listed = await t.api('GET', '/reservations?limit=100', { as: 'alice' })
		const asAlice = (await listed.json()) as { docs: { code: string }[] }
		expect(asAlice.docs.map((d) => d.code)).toStrictEqual(['REST-ALICE'])
		const asBob = await t.api('GET', `/reservations/${doc.id}`, { as: 'bob' })
		expect(asBob.status).toBe(404)
		const own = await t.api('GET', `/reservations/${doc.id}`, { as: 'alice' })
		expect(own.status).toBe(200)
		const denied = await t.api('PATCH', `/reservations/${doc.id}`, {
			as: 'alice',
			body: { seats: 9 },
		})
		expect(denied.status).toBe(403)
		const patched = await t.api('PATCH', `/reservations/${doc.id}`, {
			as: 'admin',
			body: { seats: 9 },
		})
		const patchedBody = (await patched.json()) as { doc: { seats: number } }
		expect(patchedBody.doc.seats).toBe(9)
		const deleted = await t.api('DELETE', `/reservations/${doc.id}`, { as: 'admin' })
		expect(deleted.status).toBe(200)
	})

	test('GraphQL queries and mutations', async () => {
		const { data, errors } = await t.graphql(
			`mutation { createReservation(data: { code: "GQL-1", seats: 3 }) { id code seats status } }`,
			{
				as: 'admin',
			},
		)
		expect(errors).toBeUndefined()
		expect(data?.createReservation).toMatchObject({ code: 'GQL-1', seats: 3, status: 'held' })
		const list = await t.graphql(
			`{ Reservations(where: { code: { equals: "GQL-1" } }) { totalDocs docs { code } } }`,
			{ as: 'admin' },
		)
		expect(list.data?.Reservations).toMatchObject({ docs: [{ code: 'GQL-1' }], totalDocs: 1 })
	})
})

// @lat: [[tests#Integration tests#Cross-store relationships]]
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
		const before = await t.payload.findByID({ collection: 'posts', depth: 1, id: post.id, ...O })
		expect(before.reservations).toHaveLength(2)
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
		const aliceRes = await t.api('GET', `/posts/${post.id}?depth=1`, { as: 'alice' })
		const asAlice = (await aliceRes.json()) as PostWithReservations
		expect(asAlice.reservations).toStrictEqual([])
		const adminRes = await t.api('GET', `/posts/${post.id}?depth=1`, { as: 'admin' })
		const asAdmin = (await adminRes.json()) as PostWithReservations
		expect(asAdmin.reservations.map((r) => r.code)).toStrictEqual(['JOIN-2', 'JOIN-1'])
	})
})
