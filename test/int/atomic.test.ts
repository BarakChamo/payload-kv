import { beforeAll, describe, expect, test } from 'vitest'

import { getKV } from '../../src/index.js'
import { defined } from '../../src/utils/invariant.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const

beforeAll(async () => {
	t = await setupTestPayload()
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

const createPost = async (data: Record<string, unknown> = {}) =>
	t.payload.create({ collection: 'posts', data: { title: 'Post', ...data }, ...O })

// @lat: [[tests#Integration tests#Atomic Local API]]
describe('Local API', () => {
	test('incr is atomic under concurrency', async () => {
		const post = await createPost()
		const kv = getKV(t.payload)
		await Promise.all(
			Array.from({ length: 50 }, async () =>
				kv.incr({ collection: 'posts', field: 'views', id: post.id, ...O }),
			),
		)
		await expect(kv.get({ collection: 'posts', field: 'views', id: post.id, ...O })).resolves.toBe(
			50,
		)
		await expect(
			kv.incr({ by: -10, collection: 'posts', field: 'views', id: post.id, ...O }),
		).resolves.toBe(40)
		await expect(
			kv.incr({ by: 1.5, collection: 'posts', field: 'views', id: post.id, ...O }),
		).rejects.toThrow(/integer/u)
	})

	test('set / clear on counters and values', async () => {
		const post = await createPost()
		const kv = getKV(t.payload)
		await expect(
			kv.set({ collection: 'posts', field: 'views', id: post.id, value: 100, ...O }),
		).resolves.toBe(100)
		await expect(
			kv.set({ collection: 'posts', field: 'score', id: post.id, value: 3.5, ...O }),
		).resolves.toBe(3.5)
		await kv.clear({ collection: 'posts', field: 'views', id: post.id, ...O })
		const found = await t.payload.findByID({ collection: 'posts', id: post.id, ...O })
		expect(found).toMatchObject({ score: 3.5, views: 0 })
	})

	test('lists: push, trim, page, remove', async () => {
		const post = await createPost()
		const kv = getKV(t.payload)
		const items = []
		for (let i = 0; i < 55; i += 1) {
			items.push(
				await kv.push({
					collection: 'posts',
					field: 'comments',
					id: post.id,
					item: { author: 'a', body: `c${i}` },
					...O,
				}),
			)
		}
		const first = defined(items[0], 'the first pushed comment')
		expect(first).toMatchObject({ body: 'c0' })
		expect(first.id).toBeTypeOf('string')
		expect(first.createdAt).toBeTypeOf('string')
		// Max: 50 → oldest trimmed; readLimit: 3 → document shows the newest 3
		const found = await t.payload.findByID({ collection: 'posts', id: post.id, ...O })
		expect((found.comments as { body: string }[]).map((c) => c.body)).toStrictEqual([
			'c54',
			'c53',
			'c52',
		])
		const page = await kv.list({
			collection: 'posts',
			field: 'comments',
			id: post.id,
			limit: 10,
			offset: 45,
			...O,
		})
		expect(page.total).toBe(50)
		expect(page.items).toHaveLength(5)
		expect(page.hasMore).toBe(false)
		expect((page.items.at(-1) as { body: string }).body).toBe('c5')
		await expect(
			kv.remove({
				collection: 'posts',
				field: 'comments',
				id: post.id,
				member: defined(items[54], 'the newest pushed comment').id,
				...O,
			}),
		).resolves.toBe(true)
		const after = await kv.list({
			collection: 'posts',
			field: 'comments',
			id: post.id,
			limit: 1,
			...O,
		})
		expect((after.items[0] as { body: string }).body).toBe('c53')
	})

	test('sets: add / toggle / has / members, likedByMe', async () => {
		const post = await createPost()
		const kv = getKV(t.payload)
		const base = { collection: 'posts', field: 'likes', id: post.id, ...O }
		await expect(kv.add({ ...base, member: 'x' })).resolves.toBe(true)
		await expect(kv.add({ ...base, member: 'x' })).resolves.toBe(false)
		await expect(kv.toggle({ ...base, member: String(t.users.alice.id) })).resolves.toBe(true)
		await expect(kv.members(base)).resolves.toStrictEqual(
			[String(t.users.alice.id), 'x'].toSorted(),
		)
		await expect(kv.has({ ...base, member: 'x' })).resolves.toBe(true)
		const aliceRes = await t.api('GET', `/posts/${post.id}`, { as: 'alice' })
		const asAlice: unknown = await aliceRes.json()
		expect(asAlice).toMatchObject({ likedByMe: true, likes: 2 })
		const bobRes = await t.api('GET', `/posts/${post.id}`, { as: 'bob' })
		const asBob: unknown = await bobRes.json()
		expect(asBob).toMatchObject({ likedByMe: false, likes: 2 })
		await expect(kv.toggle({ ...base, member: 'x' })).resolves.toBe(false)
		await expect(kv.get(base)).resolves.toBe(1)
	})

	test('operations on unknown fields or missing documents fail', async () => {
		const kv = getKV(t.payload)
		await expect(kv.incr({ collection: 'posts', field: 'title', id: 1, ...O })).rejects.toThrow(
			/not a KV field/u,
		)
		await expect(
			kv.incr({ collection: 'posts', field: 'views', id: 999_999, ...O }),
		).rejects.toThrow('Not Found')
		const post = await createPost()
		await expect(
			kv.incr({ collection: 'posts', field: 'comments', id: post.id, ...O }),
		).rejects.toThrow(/not supported/u)
	})

	test('access: with overrideAccess false the user and writeAccess are enforced', async () => {
		const post = await createPost({ published: false })
		const kv = getKV(t.payload)
		const alice = await t.payload.findByID({ collection: 'users', id: t.users.alice.id, ...O })
		// Views uses the collection's update access → viewers are denied
		await expect(
			kv.incr({
				collection: 'posts',
				field: 'views',
				id: post.id,
				overrideAccess: false,
				user: alice,
			}),
		).rejects.toThrow('You are not allowed to perform this action.')
		// Likes allows any logged-in user, but alice cannot read unpublished posts
		await expect(
			kv.toggle({
				collection: 'posts',
				field: 'likes',
				id: post.id,
				overrideAccess: false,
				user: alice,
			}),
		).rejects.toThrow('Not Found')
		await t.payload.update({ collection: 'posts', data: { published: true }, id: post.id, ...O })
		await expect(
			kv.toggle({
				collection: 'posts',
				field: 'likes',
				id: post.id,
				overrideAccess: false,
				user: alice,
			}),
		).resolves.toBe(true)
		// Users may only toggle themselves
		await expect(
			kv.toggle({
				collection: 'posts',
				field: 'likes',
				id: post.id,
				member: 'someone-else',
				overrideAccess: false,
				user: alice,
			}),
		).rejects.toThrow('You are not allowed to perform this action.')
	})
})

// @lat: [[tests#Integration tests#Atomic REST]]
describe('REST', () => {
	test('incr / get / push / list / toggle with access control', async () => {
		const post = await createPost()
		let res = await t.api('POST', `/posts/${post.id}/kv/views/incr`, {
			as: 'editor',
			body: { by: 2 },
		})
		expect(res.status).toBe(200)
		await expect(res.json()).resolves.toStrictEqual({ value: 2 })

		res = await t.api('POST', `/posts/${post.id}/kv/views/incr`, { as: 'alice', body: { by: 2 } })
		expect(res.status).toBe(403)
		res = await t.api('POST', `/posts/${post.id}/kv/views/incr`, { body: {} })
		expect([401, 403]).toContain(res.status)

		res = await t.api('GET', `/posts/${post.id}/kv/views`, { as: 'alice' })
		await expect(res.json()).resolves.toStrictEqual({ value: 2 })

		res = await t.api('POST', `/posts/${post.id}/kv/comments/push`, {
			as: 'alice',
			body: { item: { author: 'alice', body: 'nice' } },
		})
		expect(res.status).toBe(201)
		const pushed = (await res.json()) as { item: unknown }
		expect(pushed.item).toMatchObject({ body: 'nice' })
		res = await t.api('GET', `/posts/${post.id}/kv/comments?offset=0&limit=5`, { as: 'alice' })
		await expect(res.json()).resolves.toMatchObject({ hasMore: false, total: 1 })

		res = await t.api('POST', `/posts/${post.id}/kv/likes/toggle`, { as: 'alice' })
		await expect(res.json()).resolves.toStrictEqual({ value: true })
		res = await t.api('GET', `/posts/${post.id}/kv/likes?member=${t.users.alice.id}`, {
			as: 'alice',
		})
		await expect(res.json()).resolves.toMatchObject({ value: true })

		res = await t.api('POST', `/posts/${post.id}/kv/views/explode`, { as: 'editor' })
		expect(res.status).toBe(404)
		res = await t.api('POST', `/posts/${post.id}/kv/views/incr`, {
			as: 'editor',
			body: '{not json',
			headers: { 'content-type': 'application/json' },
		})
		expect(res.status).toBe(400)
		res = await t.api('POST', `/posts/999999/kv/views/incr`, { as: 'editor', body: {} })
		expect(res.status).toBe(404)
	})

	test('invalid query parameters are 400s, ids that cannot exist 404s', async () => {
		const post = await createPost()
		for (const query of ['limit=abc', 'offset=x&limit=5', 'limit=1.5']) {
			const res = await t.api('GET', `/posts/${post.id}/kv/comments?${query}`, { as: 'alice' })
			expect(res.status).toBe(400)
		}
		for (const id of ['not-an-id', '1.5', 'Infinity']) {
			const res = await t.api('POST', `/posts/${id}/kv/views/incr`, { as: 'editor', body: {} })
			expect(res.status).toBe(404)
		}
	})

	test('viewers cannot touch documents they cannot read', async () => {
		const post = await createPost({ published: false })
		const res = await t.api('POST', `/posts/${post.id}/kv/likes/toggle`, { as: 'alice' })
		expect(res.status).toBe(404)
	})
})

// @lat: [[tests#Integration tests#Atomic GraphQL]]
describe('GraphQL', () => {
	test('kv mutation', async () => {
		const post = await createPost()
		const id = JSON.stringify(String(post.id))
		let r = await t.graphql<{ kv: unknown }>(
			`mutation { kv(collection: "posts", id: ${id}, field: "views", op: "incr", by: 5) }`,
			{ as: 'editor' },
		)
		expect(r.errors).toBeUndefined()
		expect(r.data?.kv).toBe(5)
		r = await t.graphql<{ kv: unknown }>(
			`mutation { kv(collection: "posts", id: ${id}, field: "comments", op: "push", item: { body: "from gql" }) }`,
			{
				as: 'alice',
			},
		)
		expect(r.data?.kv).toMatchObject({ body: 'from gql' })
		r = await t.graphql(
			`mutation { kv(collection: "posts", id: ${id}, field: "views", op: "incr") }`,
			{ as: 'alice' },
		)
		expect(r.errors?.[0]?.message).toMatch(/not allowed/u)
	})
})

// @lat: [[tests#Integration tests#REST route params]]
describe('REST route params', () => {
	test('a literal % in a route param is a 404, not a 500', async () => {
		const res = await t.api('POST', '/posts/1/kv/li%25kes/incr', { as: 'editor', body: {} })
		expect(res.status).toBe(404)
	})
})
