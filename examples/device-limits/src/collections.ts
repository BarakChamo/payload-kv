import type { Access, CollectionConfig, PayloadRequest } from 'payload'
import { APIError } from 'payload'
import { getKV, kvCounter, kvJoin, kvValue } from 'payload-kv'

import {
	claimDevice,
	DEVICE_SESSIONS,
	DEVICE_WINDOW_SECONDS,
	deviceEndpoints,
	deviceIdFrom,
	releaseDevice,
} from './devices.js'

type User = {
	id: number | string
	role?: string
}

const isAdmin = (user: unknown): boolean => (user as User | null)?.role === 'admin'

/** @description Admins see everything; users see their own records (`field` points at the user). */
const adminOrOwn =
	(field: string): Access =>
	({ req }) => {
		if (!req.user) {
			return false
		}
		return isAdmin(req.user) ? true : { [field]: { equals: req.user.id } }
	}

export const Users: CollectionConfig = {
	slug: 'users',
	access: {
		admin: ({ req }) => isAdmin(req.user),
		read: adminOrOwn('id'),
	},
	admin: { defaultColumns: ['email', 'lastLoginAt', 'loginCount'], useAsTitle: 'email' },
	auth: true,
	endpoints: deviceEndpoints,
	hooks: {
		// Runs after the password check: refuse a new device when the account is at its limit.
		beforeLogin: [
			async ({ req, user }: { req: PayloadRequest; user: User }) => {
				const deviceId = deviceIdFrom(req)
				if (!deviceId) {
					throw new APIError('Missing or invalid x-device-id header.', 400, undefined, true)
				}
				await claimDevice(req, user, deviceId)
				return user
			},
		],
		// Record the login in KV: no database write on the users table, even for very active accounts.
		afterLogin: [
			async ({ req, user }: { req: PayloadRequest; user: User }) => {
				const kv = getKV(req.payload)
				await Promise.all([
					kv.set({
						collection: 'users',
						field: 'lastLoginAt',
						id: user.id,
						overrideAccess: true,
						req,
						value: new Date().toISOString(),
					}),
					kv.incr({
						collection: 'users',
						field: 'loginCount',
						id: user.id,
						overrideAccess: true,
						req,
					}),
				])
				return user
			},
		],
		// Logging out frees the device's slot right away instead of waiting for it to go idle.
		afterLogout: [
			async ({ req }) => {
				const deviceId = deviceIdFrom(req)
				if (req.user && deviceId) {
					await releaseDevice(req, req.user, deviceId)
				}
			},
		],
	},
	fields: [
		{
			name: 'role',
			type: 'select',
			defaultValue: 'member',
			options: ['admin', 'member'],
			saveToJWT: true,
		},
		// Stored in KV, but readable, sortable and filterable like a normal field:
		//   payload.find({ collection: 'users', sort: '-lastLoginAt' })
		//   payload.find({ collection: 'users', where: { lastLoginAt: { less_than: thirtyDaysAgo } } })
		kvValue({
			name: 'lastLoginAt',
			type: 'date',
			admin: { readOnly: true },
			index: true,
			writeAccess: () => false,
		}),
		kvCounter({ name: 'loginCount', admin: { readOnly: true }, writeAccess: () => false }),
		// The account's connected devices, from the KV collection below.
		kvJoin({
			name: 'devices',
			collection: DEVICE_SESSIONS,
			limit: 10,
			on: 'user',
			sort: '-lastSeenAt',
		}),
	],
}

/**
 * @description One document per connected device, stored only in KV. Each document expires
 * `DEVICE_WINDOW_SECONDS` after it was last updated, so an idle device frees its slot on its own.
 */
export const DeviceSessions: CollectionConfig = {
	slug: DEVICE_SESSIONS,
	access: {
		// Sessions are created and refreshed by the hooks above (overrideAccess), never by clients
		create: () => false,
		delete: adminOrOwn('user'),
		read: adminOrOwn('user'),
		update: () => false,
	},
	admin: { defaultColumns: ['name', 'user', 'lastSeenAt', 'expiresAt'], useAsTitle: 'name' },
	custom: {
		kv: {
			indexes: ['user', 'deviceId', 'lastSeenAt'],
			refreshTTLOnUpdate: true,
			ttl: DEVICE_WINDOW_SECONDS,
		},
	},
	fields: [
		{ name: 'user', type: 'relationship', relationTo: 'users', required: true },
		{ name: 'deviceId', type: 'text', required: true },
		{ name: 'name', type: 'text' },
		{ name: 'lastSeenAt', type: 'date', required: true },
	],
}
