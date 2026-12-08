import type { Payload } from 'payload'
import { getPayload, handleEndpoints } from 'payload'
import { memoryDriver } from 'payload-kv/memory'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'

import { createTestDatabase } from '../../test/helpers/db.js'
import { destroyPayload } from '../../test/helpers/payload.js'
import { deviceLimitsConfig } from './src/config.js'
import { DEVICE_LIMIT, DEVICE_WINDOW_SECONDS } from './src/devices.js'

const MINUTE = 60_000
const PASSWORD = 'correct horse battery staple'
const START = Date.parse('2026-01-01T12:00:00Z')

let payload: Payload
let cleanupDB: () => Promise<void>
let clock: number
let userSeq: number

/** @description The KV fields this example adds to users. */
type KVUser = {
	devices: { deviceId: string }[]
	lastLoginAt: string
	loginCount: number
}

/** @description What a refused login says about the account's devices. */
type LimitData = {
	devices: { deviceId: string; name: null | string }[]
	limit: number
}

/** @description The parts of a REST response body these tests read. */
type Body = {
	data?: LimitData
	devices?: { current: boolean; deviceId: string }[]
	docs?: { deviceId: string }[]
	errors?: { data?: LimitData }[]
	token?: string
}

type Call = {
	body?: object
	device?: string
	token?: string
}

