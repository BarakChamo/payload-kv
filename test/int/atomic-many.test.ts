import type { CollectionConfig } from 'payload'
import { beforeAll, describe, expect, test } from 'vitest'

import { getKV, kvCounter } from '../../src/index.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const
const E = { overrideAccess: false } as const

// Nobody may read it with access enforced
const Vaults: CollectionConfig = {
	slug: 'vaults',
	access: { read: () => false },
	fields: [{ name: 'title', type: 'text' }, kvCounter({ name: 'hits' })],
}

beforeAll(async () => {
	t = await setupTestPayload({ collections: (collections) => [...collections, Vaults] })
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

const createPost = async (data: Record<string, unknown> = {}) =>
	t.payload.create({ collection: 'posts', data: { title: 'Post', ...data }, ...O })

/** @description The id of a post that existed and was deleted. */
const deletedID = async () => {
	const gone = await createPost()
	await t.payload.delete({ collection: 'posts', id: gone.id, ...O })
	return gone.id
}

const userOf = async (role: 'admin' | 'alice' | 'editor') =>
	t.payload.findByID({ collection: 'users', id: t.users[role].id, ...O })

// @lat: [[tests#Integration tests#Multi-document reads]]
describe('getMany / hasMany', () => {
	test('overrideAccess reads every id as given, with defaults for missing documents', async () => {
		const kv = getKV(t.payload)
		const [a, b] = [await createPost(), await createPost()]
		const gone = await deletedID()
		await kv.incr({ by: 5, collection: 'posts', field: 'views', id: a.id, ...O })
		await kv.add({ collection: 'posts', field: 'likes', id: a.id, member: 'u1', ...O })

		const views = await kv.getMany({
			collection: 'posts',
			field: 'views',
			ids: [a.id, String(b.id), gone, a.id],
			...O,
		})
		expect([...views.entries()]).toStrictEqual([
			[a.id, 5],
			[String(b.id), 0],
			[gone, 0],
		])
		const likes = await kv.getMany({ collection: 'posts', field: 'likes', ids: [a.id, b.id], ...O })
		expect(likes.get(a.id)).toBe(1)
		const liked = await kv.hasMany({
			collection: 'posts',
			field: 'likes',
			ids: [a.id, b.id],
			member: 'u1',
			...O,
		})
		expect([...liked.entries()]).toStrictEqual([
			[a.id, true],
			[b.id, false],
		])
		await expect(
			kv.getMany({ collection: 'posts', field: 'views', ids: [], ...O }),
		).resolves.toStrictEqual(new Map())
	})

	test('access enforced: unreadable and missing documents are left out', async () => {
		const kv = getKV(t.payload)
		const alice = await userOf('alice')
		const [live, draft] = [await createPost(), await createPost({ published: false })]
		const gone = await deletedID()
		await kv.add({ collection: 'posts', field: 'likes', id: live.id, member: alice.id, ...O })
		await kv.add({ collection: 'posts', field: 'likes', id: draft.id, member: alice.id, ...O })
		const ids = [live.id, draft.id, gone]

		const views = await kv.getMany({ collection: 'posts', field: 'views', ids, user: alice, ...E })
		expect([...views.keys()]).toStrictEqual([live.id])
		// Member defaults to the user, as in `has`
		const liked = await kv.hasMany({ collection: 'posts', field: 'likes', ids, user: alice, ...E })
		expect([...liked.entries()]).toStrictEqual([[live.id, true]])
		const editor = await userOf('editor')
		const all = await kv.getMany({ collection: 'posts', field: 'views', ids, user: editor, ...E })
		expect([...all.keys()]).toStrictEqual([live.id, draft.id])
	})

	test("a field's own read access applies per document", async () => {
		const kv = getKV(t.payload)
		const post = await createPost()
		await kv.set({ collection: 'posts', field: 'secretNote', id: post.id, value: 'psst', ...O })
		const args = { collection: 'posts', field: 'secretNote', ids: [post.id], ...E }
		const asEditor = await kv.getMany({ ...args, user: await userOf('editor') })
		expect(asEditor.size).toBe(0)
		const asAdmin = await kv.getMany({ ...args, user: await userOf('admin') })
		expect(asAdmin.get(post.id)).toBe('psst')
	})

	test('no read access, unknown fields, wrong kinds and missing members are errors', async () => {
		const kv = getKV(t.payload)
		const vault = (await t.payload.create({
			collection: 'vaults' as never,
			data: { title: 'v' } as never,
			...O,
		})) as { id: number | string }
		const alice = await userOf('alice')
		await expect(
			kv.getMany({ collection: 'vaults', field: 'hits', ids: [vault.id], user: alice, ...E }),
		).rejects.toThrow('You are not allowed to perform this action.')
		await expect(
			kv.getMany({ collection: 'posts', field: 'title', ids: [1], ...O }),
		).rejects.toThrow('is not a KV field')
		await expect(
			kv.hasMany({ collection: 'posts', field: 'views', ids: [1], ...O }),
		).rejects.toThrow('operation not supported')
		const post = await createPost()
		await expect(
			kv.hasMany({ collection: 'posts', field: 'likes', ids: [post.id], ...O }),
		).rejects.toThrow('a member is required')
	})
})

// @lat: [[tests#Integration tests#Pipelined writes]]
describe('pipeline', () => {
	test('returns what each method returns, in order', async () => {
		const kv = getKV(t.payload)
		const [a, b] = [await createPost(), await createPost()]
		const results = await kv.pipeline(
			[
				{ by: 2, collection: 'posts', field: 'views', id: a.id, op: 'incr' },
				{ collection: 'posts', field: 'views', id: b.id, op: 'incr' },
				{ collection: 'posts', field: 'score', id: a.id, op: 'set', value: 7 },
				{ collection: 'posts', field: 'likes', id: a.id, member: 'u9', op: 'add' },
				{ collection: 'posts', field: 'likes', id: a.id, member: 'u9', op: 'toggle' },
				{ collection: 'posts', field: 'likes', id: b.id, member: 'u9', op: 'toggle' },
				{ collection: 'posts', field: 'comments', id: a.id, item: { body: 'hi' }, op: 'push' },
				{ collection: 'posts', field: 'banner', id: a.id, op: 'clear' },
				{ collection: 'posts', field: 'likes', id: b.id, member: 'nobody', op: 'remove' },
			],
			O,
		)
		expect(results.slice(0, 6)).toStrictEqual([2, 1, 7, true, false, true])
		expect(results[6]).toMatchObject({ body: 'hi' })
		expect(results[6].id).toBeTypeOf('string')
		expect(results.slice(7)).toStrictEqual([undefined, false])
		const found = await t.payload.findByID({ collection: 'posts', id: a.id, ...O })
		expect(found).toMatchObject({ likes: 0, score: 7, views: 2 })
		await expect(
			kv.has({ collection: 'posts', field: 'likes', id: b.id, member: 'u9', ...O }),
		).resolves.toBe(true)
		await expect(kv.pipeline([])).resolves.toStrictEqual([])
	})

	test('nothing is written when any op is rejected', async () => {
		const kv = getKV(t.payload)
		const post = await createPost()
		const views = { collection: 'posts', field: 'views', id: post.id } as const
		await expect(
			kv.pipeline(
				[
					{ ...views, op: 'incr' },
					{ ...views, by: 1.5, op: 'incr' },
				],
				O,
			),
		).rejects.toThrow(/integer/u)
		await expect(
			kv.pipeline(
				[
					{ ...views, op: 'incr' },
					{ ...views, field: 'title', op: 'incr' },
				],
				O,
			),
		).rejects.toThrow('is not a KV field')
		await expect(kv.pipeline([{ ...views, op: 'nope' } as never], O)).rejects.toThrow(
			'unknown pipeline op "nope"',
		)
		// A viewer may like, but not change a counter (update access)
		const alice = await userOf('alice')
		await expect(
			kv.pipeline(
				[
					{ collection: 'posts', field: 'likes', id: post.id, op: 'toggle' },
					{ ...views, op: 'incr' },
				],
				{ user: alice, ...E },
			),
		).rejects.toThrow('You are not allowed to perform this action.')
		// Access options on an op are ignored
		await expect(
			kv.pipeline([{ ...views, op: 'incr', overrideAccess: true } as never], {
				user: alice,
				...E,
			}),
		).rejects.toThrow('You are not allowed to perform this action.')
		await expect(kv.get({ ...views, ...O })).resolves.toBe(0)
		await expect(kv.get({ ...views, field: 'likes', ...O })).resolves.toBe(0)
	})
})
