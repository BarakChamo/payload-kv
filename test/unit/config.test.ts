import { afterEach, describe, expect, test, vi } from 'vitest'

import { kvCounter, kvList, kvPlugin, kvRef, kvSet, kvSetHas, kvValue } from '../../src/index.js'
import { defined } from '../../src/utils/invariant.js'
import { apply, db, kvDefinition, Res, serviceOf } from './config-fakes.js'

const ENV = [
	'UPSTASH_REDIS_REST_URL',
	'UPSTASH_REDIS_REST_TOKEN',
	'KV_REST_API_URL',
	'KV_REST_API_TOKEN',
	'NODE_ENV',
] as const

/** @description Sets exactly these driver variables; every other one in `ENV` is unset. */
const setEnv = (vars: Partial<Record<(typeof ENV)[number], string | undefined>>) => {
	for (const k of ENV) {
		vi.stubEnv(k, vars[k])
	}
}

const defaultDriverName = () =>
	serviceOf(kvPlugin()({ collections: [], db, secret: 'x' })).driver.name

const fieldHook = () => {}
const fieldValidate = () => true as const

describe('plugin configuration', () => {
	// @lat: [[tests#Unit tests#Driver selection]]
	describe('driver defaults', () => {
		afterEach(() => {
			vi.unstubAllEnvs()
		})

		test('uses Upstash when its REST credentials are set', () => {
			setEnv({
				NODE_ENV: 'production',
				UPSTASH_REDIS_REST_TOKEN: 't',
				UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
			})
			expect(defaultDriverName()).toBe('upstash')
		})

		test("uses Vercel's KV_REST_API_* variables", () => {
			setEnv({
				KV_REST_API_TOKEN: 't',
				KV_REST_API_URL: 'https://example.upstash.io',
				NODE_ENV: 'production',
			})
			expect(defaultDriverName()).toBe('upstash')
		})

		test('a complete pair wins over a partial one', () => {
			setEnv({
				KV_REST_API_TOKEN: 't',
				KV_REST_API_URL: 'https://example.upstash.io',
				UPSTASH_REDIS_REST_URL: 'https://other.upstash.io',
			})
			expect(defaultDriverName()).toBe('upstash')
		})

		test('memory in development and tests; elsewhere config loads but every KV operation fails', async () => {
			for (const NODE_ENV of ['development', 'test']) {
				setEnv({ NODE_ENV })
				expect(defaultDriverName()).toBe('memory')
			}
			for (const NODE_ENV of ['production', undefined]) {
				setEnv({ NODE_ENV })
				const config = kvPlugin()({ collections: [], db, secret: 'x' })
				vi.unstubAllEnvs()
				const driver = serviceOf(config).driver as unknown as {
					exec: (c: unknown[]) => Promise<unknown>
					name: string
				}
				expect(driver.name).toBe('unconfigured')
				await expect(driver.exec([['get', 'k']])).rejects.toThrow(
					/No KV driver.*UPSTASH_REDIS_REST_URL/u,
				)
				expect(config.onInit).toBeTypeOf('function')
			}
		})
	})

	// @lat: [[tests#Unit tests#Durations]]
	test('durations: numbers of seconds or strings with a unit', () => {
		expect(kvDefinition(kvValue({ name: 'v', type: 'text', ttl: '15m' }))).toMatchObject({
			ttl: 900,
		})
		expect(kvDefinition(kvValue({ name: 'v', type: 'text', ttl: 30 }))).toMatchObject({ ttl: 30 })
		expect(kvDefinition(kvCounter({ name: 'c', cacheTTL: '2s' }))).toMatchObject({ cacheTTL: 2 })
		expect(() => kvValue({ name: 'v', type: 'text', ttl: '15 minutes' as never })).toThrow(
			/"v".ttl must be/u,
		)

		const config = apply([{ ...Res, custom: { kv: { ttl: '1h' } } }])
		const res = defined(serviceOf(config).collections.get('res'), 'res collection')
		expect(res.ttl).toStrictEqual({ field: 'expiresAt', seconds: 3600 })
		expect(() => apply([{ ...Res, custom: { kv: { ttl: '1y' as never } } }])).toThrow(
			/ttl must be/u,
		)
		expect(() => apply([], { verifyDocuments: { cacheTTL: 'soon' as never } })).toThrow(
			/verifyDocuments.cacheTTL/u,
		)
	})

	// @lat: [[tests#Unit tests#Field factories]]
	test('KV fields take Payload field options (hooks, hidden, custom, required, validate)', () => {
		const field = kvValue({
			name: 'v',
			type: 'text',
			custom: { mine: 1 },
			hidden: true,
			hooks: { afterRead: [fieldHook] },
			required: true,
			validate: fieldValidate,
		})
		expect(field).toMatchObject({
			custom: { mine: 1 },
			hidden: true,
			hooks: { afterRead: [fieldHook] },
			required: true,
			validate: fieldValidate,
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
		).toStrictEqual(['createdAt'])
		expect(kvSet({ name: 's' })).toMatchObject({ type: 'number' })
		expect(kvSet({ name: 's', expose: 'members' })).toMatchObject({ type: 'text', hasMany: true })
		expect(kvSetHas({ name: 'h', set: 's' })).toMatchObject({ type: 'checkbox' })
		expect(kvRef({ name: 'r', relationTo: 'res' })).toMatchObject({
			type: 'relationship',
			relationTo: 'res',
			hasMany: false,
		})
	})
})
