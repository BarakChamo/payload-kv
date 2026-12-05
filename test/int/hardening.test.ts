import type { CollectionConfig, PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { getKV, kvCounter, kvValue } from '../../src/index.js'
import { createLocalRequest } from '../../src/utils/localReq.js'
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
})

afterAll(async () => {
	await t?.cleanup()
})

const gadget = async (title = 'g') =>
	(
		(await t.payload.create({
			collection: 'gadgets' as never,
			data: { title } as never,
			...O,
		})) as { id: number | string }
	).id

describe('Payload integration', () => {
	test('`endpoints: false` on a collection stays off', async () => {
		const doc = (await t.payload.create({
			collection: 'quiet' as never,
			data: { title: 'q' } as never,
			...O,
		})) as { id: number | string }
		expect((await t.api('GET', '/quiet', { as: 'admin' })).status).not.toBe(200)
		expect((await t.api('GET', `/quiet/${doc.id}/kv/hits`, { as: 'admin' })).status).not.toBe(200)
	})

	test('a scheduled sync runs on the default queue (the one autoRun processes)', () => {
		const task = t.config.jobs?.tasks?.find((x) => x.slug === 'payload-kv-sync') as
			| { schedule?: { queue?: string }[] }
			| undefined
		expect(task?.schedule?.[0]?.queue).toBe('default')
	})

	test('`hidden` KV fields are left out of responses (and not read)', async () => {
		const id = await gadget()
		await getKV(t.payload).set({ collection: 'gadgets', field: 'internal', id, value: 'x', ...O })
		const rest = (await (await t.api('GET', `/gadgets/${id}`, { as: 'admin' })).json()) as Record<
			string,
			unknown
		>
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
		expect((await t.api('GET', `/gadgets/${open}/kv/note`, { as: 'alice' })).status).toBe(200)
		expect((await t.api('GET', `/gadgets/${closed}/kv/note`, { as: 'alice' })).status).toBe(403)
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
		).rejects.toThrow()
	})

	test('maintenance endpoints: a session cookie works on POST only', async () => {
		expect((await t.api('GET', '/_kv/prune', { as: 'admin' })).status).toBe(401)
		expect((await t.api('POST', '/_kv/prune', { as: 'admin' })).status).toBe(200)
	})
})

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
		).rejects.toThrow(/integers/)
		await getKV(t.payload).set({ collection: 'gadgets', field: 'ratio', id, value: 2.5, ...O })
	})
})

describe('KV collections under concurrent writes', () => {
	// KV-collection writes need no database transaction (and SQLite can't run concurrent ones)
	const W = { ...O, disableTransaction: true } as const
	const reserve = async (code: string, data: Record<string, unknown> = {}) =>
		(
			await t.payload.create({
				collection: 'reservations',
				data: { code, status: 'held', ...data } as never,
				...W,
			})
		).id

	test('concurrent updates leave every index consistent with the stored document', async () => {
		for (let round = 0; round < 5; round++) {
			const id = await reserve(`RACE-${round}`)
			await Promise.all(
				(['confirmed', 'cancelled', 'held'] as const).map(async (status) =>
					t.payload.update({ collection: 'reservations', data: { status }, id, ...W }),
				),
			)
			const stored = (await t.payload.findByID({
				collection: 'reservations',
				id,
				...O,
			})) as unknown as { status: string }
			let matches = 0
			for (const status of ['held', 'confirmed', 'cancelled']) {
				const found = await t.payload.find({
					collection: 'reservations',
					depth: 0,
					where: { and: [{ code: { equals: `RACE-${round}` } }, { status: { equals: status } }] },
					...O,
				})
				for (const doc of found.docs as unknown as { status: string }[]) {
					expect(doc.status).toBe(status)
				}
				matches += found.totalDocs
				const count = await t.payload.count({
					collection: 'reservations',
					where: { status: { equals: status } },
					...O,
				})
				const listed = await t.payload.find({
					collection: 'reservations',
					depth: 0,
					limit: 0,
					pagination: false,
					where: { status: { equals: status } },
					...O,
				})
				expect(count.totalDocs).toBe(
					listed.docs.filter((d) => (d as unknown as { status: string }).status === status).length,
				)
			}
			expect(matches).toBe(1)
			expect(['held', 'confirmed', 'cancelled']).toContain(stored.status)
		}
	})

	test('concurrent creates cannot both claim a unique value or an id', async () => {
		const sameCode = await Promise.allSettled([reserve('UNIQ-RACE'), reserve('UNIQ-RACE')])
		expect(sameCode.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
		const sameID = await Promise.allSettled([
			reserve('ID-RACE-1', { id: 'race-id' }),
			reserve('ID-RACE-2', { id: 'race-id' }),
		])
		expect(sameID.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
		// The failure is a validation error on the right field, like a database unique constraint
		const failed = sameCode.find((r) => r.status === 'rejected') as PromiseRejectedResult
		expect(JSON.stringify((failed.reason as { data?: unknown }).data)).toContain('code')
	})

	test('a delete racing an update removes every index entry', async () => {
		const id = await reserve('DEL-RACE')
		await Promise.allSettled([
			t.payload.update({ collection: 'reservations', data: { status: 'confirmed' }, id, ...W }),
			t.payload.delete({ collection: 'reservations', id, ...W }),
		])
		for (const status of ['held', 'confirmed']) {
			const found = await t.payload.find({
				collection: 'reservations',
				where: { and: [{ code: { equals: 'DEL-RACE' } }, { status: { equals: status } }] },
				...O,
			})
			expect(found.totalDocs).toBe(0)
		}
	})

	test('prune works in bounded chunks and removes index entries with grouped commands', async () => {
		const codes = Array.from({ length: 620 }, (_, i) => `PRUNE-${i}`)
		vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
		try {
			for (const code of codes) {
				await reserve(code)
			}
			vi.setSystemTime(Date.now() + 901_000)
			t.resetStats()
			const { removed } = await getKV(t.payload).prune()
			expect(removed).toBeGreaterThanOrEqual(codes.length)
			// Shared index keys get one variadic removal per chunk of 500, not one command per document
			for (const key of [
				'c:reservations:all',
				'c:reservations:exp',
				'c:reservations:e:status:held',
			]) {
				const hits = t.stats.commands.filter(
					(c) => (c[0] === 'srem' || c[0] === 'zrem') && String(c[1]).endsWith(key),
				)
				expect(hits.length).toBeLessThanOrEqual(2)
			}
			const left = await t.payload.count({
				collection: 'reservations',
				where: { code: { like: 'PRUNE-' } },
				...O,
			})
			expect(left.totalDocs).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})
})
