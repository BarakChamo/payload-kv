import { beforeAll, describe, expect, test, vi } from 'vitest'

import { getKV } from '../../src/index.js'
import { countSyncTools, Episodes } from '../helpers/count-sync.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const
const { counts, k, lost, raw, read } = countSyncTools(() => t)

beforeAll(async () => {
	t = await setupTestPayload({ collections: (collections) => [...collections, Episodes] })
	return async () => t.cleanup()
})

const add = async (id: number | string, member: string, field = 'likes') =>
	getKV(t.payload).add({ collection: 'episodes', field, id, member, ...O })

const isDirty = async (id: number | string, field = 'likes') => {
	const [member] = await t.driver.exec([
		['sismember', `${t.prefix}:v1:d:episodes:${field}`, String(id)],
	])
	return Boolean(member)
}

/** @description Makes the next database `find` (the base initialisation's read) throw. */
const failNextFind = () =>
	vi.spyOn(t.payload.db, 'find').mockRejectedValueOnce(new Error('database down'))

// @lat: [[tests#Integration tests#Count-synced set recovery]]
describe('count-synced sets: failed or partial initialisation', () => {
	test('a failed initialisation is logged, the write still succeeds, and a read restores and marks it dirty', async () => {
		const id = await lost(3)
		const warn = vi.spyOn(t.payload.logger, 'warn')
		const spy = failNextFind()
		await expect(add(id, 'new')).resolves.toBe(true)
		spy.mockRestore()
		const [[logged]] = warn.mock.calls as unknown as [[{ msg: string }]]
		expect(logged.msg).toContain(`episodes/${String(id)}.likes`)
		warn.mockRestore()
		await expect(isDirty(id)).resolves.toBe(false)
		await expect(read(id)).resolves.toMatchObject({ likes: 4 })
		await expect(isDirty(id)).resolves.toBe(true)
		await getKV(t.payload).sync()
		await expect(raw(id)).resolves.toMatchObject({ likesSnapshot: 4 })
	})

	test('retrying a write whose initialisation failed (no change the second time) still syncs it', async () => {
		const id = await lost(3)
		const spy = failNextFind()
		await add(id, 'new')
		spy.mockRestore()
		await expect(add(id, 'new')).resolves.toBe(false)
		await expect(counts(id)).resolves.toMatchObject({ likes: 4 })
		await getKV(t.payload).sync()
		await expect(raw(id)).resolves.toMatchObject({ likesSnapshot: 4 })
	})

	test('in a pipeline, a failed initialisation does not stop the others or lose the results', async () => {
		const first = await lost(3)
		const second = await lost(5)
		const kv = getKV(t.payload)
		const spy = failNextFind()
		await expect(
			kv.pipeline(
				[
					{ collection: 'episodes', field: 'likes', id: first, member: 'a', op: 'add' },
					{ collection: 'episodes', field: 'likes', id: second, member: 'a', op: 'add' },
				],
				O,
			),
		).resolves.toStrictEqual([true, true])
		spy.mockRestore()
		// The second hook ran; the first initialises on its next write
		await expect(counts(second)).resolves.toMatchObject({ likes: 6 })
		await add(first, 'b')
		await expect(counts(first)).resolves.toMatchObject({ likes: 5 })
		await kv.sync()
		await expect(raw(first)).resolves.toMatchObject({ likesSnapshot: 5 })
		await expect(raw(second)).resolves.toMatchObject({ likesSnapshot: 6 })
	})

	test('a dirty id synced while its base is lost gets marked again once the base is restored', async () => {
		const id = await lost(3)
		await read(id)
		// The first add counts (dirty, not synced yet), then the base alone is lost and u2 can't initialise
		await add(id, 'u1', 'fans')
		await t.driver.exec([['del', k('b', id, 'fans')]])
		const spy = failNextFind()
		await add(id, 'u2', 'fans')
		spy.mockRestore()
		const kv = getKV(t.payload)
		// The round keeps the column (the count is unknown) and drops the mark
		await kv.sync()
		await expect(raw(id)).resolves.toMatchObject({ fansSnapshot: 3 })
		await expect(isDirty(id, 'fans')).resolves.toBe(false)
		// An unindexed read restores it; the count differs from the snapshot, so it is marked and synced. u1's own increment went
		// with the lost base: the count is the snapshot plus the members added since (approximate)
		await read(id)
		await expect(isDirty(id, 'fans')).resolves.toBe(true)
		await kv.sync()
		await expect(raw(id)).resolves.toMatchObject({ fansSnapshot: 4 })
	})

	test('a clean restore on read marks nothing dirty', async () => {
		const id = await lost(3)
		await expect(read(id)).resolves.toMatchObject({ fans: 3, likes: 3 })
		await expect(isDirty(id, 'likes')).resolves.toBe(false)
		await expect(isDirty(id, 'fans')).resolves.toBe(false)
	})
})
