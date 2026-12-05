import type { Endpoint, PayloadHandler, PayloadRequest } from 'payload'
import { APIError } from 'payload'

import { DeviceNotConnectedError } from './not-connected-error.js'

/** @description How many devices one account may have connected at the same time. */
export const DEVICE_LIMIT = 3
/** @description A device stays connected for this long after its last activity (a rolling window). */
export const DEVICE_WINDOW_SECONDS = 60 * 60
/**
 * @description Clients send a stable, random id per device (e.g. a UUID kept in localStorage or a
 * cookie).
 */
export const DEVICE_HEADER = 'x-device-id'
/** @description Optional human-readable name ("Living room TV"); falls back to the user agent. */
export const DEVICE_NAME_HEADER = 'x-device-name'
/**
 * @description Activity refreshes the window at most this often, so busy clients cost one KV write
 * a minute.
 */
export const TOUCH_INTERVAL_MS = 60_000

export const DEVICE_SESSIONS = 'device-sessions'

export type DeviceSession = {
	deviceId: string
	expiresAt: string
	id: string
	lastSeenAt: string
	name?: null | string
	user: number | string | { id: number | string }
}

type UserLike = {
	id: number | string
}

/**
 * @description 403: the account already has `DEVICE_LIMIT` connected devices. `data.devices` lists
 * them.
 */
export class DeviceLimitError extends APIError {
	public constructor(devices: DeviceSession[]) {
		super(
			`This account is already in use on ${devices.length} devices. Sign out of one of them, or wait for it to go idle.`,
			403,
			{
				devices: devices.map((d) => ({
					deviceId: d.deviceId,
					lastSeenAt: d.lastSeenAt,
					name: d.name ?? null,
				})),
				limit: DEVICE_LIMIT,
			},
			true,
		)
		this.name = 'DeviceLimitError'
	}
}

export const deviceIdFrom = (req: PayloadRequest): null | string => {
	const value = req.headers.get(DEVICE_HEADER)?.trim()
	// Opaque, client-generated id: keep it short and printable
	return value && /^[\w-]{8,128}$/u.test(value) ? value : null
}

const deviceNameFrom = (req: PayloadRequest): null | string =>
	(req.headers.get(DEVICE_NAME_HEADER) ?? req.headers.get('user-agent') ?? '').slice(0, 200) || null

/**
 * @description The account's connected devices, most recently active first. Expired sessions (idle for longer
 * than the window) are already gone: the collection's TTL drops them from every query.
 */
export const connectedDevices = async (
	req: PayloadRequest,
	user: UserLike,
): Promise<DeviceSession[]> => {
	const { docs } = await req.payload.find({
		collection: DEVICE_SESSIONS as never,
		depth: 0,
		limit: 100,
		overrideAccess: true,
		pagination: false,
		req,
		sort: '-lastSeenAt',
		where: { user: { equals: user.id } },
	})
	return docs
}

const findSession = async (
	req: PayloadRequest,
	user: UserLike,
	deviceId: string,
): Promise<DeviceSession | undefined> => {
	// `user` and `deviceId` are both indexed, so this is one SINTER plus one document read
	const { docs } = await req.payload.find({
		collection: DEVICE_SESSIONS as never,
		depth: 0,
		limit: 1,
		overrideAccess: true,
		pagination: false,
		req,
		where: { and: [{ user: { equals: user.id } }, { deviceId: { equals: deviceId } }] },
	})
	return docs[0]
}

/** @description Marks the session active. Updating restarts its TTL (`refreshTTLOnUpdate`). */
const touch = async (
	req: PayloadRequest,
	session: DeviceSession,
	force = false,
): Promise<DeviceSession> => {
	if (!force && Date.now() - Date.parse(session.lastSeenAt) < TOUCH_INTERVAL_MS) {
		return session
	}
	return req.payload.update({
		collection: DEVICE_SESSIONS as never,
		data: { lastSeenAt: new Date().toISOString() } as never,
		depth: 0,
		id: session.id,
		overrideAccess: true,
		req,
	})
}

/**
 * @description Connects `deviceId` to the account, or refreshes it when it is already connected.
 * Throws `DeviceLimitError` when `DEVICE_LIMIT` other devices were active within the window.
 */
