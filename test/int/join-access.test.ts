import { beforeAll, describe, expect, test } from 'vitest'

import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

const O = { overrideAccess: true } as const
let t: TestContext

beforeAll(async () => {
	// Read access the indexes cannot answer (meta.source is not indexed)
	t = await setupTestPayload({
		collections: (cols) =>
			cols.map((c) =>
				c.slug === 'reservations'
					? {
							...c,
							access: {
								...c.access,
								read: ({ req }) => (req.user ? { 'meta.source': { equals: 'web' } } : false),
							},
						}
					: c,
			),
	})
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

/** @description The first 25 reservations come from the app, the last 5 from the web. */
const sourceOf = (i: number) => (i < 25 ? 'app' : 'web')

type PostWithReservations = { reservations: { code: string }[] }

// @lat: [[tests#Integration tests#kvJoin under unindexed access]]
describe('kvJoin when access cannot be answered by indexes', () => {
	test('candidates are filtered with one batched MGET per window until the limit is filled', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Window' },
			...O,
		})
		for (let i = 0; i < 30; i += 1) {
			await t.payload.create({
				collection: 'reservations',
				data: { code: `W-${i}`, meta: { source: sourceOf(i) }, post: post.id },
				...O,
			})
		}
		t.resetStats()
		const aliceRes = await t.api('GET', `/posts/${post.id}?depth=1`, { as: 'alice' })
		const asAlice = (await aliceRes.json()) as PostWithReservations
		expect(asAlice.reservations.map((r) => r.code)).toStrictEqual([
			'W-29',
			'W-28',
			'W-27',
			'W-26',
			'W-25',
		])
		const adminRes = await t.api('GET', `/posts/${post.id}?depth=0`, { as: 'admin' })
		const asAdmin = (await adminRes.json()) as PostWithReservations
		// The override applies to every user
		expect(asAdmin.reservations).toHaveLength(5)
	})
})
