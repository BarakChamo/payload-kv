import { beforeAll, describe, expect, test } from 'vitest'

import { getKV } from '../../src/index.js'
import { defined } from '../../src/utils/invariant.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'
import { skipOnQuota } from './quota.js'

/**
 * @description End-to-end on a hosted KV service, selected like the integration suite:
 * TEST_KV=upstash    + UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
 * TEST_KV=cloudflare + CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN / CLOUDFLARE_KV_NAMESPACE_ID
 * Small on purpose (hosted APIs are rate limited); the full matrix runs locally.
 */
const kv = (process.env.TEST_KV ?? '').toLowerCase()
const configured =
	(kv === 'upstash' &&
		Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN)) ||
	(kv === 'cloudflare' &&
		Boolean(
			process.env.CLOUDFLARE_ACCOUNT_ID &&
			process.env.CLOUDFLARE_API_TOKEN &&
			process.env.CLOUDFLARE_KV_NAMESPACE_ID,
		))

const O = { overrideAccess: true } as const
let t: TestContext

const run = (fn: () => Promise<void>) => async (ctx: { skip: (note?: string) => void }) =>
	skipOnQuota(ctx, fn)

// @lat: [[tests#Live services#Live Payload app]]
describe.skipIf(!configured)(`payload-kv on hosted ${kv}`, () => {
	beforeAll(async () => {
		t = await setupTestPayload()
		// Torn down only when setup succeeded
		return async () => t.cleanup()
	})

	test(
		'KV fields on a database document',
		run(async () => {
			const api = getKV(t.payload)
			const post = await t.payload.create({
				collection: 'posts',
				data: { banner: 'Hello', score: 7, title: 'Live' },
				...O,
			})
			await expect(
				api.incr({ by: 3, collection: 'posts', field: 'views', id: post.id, ...O }),
			).resolves.toBe(3)
			await expect(
				api.incr({ collection: 'posts', field: 'views', id: post.id, ...O }),
			).resolves.toBe(4)
			await expect(
				api.incr({ by: 500, collection: 'posts', field: 'stock', id: post.id, ...O }),
			).resolves.toBe(100)
			await expect(
				api.toggle({ collection: 'posts', field: 'likes', id: post.id, member: 'u1', ...O }),
			).resolves.toBe(true)
			const item = await api.push({
				collection: 'posts',
				field: 'comments',
				id: post.id,
				item: { body: 'first' },
				...O,
			})
			await api.push({
				collection: 'posts',
				field: 'comments',
				id: post.id,
				item: { body: 'second' },
				...O,
			})
			await expect(
				api.remove({
					collection: 'posts',
					field: 'comments',
					id: post.id,
					member: item.id,
					...O,
				}),
			).resolves.toBe(true)

			const found = await t.payload.findByID({ collection: 'posts', id: post.id, ...O })
			expect(found).toMatchObject({ banner: 'Hello', likes: 1, score: 7, stock: 100, views: 4 })
			expect((found.comments as { body: string }[]).map((c) => c.body)).toStrictEqual(['second'])

			// Indexed query + sort through the hosted store
			const other = await t.payload.create({
				collection: 'posts',
				data: { title: 'Live 2' },
				...O,
			})
			await api.incr({ by: 10, collection: 'posts', field: 'views', id: other.id, ...O })
			const top = await t.payload.find({
				collection: 'posts',
				limit: 2,
				sort: '-views',
				where: { views: { greater_than: 0 } },
				...O,
			})
			expect(top.docs.map((d) => d.title)).toStrictEqual(['Live 2', 'Live'])
		}),
	)

	test(
		'a collection stored in KV: CRUD, indexes, TTL and relationships',
		run(async () => {
			const post = await t.payload.create({
				collection: 'posts',
				data: { title: 'Event' },
				...O,
			})
			const a = await t.payload.create({
				collection: 'reservations',
				data: { code: 'LIVE-A', post: post.id, seats: 2, status: 'held' },
				...O,
			})
			await t.payload.create({
				collection: 'reservations',
				data: { code: 'LIVE-B', post: post.id, seats: 5, status: 'confirmed' },
				...O,
			})
			expect(Date.parse(defined(a.expiresAt, 'reservation expiresAt'))).toBeGreaterThan(Date.now())

			const held = await t.payload.find({
				collection: 'reservations',
				where: { status: { equals: 'held' } },
				...O,
			})
			expect(held.docs.map((d) => (d as unknown as { code: string }).code)).toStrictEqual([
				'LIVE-A',
			])
			const big = await t.payload.find({
				collection: 'reservations',
				where: { seats: { greater_than: 3 } },
				...O,
			})
			expect(big.docs.map((d) => (d as unknown as { code: string }).code)).toStrictEqual(['LIVE-B'])
			const all = await t.payload.count({ collection: 'reservations', ...O })
			expect(all.totalDocs).toBe(2)

			const updated = await t.payload.update({
				collection: 'reservations',
				data: { status: 'confirmed' },
				id: a.id,
				...O,
			})
			expect(updated).toMatchObject({ code: 'LIVE-A', status: 'confirmed' })
			const confirmed = await t.payload.count({
				collection: 'reservations',
				where: { status: { equals: 'confirmed' } },
				...O,
			})
			expect(confirmed.totalDocs).toBe(2)

			const withJoin = await t.payload.findByID({
				collection: 'posts',
				depth: 1,
				id: post.id,
				...O,
			})
			expect((withJoin.reservations as { code: string }[]).map((r) => r.code)).toStrictEqual([
				'LIVE-B',
				'LIVE-A',
			])

			await t.payload.delete({ collection: 'reservations', id: a.id, ...O })
			const remaining = await t.payload.count({ collection: 'reservations', ...O })
			expect(remaining.totalDocs).toBe(1)
		}),
	)

	test(
		'a save that leaves KV values alone writes nothing (and keeps the value and its TTL)',
		run(async () => {
			const post = await t.payload.create({
				collection: 'posts',
				data: { title: 'No-op' },
				...O,
			})
			// Written with the atomic API, which throws right away, so a used-up Cloudflare quota skips this
			// case. A document save would defer the write until after the commit, where errors are only logged.
			await getKV(t.payload).set({
				collection: 'posts',
				field: 'banner',
				id: post.id,
				value: 'Kept',
				...O,
			})
			await getKV(t.payload).set({
				collection: 'posts',
				field: 'score',
				id: post.id,
				value: 3,
				...O,
			})
			const ttl = await getKV(t.payload).ttl({
				collection: 'posts',
				field: 'banner',
				id: post.id,
				...O,
			})
			t.resetStats()
			await t.payload.update({ collection: 'posts', data: { title: 'Renamed' }, id: post.id, ...O })
			expect(
				t.stats.commands.filter((c) => ['del', 'set', 'zadd', 'zrem'].includes(c[0])),
			).toStrictEqual([])
			const found = (await t.payload.findByID({
				collection: 'posts',
				id: post.id,
				...O,
			})) as unknown as Record<string, unknown>
			expect(found).toMatchObject({ banner: 'Kept', score: 3, title: 'Renamed' })
			await expect(
				getKV(t.payload).ttl({ collection: 'posts', field: 'banner', id: post.id, ...O }),
			).resolves.toBeLessThanOrEqual(defined(ttl, 'banner TTL'))
		}),
	)
})
