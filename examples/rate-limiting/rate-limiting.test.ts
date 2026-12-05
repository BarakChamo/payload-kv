import type { Payload } from 'payload'
import { getPayload, handleEndpoints } from 'payload'
import { cloudflareKVDriver } from 'payload-kv/cloudflare'
import { memoryDriver } from 'payload-kv/memory'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { createTestDatabase } from '../../test/helpers/db.js'
import { destroyPayload } from '../../test/helpers/payload.js'
import { rateLimitingConfig } from './src/config.js'
import { createRateLimiter } from './src/limiter.js'
import { BLOCK_SECONDS, RULES } from './src/limits.js'

const SECOND = 1000
const MINUTE = 60 * SECOND
const PASSWORD = 'correct horse battery staple'

let payload: Payload
let cleanupDB: () => Promise<void>
// Aligned to the start of a minute and of a 15-minute window, so window maths is easy to follow
let clock = Date.parse('2026-01-01T12:00:00Z')

const advance = (ms: number) => {
	clock += ms
	vi.setSystemTime(clock)
}

type Call = {
	body?: object
	ip?: string
	token?: string
}

const api = async (
	method: string,
	path: string,
	{ body, ip = '203.0.113.1', token }: Call = {},
) => {
	const headers: Record<string, string> = { 'x-forwarded-for': ip }
	if (body) {
		headers['content-type'] = 'application/json'
	}
	if (token) {
		headers.authorization = `JWT ${token}`
	}
	const res = await handleEndpoints({
		config: payload.config,
		request: new Request(`http://localhost:3000/api${path}`, {
			body: body ? JSON.stringify(body) : undefined,
			headers,
			method,
		}),
	})
	return {
		body: (await res.json().catch(() => null)) as any,
		headers: res.headers,
		status: res.status,
	}
}

/**
 * @description The `data` of a 429, whether it came from a hook (Payload's error format) or an
 * endpoint.
 */
const limitData = (body: any) => body?.errors?.[0]?.data ?? body?.data

let seq = 0
const newUser = async (role = 'member') => {
	const email = `user${++seq}@example.com`
	const user = await payload.create({
		collection: 'users',
		data: { email, password: PASSWORD, role } as never,
		overrideAccess: true,
	})
	return { email, id: user.id }
}
const signIn = async (email: string, ip = `198.51.100.${seq}`) => {
	const res = await api('POST', '/users/login', { body: { email, password: PASSWORD }, ip })
	expect(res.status, JSON.stringify(res.body)).toBe(200)
	return res.body.token as string
}

describe('the sliding-window limiter', () => {
	test('allows the limit, then estimates the sliding window across window boundaries', async () => {
		vi.useFakeTimers({ now: Date.parse('2026-01-01T12:00:00Z'), toFake: ['Date'] })
		try {
			const limiter = createRateLimiter(memoryDriver())
			const rule = { limit: 10, name: 'unit', windowSeconds: 60 }
			for (let i = 0; i < 10; i++) {
				await expect(limiter.hit(rule, 'c')).resolves.toMatchObject({
					allowed: true,
					remaining: 9 - i,
				})
			}
			// 11th: over the limit. In the next window this window's 11 count at a shrinking weight:
			// 11 × (1 − e/60) + 1 ≤ 10 once e ≥ 10.9 s, so retry after 60 + 10.9 s
			await expect(limiter.hit(rule, 'c')).resolves.toMatchObject({
				allowed: false,
				remaining: 0,
				retryAfter: 71,
			})

			vi.setSystemTime(Date.parse('2026-01-01T12:01:05Z')) // 11 × 55/60 + 1 = 11.08
			expect((await limiter.hit(rule, 'c')).allowed).toBe(false)
			vi.setSystemTime(Date.parse('2026-01-01T12:01:20Z')) // 11 × 40/60 + 2 = 9.33
			await expect(limiter.hit(rule, 'c')).resolves.toMatchObject({ allowed: true, remaining: 0 })

			// Other clients and rules have their own counters
			expect((await limiter.hit(rule, 'other')).remaining).toBe(9)
			expect((await limiter.hit({ ...rule, name: 'unit-2' }, 'c')).remaining).toBe(9)

			// Blocks apply to every rule until they end
			const until = Date.now() + 5 * MINUTE
			await limiter.block('c', until)
			await expect(limiter.hit({ ...rule, name: 'unit-3' }, 'c')).resolves.toMatchObject({
				allowed: false,
				blockedUntil: until,
				retryAfter: 300,
			})
			await limiter.unblock('c')
			expect((await limiter.hit({ ...rule, name: 'unit-3' }, 'c')).allowed).toBe(true)
		} finally {
			vi.useRealTimers()
		}
	})

	test('refuses drivers that cannot count atomically', () => {
		const namespace = {
			delete: async () => {},
			get: async () => null,
			list: async () => ({ keys: [], list_complete: true }),
			put: async () => {},
		}
		expect(() => createRateLimiter(cloudflareKVDriver({ binding: namespace }))).toThrow(/atomic/)
	})

	test('one atomic round trip per check', async () => {
		const driver = memoryDriver()
		const limiter = createRateLimiter(driver)
		const before = driver.roundTrips
		await limiter.hit({ limit: 5, name: 'trip', windowSeconds: 60 }, 'c')
		expect(driver.roundTrips - before).toBe(1)
	})
})

