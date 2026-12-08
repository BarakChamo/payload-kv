import type { CollectionConfig } from 'payload'
import { beforeAll, describe, expect, test } from 'vitest'

import { getKV, kvSet } from '../../src/index.js'
import { payloadMajorVersion } from '../../src/utils/version.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const

// Anyone, logged in or not, may write the set: only the member rule stands between them and others
const Clubs: CollectionConfig = {
	slug: 'clubs',
	access: { create: () => true, read: () => true, update: () => false },
	fields: [{ name: 'title', type: 'text' }, kvSet({ name: 'members', writeAccess: () => true })],
}

beforeAll(async () => {
	t = await setupTestPayload({ collections: (collections) => [...collections, Clubs] })
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

const club = async () => {
	const doc = (await t.payload.create({
		collection: 'clubs' as never,
		data: { title: 'c' } as never,
		...O,
	})) as { id: number | string }
	return { collection: 'clubs' as never, field: 'members', id: doc.id }
}

/** @description A new club, operated on as alice (a viewer). */
const asAlice = async () => {
	const alice = await t.payload.findByID({ collection: 'users', id: t.users.alice.id, ...O })
	return { ...(await club()), user: alice }
}

// @lat: [[tests#Integration tests#Set members under enforced access]]
describe('set members under enforced access', () => {
	test.runIf(payloadMajorVersion() === 4)(
		'the Local API default enforces the member rule on Payload 4',
		async () => {
			const kv = getKV(t.payload)
			const base = await asAlice()
			await expect(kv.add({ ...base, member: 'someone-else' })).rejects.toThrow(
				'You are not allowed to perform this action.',
			)
			await expect(kv.add({ ...base, member: String(base.user.id) })).resolves.toBe(true)
			await expect(kv.add({ ...base, member: 'x', ...O })).resolves.toBe(true)
		},
	)

	test.runIf(payloadMajorVersion() === 3)(
		'the Local API default overrides access on Payload 3',
		async () => {
			const base = await asAlice()
			await expect(getKV(t.payload).add({ ...base, member: 'someone-else' })).resolves.toBe(true)
		},
	)

	test('anonymous requests cannot add or remove explicit members', async () => {
		const base = await club()
		const kv = getKV(t.payload)
		await kv.add({ ...base, member: 'x', ...O })
		for (const op of ['add', 'remove', 'toggle']) {
			const res = await t.api('POST', `/clubs/${base.id}/kv/members/${op}`, {
				body: { member: 'x' },
			})
			expect(res.status).toBe(403)
		}
		await expect(kv.members({ ...base, ...O })).resolves.toStrictEqual(['x'])
	})
})
