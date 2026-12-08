import type { KVDriver } from 'payload-kv'
import { memoryDriver } from 'payload-kv/memory'
import { upstashDriver } from 'payload-kv/upstash'

import { LOCAL_REDIS_TOKEN, localRedisURL } from '../../test/helpers/local-redis.js'

const g = globalThis as { payloadKVDevDriver?: KVDriver }

const createDriver = (file: string): KVDriver => {
	if (process.env.KV_DRIVER === 'local') {
		return upstashDriver({ token: LOCAL_REDIS_TOKEN, url: localRedisURL() })
	}
	if (
		process.env.KV_DRIVER !== 'memory' &&
		process.env.UPSTASH_REDIS_REST_URL &&
		process.env.UPSTASH_REDIS_REST_TOKEN
	) {
		return upstashDriver()
	}
	// KV_DRIVER=memory: nothing kept between restarts
	return memoryDriver(process.env.KV_DRIVER === 'memory' ? {} : { file })
}

/**
 * @description Dev KV driver:
 *
 * - UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN set → Upstash (or the local proxy from `npm run
 *   redis:up` with KV_DRIVER=local)
 * - Otherwise an in-memory store saved to `file` (next to the dev database, so they are kept and
 *   reset together), or not saved with KV_DRIVER=memory. Kept on globalThis so Next.js hot reloads
 *   reuse it: one store per process, as the file requires.
 */
export const devDriver = (file: string): KVDriver => {
	g.payloadKVDevDriver ??= createDriver(file)
	return g.payloadKVDevDriver
}