const api = async (method: string, path: string, { body, device, token }: Call = {}) => {
	const headers: Record<string, string> = {}
	if (body) {
		headers['content-type'] = 'application/json'
	}
	if (device) {
		headers['x-device-id'] = device
		headers['x-device-name'] = `Device ${device}`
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
	return { body: json as Body, status: res.status }
}

/** @description The `data` of a refused request, whether Payload nests it under `errors` or not. */
const errorData = (body: Body): LimitData | undefined => body.errors?.[0]?.data ?? body.data

const login = async (email: string, device: string) =>
	api('POST', '/users/login', { body: { email, password: PASSWORD }, device })

/** @description Signs in on a device and returns its token (fails the test if the login is refused). */
const signIn = async (email: string, device: string): Promise<string> => {
	const res = await login(email, device)
	expect(res).toMatchObject({ status: 200 })
	if (typeof res.body.token !== 'string') {
		throw new TypeError(`login on ${device} returned no token`)
	}
	return res.body.token
}

const advance = (ms: number) => {
	clock += ms
	vi.setSystemTime(clock)
}

const newUser = async () => {
	userSeq += 1
	const email = `user${userSeq}@example.com`
	const user = await payload.create({
		collection: 'users',
		data: { email, password: PASSWORD },
		overrideAccess: true,
	})
	return { email, id: user.id }
}

// @lat: [[tests#Examples#Device limits]]
describe('example: last login + device limits', () => {
	beforeAll(async () => {
		clock = START
		userSeq = 0
		// Only Date is faked: the database, KV TTLs and document expiry all follow this clock
		vi.useFakeTimers({ now: clock, toFake: ['Date'] })
		// TEST_DB: sqlite (default), postgres or mongodb
		const db = await createTestDatabase()
		cleanupDB = db.cleanup
		payload = await getPayload({
			config: deviceLimitsConfig({
				db: db.adapter,
				driver: memoryDriver(),
				secret: 'device-limits-test',
				telemetry: false,
			}),
		})
	})

	// Every test starts with no connected devices
	afterEach(() => {
		advance(2 * DEVICE_WINDOW_SECONDS * 1000)
	})

	afterAll(async () => {
		vi.useRealTimers()
		await destroyPayload(payload)
		await cleanupDB()
	})

	test('records the last login time and a login count in KV', async () => {
		const a = await newUser()
		const b = await newUser()
		await signIn(a.email, 'device-a1')
		advance(5 * MINUTE)
		await signIn(b.email, 'device-b1')
		advance(5 * MINUTE)
		await signIn(a.email, 'device-a1')

		const userA = (await payload.findByID({
			collection: 'users',
			id: a.id,
			overrideAccess: true,
		})) as unknown as KVUser
		expect(userA.lastLoginAt).toBe(new Date(clock).toISOString())
		expect(userA.loginCount).toBe(2)

		// Indexed: sort and filter users by their last login like any other field
		const recent = await payload.find({
			collection: 'users',
			overrideAccess: true,
			sort: '-lastLoginAt',
			where: { lastLoginAt: { greater_than: new Date(clock - 20 * MINUTE).toISOString() } },
		})
		expect(recent.docs.map((u) => u.email).slice(0, 2)).toStrictEqual([a.email, b.email])

		// Clients cannot write it themselves
		const token = await signIn(a.email, 'device-a1')
		const forged = await api('POST', `/users/${a.id}/kv/lastLoginAt/set`, {
			body: { value: '2000-01-01' },
			device: 'device-a1',
			token,
		})
		expect(forged.status).toBe(403)
	})

	test(`allows ${DEVICE_LIMIT} devices and refuses the next one`, async () => {
		const u = await newUser()
		for (const device of ['phone-0001', 'laptop-0001', 'tv-000001']) {
			await signIn(u.email, device)
		}
		const fourth = await login(u.email, 'tablet-0001')
		expect(fourth.status).toBe(403)
		const refusal = errorData(fourth.body)
		expect(refusal?.limit).toBe(DEVICE_LIMIT)
		expect(refusal?.devices).toContainEqual(
			expect.objectContaining({ deviceId: 'phone-0001', name: 'Device phone-0001' }),
		)

		// A device that is already connected can always sign in again
		await signIn(u.email, 'laptop-0001')
		const user = (await payload.findByID({
			collection: 'users',
			id: u.id,
			overrideAccess: true,
		})) as unknown as KVUser
		expect(user.devices.map((d) => d.deviceId).toSorted()).toStrictEqual([
			'laptop-0001',
			'phone-0001',
			'tv-000001',
		])
	})

	test('requires a device id', async () => {
		const u = await newUser()
		const res = await api('POST', '/users/login', { body: { email: u.email, password: PASSWORD } })
		expect(res.status).toBe(400)
	})

	test('logging out frees the slot immediately', async () => {
		const u = await newUser()
		const phone = await signIn(u.email, 'phone-0002')
		await signIn(u.email, 'laptop-0002')
		await signIn(u.email, 'tv-000002')
		const refused = await login(u.email, 'tablet-0002')
		expect(refused.status).toBe(403)

		const logout = await api('POST', '/users/logout', { device: 'phone-0002', token: phone })
		expect(logout.status).toBe(200)
		await signIn(u.email, 'tablet-0002')
	})

	test('a device idle for longer than the window frees its slot and must sign in again', async () => {
		const u = await newUser()
		const phone = await signIn(u.email, 'phone-0003')
		await signIn(u.email, 'laptop-0003')
		const tv = await signIn(u.email, 'tv-000003')

		// The phone keeps playing; the laptop and the TV go quiet
		for (let i = 0; i < 6; i += 1) {
			advance(10 * MINUTE)
			const play = await api('POST', '/play', { device: 'phone-0003', token: phone })
			expect(play.status).toBe(200)
		}
		// 65 minutes after the laptop and TV were last seen
		advance(5 * MINUTE)

		// The window has passed for the idle devices: a new device fits again
		const tablet = await signIn(u.email, 'tablet-0003')
		const list = await api('GET', '/users/devices', { device: 'tablet-0003', token: tablet })
		expect(list.status).toBe(200)
		expect(list.body.devices?.map((d) => [d.deviceId, d.current])).toStrictEqual([
			['tablet-0003', true],
			['phone-0003', false],
		])

		// The TV's token is still valid, but the device is no longer connected
		const stale = await api('POST', '/play', { device: 'tv-000003', token: tv })
		expect(stale.status).toBe(401)
		// Signing in again counts against the limit like any other device (2 connected → fits)
		await signIn(u.email, 'tv-000003')
		const laptop = await login(u.email, 'laptop-0003')
		expect(laptop.status).toBe(403)
	})

	test('heartbeats keep an idle client connected past the window', async () => {
		const u = await newUser()
		const tv = await signIn(u.email, 'tv-000004')
		// 90 minutes with no other activity (the login token itself lasts 2 hours)
		for (let i = 0; i < 3; i += 1) {
			advance(30 * MINUTE)
			const heartbeat = await api('POST', '/users/devices/heartbeat', {
				device: 'tv-000004',
				token: tv,
			})
			expect(heartbeat.status).toBe(200)
		}
		const play = await api('POST', '/play', { device: 'tv-000004', token: tv })
		expect(play.status).toBe(200)
	})

	test('signing out another device kicks it and frees its slot', async () => {
		const u = await newUser()
		const phone = await signIn(u.email, 'phone-0005')
		const laptop = await signIn(u.email, 'laptop-0005')
		await signIn(u.email, 'tv-000005')

		const kick = await api('DELETE', '/users/devices/laptop-0005', {
			device: 'phone-0005',
			token: phone,
		})
		expect(kick).toStrictEqual({ body: { removed: true }, status: 200 })
		const kicked = await api('POST', '/play', { device: 'laptop-0005', token: laptop })
		expect(kicked.status).toBe(401)
		await signIn(u.email, 'tablet-0005')

		// Only devices of your own account
		const other = await newUser()
		const otherToken = await signIn(other.email, 'phone-0006')
		const foreign = await api('DELETE', '/users/devices/phone-0005', {
			device: 'phone-0006',
			token: otherToken,
		})
		expect(foreign.status).toBe(404)
	})

	test('users only see their own device sessions', async () => {
		const alice = await newUser()
		const bob = await newUser()
		await signIn(alice.email, 'alice-phone')
		const bobToken = await signIn(bob.email, 'bob-phone1')
		const seen = await api('GET', '/device-sessions', { device: 'bob-phone1', token: bobToken })
		expect(seen.status).toBe(200)
		expect(seen.body.docs?.map((d) => d.deviceId)).toStrictEqual(['bob-phone1'])
	})
})
