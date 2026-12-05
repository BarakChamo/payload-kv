import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'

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
					? { ...c, custom: { kv: { ...(c.custom!.kv as object), refreshTTLOnUpdate: true } } }
					: c,
			),
	})
})

afterAll(async () => {
	await t?.cleanup()
})
afterEach(() => {
	vi.useRealTimers()
})

test('refreshTTLOnUpdate restarts the TTL on payload.update (which passes the whole document)', async () => {
	vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
	const doc = await t.payload.create({
		collection: 'reservations',
		data: { code: 'REFRESH-1', status: 'held' } as never,
		...O,
	})

	vi.setSystemTime(Date.now() + 600_000) // 10 of 15 minutes
	const updated = await t.payload.update({
		collection: 'reservations',
		data: { status: 'confirmed' } as never,
		id: doc.id,
		...O,
	})
	expect(Date.parse(updated.expiresAt as string) - Date.now()).toBeGreaterThan(890_000)

	vi.setSystemTime(Date.now() + 600_000) // 20 minutes after creation, 10 after the update
	const found = await t.payload.findByID({ collection: 'reservations', id: doc.id, ...O })
	expect(found).toMatchObject({ code: 'REFRESH-1', status: 'confirmed' })
	expect(
		(
			await t.payload.count({
				collection: 'reservations',
				where: { status: { equals: 'confirmed' } },
				...O,
			})
		).totalDocs,
	).toBe(1)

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
