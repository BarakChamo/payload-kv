import type { CollectionConfig, Config } from 'payload'
import { describe, expect, test } from 'vitest'

import { cloudflareKVDriver } from '../../src/drivers/cloudflare.js'
import { memoryDriver } from '../../src/drivers/memory.js'
import {
	kvCounter,
	kvJoin,
	kvList,
	kvPlugin,
	kvRef,
	kvSet,
	kvSetHas,
	kvValue,
} from '../../src/index.js'

const db = {
	defaultIDType: 'number',
	init: () => ({}) as never,
	name: 'fake',
} as unknown as Config['db']
const apply = (
	collections: CollectionConfig[],
	options: Partial<Parameters<typeof kvPlugin>[0]> = {},
) => kvPlugin({ driver: memoryDriver(), ...options })({ collections, db, secret: 'x' } as Config)

const Res: CollectionConfig = {
	slug: 'res',
	custom: { kv: true },
	fields: [{ name: 'post', type: 'relationship', relationTo: 'posts' }],
}

describe('plugin configuration', () => {
	describe('driver defaults', () => {
		const ENV = [
			'UPSTASH_REDIS_REST_URL',
			'UPSTASH_REDIS_REST_TOKEN',
			'KV_REST_API_URL',
			'KV_REST_API_TOKEN',
			'NODE_ENV',
		] as const
		const withEnv = (vars: Partial<Record<(typeof ENV)[number], string>>, fn: () => void) => {
			const env = process.env as Record<string, string | undefined>
			const saved = Object.fromEntries(ENV.map((k) => [k, env[k]]))
			for (const k of ENV) {
				delete env[k]
			}
			Object.assign(env, vars)
			try {
				fn()
			} finally {
				for (const k of ENV) {
					if (saved[k] === undefined) {
						delete env[k]
					} else {
						env[k] = saved[k]
					}
				}
			}
		}
		const driverOf = (config: Config) =>
			(config.custom!['payload-kv'] as { driver: { name: string } }).driver

		test('uses Upstash when its REST credentials are set', () => {
			withEnv(
				{
					NODE_ENV: 'production',
					UPSTASH_REDIS_REST_TOKEN: 't',
					UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
				},
				() => {
					expect(driverOf(kvPlugin()({ collections: [], db, secret: 'x' } as Config)).name).toBe(
						'upstash',
					)
				},
			)
		})

		test("uses Vercel's KV_REST_API_* variables", () => {
			withEnv(
				{
					KV_REST_API_TOKEN: 't',
					KV_REST_API_URL: 'https://example.upstash.io',
					NODE_ENV: 'production',
				},
				() => {
					expect(driverOf(kvPlugin()({ collections: [], db, secret: 'x' } as Config)).name).toBe(
						'upstash',
					)
				},
			)
		})

		test('a complete pair wins over a partial one', () => {
			withEnv(
				{
					KV_REST_API_TOKEN: 't',
					KV_REST_API_URL: 'https://example.upstash.io',
					UPSTASH_REDIS_REST_URL: 'https://other.upstash.io',
				},
				() => {
					expect(driverOf(kvPlugin()({ collections: [], db, secret: 'x' } as Config)).name).toBe(
						'upstash',
					)
				},
			)
		})

		test('memory in development and tests; elsewhere config loads but every KV operation fails', async () => {
			for (const NODE_ENV of ['development', 'test']) {
				withEnv({ NODE_ENV }, () => {
					expect(driverOf(kvPlugin()({ collections: [], db, secret: 'x' } as Config)).name).toBe(
						'memory',
					)
				})
			}
			for (const NODE_ENV of ['production', undefined]) {
				let config!: Config
				withEnv(NODE_ENV ? { NODE_ENV } : {}, () => {
					config = kvPlugin()({ collections: [], db, secret: 'x' } as Config)
				})
				const driver = driverOf(config) as unknown as {
					exec: (c: unknown[]) => Promise<unknown>
					name: string
				}
				expect(driver.name).toBe('unconfigured')
				await expect(driver.exec([['get', 'k']])).rejects.toThrow(
					/No KV driver.*UPSTASH_REDIS_REST_URL/,
				)
				expect(config.onInit).toBeTypeOf('function')
			}
		})
	})

	test('durations: numbers of seconds or strings with a unit', () => {
		const def = (field: unknown) =>
			(field as { custom: { payloadKV: Record<string, unknown> } }).custom.payloadKV
		expect(def(kvValue({ name: 'v', type: 'text', ttl: '15m' }))).toMatchObject({ ttl: 900 })
		expect(def(kvValue({ name: 'v', type: 'text', ttl: 30 }))).toMatchObject({ ttl: 30 })
		expect(def(kvCounter({ name: 'c', cacheTTL: '2s' }))).toMatchObject({ cacheTTL: 2 })
		expect(() => kvValue({ name: 'v', type: 'text', ttl: '15 minutes' as never })).toThrow(
			/"v".ttl must be/,
		)

		const config = apply([{ ...Res, custom: { kv: { ttl: '1h' } } }])
		const service = config.custom!['payload-kv'] as { collections: Map<string, { ttl?: unknown }> }
		expect(service.collections.get('res')!.ttl).toEqual({ field: 'expiresAt', seconds: 3600 })
		expect(() => apply([{ ...Res, custom: { kv: { ttl: '1y' as never } } }])).toThrow(/ttl must be/)
		expect(() => apply([], { verifyDocuments: { cacheTTL: 'soon' as never } })).toThrow(
			/verifyDocuments.cacheTTL/,
		)
	})

	test('KV fields take Payload field options (hooks, hidden, custom, required, validate)', () => {
		const hook = () => undefined
		const validate = () => true as const
		const field = kvValue({
			name: 'v',
			type: 'text',
			custom: { mine: 1 },
			hidden: true,
			hooks: { afterRead: [hook] },
			required: true,
			validate,
		})
		expect(field).toMatchObject({
			custom: { mine: 1 },
			hidden: true,
			hooks: { afterRead: [hook] },
			required: true,
			validate,
		})
		expect((field as { custom: Record<string, unknown> }).custom.payloadKV).not.toHaveProperty(
			'hooks',
		)
		expect(
			kvValue({ name: 's', type: 'select', hasMany: true, options: ['a', 'b'] }),
		).toMatchObject({ hasMany: true })
	})

	test('KV fields are virtual and keep their Payload type', () => {
		expect(kvCounter({ name: 'n' })).toMatchObject({
			type: 'number',
			virtual: true,
			admin: { readOnly: true },
		})
		expect(kvValue({ name: 'v', type: 'select', options: ['a'] })).toMatchObject({
			type: 'select',
			options: ['a'],
			admin: { readOnly: false },
		})
		expect(kvList({ name: 'l', fields: [{ name: 'body', type: 'text' }] })).toMatchObject({
			type: 'array',
		})
		expect(
			(kvList({ name: 'l', fields: [] }) as { fields: { name: string }[] }).fields.map(
				(f) => f.name,
			),
		).toEqual(['createdAt'])
		expect(kvSet({ name: 's' })).toMatchObject({ type: 'number' })
		expect(kvSet({ name: 's', expose: 'members' })).toMatchObject({ type: 'text', hasMany: true })
		expect(kvSetHas({ name: 'h', set: 's' })).toMatchObject({ type: 'checkbox' })
		expect(kvRef({ name: 'r', relationTo: 'res' })).toMatchObject({
			type: 'relationship',
			relationTo: 'res',
			hasMany: false,
		})
	})

	test('KV collections: hidden from the db schema concerns, id/expiresAt added, versions off', () => {
		const config = apply([
			{ slug: 'posts', fields: [kvRef({ name: 'r', relationTo: 'res' })] },
			{ ...Res, custom: { kv: { ttl: 60 } } },
		])
		const res = config.collections!.find((c) => c.slug === 'res')!
		expect(res).toMatchObject({ lockDocuments: false, versions: false })
		expect(res.fields.map((f) => (f as { name?: string }).name)).toEqual([
			'id',
			'post',
			'expiresAt',
		])
		const posts = config.collections!.find((c) => c.slug === 'posts')!
		expect(posts.fields.map((f) => (f as { name?: string }).name)).toContain('rKvRef')
	})

	test('rejects unsupported KV collection features', () => {
		expect(() => apply([{ ...Res, versions: { drafts: true } }])).toThrow(/versions/)
		expect(() => apply([{ ...Res, auth: true }])).toThrow(/auth/)
		expect(() =>
			apply([{ ...Res, fields: [{ name: 't', type: 'text', localized: true }] }]),
		).toThrow(/localized/)
		expect(() => apply([{ ...Res, fields: [kvCounter({ name: 'c' })] }])).toThrow(/kv\* fields/)
		expect(() => apply([{ ...Res, custom: { kv: { ttl: { field: 'nope' } } } }])).toThrow(
			/ttl.field/,
		)
		expect(() =>
			kvPlugin({ collections: { missing: true }, driver: memoryDriver() })({
				collections: [],
				db,
			} as never),
		).toThrow(/not in config/)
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
		).toThrow(/kvRef/)
	})

	test('validates KV field usage', () => {
		expect(() =>
			apply([{ slug: 'p', fields: [kvValue({ name: 'v', type: 'text', index: true })] }]),
		).toThrow(/indexed/)
		expect(() =>
			apply([{ slug: 'p', fields: [kvValue({ name: 'v', type: 'number', index: true, ttl: 5 })] }]),
		).toThrow(/ttl/)
		expect(() =>
			apply([
				{ slug: 'p', fields: [{ name: 'g', type: 'group', fields: [kvCounter({ name: 'c' })] }] },
			]),
		).toThrow(/top-level/)
		expect(() => apply([{ slug: 'p', fields: [kvRef({ name: 'r', relationTo: 'p' })] }])).toThrow(
			/KV collection/,
		)
		expect(() => apply([{ slug: 'p', fields: [kvSetHas({ name: 'h', set: 'nope' })] }])).toThrow(
			/kvSet/,
		)
		expect(() =>
			apply([
				{
					slug: 'p',
					fields: [kvJoin({ name: 'j', collection: 'res', on: 'post', sort: '-post' })],
				},
				Res,
			]),
		).toThrow(/range-indexed/)
		// allowed inside rows / collapsibles / unnamed tabs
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
			/allowNonAtomic/,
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
		expect(config.collections![0]!.fields.map((f) => (f as { name?: string }).name)).toEqual([
			'c',
			'cSnapshot',
		])
		expect(config.endpoints ?? []).toEqual([])
	})
})