export const claimDevice = async (
	req: PayloadRequest,
	user: UserLike,
	deviceId: string,
): Promise<DeviceSession> => {
	const devices = await connectedDevices(req, user)
	const existing = devices.find((d) => d.deviceId === deviceId)
	if (existing) {
		return touch(req, existing, true)
	}
	if (devices.length >= DEVICE_LIMIT) {
		throw new DeviceLimitError(devices)
	}
	return req.payload.create({
		collection: DEVICE_SESSIONS as never,
		data: {
			deviceId,
			lastSeenAt: new Date().toISOString(),
			name: deviceNameFrom(req),
			user: user.id,
		} as never,
		depth: 0,
		overrideAccess: true,
		req,
	})
}

/** @description The signed-in user; throws `DeviceNotConnectedError` for anonymous requests. */
const signedInUser = (req: PayloadRequest): UserLike => {
	if (!req.user) {
		throw new DeviceNotConnectedError()
	}
	return req.user
}

/**
 * @description Checks that the request comes from a connected device and keeps it connected.
 * A device that went idle for longer than the window, or was signed out, must sign in again,
 * which is where the limit is enforced.
 */
export const requireDevice = async (req: PayloadRequest): Promise<DeviceSession> => {
	const user = signedInUser(req)
	const deviceId = deviceIdFrom(req)
	if (!deviceId) {
		throw new DeviceNotConnectedError()
	}
	const session = await findSession(req, user, deviceId)
	if (!session) {
		throw new DeviceNotConnectedError()
	}
	return touch(req, session)
}

/**
 * @description Signs a device out of the account, freeing its slot. Returns whether it was
 * connected.
 */
export const releaseDevice = async (
	req: PayloadRequest,
	user: UserLike,
	deviceId: string,
): Promise<boolean> => {
	const session = await findSession(req, user, deviceId)
	if (!session) {
		return false
	}
	await req.payload.delete({
		collection: DEVICE_SESSIONS as never,
		id: session.id,
		overrideAccess: true,
		req,
	})
	return true
}

const errorResponse = (error: unknown): Response => {
	if (error instanceof APIError) {
		const data: unknown = error.data
		return Response.json({ data, message: error.message }, { status: error.status })
	}
	throw error
}

/** @description An endpoint handler that runs for a signed-in user on a connected device. */
export type DeviceHandler = (req: PayloadRequest, user: UserLike) => Promise<Response>

/** @description Wraps an endpoint handler so it only runs for signed-in users on a connected device. */
export const withDevice =
	(handler: DeviceHandler): PayloadHandler =>
	async (req) => {
		let user: UserLike
		try {
			user = signedInUser(req)
			await requireDevice(req)
		} catch (error) {
			return errorResponse(error)
		}
		return handler(req, user)
	}

/** @description Account endpoints, mounted on the users collection (`/api/users/devices...`). */
export const deviceEndpoints: Endpoint[] = [
	{
		// The account's connected devices; `current` marks the calling device
		handler: withDevice(async (req, user) => {
			const current = deviceIdFrom(req)
			const devices = await connectedDevices(req, user)
			return Response.json({
				devices: devices.map((d) => ({
					current: d.deviceId === current,
					deviceId: d.deviceId,
					expiresAt: d.expiresAt,
					lastSeenAt: d.lastSeenAt,
					name: d.name ?? null,
				})),
				limit: DEVICE_LIMIT,
			})
		}),
		method: 'get',
		path: '/devices',
	},
	{
		// Keep-alive for clients that are open but idle (e.g. a paused player)
		handler: withDevice(async () => Response.json({ ok: true })),
		method: 'post',
		path: '/devices/heartbeat',
	},
	{
		// "sign out of this device" from another device's account page
		handler: withDevice(async (req, user) => {
			const deviceId = req.routeParams?.deviceId
			const removed = typeof deviceId === 'string' && (await releaseDevice(req, user, deviceId))
			return Response.json({ removed }, { status: removed ? 200 : 404 })
		}),
		method: 'delete',
		path: '/devices/:deviceId',
	},
]
