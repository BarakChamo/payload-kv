import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { getKV } from '../../src/index.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const

beforeAll(async () => {
	t = await setupTestPayload({
		pluginOptions: { builtinKV: true, sync: { secret: 'cron-secret' } },
	})
})

afterAll(async () => {
	await t?.cleanup()
})

const raw = async (id: number | string) =>
	(await t.payload.db.findOne({ collection: 'posts', where: { id: { equals: id } } })) as Record<
		string,
		unknown
	>

describe('write-behind sync', () => {
	test('sync copies dirty values into hidden snapshot columns without touching other data', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { category: 'news', title: 'Synced' } as never,
			...O,
		})
		const kv = getKV(t.payload)
		await kv.incr({ by: 12, collection: 'posts', field: 'views', id: post.id, ...O })
		await kv.push({
			collection: 'posts',
			field: 'comments',
			id: post.id,
			item: { body: 'first' },
			...O,
		})
		expect((await raw(post.id)).viewsSnapshot ?? null).toBeNull()

		const result = await kv.sync()
		expect(result.synced).toBeGreaterThanOrEqual(2)
		const row = await raw(post.id)
		expect(row.viewsSnapshot).toBe(12)
		expect((row.commentsSnapshot as { body: string }[])[0]!.body).toBe('first')
		expect(row).toMatchObject({ category: 'news', title: 'Synced', updatedAt: post.updatedAt })

		// Nothing dirty → nothing to do
		expect((await kv.sync()).synced).toBe(0)

		// Snapshots are hidden from API responses
		const found = await t.payload.findByID({ collection: 'posts', id: post.id, ...O })
		expect(found).not.toHaveProperty('viewsSnapshot')
	})

	test('hydrate on miss: a lost KV value is served from the snapshot and re-seeded', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Hydrate' },
			...O,
		})
		const kv = getKV(t.payload)
		await kv.incr({ by: 30, collection: 'posts', field: 'views', id: post.id, ...O })
		await kv.sync()
		// Simulate losing Redis data
		await t.driver.exec([['del', `${t.prefix}:v1:f:posts:${post.id}:views`]])
		await t.driver.exec([['zrem', `${t.prefix}:v1:i:posts:views`, String(post.id)]])

		const found = await t.payload.findByID({ collection: 'posts', id: post.id, ...O })
		expect(found.views).toBe(30)
		const [restored] = await t.driver.exec([['get', `${t.prefix}:v1:f:posts:${post.id}:views`]])
		expect(Number(restored)).toBe(30)
		const [score] = await t.driver.exec([
			['zscore', `${t.prefix}:v1:i:posts:views`, String(post.id)],
		])
		expect(score).toBe(30)
		await expect(kv.incr({ collection: 'posts', field: 'views', id: post.id, ...O })).resolves.toBe(
			31,
		)
	})

	test('hydrate never resurrects a value that was cleared or emptied on purpose', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'No zombies' },
			...O,
		})
		const kv = getKV(t.payload)
		const base = { collection: 'posts', id: post.id, ...O }
		await kv.incr({ ...base, by: 5, field: 'views' })
		const item = await kv.push({ ...base, field: 'comments', item: { body: 'only one' } })
		await kv.sync()
		// Snapshots now hold 5 and the comment; clear / empty them in KV
		await kv.clear({ ...base, field: 'views' })
		await kv.remove({ ...base, field: 'comments', member: item.id })
		const read = await t.payload.findByID({ collection: 'posts', id: post.id, ...O })
		expect(read).toMatchObject({ comments: [], views: 0 })
		await kv.sync()
		const row = await raw(post.id)
		expect(row.viewsSnapshot ?? null).toBeNull()
		expect(row.commentsSnapshot ?? null).toBeNull()
		expect((await t.payload.findByID({ collection: 'posts', id: post.id, ...O })).views).toBe(0)
	})

	test('the payload-kv-sync job task runs through Payload jobs', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Job' },
			...O,
		})
		await getKV(t.payload).incr({ by: 3, collection: 'posts', field: 'views', id: post.id, ...O })
		await t.payload.jobs.queue({
			input: {},
			overrideAccess: true,
			task: 'payload-kv-sync',
		} as never)
		await t.payload.jobs.run({ overrideAccess: true })
		expect((await raw(post.id)).viewsSnapshot).toBe(3)
	})

	test('maintenance endpoints require the cron secret or an admin user', async () => {
		expect((await t.api('POST', '/_kv/sync')).status).toBe(401)
		expect(
			(await t.api('POST', '/_kv/sync', { headers: { authorization: 'Bearer wrong' } })).status,
		).toBe(401)
		const ok = await t.api('GET', '/_kv/sync', { headers: { authorization: 'Bearer cron-secret' } })
		expect(ok.status).toBe(200)
		await expect(ok.json()).resolves.toMatchObject({ fields: 2 })
		const pruned = await t.api('POST', '/_kv/prune', { as: 'admin' })
		expect(pruned.status).toBe(200)
		await expect(pruned.json()).resolves.toMatchObject({ removed: expect.any(Number) })
	})
})

describe("Payload's built-in KV (builtinKV: true)", () => {
	test('payload.kv is stored in the KV driver instead of a database collection', async () => {
		await t.payload.kv.set('greeting', { hello: 'world' })
		await expect(t.payload.kv.get('greeting')).resolves.toStrictEqual({ hello: 'world' })
		await expect(t.payload.kv.has('greeting')).resolves.toBe(true)
		await expect(t.payload.kv.keys()).resolves.toContain('greeting')
		const [stored] = await t.driver.exec([['get', `${t.prefix}:v1:kv:greeting`]])
		expect(JSON.parse(stored as string)).toStrictEqual({ hello: 'world' })
		await t.payload.kv.delete('greeting')
		await expect(t.payload.kv.get('greeting')).resolves.toBeNull()
		expect(t.payload.collections).not.toHaveProperty('payload-kv')
	})
})
