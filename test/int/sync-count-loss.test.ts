import { beforeAll, describe, expect, test } from 'vitest'

import { getKV } from '../../src/index.js'
import { countSyncTools, Episodes, FIELDS } from '../helpers/count-sync.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const
const { beforeSetBase, counts, indexScore, k, lost, raw, read } = countSyncTools(() => t)

beforeAll(async () => {
	t = await setupTestPayload({ collections: (collections) => [...collections, Episodes] })
	return async () => t.cleanup()
})

// @lat: [[tests#Integration tests#Count-synced sets after a loss]]
describe("kvSet sync: { mode: 'count' } after a KV loss", () => {
	test('a write before any read after a loss counts on top of the snapshot (method and pipeline)', async () => {
		const id = await lost(3)
		const kv = getKV(t.payload)
		await expect(
			kv.add({ collection: 'episodes', field: 'likes', id, member: 'new', ...O }),
		).resolves.toBe(true)
		await expect(
			kv.pipeline([{ collection: 'episodes', field: 'fans', id, member: 'new', op: 'add' }], O),
		).resolves.toStrictEqual([true])
		await expect(counts(id)).resolves.toStrictEqual({ fans: 4, likes: 4 })
		await expect(indexScore(id)).resolves.toBe(4)
		await kv.sync()
		await expect(raw(id)).resolves.toMatchObject({ fansSnapshot: 4, likesSnapshot: 4 })
	})

	test('concurrent first writes after a loss all count', async () => {
		const id = await lost(3)
		const kv = getKV(t.payload)
		await Promise.all(
			['a', 'b', 'c', 'd'].map(async (member) =>
				kv.add({ collection: 'episodes', field: 'likes', id, member, ...O }),
			),
		)
		await expect(counts(id)).resolves.toMatchObject({ likes: 7 })
		await expect(indexScore(id)).resolves.toBe(7)
	})

	test('a read restoring while a write lands, in either order, counts every member once', async () => {
		const kv = getKV(t.payload)
		const add = async (id: number | string) =>
			Promise.all(
				FIELDS.map(async (field) =>
					kv.add({ collection: 'episodes', field, id, member: 'new', ...O }),
				),
			)
		// The write lands between the read's checks and its restore
		const a = await lost(3)
		const undoA = beforeSetBase(async () => add(a))
		await read(a)
		undoA()
		// The read restores between the write and the write's own initialisation
		const b = await lost(3)
		const undoB = beforeSetBase(async () => read(b))
		await add(b)
		undoB()
		await expect(counts(a)).resolves.toStrictEqual({ fans: 4, likes: 4 })
		await expect(counts(b)).resolves.toStrictEqual({ fans: 4, likes: 4 })
		await expect(indexScore(a)).resolves.toBe(4)
		await expect(indexScore(b)).resolves.toBe(4)
		await kv.sync()
		await expect(raw(a)).resolves.toMatchObject({ fansSnapshot: 4, likesSnapshot: 4 })
		await expect(raw(b)).resolves.toMatchObject({ fansSnapshot: 4, likesSnapshot: 4 })
	})

	test('removing a non-member before any read after a loss keeps the count and the snapshot', async () => {
		const id = await lost(3)
		const kv = getKV(t.payload)
		for (const field of FIELDS) {
			await expect(
				kv.remove({ collection: 'episodes', field, id, member: 'ghost', ...O }),
			).resolves.toBe(false)
		}
		await expect(counts(id)).resolves.toStrictEqual({ fans: 3, likes: 3 })
		await kv.sync()
		await expect(raw(id)).resolves.toMatchObject({ fansSnapshot: 3, likesSnapshot: 3 })
	})

	test('a base key lost on its own is restored, minus the members that survived', async () => {
		const id = await lost(3)
		const kv = getKV(t.payload)
		await read(id)
		for (const field of FIELDS) {
			await kv.add({ collection: 'episodes', field, id, member: 'x', ...O })
			await kv.add({ collection: 'episodes', field, id, member: 'y', ...O })
		}
		await kv.sync()
		await t.driver.exec([['del', k('b', id, 'likes'), k('b', id, 'fans')]])
		// Unindexed: the read notices the lost base and restores it
		await expect(read(id)).resolves.toMatchObject({ fans: 5 })
		// Indexed: the score still reads 5; the next write restores the base
		await kv.add({ collection: 'episodes', field: 'likes', id, member: 'z', ...O })
		await expect(counts(id)).resolves.toStrictEqual({ fans: 5, likes: 6 })
		await kv.sync()
		await expect(raw(id)).resolves.toMatchObject({ fansSnapshot: 5, likesSnapshot: 6 })
	})

	test('a lost index entry with the base present is repaired by a read', async () => {
		const id = await lost(4)
		await read(id)
		await t.driver.exec([['zrem', `${t.prefix}:v1:i:episodes:likes`, String(id)]])
		await expect(read(id)).resolves.toMatchObject({ likes: 4 })
		await expect(indexScore(id)).resolves.toBe(4)
	})

	test('after a loss, a write to a sibling synced field does not overwrite the count snapshot', async () => {
		const id = await lost(3)
		const kv = getKV(t.payload)
		await kv.add({ collection: 'episodes', field: 'fans', id, member: 'z', ...O })
		await kv.sync()
		await expect(raw(id)).resolves.toMatchObject({ fansSnapshot: 4, likesSnapshot: 3 })
	})

	test('a crash between the first write and initialising the base leaves the snapshot alone', async () => {
		const id = await lost(3)
		const kv = getKV(t.payload)
		// The script ran, the follow-up did not
		await t.driver.exec([
			[
				'script',
				'set_member',
				[k('f', id, 'likes'), `${t.prefix}:v1:i:episodes:likes`, '', k('b', id, 'likes')],
				[String(id), 'c', 'add'],
			],
		])
		await kv.sync()
		await expect(raw(id)).resolves.toMatchObject({ likesSnapshot: 3 })
		// The next write initialises the base, and both new members count
		await kv.add({ collection: 'episodes', field: 'likes', id, member: 'd', ...O })
		await expect(counts(id)).resolves.toMatchObject({ likes: 5 })
	})
})
