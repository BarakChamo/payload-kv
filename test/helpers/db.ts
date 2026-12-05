import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { DatabaseAdapterObj } from 'payload'

export type TestDB = 'mongodb' | 'postgres' | 'sqlite'

export const testDB = (): TestDB => {
	const value = (process.env.TEST_DB ?? 'sqlite').toLowerCase()
	if (value === 'mongodb' || value === 'mongo') {
		return 'mongodb'
	}
	if (value === 'postgres' || value === 'pg') {
		return 'postgres'
	}
	return 'sqlite'
}

const freePort = async (): Promise<number> =>
	new Promise((resolve, reject) => {
		const srv = createServer()
		srv.listen(0, '127.0.0.1', () => {
			const { port } = srv.address() as { port: number }
			srv.close(() => {
				resolve(port)
			})
		})
		srv.on('error', reject)
	})

/**
 * @description Creates a database adapter backed by a throwaway local database – no containers:
 *
 * - Sqlite: temp file (libsql)
 * - Mongodb: mongodb-memory-server (single-node replica set, so transactions work)
 * - Postgres: embedded-postgres (real Postgres binaries in a temp data dir)
 */
export const createTestDatabase = async (
	kind: TestDB = testDB(),
): Promise<{ adapter: DatabaseAdapterObj; cleanup: () => Promise<void>; kind: TestDB }> => {
	const dir = await mkdtemp(path.join(tmpdir(), `payloadkv-${kind}-`))
	const removeDir = async () => rm(dir, { force: true, recursive: true })

	if (kind === 'mongodb') {
		const { MongoMemoryReplSet } = await import('mongodb-memory-server')
		const { mongooseAdapter } = await import('@payloadcms/db-mongodb')
		const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, dbName: 'payloadkv' } })
		return {
			adapter: mongooseAdapter({ ensureIndexes: true, url: replSet.getUri('payloadkv') }),
			cleanup: async () => {
				await replSet.stop()
				await removeDir()
			},
			kind,
		}
	}

	if (kind === 'postgres') {
		const { default: EmbeddedPostgres } = await import('embedded-postgres')
		const { postgresAdapter } = await import('@payloadcms/db-postgres')
		const port = await freePort()
		const pg = new EmbeddedPostgres({
			databaseDir: path.join(dir, 'data'),
			onError: () => {},
			onLog: () => {},
			password: 'postgres',
			persistent: false,
			port,
			user: 'postgres',
		})
		await pg.initialise()
		await pg.start()
		await pg.createDatabase('payloadkv')
		return {
			adapter: postgresAdapter({
				pool: { connectionString: `postgres://postgres:postgres@127.0.0.1:${port}/payloadkv` },
				push: true,
			}),
			cleanup: async () => {
				await pg.stop()
				await removeDir()
			},
			kind,
		}
	}

	const { sqliteAdapter } = await import('@payloadcms/db-sqlite')
	return {
		adapter: sqliteAdapter({
			client: { url: `file:${path.join(dir, 'test.db')}` },
			push: true,
			transactionOptions: {},
		}),
		cleanup: async () => {
			await removeDir()
		},
		kind,
	}
}
