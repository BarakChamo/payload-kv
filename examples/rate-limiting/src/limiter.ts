import type { KVDriver } from 'payload-kv'

export type RateLimitRule = {
	/** @description At most this many requests (or cost units) per window. */
	limit: number
	/** @description Part of the key, so rules with the same client don't share counters. */
	name: string
	windowSeconds: number
}

export type RateLimitResult = {
	allowed: boolean
	/** @description Set when the client is blocked (see `block`): when the block ends, in ms. */
	blockedUntil?: number
	limit: number
	/** @description Requests left right now (0 when denied). */
	remaining: number
	/** @description When the current window ends, in ms. */
	resetAt: number
	/** @description Seconds to wait before the next request can succeed (0 when allowed). */
	retryAfter: number
}

/**
 * @description A sliding-window rate limiter on the payload-kv driver (Upstash / Vercel KV /
 * memory).
 *
 * It keeps one counter per client and fixed window, and estimates the sliding window as
 * `previous window × the part of it still inside the sliding window + current window`, the
 * approach Cloudflare uses. One check is one atomic round trip: INCRBY + PEXPIREAT on the
 * current counter, GET of the previous one and GET of the client's block marker.
 *
 * Denied requests are counted too, so a client that keeps hammering stays limited.
 * Needs an atomic driver (Redis); Cloudflare Workers KV cannot count concurrent requests reliably.
 */
export const createRateLimiter = (
	driver: KVDriver,
	{ prefix = 'ratelimit' }: { prefix?: string } = {},
) => {
	if (!driver.capabilities.atomic) {
		throw new Error(
			`Rate limiting needs an atomic KV driver (Upstash, Vercel KV, memory); "${driver.name}" can lose concurrent counts.`,
		)
	}
	const blockKey = (client: string) => `${prefix}:block:${client}`

	return {
		/** @description Counts a request from `client` against `rule` and reports whether it is allowed. */
		async hit(rule: RateLimitRule, client: string, cost = 1): Promise<RateLimitResult> {
			const now = Date.now()
			const w = rule.windowSeconds * 1000
			const start = Math.floor(now / w) * w
			const current = `${prefix}:${rule.name}:${client}:${start}`
			const previous = `${prefix}:${rule.name}:${client}:${start - w}`

			const [count, , prevRaw, blockRaw] = await driver.exec(
				[
					['incrby', current, cost],
					// The counter is still needed as "previous window" during the next window
					['pexpireat', current, start + 2 * w],
					['get', previous],
					['get', blockKey(client)],
				],
				{ atomic: true },
			)

			const blockedUntil = Number(blockRaw) || 0
			if (blockedUntil > now) {
				return {
					allowed: false,
					blockedUntil,
					limit: rule.limit,
					remaining: 0,
					resetAt: blockedUntil,
					retryAfter: Math.ceil((blockedUntil - now) / 1000),
				}
			}

			const cur = Number(count)
			const prev = Number(prevRaw) || 0
			const elapsed = now - start
			const estimate = prev * (1 - elapsed / w) + cur
			const resetAt = start + w
			if (estimate <= rule.limit) {
				return {
					allowed: true,
					limit: rule.limit,
					remaining: Math.max(0, Math.floor(rule.limit - estimate)),
					resetAt,
					retryAfter: 0,
				}
			}

			// When will a request of the same cost fit again?
			let waitUntil: number
			if (cur + cost <= rule.limit && prev > 0) {
				// Later in this window, once enough of the previous window has slid out
				waitUntil = start + w * (1 - (rule.limit - cur - cost) / prev)
			} else {
				// In the next window, where this window's count becomes the (shrinking) previous one
				waitUntil = start + w + w * Math.max(0, 1 - (rule.limit - cost) / cur)
			}
			return {
				allowed: false,
				limit: rule.limit,
				remaining: 0,
				resetAt,
				retryAfter: Math.max(1, Math.ceil((waitUntil - now) / 1000)),
			}
		},

		/** @description Blocks `client` from every rule until `until` (ms). */
		async block(client: string, until: number): Promise<void> {
			await driver.exec([['set', blockKey(client), String(until), { pxat: until }]])
		},

		async unblock(client: string): Promise<void> {
			await driver.exec([['del', blockKey(client)]])
		},
	}
}

export type RateLimiter = ReturnType<typeof createRateLimiter>
