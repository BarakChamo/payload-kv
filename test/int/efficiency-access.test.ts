import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { getService } from '../../src/service.js'
import { efficiencyTools } from '../helpers/efficiency.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

/**
 * @description Efficiency guarantees: round trips, command shapes, documents loaded and database calls.
 * (Correctness of the same paths is covered by fields/query/collections tests; here the point is
 * *how* the data is read.)
 */
let t: TestContext
const O = { overrideAccess: true } as const
const { dbCalls } = efficiencyTools(() => t)

beforeAll(async () => {
	t = await setupTestPayload()
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

afterEach(() => {
	vi.useRealTimers()
	getService(t.payload).options.query = {}
})

// @lat: [[tests#Efficiency tests#Access check cost]]
describe('access-checked atomic operations', () => {
	test('one database count per document per request, shared by GraphQL aliases', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { published: true, title: 'aliases' },
			...O,
		})
		const { calls, result } = await dbCalls(async () =>
			t.graphql<{ b: unknown }>(
				`mutation { a: kv(collection: "posts", id: "${post.id}", field: "views", op: "incr", by: 1)
                    b: kv(collection: "posts", id: "${post.id}", field: "views", op: "incr", by: 2)
                    c: kv(collection: "posts", id: "${post.id}", field: "score", op: "get") }`,
				{ as: 'editor' },
			),
		)
		expect(result.errors).toBeUndefined()
		expect(result.data?.b).toBe(3)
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
		const result = await t.graphql<{ a: unknown; b: unknown }>(
			`mutation { a: kv(collection: "posts", id: "${post.id}", field: "views", op: "incr", by: 1)
                  d: deletePost(id: ${JSON.stringify(post.id)}) { id }
                  b: kv(collection: "posts", id: "${post.id}", field: "views", op: "incr", by: 1) }`,
			{ as: 'admin' },
		)
		expect(result.data?.a).toBe(1)
		expect(result.data?.b).toBeNull()
		expect(result.errors?.map((e) => e.path?.[0])).toStrictEqual(['b'])
	})

	test('a missing document is a 404 before a custom writeAccess runs', async () => {
		// `likes` has writeAccess: signed-in users
		const res = await t.api('POST', '/posts/999999/kv/likes/toggle', { as: 'alice' })
		expect(res.status).toBe(404)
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
		const hidden = await t.api('GET', `/posts/${draft.id}/kv/views`, { as: 'alice' })
		expect(hidden.status).toBe(404)
		const readable = await t.api('GET', `/posts/${live.id}/kv/views`, { as: 'alice' })
		expect(readable.status).toBe(200)
		const byViewer = await t.api('POST', `/posts/${live.id}/kv/score/set`, {
			as: 'alice',
			body: { value: 1 },
		})
		expect(byViewer.status).toBe(403)
		const byEditor = await t.api('POST', `/posts/${live.id}/kv/score/set`, {
			as: 'editor',
			body: { value: 1 },
		})
		expect(byEditor.status).toBe(200)
	})
})
