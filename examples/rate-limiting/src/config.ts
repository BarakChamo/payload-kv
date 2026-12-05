import type { Config, DatabaseAdapterObj } from 'payload'
import { buildConfig } from 'payload'
import { kvPlugin } from 'payload-kv'
import type { KVDriver } from 'payload-kv'

import { createCollections } from './collections.js'
import { createRateLimiter } from './limiter.js'
import { createLimits, RULES } from './limits.js'

/**
 * @description The example's Payload config. The limiter shares the plugin's KV driver, so one Redis
 * connection serves KV fields, KV collections and rate limiting.
 */
export const rateLimitingConfig = async ({
	db,
	driver,
	...rest
}: { db: DatabaseAdapterObj; driver: KVDriver } & Partial<Config>) => {
	const limiter = createRateLimiter(driver)
	const limits = createLimits(limiter)

	return buildConfig({
		admin: { user: 'users' },
		collections: createCollections({ limiter, limits }),
		db,
		endpoints: [
			// A custom endpoint with RateLimit-* headers and a Retry-After header on 429.
			{
				handler: limits.withRateLimit(RULES.search, async (req) => {
					const q = String(req.searchParams.get('q') ?? '')
					const { docs } = await req.payload.find({
						collection: 'comments' as never,
						limit: 10,
						req,
						where: { body: { contains: q } },
					})
					return Response.json({ docs })
				}),
				method: 'get',
				path: '/search',
			},
		],
		plugins: [kvPlugin({ driver })],
		secret: process.env.PAYLOAD_SECRET ?? '',
		...rest,
	})
}
