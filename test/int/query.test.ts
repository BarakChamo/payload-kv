import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { getKV } from '../../src/index.js'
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

beforeAll(async () => {
	t = await setupTestPayload()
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
	await kv.add({ collection: 'posts', field: 'likes', id: ids.a!, member: 'u1', ...O })
	await kv.add({ collection: 'posts', field: 'likes', id: ids.a!, member: 'u2', ...O })
	await kv.add({ collection: 'posts', field: 'likes', id: ids.e!, member: 'u1', ...O })
})

afterAll(async () => {
	await t?.cleanup()
})

const titles = async (args: Record<string, unknown>) => {
	const res = await t.payload.find({ collection: 'posts', limit: 100, ...O, ...args } as never)
	return (res.docs as unknown as { title: string }[]).map((d) => d.title)
}

describe('where on KV fields', () => {
	test('range operators, including documents without KV data (counter default 0)', async () => {
		expect((await titles({ where: { views: { greater_than: 5 } } })).toSorted()).toStrictEqual([
			'a',
			'd',
		])
		expect(
			(await titles({ where: { views: { greater_than_equal: 5 } } })).toSorted(),
		).toStrictEqual(['a', 'b', 'd', 'e'])
		expect((await titles({ where: { views: { less_than: 5 } } })).toSorted()).toStrictEqual(['c'])
		expect((await titles({ where: { views: { less_than_equal: 5 } } })).toSorted()).toStrictEqual([
			'b',
			'c',
			'e',
		])
		expect((await titles({ where: { views: { equals: 0 } } })).toSorted()).toStrictEqual(['c'])
		expect((await titles({ where: { views: { not_equals: 5 } } })).toSorted()).toStrictEqual([
			'a',
			'c',
			'd',
		])
		expect((await titles({ where: { views: { in: [5, 20] } } })).toSorted()).toStrictEqual([
			'b',
			'd',
			'e',
		])
		expect((await titles({ where: { views: { in: [0, 10] } } })).toSorted()).toStrictEqual([
			'a',
			'c',
		])
		expect((await titles({ where: { views: { not_in: [5, 0] } } })).toSorted()).toStrictEqual([
			'a',
			'd',
		])
	})

	test('values without a default: missing values never match comparisons', async () => {
		expect((await titles({ where: { score: { greater_than: 0 } } })).toSorted()).toStrictEqual([
			'a',
			'c',
			'e',
		])
		expect((await titles({ where: { score: { exists: false } } })).toSorted()).toStrictEqual(['b'])
		expect((await titles({ where: { score: { exists: true } } })).toSorted()).toStrictEqual([
			'a',
			'c',
			'd',
			'e',
		])
		expect((await titles({ where: { score: { less_than: 0 } } })).toSorted()).toStrictEqual(['d'])
	})

	test('REST query strings are coerced', async () => {
		const res = await t.api('GET', '/posts?where[views][greater_than]=5&limit=100', { as: 'admin' })
		const body = await res.json()
		expect(res.status).toBe(200)
		expect(body.docs.map((d: { title: string }) => d.title).toSorted()).toStrictEqual(['a', 'd'])
	})

	test('combined with SQL conditions, and/or, and access control', async () => {
		expect(
			(
				await titles({ where: { category: { equals: 'news' }, views: { greater_than: 5 } } })
			).toSorted(),
		).toStrictEqual(['a'])
		expect(
			(
				await titles({
					where: { or: [{ views: { greater_than: 15 } }, { category: { equals: 'life' } }] },
				})
			).toSorted(),
		).toStrictEqual(['d', 'e'])
		expect(
			(
				await titles({
					where: { and: [{ views: { greater_than: 1 } }, { likes: { greater_than_equal: 1 } }] },
				})
			).toSorted(),
		).toStrictEqual(['a', 'e'])
		// Viewers can't read unpublished d
		const res = await t.api('GET', '/posts?where[views][greater_than]=5', { as: 'alice' })
		expect((await res.json()).docs.map((d: { title: string }) => d.title)).toStrictEqual(['a'])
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
		await expect(titles({ where: { banner: { equals: 'x' } } })).rejects.toThrow(/index: true/)
		await expect(titles({ where: { views: { like: '5' } } })).rejects.toThrow(/not supported/)
		await expect(titles({ where: { comments: { exists: true } } })).rejects.toThrow(
			/cannot be queried/,
		)
	})
})

describe('sort by KV fields', () => {
	test('desc / asc with pagination', async () => {
		await expect(
			titles({ sort: '-views', where: { title: { in: ['a', 'b', 'c', 'd', 'e'] } } }),
		).resolves.toStrictEqual(['d', 'a', 'b', 'e', 'c'])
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
		expect(page2.docs.map((d) => d.title)).toStrictEqual(['b', 'e'])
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
		expect((await titles({ sort: '-likes' })).slice(0, 2)).toStrictEqual(['a', 'e'])
		await expect(titles({ sort: 'score' })).resolves.toStrictEqual(['d', 'a', 'e', 'c', 'b'])
	})

	test('sort with filters and access control over REST', async () => {
		const res = await t.api('GET', '/posts?sort=-views&limit=2', { as: 'alice' })
		const body = await res.json()
		expect(body.docs.map((d: { title: string }) => d.title)).toStrictEqual(['a', 'b'])
		expect(body.totalDocs).toBe(4)
	})

	test('KV sort must be the first key and indexed', async () => {
		await expect(titles({ sort: ['title', '-views'] })).rejects.toThrow(/first sort key/)
		await expect(titles({ sort: '-banner' })).rejects.toThrow(/index: true/)
	})

	test('the index follows updates', async () => {
		const kv = getKV(t.payload)
		await kv.incr({ by: 100, collection: 'posts', field: 'views', id: ids.c!, ...O })
		expect((await titles({ sort: '-views' }))[0]).toBe('c')
		await kv.set({ collection: 'posts', field: 'views', id: ids.c!, value: 0, ...O })
		expect((await titles({ sort: '-views' })).at(-1)).toBe('c')
	})

	test('reindex rebuilds an index from KV values', async () => {
		await t.driver.exec([['del', `${t.prefix}:v1:i:posts:views`]])
		await expect(titles({ where: { views: { greater_than: 15 } } })).resolves.toStrictEqual([])
		const { indexed } = await getKV(t.payload).reindex({ collection: 'posts', field: 'views' })
		expect(indexed).toBe(5) // C now has a stored 0
		await expect(titles({ where: { views: { greater_than: 15 } } })).resolves.toStrictEqual(['d'])
	})
})
