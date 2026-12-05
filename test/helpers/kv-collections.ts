import type { TestContext } from './payload.js'

/** @description A post read over REST with its joined reservations. */
export type PostWithReservations = { reservations: { code: string }[] }

/**
 * @description Returns a `reserve(data)` that creates a reservation with a random code (unless
 * `data` sets one) in the suite's Payload, read through `context` once setup has run.
 */
export const reserver =
	(context: () => TestContext) =>
	async (data: Record<string, unknown> = {}) =>
		context().payload.create({
			collection: 'reservations',
			data: { code: `R-${Math.random().toString(36).slice(2, 8)}`, ...data },
			overrideAccess: true,
		})

/** @description The tables (SQL adapters) or collections (MongoDB) the database adapter created. */
export const storedCollections = (t: TestContext): string[] => {
	const db = t.payload.db as unknown as {
		collections?: Record<string, unknown>
		tables?: Record<string, unknown>
	}
	return Object.keys(db.tables ?? db.collections ?? {})
}

/**
 * @description After the clock moved past a document's expiry: real Redis expires keys on its own
 * clock (too slow to wait out), so on Upstash the document key is deleted to simulate it.
 */
export const expireOnServer = async (t: TestContext, id: number | string): Promise<void> => {
	if (t.kv === 'upstash') {
		await t.driver.exec([['del', `${t.prefix}:v1:c:reservations:d:${id}`]])
	}
}

/**
 * @description Reservation `i` (1–7) of the find test: seats = i, held up to 4, sources alternate,
 * only F-3 is tagged.
 */
export const findFixture = (i: number, post: number | string): Record<string, unknown> => ({
	code: `F-${i}`,
	meta: { priority: i % 3, source: i % 2 ? 'web' : 'app' },
	post,
	seats: i,
	status: i <= 4 ? 'held' : 'confirmed',
	tags: i === 3 ? ['vip'] : [],
})
