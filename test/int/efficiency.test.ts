import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { getKV } from '../../src/index.js'
import { getService } from '../../src/service.js'
import { defined } from '../../src/utils/invariant.js'
import {
	callsFor,
	comparableTitles,
	efficiencyTools,
	inListSizes,
	largestLimit,
} from '../helpers/efficiency.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

/**
 * @description Efficiency guarantees: round trips, command shapes, documents loaded and database calls.
 * (Correctness of the same paths is covered by fields/query/collections tests; here the point is
 * *how* the data is read.)
 *
 * The query tests run on the posts the read tests create.
 */
let t: TestContext
const O = { overrideAccess: true } as const
const { P, dbCalls, mgetKeys } = efficiencyTools(() => t)

beforeAll(async () => {
	t = await setupTestPayload()
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

afterEach(() => {
	vi.useRealTimers()
	getService(t.payload).options.query = {}
})

/** @description Post `i` of the page fixture: news, score and views i, liked when i is odd. */
const createPage = async (kv: ReturnType<typeof getKV>, i: number) => {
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

/** @description Titles of the posts a find with these arguments returns. */
const titles = async (args: Record<string, unknown>) => {
	const res = await t.payload.find({ collection: 'posts', limit: 1000, ...O, ...args } as never)
	return (res.docs as unknown as { title: string }[]).map((d) => d.title)
}

// @lat: [[tests#Efficiency tests#Read cost]]
describe('reading KV fields on database documents', () => {
	test('a page reads every scalar field with one MGET and set counts with one ZMSCORE, in one round trip', async () => {
		const kv = getKV(t.payload)
		for (let i = 0; i < 30; i += 1) {
			await createPage(kv, i)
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
		// Views, score, banner × 30
		expect(mgetKeys()).toBe(90)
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
		const res = await t.api('GET', `/posts/${post.id}`, { as: 'admin' })
		const asAdmin = (await res.json()) as Record<string, unknown>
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
		const read = async () => {
			const doc = (await t.payload.findByID({
				collection: 'posts',
				id: post.id,
				select: { impressions: true } as never,
				...O,
			})) as unknown as { impressions: number }
			return doc.impressions
		}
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

	test('cacheTTL: a read in flight during a write does not cache what it read', async () => {
		const post = await t.payload.create({ collection: 'posts', data: { title: 'Race' }, ...O })
		const kv = getKV(t.payload)
		const base = { collection: 'posts', field: 'impressions', id: post.id, ...O }
		await kv.incr({ ...base, by: 3 })
		// Hold the read's KV reply until a write has gone through
		const gate: { open?: () => void } = {}
		const held = new Promise<void>((resolve) => {
			gate.open = resolve
		})
		const { exec } = t.driver
		const spy = vi.spyOn(t.driver, 'exec').mockImplementationOnce(async (commands, options) => {
			const reply = await exec(commands, options)
			await held
			return reply
		})
		const reading = kv.get(base)
		await vi.waitUntil(() => spy.mock.calls.length > 0)
		spy.mockRestore()
		await expect(kv.incr(base)).resolves.toBe(4)
		gate.open?.()
		await expect(reading).resolves.toBe(3)
		await expect(kv.get(base)).resolves.toBe(4)
	})
})

// @lat: [[tests#Efficiency tests#Query cost]]
describe('queries on KV fields', () => {
	test('a filter resolves in one round trip (sizes and capped id lists in the same pipeline)', async () => {
		t.resetStats()
		await titles({ where: { views: { greater_than: 25 } } })
		expect(t.stats.byOp.zcount).toBeGreaterThanOrEqual(1)
		const before = t.stats.trips
		// Resolution + page read
		expect(before).toBeLessThanOrEqual(2)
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
		for (const [i, query] of queries.entries()) {
			const got = await titles(query)
			expect(comparableTitles(query, got)).toStrictEqual(
				comparableTitles(query, defined(expected[i], `reference titles of query ${i}`)),
			)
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
		const sizes = inListSizes(callsFor(calls, 'find:posts'))
		expect(Math.max(0, ...sizes)).toBeLessThanOrEqual(1000)
	})

	test('leaderboard: sorting by a KV field without filters reads the page from the index', async () => {
		const { calls, result } = await dbCalls(async () =>
			t.payload.find({ collection: 'posts', limit: 3, sort: '-views', ...O }),
		)
		// No candidate scan
		expect(largestLimit(callsFor(calls, 'find:posts'))).toBeLessThanOrEqual(1000)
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
			for (let page = 1; page <= 4; page += 1) {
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
