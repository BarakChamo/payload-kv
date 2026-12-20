import type { CollectionConfig } from 'payload'

import type { KVDriver } from '../../src/drivers/types.js'
import { getKV, kvSet, kvSetHas } from '../../src/index.js'
import type { TestContext } from './payload.js'

/** @description Count-synced sets: `likes` indexed, `fans` not. */
export const Episodes: CollectionConfig = {
	slug: 'episodes',
	fields: [
		{ name: 'title', type: 'text' },
		kvSet({ name: 'likes', index: true, sync: { mode: 'count' } }),
		kvSet({ name: 'fans', sync: { mode: 'count' } }),
		kvSetHas({ name: 'likedByMe', set: 'likes' }),
	],
}

const O = { overrideAccess: true } as const
export const FIELDS = ['likes', 'fans'] as const
/** @description The fixture slug, untyped (generated types only know the shared collections). */
export const SLUG = 'episodes' as never

/** @description Helpers for the `episodes` fixture, bound to the suite's Payload. */
export const countSyncTools = (context: () => TestContext) => {
	const k = (kind: 'b' | 'f', id: number | string, field: string) =>
		`${context().prefix}:v1:${kind}:episodes:${id}:${field}`

	const raw = async (id: number | string) =>
		(await context().payload.db.findOne({
			collection: SLUG,
			where: { id: { equals: id } },
		})) as Record<string, unknown>

	/** @description An episode whose `likes` and `fans` each hold `n` members. */
	const episode = async (n: number) => {
		const t = context()
		const doc = (await t.payload.create({
			collection: SLUG,
			data: { title: 'E' } as never,
			...O,
		})) as { id: number | string }
		const kv = getKV(t.payload)
		for (const field of FIELDS) {
			for (let i = 0; i < n; i += 1) {
				await kv.add({ collection: 'episodes', field, id: doc.id, member: `u${i}`, ...O })
			}
		}
		return doc.id
	}

	/** @description Loses every KV key of the episode, as a Redis flush would. */
	const wipe = async (id: number | string) => {
		const t = context()
		await t.driver.exec([
			['del', ...FIELDS.flatMap((f) => [k('f', id, f), k('b', id, f)])],
			['zrem', `${t.prefix}:v1:i:episodes:likes`, String(id)],
		])
	}

	const read = async (id: number | string) =>
		context().payload.findByID({ collection: SLUG, id, ...O }) as unknown as Promise<
			Record<string, unknown>
		>

	/** @description Both counts straight from KV (`kv.get` has no snapshot to restore from). */
	const counts = async (id: number | string) => {
		const kv = getKV(context().payload)
		const [likes, fans] = await Promise.all(
			FIELDS.map(async (field) => kv.get({ collection: 'episodes', field, id, ...O })),
		)
		return { fans, likes }
	}

	const indexScore = async (id: number | string) => {
		const t = context()
		const [score] = await t.driver.exec([['zscore', `${t.prefix}:v1:i:episodes:likes`, String(id)]])
		return score
	}

	/** @description An episode with `n` members per set, synced, then wiped from KV. */
	const lost = async (n: number) => {
		const id = await episode(n)
		await getKV(context().payload).sync()
		await wipe(id)
		return id
	}

	/** @description Runs `fn` just before the next `set_base` script is sent. Returns the undo. */
	const beforeSetBase = (fn: () => Promise<unknown>) => {
		const driver = context().driver as { exec: KVDriver['exec'] }
		const { exec } = driver
		let ran = false
		driver.exec = async (cmds, options) => {
			if (!ran && cmds.some((c) => c[0] === 'script' && c[1] === 'set_base')) {
				ran = true
				await fn()
			}
			return exec.call(driver, cmds, options)
		}
		return () => {
			driver.exec = exec
		}
	}

	return { beforeSetBase, counts, episode, indexScore, k, lost, raw, read, wipe }
}
