import type { KVDriver } from 'payload-kv'
import { memoryDriver } from 'payload-kv/memory'
import { upstashDriver } from 'payload-kv/upstash'

import { LOCAL_REDIS_TOKEN, localRedisURL } from '../../test/helpers/localRedis.js'

const g = globalThis as { __payloadKVDevDriver?: KVDriver }

/**
 * @description Dev KV driver:
 *
 * - UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN set → Upstash (or the local proxy from `npm run
 *   redis:up` with KV_DRIVER=local)
 * - Otherwise an in-memory store (kept on globalThis so Next.js hot reloads don't wipe it)
 */
export const devDriver = (): KVDriver => {
	if (g.__payloadKVDevDriver) {
		return g.__payloadKVDevDriver
	}
	if (process.env.KV_DRIVER === 'local') {
		g.__payloadKVDevDriver = upstashDriver({ token: LOCAL_REDIS_TOKEN, url: localRedisURL() })
	} else if (
		process.env.KV_DRIVER !== 'memory' &&
		process.env.UPSTASH_REDIS_REST_URL &&
		process.env.UPSTASH_REDIS_REST_TOKEN
	) {
		g.__payloadKVDevDriver = upstashDriver()
	} else {
		g.__payloadKVDevDriver = memoryDriver()
	}
	return g.__payloadKVDevDriver
}
