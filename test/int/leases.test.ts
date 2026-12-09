import type { CollectionConfig } from 'payload'
import { beforeAll, describe, expect, test } from 'vitest'

import { getKV, kvValue } from '../../src/index.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

/**
 * @description Lease-style state on a document: conditional writes (`setIf` / `clearIf`), TTL
 * refresh (`touch`) and a `hidden` KV field that only the atomic API reads.
 */
let t: TestContext
const O = { overrideAccess: true } as const
const LEASE_TTL = 90

const withLease = (collections: CollectionConfig[]): CollectionConfig[] =>
	collections.map((c) =>
		c.slug === 'users'
			? {
					...c,
					fields: [
						...c.fields,
						kvValue({ name: 'lease', type: 'json', ttl: LEASE_TTL, hidden: true }),
					],
				}
			: c,
	)

beforeAll(async () => {
	t = await setupTestPayload({ collections: withLease })
	return async () => t.cleanup()
})

const lease = (device: string) => ({ device, playbackId: `${device}-1` })

// @lat: [[tests#Integration tests#Conditional writes and touch]]
describe('conditional writes and touch', () => {
	test('setIf / clearIf only change the value they expect', async () => {
		const kv = getKV(t.payload)
		const at = { collection: 'users', field: 'lease', id: t.users.alice.id, ...O }
		const [phone, laptop] = [lease('phone'), lease('laptop')]

		await expect(kv.setIf({ ...at, expected: null, value: phone })).resolves.toStrictEqual({
			current: phone,
			updated: true,
		})
		// Another device can't take an existing lease by expecting none
		await expect(kv.setIf({ ...at, expected: null, value: laptop })).resolves.toStrictEqual({
			current: phone,
			updated: false,
		})
		// Heartbeat: rewriting the same lease restarts its TTL
		await expect(kv.setIf({ ...at, expected: phone, value: phone })).resolves.toMatchObject({
			updated: true,
		})
		await expect(kv.ttl(at)).resolves.toBe(LEASE_TTL)
		// A retiring device can't clear a lease it no longer holds
		await kv.setIf({ ...at, expected: phone, value: laptop })
		await expect(kv.clearIf({ ...at, expected: phone })).resolves.toStrictEqual({
			current: laptop,
			updated: false,
		})
		await expect(kv.get(at)).resolves.toStrictEqual(laptop)
		await expect(kv.clearIf({ ...at, expected: laptop })).resolves.toStrictEqual({
			current: null,
			updated: true,
		})
		await expect(kv.get(at)).resolves.toBeNull()
	})

	test('concurrent claims: exactly one wins', async () => {
		const kv = getKV(t.payload)
		const at = { collection: 'users', field: 'lease', id: t.users.bob.id, ...O }
		const results = await Promise.all(
			Array.from({ length: 8 }, async (_, i) =>
				kv.setIf({ ...at, expected: null, value: lease(`d${i}`) }),
			),
		)
		expect(results.filter((r) => r.updated)).toHaveLength(1)
		const winner = results.find((r) => r.updated)?.current
		expect(results.every((r) => JSON.stringify(r.current) === JSON.stringify(winner))).toBe(true)
	})

	test('setIf keeps indexes in step; touch refreshes a TTL without rewriting', async () => {
		const kv = getKV(t.payload)
		const post = await t.payload.create({ collection: 'posts', data: { title: 'Lease' }, ...O })
		const at = { collection: 'posts', id: post.id, ...O }
		await kv.setIf({ ...at, expected: null, field: 'score', value: 4242 })
		const found = await t.payload.find({ collection: 'posts', where: { score: { equals: 4242 } } })
		expect(found.docs.map((d) => d.id)).toStrictEqual([post.id])

		const banner = { ...at, field: 'banner' }
		await expect(kv.touch(banner)).resolves.toBe(false)
		await kv.set({ ...banner, value: 'hello' })
		t.resetStats()
		await expect(kv.touch({ ...banner, ttl: '10m' })).resolves.toBe(true)
		expect(t.stats.commands.map((c) => c[0])).toStrictEqual(['expire'])
		await expect(kv.ttl(banner)).resolves.toBe(600)
		await expect(kv.touch(banner)).resolves.toBe(true)
		await expect(kv.ttl(banner)).resolves.toBe(3600)
		await expect(kv.get(banner)).resolves.toBe('hello')

		await expect(kv.touch({ ...at, field: 'score' })).rejects.toThrow(/no ttl/u)
		await expect(kv.touch({ ...banner, ttl: 'soon' as never })).rejects.toThrow(/ttl/u)
		await expect(kv.touch({ ...at, field: 'views' })).rejects.toThrow(/not supported/u)
		await expect(kv.setIf({ ...at, expected: null, field: 'views', value: 1 })).rejects.toThrow(
			/not supported/u,
		)
	})

	test('REST and GraphQL apply update access', async () => {
		const post = await t.payload.create({ collection: 'posts', data: { title: 'REST' }, ...O })
		const path = `/posts/${post.id}/kv/banner`
		let res = await t.api('POST', `${path}/setIf`, {
			as: 'alice',
			body: { expected: null, value: 'x' },
		})
		expect(res.status).toBe(403)
		res = await t.api('POST', `${path}/setIf`, {
			as: 'editor',
			body: { expected: null, value: 'live' },
		})
		await expect(res.json()).resolves.toStrictEqual({ current: 'live', updated: true })
		res = await t.api('POST', `${path}/touch`, { as: 'editor', body: { ttl: 60 } })
		await expect(res.json()).resolves.toStrictEqual({ touched: true })
		res = await t.api('POST', `${path}/touch`, { as: 'editor', body: { ttl: 'never' } })
		expect(res.status).toBe(400)
		res = await t.api('POST', `${path}/clearIf`, { as: 'editor', body: { expected: 'other' } })
		await expect(res.json()).resolves.toStrictEqual({ current: 'live', updated: false })

		const id = JSON.stringify(String(post.id))
		const r = await t.graphql<{ kv: unknown }>(
			`mutation { kv(collection: "posts", id: ${id}, field: "banner", op: "clearIf", expected: "live") }`,
			{ as: 'editor' },
		)
		expect(r.errors).toBeUndefined()
		expect(r.data?.kv).toStrictEqual({ current: null, updated: true })
	})
})

// @lat: [[tests#Integration tests#Hidden KV fields]]
test('a hidden KV field costs document reads nothing; the atomic API still reads it', async () => {
	const kv = getKV(t.payload)
	const at = { collection: 'users', field: 'lease', id: t.users.alice.id, ...O }
	await kv.set({ ...at, value: lease('tv') })
	t.resetStats()
	const users = await t.payload.find({ collection: 'users', ...O })
	expect(users.docs.length).toBeGreaterThan(0)
	expect(users.docs.every((u) => !('lease' in u))).toBe(true)
	expect(JSON.stringify(t.stats.commands)).not.toContain(':lease')
	await expect(kv.get(at)).resolves.toStrictEqual(lease('tv'))
})
