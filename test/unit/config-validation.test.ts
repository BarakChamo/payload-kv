import type { CollectionConfig, Config } from 'payload'
import { describe, expect, test } from 'vitest'

import { cloudflareKVDriver } from '../../src/drivers/cloudflare.js'
import { memoryDriver } from '../../src/drivers/memory.js'
import { kvCounter, kvJoin, kvPlugin, kvRef, kvSet, kvSetHas, kvValue } from '../../src/index.js'
import { apply, collectionOf, db, fieldNames, Res } from './config-fakes.js'

const taskSlugs = (config: Config): string[] | undefined =>
	config.jobs?.tasks?.map((task) => String(task.slug))

// @lat: [[tests#Unit tests#Config validation]]
describe('plugin configuration', () => {
	test('KV collections: hidden from the db schema concerns, id/expiresAt added, versions off', () => {
		const config = apply([
			{ slug: 'posts', fields: [kvRef({ name: 'r', relationTo: 'res' })] },
			{ ...Res, custom: { kv: { ttl: 60 } } },
		])
		const res = collectionOf(config, 'res')
		expect(res).toMatchObject({ lockDocuments: false, versions: false })
		expect(fieldNames(res)).toStrictEqual(['id', 'post', 'expiresAt'])
		expect(fieldNames(collectionOf(config, 'posts'))).toContain('rKvRef')
	})

	test('job tasks: registered for TTLs and synced fields; `jobs: false` registers none', () => {
		const ttl = { ...Res, custom: { kv: { ttl: 60 } } }
		const synced = { slug: 'posts', fields: [kvCounter({ name: 'views', sync: true })] }
		expect(taskSlugs(apply([ttl, synced]))).toStrictEqual(['payload-kv-sync', 'payload-kv-prune'])
		expect(apply([ttl, synced], { jobs: false }).jobs).toBeUndefined()
		expect(() => apply([synced], { jobs: false, sync: { schedule: '* * * * *' } })).toThrow(
			/sync.schedule/u,
		)
	})

	test('rejects unsupported KV collection features', () => {
		expect(() => apply([{ ...Res, versions: { drafts: true } }])).toThrow(/versions/u)
		expect(() => apply([{ ...Res, auth: true }])).toThrow(/auth/u)
		expect(() =>
			apply([{ ...Res, fields: [{ name: 't', type: 'text', localized: true }] }]),
		).toThrow(/localized/u)
		expect(() => apply([{ ...Res, fields: [kvCounter({ name: 'c' })] }])).toThrow(/kv\* fields/u)
		expect(() => apply([{ ...Res, custom: { kv: { ttl: { field: 'nope' } } } }])).toThrow(
			/ttl.field/u,
		)
		// `unique` is only enforced on top-level single-value fields: anything else is rejected
		const unique = { name: 'u', type: 'text', unique: true } as const
		expect(() =>
			apply([{ ...Res, fields: [{ name: 'g', type: 'group', fields: [unique] }] }]),
		).toThrow(/unique field "g.u"/u)
		expect(() =>
			apply([{ ...Res, fields: [{ type: 'tabs', tabs: [{ name: 't', fields: [unique] }] }] }]),
		).toThrow(/unique field "t.u"/u)
		expect(() => apply([{ ...Res, fields: [{ ...unique, hasMany: true }] }])).toThrow(
			/unique field "u"/u,
		)
		expect(() =>
			apply([
				{
					...Res,
					fields: [
						{ type: 'row', fields: [unique] },
						{ ...unique, name: 'v' },
					],
				},
			]),
		).not.toThrow()
		expect(() =>
			kvPlugin({ collections: { missing: true }, driver: memoryDriver() })({
				collections: [],
				db,
			} as never),
		).toThrow(/not in config/u)
	})

	test('rejects database relationships into KV collections', () => {
		expect(() =>
			apply([
				{
					slug: 'posts',
					fields: [{ name: 'r', type: 'relationship', relationTo: 'res' as never }],
				},
				Res,
			]),
		).toThrow(/kvRef/u)
	})

	test('validates KV field usage', () => {
		expect(() =>
			apply([{ slug: 'p', fields: [kvValue({ name: 'v', type: 'text', index: true })] }]),
		).toThrow(/indexed/u)
		expect(() =>
			apply([{ slug: 'p', fields: [kvValue({ name: 'v', type: 'number', index: true, ttl: 5 })] }]),
		).toThrow(/ttl/u)
		expect(() =>
			apply([
				{ slug: 'p', fields: [{ name: 'g', type: 'group', fields: [kvCounter({ name: 'c' })] }] },
			]),
		).toThrow(/top-level/u)
		expect(() => apply([{ slug: 'p', fields: [kvRef({ name: 'r', relationTo: 'p' })] }])).toThrow(
			/KV collection/u,
		)
		expect(() => apply([{ slug: 'p', fields: [kvSetHas({ name: 'h', set: 'nope' })] }])).toThrow(
			/kvSet/u,
		)
		expect(() =>
			apply([
				{
					slug: 'p',
					fields: [kvJoin({ name: 'j', collection: 'res', on: 'post', sort: '-post' })],
				},
				Res,
			]),
		).toThrow(/range-indexed/u)
		// Allowed inside rows / collapsibles / unnamed tabs
		expect(() =>
			apply([
				{
					slug: 'p',
					fields: [
						{ type: 'row', fields: [kvCounter({ name: 'a' })] },
						{ type: 'tabs', tabs: [{ label: 'T', fields: [kvCounter({ name: 'b' })] }] },
					],
				},
			]),
		).not.toThrow()
	})

	test("sync mode: 'count' only on a kvSet exposing its count, with a number snapshot column", () => {
		const count = { mode: 'count' } as const
		expect(() => apply([{ slug: 'p', fields: [kvCounter({ name: 'c', sync: count })] }])).toThrow(
			/sync.mode .* kvSet/u,
		)
		expect(() =>
			apply([{ slug: 'p', fields: [kvSet({ name: 's', sync: { mode: 'all' as never } })] }]),
		).toThrow(/sync.mode/u)
		expect(() =>
			apply([{ slug: 'p', fields: [kvSet({ name: 's', expose: 'members', sync: count })] }]),
		).toThrow(/expose: 'count'/u)
		const config = apply([
			{
				slug: 'p',
				fields: [kvSet({ name: 'a', sync: count }), kvSet({ name: 'b', sync: true })],
			},
		])
		const columns = collectionOf(config, 'p').fields as { name?: string; type: string }[]
		expect(columns.find((f) => f.name === 'aSnapshot')?.type).toBe('number')
		expect(columns.find((f) => f.name === 'bSnapshot')?.type).toBe('json')
	})

	test('non-atomic drivers need allowNonAtomic for counters, lists, sets and indexes', () => {
		const binding = {
			delete: async () => {},
			get: async () => null,
			list: async () => ({ keys: [], list_complete: true }),
			put: async () => {},
		}
		const driver = cloudflareKVDriver({ binding })
		const posts: CollectionConfig = { slug: 'p', fields: [kvCounter({ name: 'c' })] }
		expect(() => kvPlugin({ driver })({ collections: [posts], db } as Config)).toThrow(
			/allowNonAtomic/u,
		)
		expect(() =>
			kvPlugin({ allowNonAtomic: true, driver })({ collections: [posts], db } as Config),
		).not.toThrow()
		expect(() =>
			kvPlugin({ driver })({
				collections: [{ slug: 'p', fields: [kvValue({ name: 'v', type: 'text', ttl: 60 })] }],
				db,
			} as Config),
		).not.toThrow()
	})

	test('disabled keeps the schema but adds no adapter wrapping or endpoints', () => {
		const config = kvPlugin({ disabled: true, driver: memoryDriver() })({
			collections: [{ slug: 'p', fields: [kvCounter({ name: 'c', sync: true })] }],
			db,
		} as Config)
		expect(config.db).toBe(db)
		expect(fieldNames(collectionOf(config, 'p'))).toStrictEqual(['c', 'cSnapshot'])
		expect(config.endpoints).toBeOneOf([undefined, []])
	})
})
