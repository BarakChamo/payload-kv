import type { KVDriver } from '../../src/drivers/types.js'

import { cloudflareKVDriver } from '../../src/drivers/cloudflare.js'
import { memoryDriver } from '../../src/drivers/memory.js'
import { upstashDriver } from '../../src/drivers/upstash.js'
import { LOCAL_REDIS_TOKEN, localRedisURL } from './localRedis.js'
import { workersKVNamespace } from './workersKV.js'

export type TestKV = 'cloudflare' | 'memory' | 'upstash'

export const testKV = (): TestKV => {
  const value = (process.env.TEST_KV ?? 'memory').toLowerCase()
  return value === 'upstash' || value === 'redis' ? 'upstash' : value === 'cloudflare' || value === 'cf' ? 'cloudflare' : 'memory'
}

/**
 * Builds the KV driver for a test run:
 * - memory: in-process (default)
 * - upstash: UPSTASH_REDIS_REST_URL/TOKEN (a real Upstash database, or the local
 *   serverless-redis-http container from `npm run redis:up`)
 * - cloudflare: a Miniflare KV namespace (real Workers KV runtime, locally)
 */
export const createTestDriver = async (
  kind: TestKV = testKV(),
): Promise<{ cleanup: () => Promise<void>; driver: KVDriver; kind: TestKV; prefix: string }> => {
  const prefix = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  if (kind === 'upstash') {
    const url = process.env.UPSTASH_REDIS_REST_URL ?? localRedisURL()
    const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? LOCAL_REDIS_TOKEN
    // serverless-redis-http runs every request on one shared Redis connection: concurrent MULTI/EXEC
    // blocks collide ("MULTI calls can not be nested") and a pipeline arriving mid-transaction is queued
    // into it. Upstash itself isolates requests, so only the local proxy is serialized.
    let chain: Promise<unknown> = Promise.resolve()
    const local = !process.env.UPSTASH_REDIS_REST_URL
    const serialFetch: typeof fetch = (input, init) => {
      if (!local) {
        return fetch(input, init)
      }
      const next = chain.then(() => fetch(input, init))
      chain = next.catch(() => undefined)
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
    // CF_MINIFLARE=1 runs the whole suite on the real Workers runtime (slow: one local HTTP call
    // per KV operation); by default an in-process namespace with the same API is used.
    if (process.env.CF_MINIFLARE === '1') {
      const { Miniflare } = await import('miniflare')
      const mf = new Miniflare({ kvNamespaces: ['KV'], modules: true, script: 'export default { fetch: () => new Response("ok") }' })
      const binding = (await mf.getKVNamespace('KV')) as never
      return { cleanup: () => mf.dispose(), driver: cloudflareKVDriver({ binding }), kind, prefix }
    }
    return { cleanup: async () => undefined, driver: cloudflareKVDriver({ binding: workersKVNamespace() }), kind, prefix }
  }
  return { cleanup: async () => undefined, driver: memoryDriver(), kind, prefix }
}
