import type { PayloadHandler, PayloadRequest } from 'payload'
import { APIError } from 'payload'
import { getKV } from 'payload-kv'

import type { RateLimiter, RateLimitResult, RateLimitRule } from './limiter.js'

/** @description The rules this example enforces. */
export const RULES = {
	/** @description Sign-in attempts per IP address, whichever account they target. */
	login: { limit: 10, name: 'login', windowSeconds: 15 * 60 },
	/** @description New comments per user (or IP when signed out). */
	comment: { limit: 5, name: 'comment', windowSeconds: 60 },
	/** @description Search requests per user (or IP). */
	search: { limit: 30, name: 'search', windowSeconds: 60 },
	/** @description Rejected requests per client before it is blocked for `BLOCK_SECONDS`. */
	violations: { limit: 20, name: 'violations', windowSeconds: 10 * 60 },
} satisfies Record<string, RateLimitRule>

export const BLOCK_SECONDS = 15 * 60
export const BLOCKS = 'rate-limit-blocks'

/**
 * @description 429 with the wait time in `data.retryAfter` (and in a Retry-After header from
 * `withRateLimit`).
 */
export class RateLimitError extends APIError {
	public readonly result: RateLimitResult

	public constructor(rule: RateLimitRule, result: RateLimitResult) {
		super(
			result.blockedUntil
				? 'Too many requests: temporarily blocked.'
				: 'Too many requests. Please slow down.',
			429,
			{
				blockedUntil: result.blockedUntil ? new Date(result.blockedUntil).toISOString() : undefined,
				retryAfter: result.retryAfter,
				rule: rule.name,
			},
			true,
		)
		this.name = 'RateLimitError'
		this.result = result
	}
}

/**
 * @description The client's IP address. Only trust X-Forwarded-For behind a proxy that sets it
 * (Vercel, Cloudflare, a load balancer); otherwise clients can pick their own.
 */
export const ipOf = (req: PayloadRequest): string => {
	const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
	if (forwarded) {
		return forwarded
	}
	const realIP = req.headers.get('x-real-ip')
	if (realIP) {
		return realIP
	}
	return 'unknown'
}

/** @description Signed-in users are limited per account (across devices and IPs), others per IP. */
export const clientOf = (req: PayloadRequest): string =>
	req.user ? `user:${req.user.id}` : `ip:${ipOf(req)}`

/** @description Only limit traffic from outside: REST and GraphQL, not your own Local API calls. */
export const isExternal = (req: PayloadRequest): boolean =>
	req.payloadAPI === 'REST' || req.payloadAPI === 'GraphQL'

const rateLimitHeaders = (r: RateLimitResult): Record<string, string> => {
	const resetSeconds = Math.max(0, Math.ceil((r.resetAt - Date.now()) / 1000))
	return {
		'ratelimit-limit': String(r.limit),
		'ratelimit-remaining': String(r.remaining),
		'ratelimit-reset': String(resetSeconds),
	}
}

export const createLimits = (limiter: RateLimiter) => {
	/**
	 * @description Counts the request and throws `RateLimitError` when it is over the limit. Each rejection also
	 * counts as a violation; too many and the client is blocked from everything for a while.
	 */
	const enforce = async (
		req: PayloadRequest,
		rule: RateLimitRule,
		client = clientOf(req),
	): Promise<RateLimitResult> => {
		const result = await limiter.hit(rule, client)
		if (result.allowed || result.blockedUntil) {
			if (result.blockedUntil) {
				throw new RateLimitError(rule, result)
			}
			return result
		}

		// Rejected. Writes below run without `req`, outside the operation's transaction, which the
		// Error is about to roll back.
		const violations = await limiter.hit(RULES.violations, client)
		if (!violations.allowed && !violations.blockedUntil) {
			await req.payload.create({
				collection: BLOCKS as never,
				data: {
					client,
					reason: `Too many rejected "${rule.name}" requests`,
					until: new Date(Date.now() + BLOCK_SECONDS * 1000).toISOString(),
				} as never,
				overrideAccess: true,
			})
		}
		if (req.user) {
			// Per-account tally for admins: sortable "who hits the limits most". `users` is the only
			// Auth collection here; with several, check `req.user.collection` first.
			await getKV(req.payload).incr({
				collection: 'users',
				field: 'rateLimited',
				id: req.user.id,
				overrideAccess: true,
			})
		}
		throw new RateLimitError(rule, result)
	}

	/**
	 * @description Wraps a custom endpoint: adds `RateLimit-*` headers to its response, or answers 429 with a
	 * `Retry-After` header.
	 */
	const withRateLimit =
		(rule: RateLimitRule, handler: PayloadHandler): PayloadHandler =>
		async (req) => {
			let result: RateLimitResult
			try {
				result = await enforce(req, rule)
			} catch (error) {
				if (error instanceof RateLimitError) {
					return Response.json(
						{ data: error.data, message: error.message },
						{
							headers: {
								'retry-after': String(error.result.retryAfter),
								...rateLimitHeaders(error.result),
							},
							status: 429,
						},
					)
				}
				throw error
			}
			const response = await handler(req)
			for (const [name, value] of Object.entries(rateLimitHeaders(result))) {
				response.headers.set(name, value)
			}
			return response
		}

	return { enforce, withRateLimit }
}

export type Limits = ReturnType<typeof createLimits>
