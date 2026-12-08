import { beforeAll, describe, expect, test } from 'vitest'

import type { KVCommand, KVDriver } from '../../src/drivers/types.js'
import { getKV } from '../../src/index.js'
import { getService } from '../../src/service.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const

beforeAll(async () => {
	t = await setupTestPayload()
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

/**
 * @description Runs `write` once, just before the first batch that `matches` is sent, to land a
 * concurrent write between a reindex's read and its write.
 */
const interleave = (matches: (cmds: KVCommand[]) => boolean, write: () => Promise<unknown>) => {
	const driver = t.driver as { exec: KVDriver['exec'] }
	const raw = driver.exec.bind(t.driver)
	let armed = true
	driver.exec = async (cmds, options) => {
		if (armed && matches(cmds)) {
			armed = false
			await write()
		}
		return raw(cmds, options)
	}
	return () => {
		driver.exec = raw
	}
}

/** @description The commands a batch sends, including those inside a `guarded` command. */
const flat = (cmds: KVCommand[]): KVCommand[] =>
	cmds.flatMap((c) => (c[0] === 'guarded' ? c[2] : [c]))

/** @description Matches a batch that sends `name` on `key`. */
const sends = (name: string, key: string) => (cmds: KVCommand[]) =>
	flat(cmds).some((c) => c[0] === name && c[1] === key)

// @lat: [[tests#Integration tests#Reindex during concurrent writes]]
describe('reindex during concurrent writes', () => {
	test('a KV collection update during reindexCollection leaves no stale index entry', async () => {
		const s = getService(t.payload)
		const doc = await t.payload.create({
			collection: 'reservations',
			data: { code: 'RACE-1', status: 'held' },
			...O,
		})
		const manifest = s.keys.manifest('reservations', doc.id)
		const restore = interleave(sends('set', manifest), async () =>
			t.payload.update({
				collection: 'reservations',
				data: { status: 'confirmed' },
				id: doc.id,
				...O,
			}),
		)
		try {
			await getKV(t.payload).reindexCollection('reservations')
		} finally {
			restore()
		}
		const [held, confirmed] = await t.driver.exec([
			['sismember', s.keys.eq('reservations', 'status', 'held'), doc.id],
			['sismember', s.keys.eq('reservations', 'status', 'confirmed'), doc.id],
		])
		expect([held, confirmed]).toStrictEqual([0, 1])
		const { totalDocs } = await t.payload.count({
			collection: 'reservations',
			where: { code: { equals: 'RACE-1' }, status: { equals: 'held' } },
			...O,
		})
		expect(totalDocs).toBe(0)
	})

	test('an increment during a field reindex leaves the index at the current value', async () => {
		const s = getService(t.payload)
		const kv = getKV(t.payload)
		const post = await t.payload.create({ collection: 'posts', data: { title: 'race' }, ...O })
		await kv.incr({ by: 5, collection: 'posts', field: 'views', id: post.id, ...O })
		const index = s.keys.fieldIndex('posts', 'views')
		const restore = interleave(sends('zadd', index), async () =>
			kv.incr({ by: 10, collection: 'posts', field: 'views', id: post.id, ...O }),
		)
		try {
			await kv.reindex({ collection: 'posts', field: 'views' })
		} finally {
			restore()
		}
		const [score] = await t.driver.exec([['zscore', index, String(post.id)]])
		expect(Number(score)).toBe(15)
	})
})
