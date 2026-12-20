import type { FlattenedField } from 'payload'
import { describe, expect, test } from 'vitest'

import { paginate } from '../../src/collections/store.js'
import { matchesWhere, parseSort, resolveFieldInfo, sortDocs } from '../../src/collections/where.js'
import { createKeys } from '../../src/keys.js'

const fields = [
	{ name: 'title', type: 'text' },
	{ name: 'seats', type: 'number' },
	{ name: 'ok', type: 'checkbox' },
	{ name: 'at', type: 'date' },
	{ name: 'tags', type: 'text', hasMany: true },
	{ name: 'post', type: 'relationship', relationTo: 'posts' },
	{ name: 'poly', type: 'relationship', relationTo: ['a', 'b'] },
	{ name: 'meta', type: 'group', flattenedFields: [{ name: 'src', type: 'text' }] },
	{ name: 'rows', type: 'array', flattenedFields: [{ name: 'n', type: 'number' }] },
] as unknown as FlattenedField[]

const doc = {
	at: '2030-01-01T00:00:00.000Z',
	id: '1',
	meta: { src: 'web' },
	ok: true,
	poly: { relationTo: 'a', value: 7 },
	post: 5,
	rows: [{ n: 1 }, { n: 9 }],
	seats: 3,
	tags: ['vip', 'early'],
	title: 'Hello World',
}

const m = (where: Record<string, unknown>, d: Record<string, unknown> = doc) =>
	matchesWhere(d, where as never, fields)

// @lat: [[tests#Unit tests#Where evaluator]]
describe('where evaluator', () => {
	test('scalar operators with coercion of REST strings', () => {
		expect(m({ seats: { equals: '3' } })).toBe(true)
		expect(m({ seats: { greater_than: 2, less_than_equal: '3' } })).toBe(true)
		expect(m({ seats: { not_equals: 3 } })).toBe(false)
		expect(m({ seats: { in: '1,3' } })).toBe(true)
		expect(m({ seats: { not_in: [3] } })).toBe(false)
		expect(m({ ok: { equals: 'true' } })).toBe(true)
		expect(m({ ok: { equals: false } })).toBe(false)
		expect(m({ at: { greater_than: '2029-12-31' } })).toBe(true)
		expect(m({ at: { less_than: '2029-12-31' } })).toBe(false)
		expect(m({ title: { like: 'world hello' } })).toBe(true)
		expect(m({ title: { contains: 'LO WO' } })).toBe(true)
		expect(m({ title: { not_like: 'hello' } })).toBe(false)
	})

	test('exists and null equality', () => {
		expect(m({ seats: { exists: true } })).toBe(true)
		expect(m({ seats: { exists: 'false' } })).toBe(false)
		expect(m({ seats: { exists: false } }, { ...doc, seats: null })).toBe(true)
		expect(m({ seats: { equals: null } }, { ...doc, seats: undefined })).toBe(true)
		expect(m({ seats: { not_equals: null } })).toBe(true)
	})

	test('hasMany, arrays, groups and relationships', () => {
		expect(m({ tags: { contains: 'vip' } })).toBe(true)
		expect(m({ tags: { contains: 'vi' } })).toBe(false)
		expect(m({ tags: { in: ['early', 'x'] } })).toBe(true)
		expect(m({ tags: { all: ['vip', 'early'] } })).toBe(true)
		expect(m({ tags: { all: ['vip', 'late'] } })).toBe(false)
		expect(m({ 'rows.n': { greater_than: 5 } })).toBe(true)
		expect(m({ 'meta.src': { equals: 'web' } })).toBe(true)
		expect(m({ post: { equals: '5' } })).toBe(true)
		expect(m({ post: { equals: { id: 5 } } })).toBe(true)
		expect(m({ 'poly.value': { equals: 7 } })).toBe(true)
		expect(m({ 'poly.relationTo': { equals: 'a' } })).toBe(true)
		expect(m({ poly: { equals: { relationTo: 'a', value: 7 } } })).toBe(true)
	})

	test('and / or nesting', () => {
		expect(m({ or: [{ seats: { equals: 1 } }, { title: { equals: 'Hello World' } }] })).toBe(true)
		expect(
			m({
				and: [
					{ seats: { equals: 3 } },
					{ or: [{ ok: { equals: false } }, { 'meta.src': { equals: 'app' } }] },
				],
			}),
		).toBe(false)
		expect(m({})).toBe(true)
		expect(matchesWhere(doc, undefined, fields)).toBe(true)
	})

	test('unknown paths, relationship traversal and unsupported operators are refused', () => {
		expect(() => m({ nope: { equals: 1 } })).toThrow(/unknown field/u)
		expect(() => m({ 'post.title': { equals: 'x' } })).toThrow(/through relationship/u)
		expect(() => m({ seats: { near: '1,2' } })).toThrow(/not supported/u)
		expect(resolveFieldInfo(fields, 'createdAt')).toStrictEqual({ hasMany: false, type: 'date' })
	})
})

