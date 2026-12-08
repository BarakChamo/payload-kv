import { beforeAll, describe, expect, test } from 'vitest'

import { getKV } from '../../src/index.js'
import { getService } from '../../src/service.js'
import { defined } from '../../src/utils/invariant.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const
const ids: Record<string, number | string> = {}

// Views: a=10 b=5 c=0(missing) d=20 e=5  · categories: a,b news · c,d tech · e life · d unpublished
const SEED: [string, number, string, boolean, number | null][] = [
	['a', 10, 'news', true, 1.5],
	['b', 5, 'news', true, null],
	['c', 0, 'tech', true, 7],
	['d', 20, 'tech', false, -2],
	['e', 5, 'life', true, 3],
]

/** @description The id of the seeded post with this title. */
const id = (title: string) => defined(ids[title], `seeded post ${title}`)

/** @description An id no post has, in the database's id format (number or ObjectId). */
const missingID = () => (typeof id('a') === 'number' ? '999999' : 'ffffffffffffffffffffffff')

const seed = async () => {
	const kv = getKV(t.payload)
	for (const [title, views, category, published, score] of SEED) {
		const post = await t.payload.create({
			collection: 'posts',
			data: { category, published, title, ...(score === null ? {} : { score }) } as never,
			...O,
		})
		ids[title] = post.id
		if (views) {
			await kv.incr({ by: views, collection: 'posts', field: 'views', id: post.id, ...O })
		}
	}
	// Likes on a (2), e (1)
	await kv.add({ collection: 'posts', field: 'likes', id: id('a'), member: 'u1', ...O })
	await kv.add({ collection: 'posts', field: 'likes', id: id('a'), member: 'u2', ...O })
	await kv.add({ collection: 'posts', field: 'likes', id: id('e'), member: 'u1', ...O })
}

beforeAll(async () => {
	t = await setupTestPayload()
	// Torn down only when setup succeeded
	const teardown = async () => t.cleanup()
	await seed().catch(async (error: unknown) => {
		await teardown()
		throw error
	})
	return teardown
})

const titles = async (args: Record<string, unknown>) => {
	const res = await t.payload.find({ collection: 'posts', limit: 100, ...O, ...args } as never)
	return (res.docs as unknown as { title: string }[]).map((d) => d.title)
}

const sortedTitles = async (args: Record<string, unknown>) => {
	const list = await titles(args)
	return list.toSorted()
}

type TitlesPage = { docs: { title: string }[]; totalDocs: number }

/** @description Runs `fn` with the KV condition sent database-first (above `inListThreshold`). */
const databaseFirst = async <T>(fn: () => Promise<T>): Promise<T> => {
	getService(t.payload).options.query = { inListThreshold: 0 }
	try {
		return await fn()
	} finally {
		getService(t.payload).options.query = {}
	}
}

// @lat: [[tests#Integration tests#Where on KV fields]]
describe('where on KV fields', () => {
	test('range operators, including documents without KV data (counter default 0)', async () => {
		await expect(sortedTitles({ where: { views: { greater_than: 5 } } })).resolves.toStrictEqual([
			'a',
			'd',
		])
		await expect(
			sortedTitles({ where: { views: { greater_than_equal: 5 } } }),
		).resolves.toStrictEqual(['a', 'b', 'd', 'e'])
		await expect(sortedTitles({ where: { views: { less_than: 5 } } })).resolves.toStrictEqual(['c'])
		await expect(sortedTitles({ where: { views: { less_than_equal: 5 } } })).resolves.toStrictEqual(
			['b', 'c', 'e'],
		)
		await expect(sortedTitles({ where: { views: { equals: 0 } } })).resolves.toStrictEqual(['c'])
		await expect(sortedTitles({ where: { views: { not_equals: 5 } } })).resolves.toStrictEqual([
			'a',
			'c',
			'd',
		])
		await expect(sortedTitles({ where: { views: { in: [5, 20] } } })).resolves.toStrictEqual([
			'b',
			'd',
			'e',
		])
		await expect(sortedTitles({ where: { views: { in: [0, 10] } } })).resolves.toStrictEqual([
			'a',
			'c',
		])
		await expect(sortedTitles({ where: { views: { not_in: [5, 0] } } })).resolves.toStrictEqual([
			'a',
			'd',
		])
	})

	test('values without a default: missing values never match comparisons', async () => {
		await expect(sortedTitles({ where: { score: { greater_than: 0 } } })).resolves.toStrictEqual([
			'a',
			'c',
			'e',
		])
		await expect(sortedTitles({ where: { score: { exists: false } } })).resolves.toStrictEqual([
			'b',
		])
		await expect(sortedTitles({ where: { score: { exists: true } } })).resolves.toStrictEqual([
			'a',
			'c',
			'd',
			'e',
		])
		await expect(sortedTitles({ where: { score: { less_than: 0 } } })).resolves.toStrictEqual(['d'])
	})

	test('REST query strings are coerced', async () => {
		const res = await t.api('GET', '/posts?where[views][greater_than]=5&limit=100', { as: 'admin' })
		const body = (await res.json()) as TitlesPage
		expect(res.status).toBe(200)
		expect(body.docs.map((d) => d.title).toSorted()).toStrictEqual(['a', 'd'])
	})

	test('combined with SQL conditions, and/or, and access control', async () => {
		await expect(
			sortedTitles({ where: { category: { equals: 'news' }, views: { greater_than: 5 } } }),
		).resolves.toStrictEqual(['a'])
		await expect(
			sortedTitles({
				where: { or: [{ views: { greater_than: 15 } }, { category: { equals: 'life' } }] },
			}),
		).resolves.toStrictEqual(['d', 'e'])
		await expect(
			sortedTitles({
				where: { and: [{ views: { greater_than: 1 } }, { likes: { greater_than_equal: 1 } }] },
			}),
		).resolves.toStrictEqual(['a', 'e'])
		// Viewers can't read unpublished d
		const res = await t.api('GET', '/posts?where[views][greater_than]=5', { as: 'alice' })
		const visible = (await res.json()) as TitlesPage
		expect(visible.docs.map((d) => d.title)).toStrictEqual(['a'])
	})

	test('database-first keeps the default order of the id-list path', async () => {
		const where = { views: { greater_than: 1 } }
		const byIDList = await titles({ where })
		await expect(databaseFirst(async () => titles({ where }))).resolves.toStrictEqual(byIDList)
	})

	test('database-first honors a limit with pagination: false', async () => {
		const args = {
			collection: 'posts',
			limit: 2,
			pagination: false,
			where: { views: { greater_than: 1 } },
			...O,
		} as const
		const { docs, ...meta } = await t.payload.find(args)
		const first = await databaseFirst(async () => t.payload.find(args))
		expect(first.docs.map((d) => d.title)).toStrictEqual(docs.map((d) => d.title))
		expect(first).toMatchObject(meta)
	})

	test('count respects KV conditions', async () => {
		const { totalDocs } = await t.payload.count({
			collection: 'posts',
			where: { views: { greater_than_equal: 5 } },
			...O,
		})
		expect(totalDocs).toBe(4)
	})

	test('unindexed / unsupported KV conditions are refused', async () => {
		await expect(titles({ where: { banner: { equals: 'x' } } })).rejects.toThrow(/index: true/u)
		await expect(titles({ where: { views: { like: '5' } } })).rejects.toThrow(/not supported/u)
		await expect(titles({ where: { comments: { exists: true } } })).rejects.toThrow(
			/cannot be queried/u,
		)
	})
})

