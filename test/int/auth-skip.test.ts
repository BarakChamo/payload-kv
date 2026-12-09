import { beforeAll, expect, test } from 'vitest'

import { getService } from '../../src/service.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const

beforeAll(async () => {
	t = await setupTestPayload({ pluginOptions: { skipKVOnAuth: 'local' } })
	return async () => t.cleanup()
})

const readsUserJoin = () => JSON.stringify(t.stats.commands).includes(':j:user:')

// @lat: [[tests#Integration tests#Skipping KV reads on auth]]
test("skipKVOnAuth 'local' skips Local API auth reads; context.skipKV forces either way", async () => {
	// Better Auth style: Local API, overrideAccess, no user
	t.resetStats()
	const user = await t.payload.findByID({ collection: 'users', id: t.users.alice.id, ...O })
	expect(user).not.toHaveProperty('reservations')
	expect(readsUserJoin()).toBe(false)

	// With a user on the request, the read is not an auth lookup
	t.resetStats()
	const asUser = await t.payload.findByID({
		collection: 'users',
		id: t.users.alice.id,
		user: t.users.admin as never,
		...O,
	})
	expect(asUser).toHaveProperty('reservations')
	expect(readsUserJoin()).toBe(true)

	// Per call, `context.skipKV: false` reads anyway
	t.resetStats()
	const forced = await t.payload.findByID({
		collection: 'users',
		context: { skipKV: false },
		id: t.users.alice.id,
		...O,
	})
	expect(forced).toHaveProperty('reservations')

	// ... and `skipKV: true` skips KV fields of any collection
	const post = await t.payload.create({ collection: 'posts', data: { title: 'Skip' }, ...O })
	t.resetStats()
	const skipped = await t.payload.findByID({
		collection: 'posts',
		context: { skipKV: true },
		id: post.id,
		...O,
	})
	expect(skipped).not.toHaveProperty('views')
	expect(t.stats.trips).toBe(0)

	// REST auth lookups are still skipped (the default behaviour is kept)
	t.resetStats()
	await t.api('GET', `/posts/${post.id}?depth=0`, { as: 'alice' })
	expect(readsUserJoin()).toBe(false)
	expect(getService(t.payload).options.skipKVOnAuth).toBe('local')
})
