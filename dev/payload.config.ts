import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { buildConfig } from 'payload'
import { getKV, kvPlugin } from 'payload-kv'

import { Posts, Presence, Reservations, Users } from '../test/helpers/collections.js'
import { devUser } from './helpers/credentials.js'
import { devDriver } from './helpers/driver.js'
import { loadDevEnv } from './helpers/env.js'

// Not import.meta.dirname: Next.js (Turbopack) leaves it undefined when it bundles this config.
// Nor `new URL('.', import.meta.url)`, which Turbopack tries to resolve as a module.
const dirname = path.dirname(fileURLToPath(import.meta.url))

const env = loadDevEnv(path.resolve(dirname, '../.env'))
env.ROOT_DIR ??= dirname
// The dev KV store is kept and reset with the SQLite file (`dev.db` → `dev.db-kv.json`)
const kvFile = path.resolve(dirname, `${env.DEV_DB_FILE ?? 'dev.db'}-kv.json`)

/**
 * @description Local development / e2e config — no containers needed:
 *
 * - SQLite file database (dev/dev.db)
 * - KV: Upstash when configured, otherwise in-memory (see helpers/driver.ts) Demo: posts with KV
 *   views/likes/comments, KV-only reservations (15 min TTL) and presence.
 */
export default buildConfig({
	admin: {
		autoLogin:
			env.DEV_AUTOLOGIN === '0' ? false : { email: devUser.email, password: devUser.password },
		importMap: { baseDir: path.resolve(dirname) },
		user: 'users',
	},
	collections: [
		{ ...Users, admin: { useAsTitle: 'email' } },
		{
			...Posts,
			admin: { defaultColumns: ['title', 'views', 'likes', 'category'], useAsTitle: 'title' },
		},
		Reservations,
		Presence,
	],
	db: sqliteAdapter({
		client: {
			url: env.DATABASE_URL ?? `file:${path.resolve(dirname, env.DEV_DB_FILE ?? 'dev.db')}`,
		},
	}),
	onInit: async (payload) => {
		const O = { overrideAccess: true } as const
		const { totalDocs } = await payload.count({
			collection: 'users',
			where: { email: { equals: devUser.email } },
			...O,
		})
		if (!totalDocs) {
			await payload.create({
				collection: 'users',
				data: { ...devUser, role: 'admin' } as never,
				...O,
			})
		}
		const posts = await payload.find({ collection: 'posts', limit: 0, pagination: false, ...O })
		if (posts.totalDocs > 0) {
			return
		}
		const kv = getKV(payload)
		const seed = [
			{ category: 'news', title: 'Launch day', views: 120 },
			{ category: 'tech', title: 'Counting things fast', views: 450 },
			{ category: 'life', title: 'Weekend notes', views: 30 },
		]
		for (const item of seed) {
			const post = await payload.create({
				collection: 'posts',
				data: { category: item.category, title: item.title } as never,
				...O,
			})
			await kv.incr({ by: item.views, collection: 'posts', field: 'views', id: post.id, ...O })
			await kv.push({
				collection: 'posts',
				field: 'comments',
				id: post.id,
				item: { author: 'dev', body: `Hello ${item.title}` },
				...O,
			})
		}
	},
	plugins: [
		kvPlugin({
			driver: devDriver(kvFile),
			prefix: env.KV_PREFIX ?? 'pkvdev',
		}),
	],
	secret: env.PAYLOAD_SECRET ?? 'dev-secret-change-me',
	telemetry: false,
	typescript: { outputFile: path.resolve(dirname, 'payload-types.ts') },
})
