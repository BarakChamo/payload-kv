import type { CollectionConfig, Config, Payload, SanitizedConfig } from 'payload'
import { buildConfig, getPayload, handleEndpoints } from 'payload'

import type { KVCommand, KVDriver } from '../../src/drivers/types.js'
import { kvPlugin } from '../../src/index.js'
import type { KVPluginOptions } from '../../src/types.js'
import { defined } from '../../src/utils/invariant.js'
import { Posts, Presence, Reservations, Users } from './collections.js'
import { createTestDatabase } from './db.js'
import type { TestDB } from './db.js'
import { createTestDriver } from './driver.js'
import type { TestKV } from './driver.js'

const SERVER_URL = 'http://localhost:3000'

const USERS = {
	admin: { email: 'admin@example.com', password: 'password-admin', role: 'admin' },
	alice: { email: 'alice@example.com', password: 'password-alice', role: 'viewer' },
	bob: { email: 'bob@example.com', password: 'password-bob', role: 'viewer' },
	editor: { email: 'editor@example.com', password: 'password-editor', role: 'editor' },
} as const

type Role = keyof typeof USERS

type KVCommandLike = [string, ...unknown[]]

/** @description A GraphQL error as Payload returns it. */
type GraphQLError = { message: string; path?: (number | string)[] }

/** @description A GraphQL response; `T` is the shape of `data` the query selects. */
type GraphQLResult<T = Record<string, unknown>> = { data?: T; errors?: GraphQLError[] }

export type TestContext = {
	/** @description Calls the REST / GraphQL API through Payload's real request pipeline. */
	api: (
		method: string,
		path: string,
		options?: { as?: Role; body?: BodyInit | object; headers?: Record<string, string> },
	) => Promise<Response>
	cleanup: () => Promise<void>
	config: SanitizedConfig
	db: TestDB
	driver: KVDriver
	/**
	 * @description KV traffic since the last `resetStats()`: round trips, commands and commands by
	 * name.
	 */
	stats: { byOp: Record<string, number>; commands: KVCommandLike[]; trips: number }
	resetStats: () => void
	graphql: <T = Record<string, unknown>>(
		query: string,
		options?: { as?: Role; variables?: Record<string, unknown> },
	) => Promise<GraphQLResult<T>>
	kv: TestKV
	payload: Payload
	prefix: string
	tokens: Record<Role, string>
	users: Record<Role, { id: number | string }>
}

/**
 * @description Shuts Payload down. On Postgres, the pool's idle clients are terminated when the throwaway
 * server stops; without error listeners that surfaces as an unhandled error and fails the run.
 */
export const destroyPayload = async (payload: Payload): Promise<void> => {
	type PgClient = {
		on?: (e: string, fn: () => void) => void
	}
	type Pool = {
		end?: () => Promise<void>
		on?: (e: string, fn: () => void) => void
		totalCount?: number
	}
	const pool = (payload.db as { pool?: Pool }).pool
	pool?.on?.('error', () => {})
	// Pg keeps its connected clients in a private `_clients` array
	const clients = (pool ? Reflect.get(pool, '_clients') : undefined) as PgClient[] | undefined
	for (const client of clients ?? []) {
		client.on?.('error', () => {})
	}
	await payload.destroy().catch(() => {})
	await pool?.end?.().catch(() => {})
	const drained = () => (pool?.totalCount ?? 0) === 0
	for (let i = 0; i < 100 && !drained(); i += 1) {
		await new Promise((resolve) => {
			setTimeout(resolve, 20)
		})
	}
}

const recordCommands = (stats: TestContext['stats'], commands: readonly KVCommand[]): void => {
	for (const cmd of commands) {
		stats.byOp[cmd[0]] = (stats.byOp[cmd[0]] ?? 0) + 1
		if (cmd[0] === 'guarded') {
			// Count the writes inside a guarded batch like any others
			recordCommands(stats, cmd[2])
		} else {
			stats.commands.push(cmd)
		}
	}
}

