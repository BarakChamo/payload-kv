import { writeFile } from 'node:fs/promises'

import { afterAll, beforeAll, expect, test } from 'vitest'

import type { KVDriver } from '../../src/drivers/types.js'
import { getKV } from '../../src/index.js'
import { defined } from '../../src/utils/invariant.js'
import { setupTestPayload } from '../helpers/payload.js'
import type { TestContext } from '../helpers/payload.js'

let t: TestContext
const O = { overrideAccess: true } as const
const stats = {
	cmds: 0,
	trips: 0,
	byOp: {} as Record<string, number>,
	db: {} as Record<string, number>,
}
const reset = () => {
	stats.cmds = 0
	stats.trips = 0
	stats.byOp = {}
	stats.db = {}
}
const out: string[] = []
const report = (label: string, ms: number) =>
	out.push(
		`${label.padEnd(58)} trips=${String(stats.trips).padStart(4)} cmds=${String(stats.cmds).padStart(5)} db=${JSON.stringify(stats.db)} ops=${JSON.stringify(stats.byOp)} ${ms.toFixed(0)}ms`,
	)
const measure = async (label: string, fn: () => Promise<unknown>) => {
	reset()
	const s = performance.now()
	await fn()
	report(label, performance.now() - s)
}

beforeAll(async () => {
	t = await setupTestPayload()
	const d = t.driver as { exec: KVDriver['exec'] }
	const exec = d.exec.bind(d)
	d.exec = async (cmds, o) => {
		stats.trips += 1
		stats.cmds += cmds.length
		for (const c of cmds) {
			stats.byOp[c[0]] = (stats.byOp[c[0]] ?? 0) + 1
		}
		return exec(cmds, o)
	}
	type DBMethod = (args: { collection?: string } | undefined) => Promise<unknown>
	const db = t.payload.db as unknown as Record<string, DBMethod>
	for (const m of ['find', 'findOne', 'count', 'updateOne', 'create']) {
		const orig = defined(db[m], `db.${m}`).bind(db)
		db[m] = async (a) => {
			if (!a?.collection?.startsWith('payload-')) {
				stats.db[`${m}:${a?.collection}`] = (stats.db[`${m}:${a?.collection}`] ?? 0) + 1
			}
			return orig(a)
		}
	}
	const kv = getKV(t.payload)
	for (let i = 0; i < 100; i += 1) {
		const p = await t.payload.create({
			collection: 'posts',
			data: { title: `P${i}`, score: i },
			...O,
		})
		await kv.incr({ by: i, collection: 'posts', field: 'views', id: p.id, ...O })
		if (i % 3 === 0) {
			await kv.add({ collection: 'posts', field: 'likes', id: p.id, member: 'u1', ...O })
		}
	}
	for (let i = 0; i < 2000; i += 1) {
		await t.payload.create({
			collection: 'reservations',
			data: {
				code: `R${i}`,
				seats: i % 10,
				status: i % 4 ? 'held' : 'confirmed',
				user: i % 2 ? t.users.alice.id : t.users.bob.id,
			} as never,
			...O,
		})
	}
	// Torn down only when setup succeeded
	return async () => t.cleanup()
}, 600_000)

afterAll(async () => {
	await writeFile(process.env.BENCH_OUT ?? 'bench-results.txt', `${out.join('\n')}\n`)
})

