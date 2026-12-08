import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'

import { BLOCK_SECONDS, RULES } from './src/limits.js'
import type { TestApp } from './test-app.js'
import { limitData, PASSWORD, SECOND, startTestApp } from './test-app.js'

let app: TestApp

// @lat: [[tests#Examples#Rate limit rules]]
describe('example: rate limiting a Payload app', () => {
	beforeAll(async () => {
		app = await startTestApp()
	})

	// Every test starts with fresh windows and no blocks
	afterEach(() => {
		app.advance(2 * BLOCK_SECONDS * SECOND)
	})

	afterAll(async () => {
		await app.stop()
	})

	test('sign-in attempts are limited per IP across accounts, even with the right password', async () => {
		const { advance, api, newUser } = app
		const user = await newUser()
		// Credential stuffing: one IP tries many accounts (Payload's own lockout is per account)
		for (let i = 0; i < RULES.login.limit; i += 1) {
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
		expect(limitData(limited.body)?.retryAfter).toBeGreaterThan(0)

		// Another IP is unaffected
		const otherIP = await api('POST', '/users/login', {
			body: { email: user.email, password: PASSWORD },
			ip: '192.0.2.11',
		})
		expect(otherIP.status).toBe(200)
		// And the window slides: two windows later the IP can sign in again
		advance(2 * RULES.login.windowSeconds * SECOND)
		const later = await api('POST', '/users/login', {
			body: { email: user.email, password: PASSWORD },
			ip: '192.0.2.10',
		})
		expect(later.status).toBe(200)
	})

	test('creating comments is limited per user; admins see who gets limited', async () => {
		const { api, newUser, payload, signIn } = app
		const user = await newUser()
		const token = await signIn(user.email)
		for (let i = 0; i < RULES.comment.limit; i += 1) {
			const created = await api('POST', '/comments', {
				body: { body: `comment ${i}`, author: user.id },
				token,
			})
			expect(created.status).toBe(201)
		}
		const limited = await api('POST', '/comments', {
			body: { body: 'one too many', author: user.id },
			token,
		})
		expect(limited.status).toBe(429)
		expect(limitData(limited.body)).toMatchObject({ rule: 'comment' })

		// Per user, not per IP: the same user from another network is still limited
		const otherIP = await api('POST', '/comments', {
			body: { body: 'new IP', author: user.id },
			ip: '192.0.2.99',
			token,
		})
		expect(otherIP.status).toBe(429)
		// Nothing was written
		const { totalDocs } = await payload.count({
			collection: 'comments' as never,
			where: { author: { equals: user.id } },
		})
		expect(totalDocs).toBe(RULES.comment.limit)

		// The per-user tally lives in KV and sorts like a normal field
		const top = await payload.find({
			collection: 'users',
			overrideAccess: true,
			sort: '-rateLimited',
			where: { rateLimited: { greater_than: 0 } },
		})
		expect(top.docs[0]).toMatchObject({ email: user.email, rateLimited: 2 })

		// Your own server code (Local API) is not limited
		for (let i = 0; i < 10; i += 1) {
			await payload.create({
				collection: 'comments' as never,
				data: { body: `import ${i}`, author: user.id } as never,
				overrideAccess: true,
			})
		}
	})

	test('the same limit covers GraphQL', async () => {
		const { newUser, payload, signIn } = app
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
			const json: unknown = await res.json()
			return json as { data?: unknown; errors?: { message: string }[] }
		}
		for (let i = 0; i < RULES.comment.limit; i += 1) {
			const res = await create(`gql ${i}`)
			expect(res.errors).toBeUndefined()
		}
		const limited = await create('one too many')
		expect(limited.errors?.[0]?.message).toMatch(/Too many requests/u)
	})

	test('custom endpoints get RateLimit headers and Retry-After on 429', async () => {
		const { api } = app
		const ip = '192.0.2.20'
		const first = await api('GET', '/search?q=x', { ip })
		expect(first.status).toBe(200)
		expect(first.headers.get('ratelimit-limit')).toBe(String(RULES.search.limit))
		expect(first.headers.get('ratelimit-remaining')).toBe(String(RULES.search.limit - 1))
		for (let i = 1; i < RULES.search.limit; i += 1) {
			await api('GET', '/search?q=x', { ip })
		}
		const limited = await api('GET', '/search?q=x', { ip })
		expect(limited.status).toBe(429)
		expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
		expect(limited.headers.get('ratelimit-remaining')).toBe('0')
	})
})
