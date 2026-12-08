import { beforeAll, describe, expect, test, vi } from 'vitest'

import { getKV } from '../../src/index.js'
import { getService } from '../../src/service.js'
import { defined } from '../../src/utils/invariant.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const

beforeAll(async () => {
	t = await setupTestPayload({
		pluginOptions: { builtinKV: true, sync: { secret: 'cron-secret' } },
	})
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

const raw = async (id: number | string) => {
	const row = await t.payload.db.findOne({ collection: 'posts', where: { id: { equals: id } } })
	return row as Record<string, unknown>
}

/** @description A snapshot column's value, with an absent column read as null. */
const snapshot = (row: Record<string, unknown>, column: string) => row[column] ?? null

// @lat: [[tests#Integration tests#Write-behind sync]]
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
		const before = await raw(post.id)
		expect(snapshot(before, 'viewsSnapshot')).toBeNull()

		const result = await kv.sync()
		expect(result.synced).toBeGreaterThanOrEqual(2)
		const row = await raw(post.id)
		expect(row.viewsSnapshot).toBe(12)
		const [firstComment] = row.commentsSnapshot as { body: string }[]
		expect(defined(firstComment, 'snapshotted comment').body).toBe('first')
		expect(row).toMatchObject({ category: 'news', title: 'Synced', updatedAt: post.updatedAt })

		// Nothing dirty → nothing to do
		const again = await kv.sync()
		expect(again.synced).toBe(0)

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
		expect(snapshot(row, 'viewsSnapshot')).toBeNull()
		expect(snapshot(row, 'commentsSnapshot')).toBeNull()
		const reread = await t.payload.findByID({ collection: 'posts', id: post.id, ...O })
		expect(reread.views).toBe(0)
	})

	test('a sync round that fails after popping puts the dirty ids back', async () => {
		const post = await t.payload.create({ collection: 'posts', data: { title: 'Retry' }, ...O })
		const kv = getKV(t.payload)
		await kv.incr({ by: 4, collection: 'posts', field: 'views', id: post.id, ...O })
		const { batcher } = getService(t.payload)
		const failures = [
			vi.spyOn(batcher, 'load').mockRejectedValueOnce(new Error('KV down')),
			vi.spyOn(t.payload.db, 'find').mockRejectedValueOnce(new Error('database down')),
		]
		for (const spy of failures) {
			await expect(kv.sync()).rejects.toThrow(/down/u)
			spy.mockRestore()
		}
		await kv.sync()
		const row = await raw(post.id)
		expect(row.viewsSnapshot).toBe(4)
	})

	test('hydrate does not restore a cleared value while a sync of it is in flight', async () => {
		const post = await t.payload.create({ collection: 'posts', data: { title: 'Race' }, ...O })
		const kv = getKV(t.payload)
		const base = { collection: 'posts', field: 'views', id: post.id, ...O }
		await kv.incr({ ...base, by: 5 })
		await kv.sync()
		await kv.clear(base)
		// Hold the sync's database write until the document has been read
		const gate: { open?: () => void } = {}
		const held = new Promise<void>((resolve) => {
			gate.open = resolve
		})
		const { updateOne } = t.payload.db
		const spy = vi.spyOn(t.payload.db, 'updateOne').mockImplementation(async (args) => {
			await held
			return updateOne.call(t.payload.db, args)
		})
		const syncing = kv.sync()
		await vi.waitUntil(() => spy.mock.calls.length > 0)
		const during = await t.payload.findByID({ collection: 'posts', id: post.id, ...O })
		gate.open?.()
		await syncing
		spy.mockRestore()
		expect(during.views).toBe(0)
		expect(snapshot(await raw(post.id), 'viewsSnapshot')).toBeNull()
		await expect(kv.get(base)).resolves.toBe(0)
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
		const row = await raw(post.id)
		expect(row.viewsSnapshot).toBe(3)
	})

	test('maintenance endpoints require the cron secret or an admin user', async () => {
		const anonymous = await t.api('POST', '/_kv/sync')
		expect(anonymous.status).toBe(401)
		const wrong = await t.api('POST', '/_kv/sync', { headers: { authorization: 'Bearer wrong' } })
		expect(wrong.status).toBe(401)
		const ok = await t.api('GET', '/_kv/sync', { headers: { authorization: 'Bearer cron-secret' } })
		expect(ok.status).toBe(200)
		await expect(ok.json()).resolves.toMatchObject({ fields: 2 })
		const pruned = await t.api('POST', '/_kv/prune', { as: 'admin' })
		expect(pruned.status).toBe(200)
		const prunedBody = (await pruned.json()) as { removed: unknown }
		expect(prunedBody.removed).toBeTypeOf('number')
	})
})

// @lat: [[tests#Integration tests#Built-in KV]]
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
