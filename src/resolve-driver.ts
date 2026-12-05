import { memoryDriver } from './drivers/memory.js'
import type { KVDriver } from './drivers/types.js'
import { upstashDriver } from './drivers/upstash.js'
import type { KVPluginOptions } from './types.js'

/** @description An environment variable, or undefined outside Node-like runtimes. */
export const env = (name: string): string | undefined =>
	typeof process === 'undefined' ? undefined : process.env[name]

export const NO_DRIVER =
	'[payload-kv] No KV driver: pass `driver` (upstashDriver(), vercelKVDriver(), cloudflareKVDriver(...)) or set UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL + KV_REST_API_TOKEN).'

/**
 * @description Stands in when no driver is configured outside development: config loads, every KV
 * operation fails.
 */
const unconfiguredDriver = (): KVDriver => ({
	capabilities: { atomic: true, consistency: 'strong', minTTLSeconds: 1 },
	exec: async () => {
		throw new Error(NO_DRIVER)
	},
	keys: async () => {
		throw new Error(NO_DRIVER)
	},
	name: 'unconfigured',
})

/** @description The in-memory fallback warns once per process. */
const memoryWarning = { shown: false }

/**
 * @description The configured driver, or one picked from the environment: Upstash / Vercel KV when their REST
 * credentials are set; the in-memory driver in development and tests; otherwise a driver that fails
 * on use (so builds and type generation still work, but nothing silently keeps data in memory).
 */
export const resolveDriver = (options: KVPluginOptions): KVDriver | undefined => {
	if (options.driver || options.disabled) {
		return options.driver
	}
	const complete = (prefix: string) => Boolean(env(`${prefix}_URL`) && env(`${prefix}_TOKEN`))
	if (complete('UPSTASH_REDIS_REST') || complete('KV_REST_API')) {
		return upstashDriver()
	}
	if (env('NODE_ENV') === 'development' || env('NODE_ENV') === 'test') {
		if (!memoryWarning.shown) {
			memoryWarning.shown = true
			console.warn(
				'[payload-kv] No `driver` and no UPSTASH_REDIS_REST_URL / KV_REST_API_URL set: using the in-memory driver. KV data is lost on restart and not shared between processes.',
			)
		}
		return memoryDriver()
	}
	return unconfiguredDriver()
}
