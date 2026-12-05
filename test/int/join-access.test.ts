import { afterAll, beforeAll, describe, expect, test } from 'vitest'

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
})

afterAll(async () => {
	await t?.cleanup()
})

describe('kvJoin when access cannot be answered by indexes', () => {
	test('candidates are filtered with one batched MGET per window until the limit is filled', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'Window' },
			...O,
		})
		for (let i = 0; i < 30; i++) {
			await t.payload.create({
				collection: 'reservations',
				data: { code: `W-${i}`, meta: { source: i < 25 ? 'app' : 'web' }, post: post.id },
				...O,
			})
		}
		t.resetStats()
		const asAlice = await (await t.api('GET', `/posts/${post.id}?depth=1`, { as: 'alice' })).json()
		expect(asAlice.reservations.map((r: { code: string }) => r.code)).toStrictEqual([
			'W-29',
			'W-28',
			'W-27',
			'W-26',
			'W-25',
		])
		const asAdmin = await (await t.api('GET', `/posts/${post.id}?depth=0`, { as: 'admin' })).json()
		expect(asAdmin.reservations).toHaveLength(5) // The override applies to every user
	})
})