// @lat: [[tests#Unit tests#In-memory sort and pagination]]
describe('sorting and pagination', () => {
	const docs = [
		{ createdAt: '2026-01-02', id: 'a', seats: 2, title: 'b' },
		{ createdAt: '2026-01-03', id: 'b', seats: null, title: 'a' },
		{ createdAt: '2026-01-01', id: 'c', seats: 2, title: 'c' },
	]
	const ids = (s: unknown) => sortDocs(docs, s, fields).map((d) => d.id)

	test('parseSort', () => {
		expect(parseSort('-a,b')).toStrictEqual([
			{ desc: true, path: 'a' },
			{ desc: false, path: 'b' },
		])
		expect(parseSort(['x'])).toStrictEqual([{ desc: false, path: 'x' }])
		expect(parseSort(undefined)).toStrictEqual([])
	})

	test('multi-key sort with nulls last and createdAt desc default', () => {
		expect(ids(['seats', '-title'])).toStrictEqual(['c', 'a', 'b'])
		expect(ids('-seats')).toStrictEqual(['c', 'a', 'b'])
		expect(ids(undefined)).toStrictEqual(['b', 'a', 'c'])
	})

	test('paginate', () => {
		const all = [1, 2, 3, 4, 5]
		expect(paginate(all, 5, 2, 2, true)).toMatchObject({
			docs: [3, 4],
			hasNextPage: true,
			nextPage: 3,
			page: 2,
			pagingCounter: 3,
			totalPages: 3,
		})
		expect(paginate(all, 5, 0, 1, true)).toMatchObject({ docs: all, totalPages: 1 })
		// As Payload: unpaginated, a limit still caps the result and totalDocs counts what is returned
		expect(paginate(all, 5, 2, 1, false)).toMatchObject({
			docs: [1, 2],
			hasNextPage: false,
			totalDocs: 2,
		})
		expect(paginate(all, 5, undefined, 1, false)).toMatchObject({ docs: all, totalDocs: 5 })
		expect(paginate([], 0, 10, 1, true)).toMatchObject({ docs: [], totalDocs: 0, totalPages: 1 })
	})
})

// @lat: [[tests#Unit tests#Key schema]]
describe('key schema', () => {
	test('is namespaced and versioned', () => {
		const k = createKeys('app')
		expect(k.field('posts', 1, 'views')).toBe('app:v1:f:posts:1:views')
		expect(k.fieldIndex('posts', 'views')).toBe('app:v1:i:posts:views')
		// Its own namespace, so no field name can collide with it
		expect(k.setBase('posts', 1, 'likes')).toBe('app:v1:b:posts:1:likes')
		expect(k.doc('res', 'x')).toBe('app:v1:c:res:d:x')
		expect(k.eq('res', 'post', { relationTo: 'posts', value: 1 })).toBe(
			'app:v1:c:res:e:post:posts|1',
		)
		expect(k.eq('res', 'post', null)).toBe('app:v1:c:res:e:post:!null')
		// Values can't collide with the null marker, and long values are hashed (Cloudflare 512-byte keys)
		expect(k.eq('res', 'code', '!null')).toBe('app:v1:c:res:e:code:!!null')
		const long = k.eq('res', 'code', 'x'.repeat(5000))
		expect(long).toMatch(/:e:code:!h:[0-9a-f]{16}$/u)
		expect(k.eq('res', 'code', 'x'.repeat(5000))).toBe(long)
		expect(k.eq('res', 'code', 'y'.repeat(5000))).not.toBe(long)
		// No control characters (C0, DEL or C1) anywhere in the key
		expect(long).not.toMatch(/\p{Cc}/u)
		expect(k.builtin('a')).toBe('app:v1:kv:a')
	})

	test('values over 200 UTF-8 bytes are hashed, however few characters they have', () => {
		const k = createKeys('app')
		expect(k.eq('res', 'code', 'x'.repeat(200))).toBe(`app:v1:c:res:e:code:${'x'.repeat(200)}`)
		expect(k.eq('res', 'code', 'x'.repeat(201))).toMatch(/:e:code:!h:[0-9a-f]{16}$/u)
		// 66 characters, 198 bytes: kept; 67 characters, 201 bytes: hashed
		expect(k.eq('res', 'code', '中'.repeat(66))).toBe(`app:v1:c:res:e:code:${'中'.repeat(66)}`)
		expect(k.eq('res', 'code', '中'.repeat(67))).toMatch(/:e:code:!h:[0-9a-f]{16}$/u)
		expect(k.eq('res', 'code', '中'.repeat(200))).toMatch(/:e:code:!h:[0-9a-f]{16}$/u)
	})
})
