import type { Config, DatabaseAdapterObj } from 'payload'
import { buildConfig } from 'payload'
import { kvPlugin } from 'payload-kv'
import type { KVDriver } from 'payload-kv'

import { DeviceSessions, Users } from './collections.js'
import { withDevice } from './devices.js'

/**
 * @description The example's Payload config. `db` and `driver` are parameters so the same config runs
 * in production (Postgres + Upstash, see `payload.config.ts`) and in the tests (SQLite + memory).
 */
export const deviceLimitsConfig = async ({
	db,
	driver,
	...rest
}: { db: DatabaseAdapterObj; driver: KVDriver } & Partial<Config>) =>
	buildConfig({
		admin: { user: 'users' },
		collections: [Users, DeviceSessions],
		db,
		endpoints: [
			// An app endpoint that only connected devices may call, e.g. starting playback.
			{
				handler: withDevice(async (_req, user) => Response.json({ playing: true, user: user.id })),
				method: 'post',
				path: '/play',
			},
		],
		plugins: [kvPlugin({ driver })],
		secret: process.env.PAYLOAD_SECRET ?? '',
		...rest,
	})
