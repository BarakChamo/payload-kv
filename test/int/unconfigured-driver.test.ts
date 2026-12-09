import { beforeAll, expect, test, vi } from 'vitest'

import { getKV } from '../../src/index.js'
import { NO_DRIVER, resolveDriver } from '../../src/resolve-driver.js'
import { getService } from '../../src/service.js'
import { defined } from '../../src/utils/invariant.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const

beforeAll(async () => {
	// The driver production picks with no credentials
	vi.stubEnv('NODE_ENV', 'production')
	for (const name of [
		'UPSTASH_REDIS_REST_URL',
		'UPSTASH_REDIS_REST_TOKEN',
		'KV_REST_API_URL',
		'KV_REST_API_TOKEN',
	]) {
		vi.stubEnv(name, '')
	}
	const driver = resolveDriver({})
	vi.unstubAllEnvs()
	t = await setupTestPayload({ pluginOptions: { driver: defined(driver, 'driver') } })
	return async () => t.cleanup()
})

// @lat: [[tests#Integration tests#Unconfigured driver]]
test('with no driver, database documents read with empty KV fields; KV writes still fail', async () => {
	expect(getService(t.payload).driver.name).toBe('unconfigured')
	const post = await t.payload.create({ collection: 'posts', data: { title: 'No KV' }, ...O })
	const found = await t.payload.find({
		collection: 'posts',
		where: { id: { equals: post.id } },
		...O,
	})
	expect(found.docs[0]).toMatchObject({ title: 'No KV' })
	expect(found.docs[0]).not.toHaveProperty('views')
	const user = await t.payload.findByID({ collection: 'users', id: t.users.alice.id, ...O })
	expect(user).not.toHaveProperty('reservations')

	await expect(
		getKV(t.payload).incr({ collection: 'posts', field: 'views', id: post.id, ...O }),
	).rejects.toThrow(NO_DRIVER)
	// A KV field saved with a document is written after the database commit: the failure is logged
	const logged = vi.spyOn(t.payload.logger, 'error')
	await t.payload.update({ collection: 'posts', data: { score: 1 }, id: post.id, ...O })
	expect(logged).toHaveBeenCalledWith(
		expect.objectContaining({ msg: '[payload-kv] KV write after commit failed' }),
	)
	await expect(t.payload.find({ collection: 'reservations', ...O })).rejects.toThrow(NO_DRIVER)
})
