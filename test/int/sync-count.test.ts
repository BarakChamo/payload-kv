import { beforeAll, describe, expect, test } from 'vitest'

import { getKV } from '../../src/index.js'
import { getService } from '../../src/service.js'
import { defined } from '../../src/utils/invariant.js'
import { countSyncTools, Episodes, FIELDS, SLUG } from '../helpers/count-sync.js'
import { efficiencyTools } from '../helpers/efficiency.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const
const { dbCalls, opCount } = efficiencyTools(() => t)
const { episode, k, lost, raw, read, wipe } = countSyncTools(() => t)

beforeAll(async () => {
	t = await setupTestPayload({ collections: (collections) => [...collections, Episodes] })
	return async () => t.cleanup()
})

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

	test('clear keeps an initialised base of 0, so a later add does not bring the snapshot back', async () => {
		const id = await lost(2)
		const kv = getKV(t.payload)
		const base = { collection: 'episodes', field: 'likes', id, ...O }
		await kv.clear(base)
		const [stored] = await t.driver.exec([['get', k('b', id, 'likes')]])
		expect(stored).toBe('0')
		await kv.add({ ...base, member: 'a' })
		await expect(read(id)).resolves.toMatchObject({ likes: 1 })
		await kv.sync()
		await expect(raw(id)).resolves.toMatchObject({ likesSnapshot: 1 })
	})

	test('document delete removes the base count', async () => {
		const id = await lost(2)
		await read(id)
		await t.payload.delete({ collection: SLUG, id, ...O })
		const [likes, fans] = await t.driver.exec([
			['exists', k('b', id, 'likes')],
			['exists', k('b', id, 'fans')],
		])
		expect([likes, fans]).toStrictEqual([0, 0])
	})

	test('a snapshot is restored on read; an array snapshot (from members mode) counts its length', async () => {
		const id = await episode(0)
		await t.payload.db.updateOne({
			id,
			collection: SLUG,
			data: { fansSnapshot: 7 },
			returning: false,
		})
		// As for a document from before count mode: no base yet
		await wipe(id)
		await expect(read(id)).resolves.toMatchObject({ fans: 7 })
		const service = getService(t.payload)
		const def = defined(service.fieldDef('episodes', 'fans'), 'fans definition')
		expect(service.decodeSnapshot(def, ['a', 'b'])).toBe(2)
		expect(service.decodeSnapshot(def, '4')).toBe(4)
	})
})

// @lat: [[tests#Efficiency tests#Count-synced set write cost]]
describe('count-synced set write cost', () => {
	test('a normal add is one command; the first after a loss adds one database read and one command', async () => {
		const id = await lost(2)
		const kv = getKV(t.payload)
		const add = async (member: string) =>
			dbCalls(async () => kv.add({ collection: 'episodes', field: 'likes', id, member, ...O }))
		t.resetStats()
		const first = await add('a')
		expect(t.stats).toMatchObject({ byOp: { script: 2 }, trips: 2 })
		expect(Object.keys(first.calls)).toStrictEqual(['find:episodes'])
		// In the caller's request (its transaction)
		const finds = defined(first.calls['find:episodes'], 'snapshot reads') as { req?: unknown }[]
		expect(finds.map((c) => c.req !== undefined)).toStrictEqual([true])
		t.resetStats()
		const next = await add('b')
		expect(t.stats).toMatchObject({ byOp: { script: 1 }, trips: 1 })
		expect(next.calls).toStrictEqual({})
	})

	test("a new document's first add is one command: its base is set when it is created", async () => {
		const id = await episode(0)
		await expect(t.driver.exec([['get', k('b', id, 'likes')]])).resolves.toStrictEqual(['0'])
		t.resetStats()
		const { calls } = await dbCalls(async () =>
			getKV(t.payload).add({ collection: 'episodes', field: 'likes', id, member: 'a', ...O }),
		)
		expect(t.stats).toMatchObject({ byOp: { script: 1 }, trips: 1 })
		// No snapshot read (only the existence check of a first write to this id)
		expect(Object.keys(calls)).toStrictEqual(['count:episodes'])
		// A document created with a count (an import) starts from it
		const seeded = (await t.payload.create({
			collection: SLUG,
			data: { title: 'E', likesSnapshot: 40 } as never,
			...O,
		})) as { id: number | string }
		await expect(t.driver.exec([['get', k('b', seeded.id, 'likes')]])).resolves.toStrictEqual([
			'40',
		])
	})

	test('reading zero-count documents is one round trip per page, with no scripts or index writes', async () => {
		const ids: (number | string)[] = []
		for (const snapshot of [0, null]) {
			const empty = await episode(0)
			// Members added, but the base never initialised (its database read failed)
			const pending = await episode(0)
			await t.driver.exec([
				[
					'script',
					'set_member',
					[k('f', pending, 'fans'), '', '', k('b', pending, 'fans')],
					[String(pending), 'u', 'add'],
				],
			])
			for (const id of [empty, pending]) {
				await t.payload.db.updateOne({
					id,
					collection: SLUG,
					data: { fansSnapshot: snapshot, likesSnapshot: snapshot },
					returning: false,
				})
				ids.push(id)
			}
		}
		t.resetStats()
		for (let page = 0; page < 2; page += 1) {
			await t.payload.find({ collection: SLUG, where: { id: { in: ids } }, ...O })
		}
		expect(t.stats.trips).toBe(2)
		expect([opCount('script'), opCount('zadd')]).toStrictEqual([0, 0])
	})
})