export const setupTestPayload = async ({
	collections = (c) => c,
	configOverrides = {},
	db,
	kv,
	pluginOptions = {},
}: {
	/** @description Adjust the fixture collections (e.g. to change access rules). */
	collections?: (collections: CollectionConfig[]) => CollectionConfig[]
	configOverrides?: Partial<Config>
	db?: TestDB
	kv?: TestKV
	pluginOptions?: Partial<KVPluginOptions>
} = {}): Promise<TestContext> => {
	const database = await createTestDatabase(db)
	const testDriver = await createTestDriver(kv)
	const stats: TestContext['stats'] = { byOp: {}, commands: [], trips: 0 }
	const rawExec = testDriver.driver.exec.bind(testDriver.driver)
	;(testDriver.driver as { exec: KVDriver['exec'] }).exec = async (commands, options) => {
		stats.trips += 1
		recordCommands(stats, commands)
		return rawExec(commands, options)
	}

	const config = await buildConfig({
		admin: { user: 'users' },
		collections: collections([Users, Posts, Reservations, Presence]),
		db: database.adapter,
		plugins: [
			kvPlugin({
				allowNonAtomic: testDriver.kind === 'cloudflare',
				driver: testDriver.driver,
				prefix: testDriver.prefix,
				...pluginOptions,
			}),
		],
		secret: process.env.PAYLOAD_SECRET ?? 'test-secret',
		serverURL: SERVER_URL,
		telemetry: false,
		typescript: { autoGenerate: false },
		...configOverrides,
	})

	// Default cache key on purpose: `handleEndpoints({ config })` resolves Payload via `getPayload({ config })`.
	const payload = await getPayload({ config })

	const tokens = {} as Record<Role, string>
	const users = {} as Record<Role, { id: number | string }>
	for (const [role, user] of Object.entries(USERS) as [Role, (typeof USERS)[Role]][]) {
		users[role] = await payload.create({
			collection: 'users',
			data: user,
			overrideAccess: true,
		})
		const result = await payload.login({
			collection: 'users',
			data: { email: user.email, password: user.password },
			overrideAccess: true,
		})
		tokens[role] = defined(result.token, `${role}'s login token`)
	}

	const api: TestContext['api'] = async (method, path, options = {}) => {
		const headers: Record<string, string> = { ...options.headers }
		let body: BodyInit | undefined
		if (options.body !== undefined) {
			if (
				typeof options.body === 'string' ||
				options.body instanceof FormData ||
				options.body instanceof Blob
			) {
				body = options.body
			} else {
				body = JSON.stringify(options.body)
				headers['content-type'] ??= 'application/json'
			}
		}
		if (options.as) {
			headers.authorization = `JWT ${tokens[options.as]}`
		}
		const request = new Request(`${SERVER_URL}/api${path}`, {
			...(body === undefined ? {} : { body }),
			headers,
			method,
		})
		return handleEndpoints({ config: payload.config, request })
	}

	const graphql: TestContext['graphql'] = async <T>(
		query: string,
		options: { as?: Role; variables?: Record<string, unknown> } = {},
	) => {
		const { GRAPHQL_POST } = await import('@payloadcms/next/routes')
		const headers: Record<string, string> = { 'content-type': 'application/json' }
		if (options.as) {
			headers.authorization = `JWT ${tokens[options.as]}`
		}
		const request = new Request(`${SERVER_URL}/api/graphql`, {
			body: JSON.stringify({ query, variables: options.variables }),
			headers,
			method: 'POST',
		})
		const res = await GRAPHQL_POST(Promise.resolve(payload.config))(request)
		const result = (await res.json()) as GraphQLResult<T>
		return result
	}

	return {
		api,
		cleanup: async () => {
			await destroyPayload(payload)
			await testDriver.cleanup()
			await database.cleanup()
		},
		config: payload.config,
		db: database.kind,
		driver: testDriver.driver,
		graphql,
		resetStats: () => {
			stats.byOp = {}
			stats.commands = []
			stats.trips = 0
		},
		stats,
		kv: testDriver.kind,
		payload,
		prefix: testDriver.prefix,
		tokens,
		users,
	}
}
