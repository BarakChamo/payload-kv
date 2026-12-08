import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { PRUNE_CHUNK } from '../../src/collections/commands.js'
import type { KVDriver } from '../../src/drivers/types.js'
import { getKV } from '../../src/index.js'
import { getService } from '../../src/service.js'
import { expireOnServer } from '../helpers/kv-collections.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const

beforeAll(async () => {
	t = await setupTestPayload()
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

afterEach(() => {
	vi.useRealTimers()
})

const key = (suffix: string) => `${t.prefix}:v1:c:reservations:${suffix}`

const reserve = async (data: Record<string, unknown>) =>
	t.payload.create({ collection: 'reservations', data: data as never, ...O })

/**
 * @description Runs `race` once, right after the first exec whose first command is `op` on `target`
 * (between a read and the write that follows it).
 */
const raceAfter = (op: string, target: string, race: () => Promise<unknown>) => {
	const exec = t.driver.exec.bind(t.driver)
	let raced = false
	;(t.driver as { exec: KVDriver['exec'] }).exec = async (commands, options) => {
		const out = await exec(commands, options)
		const [first] = commands
		if (!raced && first?.[0] === op && (first.slice(1) as unknown[]).includes(target)) {
			raced = true
			await race()
		}
		return out
	}
	return () => {
		;(t.driver as { exec: KVDriver['exec'] }).exec = exec
		return raced
	}
}

// @lat: [[tests#Integration tests#Expired and missing documents]]
describe('KV collections: expired and missing documents', () => {
	test('an id reused after expiry (before prune) leaves no stale index entries', async () => {
		vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
		await reserve({ id: 'reuse-1', code: 'REUSE-OLD', status: 'confirmed' })
		vi.setSystemTime(Date.now() + 16 * 60_000)
		await expireOnServer(t, 'reuse-1')
		await reserve({ id: 'reuse-1', code: 'REUSE-NEW', status: 'held' })
		const confirmed = await t.payload.find({
			collection: 'reservations',
			where: { status: { equals: 'confirmed' } },
			...O,
		})
		expect(confirmed.docs.map((d) => d.id)).not.toContain('reuse-1')
		const old = await t.payload.find({
			collection: 'reservations',
			where: { code: { equals: 'REUSE-OLD' } },
			...O,
		})
		expect(old.totalDocs).toBe(0)
		// The expired document's unique value is free again
		await expect(reserve({ code: 'REUSE-OLD' })).resolves.toMatchObject({ code: 'REUSE-OLD' })
	})

	test('cleanup of a missing document skips an id recreated before the cleanup ran', async () => {
		await reserve({ id: 'gone-1', code: 'GONE-OLD', status: 'held' })
		// Evicted without an expiry
		await t.driver.exec([['del', key('d:gone-1')]])
		const done = raceAfter('mget', key('m:gone-1'), async () =>
			reserve({ id: 'gone-1', code: 'GONE-NEW', status: 'confirmed' }),
		)
		try {
			await expect(
				t.payload.findByID({ collection: 'reservations', id: 'gone-1', ...O }),
			).rejects.toThrow('Not Found')
		} finally {
			expect(done()).toBe(true)
		}
		const found = await t.payload.find({
			collection: 'reservations',
			where: { and: [{ status: { equals: 'confirmed' } }, { code: { equals: 'GONE-NEW' } }] },
			...O,
		})
		expect(found.docs.map((d) => d.id)).toStrictEqual(['gone-1'])
		const counted = await t.payload.count({
			collection: 'reservations',
			where: { code: { equals: 'GONE-NEW' } },
			...O,
		})
		expect(counted.totalDocs).toBe(1)
	})

	test('prune skips an expired document that was updated before the delete ran', async () => {
		const doc = await reserve({ code: 'PRUNE-RACE', status: 'held' })
		// Listed as expired while its value is still stored
		await t.driver.exec([['zadd', key('exp'), 1, doc.id]])
		const done = raceAfter('mget', key(`d:${doc.id}`), async () =>
			t.payload.update({
				collection: 'reservations',
				data: { status: 'confirmed' },
				id: doc.id,
				...O,
			}),
		)
		try {
			await getKV(t.payload).prune()
		} finally {
			expect(done()).toBe(true)
		}
		const [stored] = (await t.driver.exec([['get', key(`d:${doc.id}`)]])) as [unknown]
		expect(String(stored)).toContain('confirmed')
	})

	test('a backlog of expired documents neither breaks list pages nor gets pruned all at once', async () => {
		vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
		for (let i = 0; i < PRUNE_CHUNK + 100; i += 1) {
			await reserve({ code: `BACKLOG-${i}` })
		}
		// Past every expiry of this file's earlier tests too
		vi.setSystemTime(Date.now() + 40 * 60_000)
		const live = await reserve({ code: 'BACKLOG-LIVE' })
		const expired = async () => {
			const [n] = (await t.driver.exec([['zcount', key('exp'), '-inf', Date.now()]])) as [number]
			return n
		}
		const before = await expired()
		const options = getService(t.payload).collections.get('reservations') as { maxScan: number }
		const previous = options.maxScan
		options.maxScan = 10
		try {
			const page = await t.payload.find({ collection: 'reservations', limit: 10, ...O })
			expect(page.docs.map((d) => d.id)).toStrictEqual([live.id])
			expect(page.totalDocs).toBe(1)
			// One page load cleans up at most one chunk
			expect(before - (await expired())).toBeLessThanOrEqual(PRUNE_CHUNK)
			const all = await t.payload.find({ collection: 'reservations', pagination: false, ...O })
			expect(all.docs.map((d) => d.id)).toStrictEqual([live.id])
		} finally {
			options.maxScan = previous
		}
		expect(before - (await expired())).toBeLessThanOrEqual(2 * PRUNE_CHUNK)
	})
})
