import { afterEach, beforeAll, expect, test, vi } from 'vitest'

import type { KVCollectionStore } from '../../src/collections/store.js'
import { getService } from '../../src/service.js'
import { defined } from '../../src/utils/invariant.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const

beforeAll(async () => {
	// Reservations (15 minute TTL) with `refreshTTLOnUpdate`
	t = await setupTestPayload({
		collections: (collections) =>
			collections.map((c) =>
				c.slug === 'reservations'
					? {
							...c,
							custom: {
								kv: {
									...(defined(c.custom, 'reservations custom config').kv as object),
									refreshTTLOnUpdate: true,
								},
							},
						}
					: c,
			),
	})
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

afterEach(() => {
	vi.useRealTimers()
})

// @lat: [[tests#Integration tests#TTL refresh on update]]
test('refreshTTLOnUpdate restarts the TTL on payload.update (which passes the whole document)', async () => {
	vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
	const doc = await t.payload.create({
		collection: 'reservations',
		data: { code: 'REFRESH-1', status: 'held' } as never,
		...O,
	})

	// 10 of 15 minutes
	vi.setSystemTime(Date.now() + 600_000)
	const updated = await t.payload.update({
		collection: 'reservations',
		data: { status: 'confirmed' } as never,
		id: doc.id,
		...O,
	})
	expect(
		Date.parse(defined(updated.expiresAt, 'refreshed expiresAt')) - Date.now(),
	).toBeGreaterThan(890_000)

	// 20 minutes after creation, 10 after the update
	vi.setSystemTime(Date.now() + 600_000)
	const found = await t.payload.findByID({ collection: 'reservations', id: doc.id, ...O })
	expect(found).toMatchObject({ code: 'REFRESH-1', status: 'confirmed' })
	const confirmed = await t.payload.count({
		collection: 'reservations',
		where: { status: { equals: 'confirmed' } },
		...O,
	})
	expect(confirmed.totalDocs).toBe(1)

	// An explicit new expiry still wins over the refresh
	const explicit = new Date(Date.now() + 60_000).toISOString()
	const pinned = await t.payload.update({
		collection: 'reservations',
		data: { expiresAt: explicit },
		id: doc.id,
		...O,
	})
	expect(pinned.expiresAt).toBe(explicit)
})

test('refreshTTLOnUpdate: an update retried on a newer version does not roll the expiry back', async () => {
	vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
	const doc = await t.payload.create({
		collection: 'reservations',
		data: { code: 'REFRESH-RACE', status: 'held' } as never,
		...O,
	})
	const { stores } = getService(t.payload) as unknown as { stores: Map<string, KVCollectionStore> }
	const store = defined(stores.get('reservations'), 'reservations store')
	// Request A reads the document (Payload passes the whole document back on update)
	vi.setSystemTime(Date.now() + 300_000)
	const req = { context: {} } as never
	const [read] = await store.load([doc.id], req)
	// Request B updates it in between, refreshing the expiry
	vi.setSystemTime(Date.now() + 1000)
	await t.payload.update({
		collection: 'reservations',
		data: { status: 'confirmed' },
		id: doc.id,
		...O,
	})
	// A's write (still within its read's cache) retries on B's version: the expiry A read is not an
	// explicit one
	vi.setSystemTime(Date.now() + 1000)
	const updated = await store.updateOne({ data: { ...read, seats: 3 }, id: doc.id, req })
	expect(Date.parse(String(updated?.expiresAt)) - Date.now()).toBeGreaterThan(890_000)
})