// @lat: [[tests#Admin UI and benchmark#Benchmark]]
test('bench', async () => {
	const kv = getKV(t.payload)
	await measure('find posts limit 100 (all KV fields)', async () =>
		t.payload.find({ collection: 'posts', limit: 100, ...O }),
	)
	await measure('find posts limit 100 select {title,views}', async () =>
		t.payload.find({
			collection: 'posts',
			limit: 100,
			select: { title: true, views: true } as never,
			...O,
		}),
	)
	await measure('find posts sort -views limit 10', async () =>
		t.payload.find({
			collection: 'posts',
			limit: 10,
			sort: '-views',
			select: { title: true } as never,
			...O,
		}),
	)
	await measure('find posts where views>90 limit 10', async () =>
		t.payload.find({
			collection: 'posts',
			limit: 10,
			where: { views: { greater_than: 90 } },
			select: { title: true } as never,
			...O,
		}),
	)
	await measure('find posts where views<5 (not_in path) limit 10', async () =>
		t.payload.find({
			collection: 'posts',
			limit: 10,
			where: { views: { less_than: 5 } },
			select: { title: true } as never,
			...O,
		}),
	)
	await measure('users find depth 1 (kvJoin, overrideAccess)', async () =>
		t.payload.find({ collection: 'users', depth: 1, limit: 10, ...O }),
	)
	await measure('users find depth 0 as alice (kvJoin + Where access)', async () => {
		const res = await t.api('GET', '/users?depth=0&limit=10', { as: 'alice' })
		return res.json()
	})
	await measure('reservations list default (2000 docs)', async () =>
		t.payload.find({ collection: 'reservations', limit: 10, ...O }),
	)
	await measure('reservations count (no where)', async () =>
		t.payload.count({ collection: 'reservations', ...O }),
	)
	await measure('reservations status=held limit 10 (eq index)', async () =>
		t.payload.find({
			collection: 'reservations',
			limit: 10,
			where: { status: { equals: 'held' } },
			...O,
		}),
	)
	await measure('reservations status=held & seats=3 limit 10', async () =>
		t.payload.find({
			collection: 'reservations',
			limit: 10,
			where: { status: { equals: 'held' }, seats: { equals: 3 } },
			...O,
		}),
	)
	await measure('reservations list as alice (Where access) limit 10', async () => {
		const res = await t.api('GET', '/reservations?limit=10', { as: 'alice' })
		return res.json()
	})
	const firstReservation = await t.payload.find({ collection: 'reservations', limit: 1, ...O })
	const r = defined(firstReservation.docs[0], 'a seeded reservation')
	await measure('reservations findByID', async () =>
		t.payload.findByID({ collection: 'reservations', id: r.id, ...O }),
	)
	await measure('reservations update by id', async () =>
		t.payload.update({ collection: 'reservations', id: r.id, data: { seats: 9 }, ...O }),
	)
	const firstPost = await t.payload.find({ collection: 'posts', limit: 1, ...O })
	const p = defined(firstPost.docs[0], 'a seeded post')
	await measure('kv.incr local (overrideAccess)', async () =>
		kv.incr({ collection: 'posts', field: 'views', id: p.id, ...O }),
	)
	await measure('REST incr as editor', async () =>
		t.api('POST', `/posts/${p.id}/kv/views/incr`, { as: 'editor', body: { by: 1 } }),
	)
	await measure('REST toggle like as alice', async () =>
		t.api('POST', `/posts/${p.id}/kv/likes/toggle`, { as: 'alice' }),
	)
	await measure('sync (100 dirty views)', async () => kv.sync())
	const all = await t.payload.find({
		collection: 'posts',
		limit: 100,
		context: { skipKV: true },
		...O,
	})
	const ids = all.docs.map((doc) => doc.id)
	const many = { collection: 'posts', ids } as const
	await measure('kv.getMany 100 posts (overrideAccess)', async () =>
		kv.getMany({ ...many, field: 'views', ...O }),
	)
	await measure('kv.getMany 100 posts as alice (access enforced)', async () =>
		kv.getMany({ ...many, field: 'views', overrideAccess: false, user: t.users.alice as never }),
	)
	await measure('kv.hasMany 100 posts (overrideAccess)', async () =>
		kv.hasMany({ ...many, field: 'likes', member: 'u1', ...O }),
	)
	await measure('kv.has x100 concurrently', async () =>
		Promise.all(
			ids.map(async (id) =>
				kv.has({ collection: 'posts', field: 'likes', id, member: 'u1', ...O }),
			),
		),
	)
	await measure('kv.pipeline incr + incr + add', async () =>
		kv.pipeline(
			[
				{ collection: 'posts', field: 'views', id: p.id, op: 'incr' },
				{ collection: 'posts', field: 'views', id: defined(ids[1], 'a second post'), op: 'incr' },
				{ collection: 'posts', field: 'likes', id: p.id, member: 'u2', op: 'add' },
			],
			O,
		),
	)
	expect(1).toBe(1)
}, 600_000)
