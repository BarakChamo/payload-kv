import type { CollectionConfig } from 'payload'
import { beforeAll, expect, test } from 'vitest'

import { getKV, kvCounter, kvValue } from '../../src/index.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const
const seen: unknown[] = []

// Payload field options on KV fields: hooks see the KV value; required/validate guard document writes.
const Notes: CollectionConfig = {
	slug: 'notes',
	access: { create: () => true, read: () => true, update: () => true },
	fields: [
		{ name: 'title', type: 'text' },
		kvCounter({
			name: 'views',
			hooks: {
				afterRead: [
					({ value }: { value?: unknown }) => {
						seen.push(value)
						return value
					},
				],
			},
		}),
		kvValue({ name: 'status', type: 'text', required: true, ttl: '1h' }),
		// Like any Payload field, a custom `validate` replaces the built-in one (including `required`)
		kvValue({
			name: 'mood',
			type: 'text',
			validate: (value: unknown) => (value === 'banned' ? 'This mood is not allowed.' : true),
		}),
		kvValue({ name: 'tags', type: 'select', hasMany: true, options: ['a', 'b', 'c'] }),
		kvValue({ name: 'rank', type: 'number', defaultValue: 5, index: true }),
		kvValue({ name: 'due', type: 'date', defaultValue: '2030-01-01T00:00:00.000Z', index: true }),
		// A display hook: the document shows the transformed value, and saving it back is not a change
		kvValue({
			name: 'code',
			type: 'text',
			ttl: '1h',
			hooks: {
				afterRead: [({ value }) => (typeof value === 'string' ? value.toUpperCase() : 'NONE')],
			},
		}),
	],
}

beforeAll(async () => {
	t = await setupTestPayload({ collections: (collections) => [...collections, Notes] })
	// Torn down only when setup succeeded
	return async () => t.cleanup()
})

// @lat: [[tests#Integration tests#Field options]]
test("a KV field's own afterRead hooks receive the KV value", async () => {
	const note = (await t.payload.create({
		collection: 'notes' as never,
		data: { status: 'draft', title: 'n' } as never,
		...O,
	})) as { id: number }
	await getKV(t.payload).incr({ collection: 'notes', field: 'views', id: note.id, by: 3, ...O })
	seen.length = 0
	const found = (await t.payload.findByID({
		collection: 'notes' as never,
		id: note.id,
		...O,
	})) as Record<string, unknown>
	expect(found.views).toBe(3)
	expect(seen).toStrictEqual([3])
})

test('required and validate apply to KV values written through documents', async () => {
	await expect(
		t.payload.create({ collection: 'notes' as never, data: { title: 'no status' } as never, ...O }),
	).rejects.toThrow(/status/iu)
	await expect(
		t.payload.create({
			collection: 'notes' as never,
			data: { mood: 'banned', status: 'x', title: 'x' } as never,
			...O,
		}),
	).rejects.toThrow(/mood/iu)
	const ok = (await t.payload.create({
		collection: 'notes' as never,
		data: { status: 'live', title: 'y' } as never,
		...O,
	})) as Record<string, unknown>
	expect(ok.status).toBe('live')
	// Duration strings resolve to seconds on the stored key
	const ttl = await getKV(t.payload).ttl({
		collection: 'notes',
		field: 'status',
		id: ok.id as string,
		...O,
	})
	expect(ttl).toBeGreaterThan(3500)
	expect(ttl).toBeLessThanOrEqual(3600)
})

test('hasMany select values round-trip', async () => {
	const note = (await t.payload.create({
		collection: 'notes' as never,
		data: { status: 's', tags: ['a', 'c'], title: 't' } as never,
		...O,
	})) as Record<string, unknown>
	expect(note.tags).toStrictEqual(['a', 'c'])
	const found = (await t.payload.findByID({
		collection: 'notes' as never,
		id: note.id as string,
		...O,
	})) as Record<string, unknown>
	expect(found.tags).toStrictEqual(['a', 'c'])
})

test('REST: validation errors come back as 400 with the field path', async () => {
	const res = await t.api('POST', '/notes', {
		as: 'admin',
		body: { mood: 'banned', status: 'ok', title: 'rest' },
	})
	expect(res.status).toBe(400)
	expect(JSON.stringify(await res.json())).toContain('mood')
})

test("values shown through the field's own afterRead hooks are not written back by unrelated saves", async () => {
	const note = (await t.payload.create({
		collection: 'notes' as never,
		data: { code: 'abc', status: 's', title: 'h' } as never,
		...O,
	})) as Record<string, unknown>
	expect(note.code).toBe('ABC')
	t.resetStats()
	await t.payload.update({
		collection: 'notes' as never,
		data: { title: 'renamed' } as never,
		id: note.id as string,
		...O,
	})
	expect(t.stats.commands.filter((c) => ['del', 'set'].includes(c[0]))).toStrictEqual([])
	// REST, submitting the whole document as the admin form does
	const current = await t.api('GET', `/notes/${String(note.id)}`, { as: 'admin' })
	const doc = (await current.json()) as Record<string, unknown>
	t.resetStats()
	const patched = await t.api('PATCH', `/notes/${String(note.id)}`, {
		as: 'admin',
		body: { ...doc, title: 'form' },
	})
	expect(patched.status).toBe(200)
	expect(t.stats.commands.filter((c) => ['del', 'set'].includes(c[0]))).toStrictEqual([])
})

const makeNote = async (data: Record<string, unknown>) =>
	(await t.payload.create({
		collection: 'notes' as never,
		data: { status: 's', title: 'd', ...data } as never,
		...O,
	})) as { id: number | string }

test('an indexed value without a stored value queries and sorts as its defaultValue', async () => {
	const low = await makeNote({ due: '2020-01-01T00:00:00.000Z', rank: 1 })
	const unset = await makeNote({})
	for (const field of ['rank', 'due']) {
		await getKV(t.payload).clear({ collection: 'notes', field, id: unset.id, ...O })
	}
	const find = async (where: Record<string, unknown>, sort = 'createdAt') => {
		const { docs } = await t.payload.find({
			collection: 'notes' as never,
			sort,
			where: { and: [{ id: { in: [low.id, unset.id] } }, where] } as never,
			...O,
		})
		return docs.map((d) => (d as { id: unknown }).id)
	}
	await expect(find({ rank: { equals: 5 } })).resolves.toStrictEqual([unset.id])
	await expect(find({ rank: { greater_than: 3 } })).resolves.toStrictEqual([unset.id])
	await expect(find({ due: { greater_than: '2025-01-01' } })).resolves.toStrictEqual([unset.id])
	await expect(find({}, '-rank')).resolves.toStrictEqual([unset.id, low.id])
	await expect(find({}, '-due')).resolves.toStrictEqual([unset.id, low.id])
})
