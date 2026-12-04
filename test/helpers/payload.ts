import type { CollectionConfig, Config, Payload, SanitizedConfig } from 'payload'

import { buildConfig, getPayload, handleEndpoints } from 'payload'

import type { KVCommand, KVDriver } from '../../src/drivers/types.js'
import type { KVPluginOptions } from '../../src/types.js'

import { kvPlugin } from '../../src/index.js'
import { Posts, Presence, Reservations, Users } from './collections.js'
import { createTestDatabase, type TestDB } from './db.js'
import { createTestDriver, type TestKV } from './driver.js'

export const SERVER_URL = 'http://localhost:3000'

export const USERS = {
  admin: { email: 'admin@example.com', password: 'password-admin', role: 'admin' },
  alice: { email: 'alice@example.com', password: 'password-alice', role: 'viewer' },
  bob: { email: 'bob@example.com', password: 'password-bob', role: 'viewer' },
  editor: { email: 'editor@example.com', password: 'password-editor', role: 'editor' },
} as const

export type Role = keyof typeof USERS

type KVCommandLike = [string, ...unknown[]]

export type TestContext = {
  /** Calls the REST / GraphQL API through Payload's real request pipeline. */
  api: (
    method: string,
    path: string,
    options?: { as?: Role; body?: BodyInit | object; headers?: Record<string, string> },
  ) => Promise<Response>
  cleanup: () => Promise<void>
  config: SanitizedConfig
  db: TestDB
  driver: KVDriver
  /** KV traffic since the last `resetStats()`: round trips, commands and commands by name. */
  stats: { byOp: Record<string, number>; commands: KVCommandLike[]; trips: number }
  resetStats: () => void
  graphql: (query: string, options?: { as?: Role; variables?: Record<string, unknown> }) => Promise<{ data?: any; errors?: any[] }>
  kv: TestKV
  payload: Payload
  prefix: string
  tokens: Record<Role, string>
  users: Record<Role, { id: number | string }>
}

/**
 * Shuts Payload down. On Postgres, the pool's idle clients are terminated when the throwaway
 * server stops; without error listeners that surfaces as an unhandled error and fails the run.
 */
export const destroyPayload = async (payload: Payload): Promise<void> => {
  type PgClient = { on?: (e: string, fn: () => void) => void }
  type Pool = { _clients?: PgClient[]; end?: () => Promise<void>; on?: (e: string, fn: () => void) => void; totalCount?: number }
  const pool = (payload.db as { pool?: Pool }).pool
  pool?.on?.('error', () => undefined)
  for (const client of pool?._clients ?? []) {
    client.on?.('error', () => undefined)
  }
  await payload.destroy().catch(() => undefined)
  await pool?.end?.().catch(() => undefined)
  for (let i = 0; i < 100 && (pool?.totalCount ?? 0) > 0; i++) {
    await new Promise((r) => setTimeout(r, 20))
  }
}

export const setupTestPayload = async ({
  collections = (c) => c,
  configOverrides = {},
  db,
  kv,
  pluginOptions = {},
}: {
  /** Adjust the fixture collections (e.g. to change access rules). */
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
  ;(testDriver.driver as { exec: KVDriver['exec'] }).exec = (commands, options) => {
    stats.trips++
    const record = (cmd: KVCommand) => {
      stats.byOp[cmd[0]] = (stats.byOp[cmd[0]] ?? 0) + 1
      if (cmd[0] === 'guarded') {
        // count the writes inside a guarded batch like any others
        cmd[2].forEach(record)
      } else {
        stats.commands.push(cmd as KVCommandLike)
      }
    }
    commands.forEach(record)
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
    secret: process.env.PAYLOAD_SECRET || 'test-secret',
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
    users[role] = await payload.create({ collection: 'users', data: user as never, overrideAccess: true })
    const result = await payload.login({
      collection: 'users',
      data: { email: user.email, password: user.password },
      overrideAccess: true,
    })
    tokens[role] = result.token!
  }

  const api: TestContext['api'] = async (method, path, options = {}) => {
    const headers: Record<string, string> = { ...options.headers }
    let body: BodyInit | undefined
    if (options.body !== undefined) {
      if (typeof options.body === 'string' || options.body instanceof FormData || options.body instanceof Blob) {
        body = options.body
      } else {
        body = JSON.stringify(options.body)
        headers['content-type'] ??= 'application/json'
      }
    }
    if (options.as) {
      headers.authorization = `JWT ${tokens[options.as]}`
    }
    const request = new Request(`${SERVER_URL}/api${path}`, { body, headers, method })
    return handleEndpoints({ config: payload.config, request })
  }

  const graphql: TestContext['graphql'] = async (query, options = {}) => {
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
    const res = await GRAPHQL_POST(Promise.resolve(payload.config))(request as never)
    return (await res.json()) as { data?: any; errors?: any[] }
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
