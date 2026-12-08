import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { cloudflareKVDriver } from '../../src/drivers/cloudflare.js'
import { memoryDriver } from '../../src/drivers/memory.js'
import type { KVDriver } from '../../src/drivers/types.js'
import { upstashDriver } from '../../src/drivers/upstash.js'
import { LOCAL_REDIS_TOKEN, localRedisURL } from './local-redis.js'
import { workersKVNamespace } from './workers-kv.js'

export type TestKV = 'cloudflare' | 'memory' | 'memory-file' | 'upstash'

export const testKV = (): TestKV => {
	const value = (process.env.TEST_KV ?? 'memory').toLowerCase()
	if (value === 'upstash' || value === 'redis') {
		return 'upstash'
	}
	if (value === 'cloudflare' || value === 'cf') {
		return 'cloudflare'
	}
	return value === 'memory-file' ? 'memory-file' : 'memory'
}

/**
 * @description A memory driver saving to a temporary file. Teardown saves, reloads the file into a
 * second driver and checks it holds the same keys and saves the same contents, then removes it.
 */
const persistedMemory = async (prefix: string) => {
	const dir = await mkdtemp(path.join(tmpdir(), 'pkv-int-'))
	const file = path.join(dir, 'kv.json')
	const driver = memoryDriver({ file })
	return {
		cleanup: async () => {
			try {
				await driver.save()
				const saved = await readFile(file, 'utf8')
				const reloaded = memoryDriver({ file })
				const [before, after] = await Promise.all([driver.keys(''), reloaded.keys('')])
				if (after.toSorted().join('\n') !== before.toSorted().join('\n')) {
					throw new Error('memory driver file did not reload the same keys')
				}
				await reloaded.save()
				if ((await readFile(file, 'utf8')) !== saved) {
					throw new Error('memory driver file changed after a reload and save')
				}
			} finally {
				await rm(dir, { force: true, recursive: true })
			}
		},
		driver,
		kind: 'memory-file' as const,
		prefix,
	}
}

/**
 * @description Builds the KV driver for a test run:
 *
 * - Memory: in-process (default)
 * - Memory-file: in-process, persisted to a temporary file; teardown checks the file reloads exactly
 * - Upstash: the local serverless-redis-http container (`npm run redis:up`), or with KV_LIVE=1 the
 *   hosted database in UPSTASH_REDIS_REST_URL/TOKEN
 * - Cloudflare: a Miniflare KV namespace (real Workers KV runtime, locally)
 */
export const createTestDriver = async (
	kind: TestKV = testKV(),
): Promise<{ cleanup: () => Promise<void>; driver: KVDriver; kind: TestKV; prefix: string }> => {
	const prefix = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
	// Hosted services (credentials in .env) are only used when asked for explicitly
	const live = process.env.KV_LIVE === '1'
	if (kind === 'upstash') {
		const { UPSTASH_REDIS_REST_TOKEN: hostedToken, UPSTASH_REDIS_REST_URL: hostedURL } = process.env
		const hosted = live && Boolean(hostedURL && hostedToken)
		const url = hosted && hostedURL ? hostedURL : localRedisURL()
		const token = hosted && hostedToken ? hostedToken : LOCAL_REDIS_TOKEN
		// Serverless-redis-http runs every request on one shared Redis connection: concurrent MULTI/EXEC
		// blocks collide ("MULTI calls can not be nested") and a pipeline arriving mid-transaction is queued
		// into it. Upstash itself isolates requests, so only the local proxy is serialized.
		let chain: Promise<unknown> = Promise.resolve()
		const local = !hosted
		const serialFetch: typeof fetch = async (input, init) => {
			if (!local) {
				return fetch(input, init)
			}
			const next = chain.then(async () => fetch(input, init))
			chain = next.catch(() => {})
			return next
		}
		const driver = upstashDriver({ fetch: serialFetch, token, url })
		return {
			cleanup: async () => {
				const keys = await driver.keys(`${prefix}:`)
				for (let i = 0; i < keys.length; i += 500) {
					await driver.exec([['del', ...keys.slice(i, i + 500)]])
				}
			},
			driver,
			kind,
			prefix,
		}
	}
	if (kind === 'cloudflare') {
		// A real Cloudflare account (REST API): CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN (Workers KV
		// Storage edit) and CLOUDFLARE_KV_NAMESPACE_ID (use a namespace dedicated to tests).
		const {
			CLOUDFLARE_ACCOUNT_ID: accountId,
			CLOUDFLARE_API_TOKEN: apiToken,
			CLOUDFLARE_KV_NAMESPACE_ID: namespaceId,
		} = process.env
		if (live && accountId && apiToken && namespaceId) {
			const driver = cloudflareKVDriver({ accountId, apiToken, namespaceId })
			return {
				cleanup: async () => {
					const keys = await driver.keys(`${prefix}:`)
					for (let i = 0; i < keys.length; i += 100) {
						await driver.exec([['del', ...keys.slice(i, i + 100)]])
					}
				},
				driver,
				kind,
				prefix,
			}
		}
		// CF_MINIFLARE=1 runs the whole suite on the real Workers runtime (slow: one local HTTP call
		// per KV operation); by default an in-process namespace with the same API is used.
		if (process.env.CF_MINIFLARE === '1') {
			const { Miniflare } = await import('miniflare')
			const mf = new Miniflare({
				kvNamespaces: ['KV'],
				modules: true,
				script: 'export default { fetch: () => new Response("ok") }',
			})
			const binding = (await mf.getKVNamespace('KV')) as never
			return {
				cleanup: async () => mf.dispose(),
				driver: cloudflareKVDriver({ binding }),
				kind,
				prefix,
			}
		}
		return {
			cleanup: async () => {},
			driver: cloudflareKVDriver({ binding: workersKVNamespace() }),
			kind,
			prefix,
		}
	}
	if (kind === 'memory-file') {
		return persistedMemory(prefix)
	}
	return { cleanup: async () => {}, driver: memoryDriver(), kind, prefix }
}