// @lat: [[tests#Integration tests#Sort by KV fields]]
describe('sort by KV fields', () => {
	test('desc / asc with pagination', async () => {
		// Equal scores (b, e) keep Payload's default order: newest first
		await expect(
			titles({ sort: '-views', where: { title: { in: ['a', 'b', 'c', 'd', 'e'] } } }),
		).resolves.toStrictEqual(['d', 'a', 'e', 'b', 'c'])
		await expect(titles({ sort: ['views', 'title'] })).resolves.toStrictEqual([
			'c',
			'b',
			'e',
			'a',
			'd',
		])
		const page2 = await t.payload.find({
			collection: 'posts',
			limit: 2,
			page: 2,
			sort: '-views',
			...O,
		})
		expect(page2.docs.map((d) => d.title)).toStrictEqual(['e', 'b'])
		expect(page2).toMatchObject({
			hasNextPage: true,
			hasPrevPage: true,
			nextPage: 3,
			page: 2,
			prevPage: 1,
			totalDocs: 5,
			totalPages: 3,
		})
	})

	test('tie-break by the following sort keys', async () => {
		await expect(
			titles({ sort: ['-views', '-title'], where: { views: { equals: 5 } } }),
		).resolves.toStrictEqual(['e', 'b'])
		await expect(
			titles({ sort: ['-views', 'title'], where: { views: { equals: 5 } } }),
		).resolves.toStrictEqual(['b', 'e'])
	})

	test('sort by likes (set count) and by values without default (nulls last)', async () => {
		const byLikes = await titles({ sort: '-likes' })
		expect(byLikes.slice(0, 2)).toStrictEqual(['a', 'e'])
		await expect(titles({ sort: 'score' })).resolves.toStrictEqual(['d', 'a', 'e', 'c', 'b'])
	})

	test('sort with filters and access control over REST', async () => {
		const res = await t.api('GET', '/posts?sort=-views&limit=2', { as: 'alice' })
		const body = (await res.json()) as TitlesPage
		expect(body.docs.map((d) => d.title)).toStrictEqual(['a', 'e'])
		expect(body.totalDocs).toBe(4)
	})

	test('the leaderboard path skips stale ids ranked before the page', async () => {
		const stale = missingID()
		const key = `${t.prefix}:v1:i:posts:views`
		await t.driver.exec([['zadd', key, 1000, stale]])
		try {
			await expect(titles({ limit: 1, page: 2, sort: '-views' })).resolves.toStrictEqual(['a'])
		} finally {
			await t.driver.exec([['zrem', key, stale]])
		}
	})

	test('KV sort must be the first key and indexed', async () => {
		await expect(titles({ sort: ['title', '-views'] })).rejects.toThrow(/first sort key/u)
		await expect(titles({ sort: '-banner' })).rejects.toThrow(/index: true/u)
	})

	test('the index follows updates', async () => {
		const kv = getKV(t.payload)
		await kv.incr({ by: 100, collection: 'posts', field: 'views', id: id('c'), ...O })
		const raised = await titles({ sort: '-views' })
		expect(raised[0]).toBe('c')
		await kv.set({ collection: 'posts', field: 'views', id: id('c'), value: 0, ...O })
		const lowered = await titles({ sort: '-views' })
		expect(lowered.at(-1)).toBe('c')
	})

	test('reindex rebuilds an index from KV values', async () => {
		await t.driver.exec([['del', `${t.prefix}:v1:i:posts:views`]])
		await expect(titles({ where: { views: { greater_than: 15 } } })).resolves.toStrictEqual([])
		const { indexed } = await getKV(t.payload).reindex({ collection: 'posts', field: 'views' })
		// C now has a stored 0
		expect(indexed).toBe(5)
		await expect(titles({ where: { views: { greater_than: 15 } } })).resolves.toStrictEqual(['d'])
	})
})
