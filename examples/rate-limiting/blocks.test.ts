import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'

import { BLOCK_SECONDS, RULES } from './src/limits.js'
import type { TestApp } from './test-app.js'
import { limitData, MINUTE, PASSWORD, SECOND, startTestApp } from './test-app.js'

let app: TestApp

/**
 * @description Hits the search endpoint until the client has piled up enough violations to be
 * blocked.
 */
const exhaust = async (ip: string): Promise<void> => {
	for (let i = 0; i < RULES.search.limit + RULES.violations.limit + 1; i += 1) {
		await app.api('GET', '/search?q=x', { ip })
	}
}

// @lat: [[tests#Examples#Escalating blocks]]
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

	test('clients that keep going past the limit are blocked everywhere for a while', async () => {
		const { advance, api, newUser, signIn } = app
		const admin = await newUser('admin')
		const adminToken = await signIn(admin.email, '192.0.2.200')
		const ip = '192.0.2.30'
		// Use up the search limit, then keep going: every rejection counts as a violation
		await exhaust(ip)
		const blocked = await api('GET', '/search?q=x', { ip })
		expect(blocked.status).toBe(429)
		expect(blocked.body.data?.blockedUntil).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
		expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(BLOCK_SECONDS - 60)

		// Blocked from every rule, including sign-in
		const user = await newUser()
		const login = await api('POST', '/users/login', {
			body: { email: user.email, password: PASSWORD },
			ip,
		})
		expect(login.status).toBe(429)

		// Admins see the block in the admin panel / REST
		const blocks = await api('GET', '/rate-limit-blocks', { token: adminToken })
		expect(blocks.body.docs).toStrictEqual([expect.objectContaining({ client: `ip:${ip}` })])
		// Members don't
		const memberToken = await signIn(user.email)
		const asMember = await api('GET', '/rate-limit-blocks', { token: memberToken })
		expect(asMember.status).toBe(403)

		// Deleting the block lifts it right away (the search window itself has slid past by then)
		advance(3 * MINUTE)
		const blockID = String(blocks.body.docs?.[0]?.id)
		const lifted = await api('DELETE', `/rate-limit-blocks/${blockID}`, { token: adminToken })
		expect(lifted.status).toBe(200)
		const search = await api('GET', '/search?q=x', { ip })
		expect(search.status).toBe(200)
	})

	test('blocks end on their own', async () => {
		const { advance, api, payload } = app
		const ip = '192.0.2.40'
		await exhaust(ip)
		const blocked = await api('GET', '/search?q=x', { ip })
		expect(blocked.body.data?.blockedUntil).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
		advance(BLOCK_SECONDS * SECOND + MINUTE)
		const search = await api('GET', '/search?q=x', { ip })
		expect(search.status).toBe(200)
		// The block document expired with it
		const { totalDocs } = await payload.count({
			collection: 'rate-limit-blocks' as never,
			overrideAccess: true,
		})
		expect(totalDocs).toBe(0)
	})

	test('admins can block a client by hand', async () => {
		const { api, newUser, signIn } = app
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
		expect(limitData(res.body)?.blockedUntil).toBe(until)
	})
})
