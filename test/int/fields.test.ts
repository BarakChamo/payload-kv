import { beforeAll, describe, expect, test } from 'vitest'

import type { MemoryDriver } from '../../src/drivers/memory.js'
import { getKV } from '../../src/index.js'
import { defined } from '../../src/utils/invariant.js'
import { createLocalRequest } from '../../src/utils/local-req.js'
import { testKV } from '../helpers/driver.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const

beforeAll(async () => {
	t = await setupTestPayload()
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

const createPost = async (data: Record<string, unknown>) =>
	t.payload.create({ collection: 'posts', data: { title: 'Post', ...data }, ...O })

// @lat: [[tests#Integration tests#Attached fields]]
describe('attached KV fields', () => {
	test('defaults are returned for documents without KV data', async () => {
		const post = await createPost({ title: 'Empty' })
		const found = await t.payload.findByID({ collection: 'posts', id: post.id, ...O })
		expect(found).toMatchObject({
			banner: null,
			comments: [],
			featuredUntil: null,
			likedByMe: false,
			likes: 0,
			reservations: [],
			score: null,
			views: 0,
		})
	})

	test('kvValue fields are written through create/update and stay out of the database', async () => {
		const post = await createPost({
			banner: 'Sale!',
			featuredUntil: '2030-01-01T00:00:00.000Z',
			score: 42,
			title: 'Values',
		})
		expect(post).toMatchObject({ banner: 'Sale!', score: 42 })
		const updated = await t.payload.update({
			collection: 'posts',
			data: { score: 43 },
			id: post.id,
			...O,
		})
		expect(updated.score).toBe(43)
		expect(updated.banner).toBe('Sale!')
		const found = await t.payload.findByID({ collection: 'posts', id: post.id, ...O })
		expect(found).toMatchObject({
			banner: 'Sale!',
			featuredUntil: '2030-01-01T00:00:00.000Z',
			score: 43,
		})
		// The raw database row has no KV columns
		const raw = (await t.payload.db.findOne({
			collection: 'posts',
			where: { id: { equals: post.id } },
		})) as Record<string, unknown>
		expect(raw).not.toHaveProperty('score')
		expect(raw).not.toHaveProperty('banner')
		// Banner has a TTL
		const ttl = await getKV(t.payload).ttl({
			collection: 'posts',
			field: 'banner',
			id: post.id,
			...O,
		})
		expect(ttl).toBeGreaterThan(3500)
		expect(ttl).toBeLessThanOrEqual(3600)
		// Null clears
		const cleared = await t.payload.update({
			collection: 'posts',
			data: { banner: null },
			id: post.id,
			...O,
		})
		expect(cleared.banner).toBeNull()
	})

	test('counters, sets and lists cannot be overwritten through document updates', async () => {
		const post = await createPost({ title: 'Guarded' })
		const kv = getKV(t.payload)
		await kv.incr({ by: 5, collection: 'posts', field: 'views', id: post.id, ...O })
		const updated = await t.payload.update({
			collection: 'posts',
			data: { comments: [], likes: 99, views: 1 },
			id: post.id,
			...O,
		})
		expect(updated.views).toBe(5)
		expect(updated.likes).toBe(0)
	})

	// Round trips are counted by the memory driver
	test.runIf(testKV().startsWith('memory'))(
		'a page of documents is read from KV in a single round trip',
		async () => {
			for (let i = 0; i < 12; i += 1) {
				await createPost({ category: 'tech', title: `Batch ${i}` })
			}
			const driver = t.driver as MemoryDriver
			const before = driver.roundTrips
			const result = await t.payload.find({
				collection: 'posts',
				limit: 12,
				where: { category: { equals: 'tech' } },
				...O,
			})
			expect(result.docs).toHaveLength(12)
			// 12 docs × (views, likes, likedByMe, comments, score, featuredUntil, banner, secretNote, reservations) → 1 pipeline,
			// plus one more for kvJoin's second stage (scores)
			expect(driver.roundTrips - before).toBeLessThanOrEqual(2)
		},
	)

	test('select skips KV reads for unselected fields', async () => {
		const post = await createPost({ score: 7, title: 'Select' })
		await getKV(t.payload).incr({ collection: 'posts', field: 'views', id: post.id, ...O })
		const found = await t.payload.findByID({
			collection: 'posts',
			id: post.id,
			select: { views: true } as never,
			...O,
		})
		expect(found).toMatchObject({ id: post.id, views: 1 })
		expect(found).not.toHaveProperty('score')
		expect(found).not.toHaveProperty('title')
	})

	test('field-level read access applies to KV fields', async () => {
		const post = await createPost({ secretNote: 'admins only', title: 'Secret' })
		const adminRes = await t.api('GET', `/posts/${post.id}`, { as: 'admin' })
		const asAdmin = (await adminRes.json()) as Record<string, unknown>
		expect(asAdmin.secretNote).toBe('admins only')
		const editorRes = await t.api('GET', `/posts/${post.id}`, { as: 'editor' })
		const asEditor = (await editorRes.json()) as Record<string, unknown>
		expect(asEditor).not.toHaveProperty('secretNote')
	})

	test('KV fields are populated on related documents (depth)', async () => {
		const post = await createPost({ score: 9, title: 'Favorite' })
		await getKV(t.payload).incr({ by: 2, collection: 'posts', field: 'views', id: post.id, ...O })
		await t.payload.update({
			collection: 'users',
			data: { favoritePost: post.id },
			id: t.users.alice.id,
			...O,
		})
		const user = await t.payload.findByID({
			collection: 'users',
			depth: 1,
			id: t.users.alice.id,
			...O,
		})
		expect(user.favoritePost).toMatchObject({ id: post.id, score: 9, views: 2 })
		const users = await t.payload.find({
			collection: 'users',
			depth: 1,
			where: { id: { equals: t.users.alice.id } },
			...O,
		})
		expect(defined(users.docs[0], "alice's user document").favoritePost).toMatchObject({ views: 2 })
	})

	test('KV fields show up over REST and GraphQL', async () => {
		const post = await createPost({ score: 11, title: 'GraphQL' })
		await getKV(t.payload).incr({ by: 4, collection: 'posts', field: 'views', id: post.id, ...O })
		const res = await t.api('GET', `/posts/${post.id}`, { as: 'admin' })
		const rest = (await res.json()) as Record<string, unknown>
		expect(rest).toMatchObject({ score: 11, views: 4 })
		const { data, errors } = await t.graphql(
			`{ Post(id: ${JSON.stringify(post.id)}) { title views likes score comments { body } } }`,
			{
				as: 'admin',
			},
		)
		expect(errors).toBeUndefined()
		expect(data?.Post).toMatchObject({
			comments: [],
			likes: 0,
			score: 11,
			title: 'GraphQL',
			views: 4,
		})
	})

	test('deleting a document removes its KV data', async () => {
		const post = await createPost({ score: 3, title: 'To delete' })
		const kv = getKV(t.payload)
		await kv.incr({ collection: 'posts', field: 'views', id: post.id, ...O })
		await kv.push({
			collection: 'posts',
			field: 'comments',
			id: post.id,
			item: { body: 'hi' },
			...O,
		})
		await t.payload.delete({ collection: 'posts', id: post.id, ...O })
		const keys = await t.driver.keys(`${t.prefix}:v1:f:posts:${post.id}:`)
		expect(keys).toStrictEqual([])
		const [inIndex] = await t.driver.exec([
			['zscore', `${t.prefix}:v1:i:posts:views`, String(post.id)],
		])
		expect(inIndex).toBeNull()
	})

	test('KV writes are discarded when the database transaction rolls back', async () => {
		const post = await createPost({ score: 1, title: 'Rollback' })
		const failing = t.payload.update({
			collection: 'posts',
			context: { failAfter: true },
			data: { score: 999 },
			id: post.id,
			...O,
		})
		await expect(failing).rejects.toThrow('failing after the database write (test)')
		const found = await t.payload.findByID({ collection: 'posts', id: post.id, ...O })
		expect(found.score).toBe(1)
	})

	test('after a rollback, the same request reads and re-saves the value KV actually holds', async () => {
		const post = await createPost({ score: 1, title: 'Rollback, same request' })
		const req = await createLocalRequest(t.payload, {})
		const update = async (failAfter: boolean) =>
			t.payload.update({
				collection: 'posts',
				context: { failAfter },
				data: { score: 999 },
				id: post.id,
				req,
				...O,
			})
		await expect(update(true)).rejects.toThrow('failing after the database write (test)')
		const found = await t.payload.findByID({ collection: 'posts', id: post.id, req, ...O })
		expect(found.score).toBe(1)
		await update(false)
		await expect(
			getKV(t.payload).get({ collection: 'posts', field: 'score', id: post.id, ...O }),
		).resolves.toBe(999)
	})
})
