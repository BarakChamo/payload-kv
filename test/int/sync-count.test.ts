import type { CollectionConfig } from 'payload'
import { beforeAll, describe, expect, test } from 'vitest'

import { getKV, kvSet, kvSetHas } from '../../src/index.js'
import { getService } from '../../src/service.js'
import { defined } from '../../src/utils/invariant.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

/** @description Count-synced sets: `likes` indexed, `fans` not. */
const Episodes: CollectionConfig = {
	slug: 'episodes',
	fields: [
		{ name: 'title', type: 'text' },
		kvSet({ name: 'likes', index: true, sync: { mode: 'count' } }),
		kvSet({ name: 'fans', sync: { mode: 'count' } }),
		kvSetHas({ name: 'likedByMe', set: 'likes' }),
	],
}

let t: TestContext
const O = { overrideAccess: true } as const
const FIELDS = ['likes', 'fans'] as const
/** @description The fixture slug, untyped (generated types only know the shared collections). */
const SLUG = 'episodes' as never

beforeAll(async () => {
	t = await setupTestPayload({ collections: (collections) => [...collections, Episodes] })
	return async () => t.cleanup()
})

const k = (kind: 'b' | 'f', id: number | string, field: string) =>
	`${t.prefix}:v1:${kind}:episodes:${id}:${field}`

const raw = async (id: number | string) =>
	(await t.payload.db.findOne({
		collection: SLUG,
		where: { id: { equals: id } },
	})) as Record<string, unknown>

/** @description An episode whose `likes` and `fans` each hold `n` members. */
const episode = async (n: number) => {
	const doc = (await t.payload.create({
		collection: SLUG,
		data: { title: 'E' } as never,
		...O,
	})) as { id: number | string }
	const kv = getKV(t.payload)
	for (const field of FIELDS) {
		for (let i = 0; i < n; i += 1) {
			await kv.add({ collection: 'episodes', field, id: doc.id, member: `u${i}`, ...O })
		}
	}
	return doc.id
}

/** @description Loses every KV key of the episode, as a Redis flush would. */
const wipe = async (id: number | string) => {
	await t.driver.exec([
		['del', ...FIELDS.flatMap((f) => [k('f', id, f), k('b', id, f)])],
		['zrem', `${t.prefix}:v1:i:episodes:likes`, String(id)],
	])
}

const read = async (id: number | string) =>
	t.payload.findByID({ collection: SLUG, id, ...O }) as unknown as Promise<Record<string, unknown>>

// @lat: [[tests#Integration tests#Count-synced sets]]
describe("kvSet sync: { mode: 'count' }", () => {
	test('sync writes the count as a number, never the members', async () => {
		const id = await episode(3)
		await getKV(t.payload).sync()
		const row = await raw(id)
		expect(row.likesSnapshot).toBe(3)
		expect(row.fansSnapshot).toBe(3)
		await expect(read(id)).resolves.toMatchObject({ fans: 3, likes: 3 })
	})

	test('after a KV loss the count is restored, and later adds count on top of it', async () => {
		const id = await episode(3)
		const kv = getKV(t.payload)
		await kv.sync()
		await wipe(id)
		await expect(read(id)).resolves.toMatchObject({ fans: 3, likes: 3 })
		const [base, score] = await t.driver.exec([
			['get', k('b', id, 'likes')],
			['zscore', `${t.prefix}:v1:i:episodes:likes`, String(id)],
		])
		expect(Number(base)).toBe(3)
		expect(score).toBe(3)

		// Members are not restored: an earlier member reads as absent and counts again
		await expect(
			kv.has({ collection: 'episodes', field: 'likes', id, member: 'u0', ...O }),
		).resolves.toBe(false)
		for (const field of FIELDS) {
			await kv.add({ collection: 'episodes', field, id, member: 'new', ...O })
		}
		await expect(read(id)).resolves.toMatchObject({ fans: 4, likes: 4 })
		// The naive design would sync SCARD (1) here and lose the other 3
		await kv.sync()
		await expect(raw(id)).resolves.toMatchObject({ fansSnapshot: 4, likesSnapshot: 4 })
		await wipe(id)
		await expect(read(id)).resolves.toMatchObject({ fans: 4, likes: 4 })
	})

	test('where and sort on the count are right after a reseed', async () => {
		const big = await episode(5)
		const small = await episode(2)
		const kv = getKV(t.payload)
		await kv.sync()
		await wipe(big)
		await wipe(small)
		// Reads restore the counts and their index entries
		await read(big)
		await read(small)
		await kv.add({ collection: 'episodes', field: 'likes', id: small, member: 'x', ...O })
		const ids = [big, small]
		const found = await t.payload.find({
			collection: SLUG,
			sort: '-likes',
			where: { and: [{ id: { in: ids } }, { likes: { greater_than: 2 } }] },
			...O,
		})
		const docs = found.docs as { id: number | string; likes: number }[]
		expect(docs.map((d) => [d.id, d.likes])).toStrictEqual([
			[big, 5],
			[small, 3],
		])
		// Reindex keeps the base in the score
		await t.driver.exec([['zrem', `${t.prefix}:v1:i:episodes:likes`, String(small)]])
		await kv.reindex({ collection: 'episodes', field: 'likes' })
		const [score] = await t.driver.exec([
			['zscore', `${t.prefix}:v1:i:episodes:likes`, String(small)],
		])
		expect(score).toBe(3)
	})

	test('clear and document delete remove the base count', async () => {
		const id = await episode(2)
		const kv = getKV(t.payload)
		await kv.sync()
		await wipe(id)
		await read(id)
		await kv.clear({ collection: 'episodes', field: 'likes', id, ...O })
		const [base] = await t.driver.exec([['get', k('b', id, 'likes')]])
		expect(base).toBeNull()
		await expect(read(id)).resolves.toMatchObject({ fans: 2, likes: 0 })
		await kv.sync()
		await expect(raw(id).then((row) => row.likesSnapshot)).resolves.toBeOneOf([null, undefined])

		await t.payload.delete({ collection: SLUG, id, ...O })
		const [fansBase] = await t.driver.exec([['exists', k('b', id, 'fans')]])
		expect(fansBase).toBe(0)
	})

	test('a snapshot is restored on read; an array snapshot (from members mode) counts its length', async () => {
		const id = await episode(0)
		await t.payload.db.updateOne({
			id,
			collection: SLUG,
			data: { fansSnapshot: 7 },
			returning: false,
		})
		await expect(read(id)).resolves.toMatchObject({ fans: 7 })
		const service = getService(t.payload)
		const def = defined(service.fieldDef('episodes', 'fans'), 'fans definition')
		expect(service.decodeSnapshot(def, ['a', 'b'])).toBe(2)
		expect(service.decodeSnapshot(def, '4')).toBe(4)
	})
})