describe('example: rate limiting a Payload app', () => {
	beforeAll(async () => {
		vi.useFakeTimers({ now: clock, toFake: ['Date'] })
		const db = await createTestDatabase() // TEST_DB: sqlite (default), postgres or mongodb
		cleanupDB = db.cleanup
		payload = await getPayload({
			config: rateLimitingConfig({
				db: db.adapter,
				driver: memoryDriver(),
				secret: 'rate-limiting-test',
				telemetry: false,
			}),
		})
	})

	// Every test starts with fresh windows and no blocks
	afterEach(() => {
		advance(2 * BLOCK_SECONDS * SECOND)
	})

	afterAll(async () => {
		vi.useRealTimers()
		if (payload) {
			await destroyPayload(payload)
		}
		await cleanupDB?.()
	})

	test('sign-in attempts are limited per IP across accounts, even with the right password', async () => {
		const user = await newUser()
		// Credential stuffing: one IP tries many accounts (Payload's own lockout is per account)
		for (let i = 0; i < RULES.login.limit; i++) {
			const res = await api('POST', '/users/login', {
				body: { email: `victim${i}@example.com`, password: 'guess' },
				ip: '192.0.2.10',
			})
			expect(res.status).toBe(401)
		}
		const limited = await api('POST', '/users/login', {
			body: { email: user.email, password: PASSWORD },
			ip: '192.0.2.10',
		})
		expect(limited.status).toBe(429)
		expect(limitData(limited.body)).toMatchObject({ rule: 'login' })
		expect(limitData(limited.body).retryAfter).toBeGreaterThan(0)

		// Another IP is unaffected
		expect(
			(
				await api('POST', '/users/login', {
					body: { email: user.email, password: PASSWORD },
					ip: '192.0.2.11',
				})
			).status,
		).toBe(200)
		// And the window slides: two windows later the IP can sign in again
		advance(2 * RULES.login.windowSeconds * SECOND)
		expect(
			(
				await api('POST', '/users/login', {
					body: { email: user.email, password: PASSWORD },
					ip: '192.0.2.10',
				})
			).status,
		).toBe(200)
	})

	test('creating comments is limited per user; admins see who gets limited', async () => {
		const user = await newUser()
		const token = await signIn(user.email)
		for (let i = 0; i < RULES.comment.limit; i++) {
			expect(
				(await api('POST', '/comments', { body: { body: `comment ${i}`, author: user.id }, token }))
					.status,
			).toBe(201)
		}
		const limited = await api('POST', '/comments', {
			body: { body: 'one too many', author: user.id },
			token,
		})
		expect(limited.status).toBe(429)
		expect(limitData(limited.body)).toMatchObject({ rule: 'comment' })

		// Per user, not per IP: the same user from another network is still limited
		expect(
			(
				await api('POST', '/comments', {
					body: { body: 'new IP', author: user.id },
					ip: '192.0.2.99',
					token,
				})
			).status,
		).toBe(429)
		// Nothing was written
		expect(
			(
				await payload.count({
					collection: 'comments' as never,
					where: { author: { equals: user.id } },
				})
			).totalDocs,
		).toBe(RULES.comment.limit)

		// The per-user tally lives in KV and sorts like a normal field
		const top = await payload.find({
			collection: 'users',
			overrideAccess: true,
			sort: '-rateLimited',
			where: { rateLimited: { greater_than: 0 } },
		})
		expect(top.docs[0]).toMatchObject({ email: user.email, rateLimited: 2 })

		// Your own server code (Local API) is not limited
		for (let i = 0; i < 10; i++) {
			await payload.create({
				collection: 'comments' as never,
				data: { body: `import ${i}`, author: user.id } as never,
				overrideAccess: true,
			})
		}
	})

	test('the same limit covers GraphQL', async () => {
		const { GRAPHQL_POST } = await import('@payloadcms/next/routes')
		const user = await newUser()
		const token = await signIn(user.email)
		const create = async (body: string) => {
			const request = new Request('http://localhost:3000/api/graphql', {
				body: JSON.stringify({
					query: `mutation { createComment(data: { body: "${body}" }) { id } }`,
				}),
				headers: {
					authorization: `JWT ${token}`,
					'content-type': 'application/json',
					'x-forwarded-for': '192.0.2.50',
				},
				method: 'POST',
			})
			const res = await GRAPHQL_POST(Promise.resolve(payload.config))(request)
			return (await res.json()) as { data?: any; errors?: { message: string }[] }
		}
		for (let i = 0; i < RULES.comment.limit; i++) {
			expect((await create(`gql ${i}`)).errors).toBeUndefined()
		}
		expect((await create('one too many')).errors?.[0]?.message).toMatch(/Too many requests/)
	})

	test('custom endpoints get RateLimit headers and Retry-After on 429', async () => {
		const ip = '192.0.2.20'
		const first = await api('GET', '/search?q=x', { ip })
		expect(first.status).toBe(200)
		expect(first.headers.get('ratelimit-limit')).toBe(String(RULES.search.limit))
		expect(first.headers.get('ratelimit-remaining')).toBe(String(RULES.search.limit - 1))
		for (let i = 1; i < RULES.search.limit; i++) {
			await api('GET', '/search?q=x', { ip })
		}
		const limited = await api('GET', '/search?q=x', { ip })
		expect(limited.status).toBe(429)
		expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
		expect(limited.headers.get('ratelimit-remaining')).toBe('0')
	})

	test('clients that keep going past the limit are blocked everywhere for a while', async () => {
		const admin = await newUser('admin')
		const adminToken = await signIn(admin.email, '192.0.2.200')
		const ip = '192.0.2.30'
		// Use up the search limit, then keep going: every rejection counts as a violation
		for (let i = 0; i < RULES.search.limit + RULES.violations.limit + 1; i++) {
			await api('GET', '/search?q=x', { ip })
		}
		const blocked = await api('GET', '/search?q=x', { ip })
		expect(blocked.status).toBe(429)
		expect(blocked.body.data.blockedUntil).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
		expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(BLOCK_SECONDS - 60)

		// Blocked from every rule, including sign-in
		const user = await newUser()
		expect(
			(await api('POST', '/users/login', { body: { email: user.email, password: PASSWORD }, ip }))
				.status,
		).toBe(429)

		// Admins see the block in the admin panel / REST
		const blocks = await api('GET', '/rate-limit-blocks', { token: adminToken })
		expect(blocks.body.docs).toStrictEqual([expect.objectContaining({ client: `ip:${ip}` })])
		// Members don't
		expect(
			(await api('GET', '/rate-limit-blocks', { token: await signIn(user.email) })).status,
		).toBe(403)

		// Deleting the block lifts it right away (the search window itself has slid past by then)
		advance(3 * MINUTE)
		expect(
			(await api('DELETE', `/rate-limit-blocks/${blocks.body.docs[0].id}`, { token: adminToken }))
				.status,
		).toBe(200)
		expect((await api('GET', '/search?q=x', { ip })).status).toBe(200)
	})

	test('blocks end on their own', async () => {
		const ip = '192.0.2.40'
		for (let i = 0; i < RULES.search.limit + RULES.violations.limit + 1; i++) {
			await api('GET', '/search?q=x', { ip })
		}
		expect((await api('GET', '/search?q=x', { ip })).body.data.blockedUntil).toMatch(
			/^\d{4}-\d{2}-\d{2}T/u,
		)
		advance(BLOCK_SECONDS * SECOND + MINUTE)
		expect((await api('GET', '/search?q=x', { ip })).status).toBe(200)
		// The block document expired with it
		expect(
			(await payload.count({ collection: 'rate-limit-blocks' as never, overrideAccess: true }))
				.totalDocs,
		).toBe(0)
	})

	test('admins can block a client by hand', async () => {
		const admin = await newUser('admin')
		const adminToken = await signIn(admin.email, '192.0.2.201')
		const user = await newUser()
		const token = await signIn(user.email)
		const until = new Date(Date.now() + 10 * MINUTE).toISOString()
		const created = await api('POST', '/rate-limit-blocks', {
			body: { client: `user:${user.id}`, reason: 'spam', until },
			token: adminToken,
		})
		expect(created.status).toBe(201)
		const res = await api('POST', '/comments', { body: { body: 'hello', author: user.id }, token })
		expect(res.status).toBe(429)
		expect(limitData(res.body).blockedUntil).toBe(until)
	})
})
