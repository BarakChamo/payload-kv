import { beforeAll, describe, expect, test } from 'vitest'

import { getKV } from '../../src/index.js'
import { defined } from '../../src/utils/invariant.js'
import { efficiencyTools } from '../helpers/efficiency.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

/** @description Round trips and database calls of the multi-document reads and the pipeline. */
let t: TestContext
const O = { overrideAccess: true } as const
const { dbCalls, opCount } = efficiencyTools(() => t)

beforeAll(async () => {
	t = await setupTestPayload()
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

const createPosts = async (n: number) => {
	const ids: (number | string)[] = []
	for (let i = 0; i < n; i += 1) {
		const post = await t.payload.create({ collection: 'posts', data: { title: `p${i}` }, ...O })
		ids.push(post.id)
	}
	return ids
}

// @lat: [[tests#Efficiency tests#Batched atomic reads]]
describe('batched atomic reads', () => {
	test('concurrent has() calls share one round trip', async () => {
		const kv = getKV(t.payload)
		const ids = await createPosts(5)
		const likes = { collection: 'posts', field: 'likes', ...O } as const
		// Warm the existence cache so only KV traffic is left
		await Promise.all(ids.map(async (id) => kv.has({ ...likes, id, member: 'u1' })))
		t.resetStats()
		const found = await Promise.all(ids.map(async (id) => kv.has({ ...likes, id, member: 'u1' })))
		expect(found).toStrictEqual(ids.map(() => false))
		expect(t.stats.trips).toBe(1)
		// Members of one set merge into one SMISMEMBER
		t.resetStats()
		const first = defined(ids[0], 'a post id')
		await Promise.all(
			['a', 'b', 'c'].map(async (member) => kv.has({ ...likes, id: first, member })),
		)
		expect(t.stats).toMatchObject({ byOp: { smismember: 1 }, trips: 1 })
	})

	test('getMany / hasMany: one round trip; no database call with overrideAccess', async () => {
		const kv = getKV(t.payload)
		const ids = await createPosts(6)
		t.resetStats()
		const views = await dbCalls(async () =>
			kv.getMany({ collection: 'posts', field: 'views', ids, ...O }),
		)
		expect(views.calls).toStrictEqual({})
		expect(views.result.size).toBe(6)
		expect(t.stats.trips).toBe(1)
		expect(opCount('mget')).toBe(1)

		t.resetStats()
		const liked = await dbCalls(async () =>
			kv.hasMany({ collection: 'posts', field: 'likes', ids, member: 'u1', ...O }),
		)
		expect(liked.calls).toStrictEqual({})
		expect(t.stats.trips).toBe(1)
	})

	test('getMany / hasMany with access enforced: one database query for all ids', async () => {
		const kv = getKV(t.payload)
		const ids = await createPosts(6)
		const alice = await t.payload.findByID({ collection: 'users', id: t.users.alice.id, ...O })
		const args = { collection: 'posts', ids, overrideAccess: false, user: alice } as const
		t.resetStats()
		const views = await dbCalls(async () => kv.getMany({ ...args, field: 'views' }))
		expect(Object.keys(views.calls)).toStrictEqual(['find:posts'])
		expect(views.calls['find:posts']).toHaveLength(1)
		expect(t.stats.trips).toBe(1)

		const liked = await dbCalls(async () => kv.hasMany({ ...args, field: 'likes' }))
		expect(Object.keys(liked.calls)).toStrictEqual(['find:posts'])
		expect(liked.calls['find:posts']).toHaveLength(1)

		// A field read rule loads the documents in that same query, without reading their KV fields
		const admin = await t.payload.findByID({ collection: 'users', id: t.users.admin.id, ...O })
		t.resetStats()
		const notes = await dbCalls(async () =>
			kv.getMany({ ...args, field: 'secretNote', user: admin }),
		)
		expect(Object.keys(notes.calls)).toStrictEqual(['find:posts'])
		expect(t.stats).toMatchObject({ byOp: { mget: 1 }, trips: 1 })
	})

	test('the recipe overlay (getMany ×2 + hasMany) is one round trip', async () => {
		const kv = getKV(t.payload)
		const ids = await createPosts(4)
		const at = { collection: 'posts', ids, ...O } as const
		t.resetStats()
		await Promise.all([
			kv.getMany({ ...at, field: 'views' }),
			kv.getMany({ ...at, field: 'likes' }),
			kv.hasMany({ ...at, field: 'likes', member: 'u1' }),
		])
		expect(t.stats.trips).toBe(1)
	})

	test('concurrent list / members / ttl share one round trip', async () => {
		const kv = getKV(t.payload)
		const [id] = await createPosts(1)
		const at = { collection: 'posts', id: defined(id, 'a post id'), ...O } as const
		// Warm the existence cache so only KV traffic is left
		await kv.get({ ...at, field: 'views' })
		t.resetStats()
		await Promise.all([
			kv.list({ ...at, field: 'comments' }),
			kv.members({ ...at, field: 'likes' }),
			kv.ttl({ ...at, field: 'banner' }),
		])
		expect(t.stats.trips).toBe(1)
	})
})

// @lat: [[tests#Efficiency tests#Pipeline cost]]
describe('pipeline', () => {
	test('M writes over several documents are one round trip', async () => {
		const kv = getKV(t.payload)
		const posts = await createPosts(2)
		const [a, b] = [defined(posts[0], 'a post id'), defined(posts[1], 'a post id')]
		const ops = [
			{ collection: 'posts', field: 'views', id: a, op: 'incr' },
			{ collection: 'posts', field: 'views', id: b, op: 'incr' },
			{ collection: 'posts', field: 'likes', id: a, member: 'u1', op: 'add' },
			{ collection: 'posts', field: 'score', id: b, op: 'set', value: 3 },
		] as const
		// Warm the existence cache
		await kv.pipeline(ops, O)
		t.resetStats()
		const { calls, result } = await dbCalls(async () => kv.pipeline(ops, O))
		expect(result).toStrictEqual([2, 2, false, 3])
		expect(calls).toStrictEqual({})
		expect(t.stats).toMatchObject({ byOp: { script: 3 }, trips: 1 })
	})
})
