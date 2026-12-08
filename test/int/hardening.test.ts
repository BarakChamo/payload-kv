import type { CollectionConfig } from 'payload'
import { beforeAll, describe, expect, test } from 'vitest'

import { getKV, kvCounter, kvValue } from '../../src/index.js'
import { createLocalRequest } from '../../src/utils/local-req.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const

const Gadgets: CollectionConfig = {
	slug: 'gadgets',
	access: { create: () => true, read: () => true, update: ({ req }) => Boolean(req.user) },
	fields: [
		{ name: 'title', type: 'text' },
		kvCounter({ name: 'big' }),
		kvCounter({ name: 'ratio', float: true }),
		kvValue({ name: 'internal', type: 'text', hidden: true }),
		// Field access that looks at the document, as Payload passes it
		kvValue({
			name: 'note',
			type: 'text',
			access: { read: ({ doc }) => (doc as { title?: string } | undefined)?.title !== 'private' },
		}),
	],
}

// REST turned off for this collection: the plugin must not turn it back on
const Quiet: CollectionConfig = {
	slug: 'quiet',
	access: { read: () => true },
	endpoints: false,
	fields: [{ name: 'title', type: 'text' }, kvCounter({ name: 'hits' })],
}

beforeAll(async () => {
	t = await setupTestPayload({
		collections: (collections) => [...collections, Gadgets, Quiet],
		pluginOptions: { sync: { schedule: '*/5 * * * *' } },
	})
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

const gadget = async (title = 'g') => {
	const doc = (await t.payload.create({
		collection: 'gadgets' as never,
		data: { title } as never,
		...O,
	})) as { id: number | string }
	return doc.id
}

const status = async (method: string, path: string, as?: 'admin' | 'alice') => {
	const res = await t.api(method, path, as ? { as } : {})
	return res.status
}

// @lat: [[tests#Integration tests#Payload integration]]
describe('Payload integration', () => {
	test('`endpoints: false` on a collection stays off', async () => {
		const doc = (await t.payload.create({
			collection: 'quiet' as never,
			data: { title: 'q' } as never,
			...O,
		})) as { id: number | string }
		await expect(status('GET', '/quiet', 'admin')).resolves.not.toBe(200)
		await expect(status('GET', `/quiet/${doc.id}/kv/hits`, 'admin')).resolves.not.toBe(200)
	})

	test('a scheduled sync runs on the default queue (the one autoRun processes)', () => {
		const task = t.config.jobs.tasks?.find((x) => x.slug === 'payload-kv-sync') as
			| { schedule?: { queue?: string }[] }
			| undefined
		expect(task?.schedule?.[0]?.queue).toBe('default')
	})

	test('`hidden` KV fields are left out of responses (and not read)', async () => {
		const id = await gadget()
		await getKV(t.payload).set({ collection: 'gadgets', field: 'internal', id, value: 'x', ...O })
		const res = await t.api('GET', `/gadgets/${id}`, { as: 'admin' })
		const rest = (await res.json()) as Record<string, unknown>
		expect(rest).not.toHaveProperty('internal')
		const local = (await t.payload.findByID({
			collection: 'gadgets' as never,
			id,
			...O,
		})) as unknown as Record<string, unknown>
		expect(local.internal).toBeUndefined()
		const shown = (await t.payload.findByID({
			collection: 'gadgets' as never,
			id,
			showHiddenFields: true,
			...O,
		})) as unknown as Record<string, unknown>
		expect(shown.internal).toBe('x')
	})

	test('field `access.read` receives the document in the atomic API', async () => {
		const open = await gadget('public')
		const closed = await gadget('private')
		for (const id of [open, closed]) {
			await getKV(t.payload).set({ collection: 'gadgets', field: 'note', id, value: 'hi', ...O })
		}
		await expect(status('GET', `/gadgets/${open}/kv/note`, 'alice')).resolves.toBe(200)
		await expect(status('GET', `/gadgets/${closed}/kv/note`, 'alice')).resolves.toBe(403)
	})

	test('`user` passed with a `req` applies to that call only', async () => {
		const id = await gadget()
		const admin = await t.payload.findByID({ collection: 'users', id: t.users.admin.id, ...O })
		const viewer = await t.payload.findByID({ collection: 'users', id: t.users.alice.id, ...O })
		const req = await createLocalRequest(t.payload, { user: admin })
		await getKV(t.payload).incr({
			collection: 'gadgets',
			field: 'big',
			id,
			overrideAccess: false,
			req,
			user: viewer,
		})
		expect((req.user as { id: unknown }).id).toBe(admin.id)
	})

	test('a partial `req` is kept (its user applies)', async () => {
		const id = await gadget()
		const admin = await t.payload.findByID({ collection: 'users', id: t.users.admin.id, ...O })
		await expect(
			getKV(t.payload).incr({
				collection: 'gadgets',
				field: 'big',
				id,
				overrideAccess: false,
				req: { user: admin },
			}),
		).resolves.toBe(1)
		await expect(
			getKV(t.payload).incr({ collection: 'gadgets', field: 'big', id, overrideAccess: false }),
		).rejects.toThrow('You are not allowed to perform this action.')
	})

	test('maintenance endpoints: a session cookie works on POST only', async () => {
		await expect(status('GET', '/_kv/prune', 'admin')).resolves.toBe(401)
		await expect(status('POST', '/_kv/prune', 'admin')).resolves.toBe(200)
	})
})

// @lat: [[tests#Integration tests#Counter precision]]
describe('counters', () => {
	test('large and float counters keep full precision', async () => {
		const id = await gadget()
		const kv = getKV(t.payload)
		await expect(
			kv.incr({ by: 123_456_789_012_345, collection: 'gadgets', field: 'big', id, ...O }),
		).resolves.toBe(123_456_789_012_345)
		await expect(kv.incr({ collection: 'gadgets', field: 'big', id, ...O })).resolves.toBe(
			123_456_789_012_346,
		)
		await expect(
			kv.incr({ by: 12_345_678_901.2345, collection: 'gadgets', field: 'ratio', id, ...O }),
		).resolves.toBe(12_345_678_901.2345)
		const doc = (await t.payload.findByID({
			collection: 'gadgets' as never,
			id,
			...O,
		})) as unknown as { big: number }
		expect(doc.big).toBe(123_456_789_012_346)
	})

	test('clamped counters stay exact', async () => {
		const post = await t.payload.create({
			collection: 'posts',
			data: { title: 'stock' },
			...O,
		})
		await expect(
			getKV(t.payload).incr({
				by: 1000,
				collection: 'posts',
				field: 'stock',
				id: post.id,
				...O,
			}),
		).resolves.toBe(100)
	})

	test('integer counters refuse non-integer values (later increments would fail)', async () => {
		const id = await gadget()
		await expect(
			getKV(t.payload).set({ collection: 'gadgets', field: 'big', id, value: 2.5, ...O }),
		).rejects.toThrow(/integers/u)
		await getKV(t.payload).set({ collection: 'gadgets', field: 'ratio', id, value: 2.5, ...O })
	})
})
