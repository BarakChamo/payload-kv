import type { Payload } from 'payload'
import { getPayload, handleEndpoints } from 'payload'
import { memoryDriver } from 'payload-kv/memory'
import { expect, vi } from 'vitest'

import { createTestDatabase } from '../../test/helpers/db.js'
import { destroyPayload } from '../../test/helpers/payload.js'
import { rateLimitingConfig } from './src/config.js'

export const SECOND = 1000
export const MINUTE = 60 * SECOND
export const PASSWORD = 'correct horse battery staple'

/** @description What a 429 says about the limit that was hit. */
export type LimitData = {
	blockedUntil?: string
	retryAfter?: number
	rule?: string
}

/** @description The parts of a REST response body these tests read. */
export type Body = {
	data?: LimitData
	docs?: { client: string; id: number | string }[]
	errors?: { data?: LimitData }[]
	token?: string
}

type Call = {
	body?: object
	ip?: string
	token?: string
}

type ApiResponse = {
	body: Body
	headers: Headers
	status: number
}

/**
 * @description The `data` of a 429, whether it came from a hook (Payload's error format) or an
 * endpoint.
 */
export const limitData = (body: Body): LimitData | undefined => body.errors?.[0]?.data ?? body.data

/** @description A running example app with a fake clock, and helpers to call its REST API. */
export type TestApp = {
	/** @description Moves the (faked) clock forward. */
	advance: (ms: number) => void
	api: (method: string, path: string, call?: Call) => Promise<ApiResponse>
	newUser: (role?: string) => Promise<{ email: string; id: number | string }>
	payload: Payload
	/** @description Signs in and returns the token (fails the test if the login is refused). */
	signIn: (email: string, ip?: string) => Promise<string>
	stop: () => Promise<void>
}

/** @description Boots the example on a fresh database and an in-memory KV store. */
export const startTestApp = async (): Promise<TestApp> => {
	// Aligned to the start of a minute and of a 15-minute window, so window maths is easy to follow
	let clock = Date.parse('2026-01-01T12:00:00Z')
	let seq = 0
	vi.useFakeTimers({ now: clock, toFake: ['Date'] })
	// TEST_DB: sqlite (default), postgres or mongodb
	const db = await createTestDatabase()
	const payload = await getPayload({
		config: rateLimitingConfig({
			db: db.adapter,
			driver: memoryDriver(),
			secret: 'rate-limiting-test',
			telemetry: false,
		}),
	})

	const api: TestApp['api'] = async (method, path, { body, ip = '203.0.113.1', token } = {}) => {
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
				...(body ? { body: JSON.stringify(body) } : {}),
				headers,
				method,
			}),
		})
		const json: unknown = await res.json().catch(() => ({}))
		return { body: json as Body, headers: res.headers, status: res.status }
	}

	return {
		advance: (ms) => {
			clock += ms
			vi.setSystemTime(clock)
		},
		api,
		newUser: async (role = 'member') => {
			seq += 1
			const email = `user${seq}@example.com`
			const user = await payload.create({
				collection: 'users',
				data: { email, password: PASSWORD, role } as never,
				overrideAccess: true,
			})
			return { email, id: user.id }
		},
		payload,
		signIn: async (email, ip = `198.51.100.${seq}`) => {
			const res = await api('POST', '/users/login', { body: { email, password: PASSWORD }, ip })
			expect(res).toMatchObject({ status: 200 })
			if (typeof res.body.token !== 'string') {
				throw new TypeError(`login for ${email} returned no token`)
			}
			return res.body.token
		},
		stop: async () => {
			vi.useRealTimers()
			await destroyPayload(payload)
			await db.cleanup()
		},
	}
}
