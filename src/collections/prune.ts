import { decodeValue } from '../drivers/types.js'
import { defined } from '../utils/invariant.js'
import { PRUNE_CHUNK, WRITE_ATTEMPTS } from './commands.js'
import type { Doc, StoreContext } from './context.js'
import { guarded, guardedCleanup, unchangedGuard } from './guard.js'
import { deleteCommands, indexCommands } from './indexes.js'
import { allIDs, cleanupMissing, load } from './load.js'

/** @description Cleans up one batch of expired documents; returns how many ids it handled. */
const pruneRound = async (ctx: StoreContext): Promise<number> => {
	const [ids] = (await ctx.driver.exec([
		[
			'zrangebyscore',
			ctx.keys.expiry(ctx.slug),
			'-inf',
			Date.now(),
			{ count: PRUNE_CHUNK, offset: 0 },
		],
	])) as [string[]]
	if (ids.length === 0) {
		return 0
	}
	const [values] = (await ctx.driver.exec([
		['mget', ...ids.map((id) => ctx.keys.doc(ctx.slug, id))],
	])) as [unknown[]]
	const stored = new Map(ids.map((id, i) => [id, decodeValue(values[i]) as Doc | null | undefined]))
	const gone = ids.filter((id) => !stored.get(id))
	// Keys that have not been evicted yet: delete them now, unless updated since they were read
	const still = ids.filter((id) => stored.get(id))
	await guardedCleanup(ctx, still, {
		commands: (id) => deleteCommands(ctx, defined(stored.get(id), `stored ${id}`)),
		guards: (id) => [unchangedGuard(ctx, id, stored.get(id) ?? null)],
	})
	await cleanupMissing(ctx, gone)
	return ids.length
}

/**
 * @description Cleans index entries of expired documents, `PRUNE_CHUNK` at a time. Returns how many were
 * removed. `rounds` bounds the work (reads call it with 1 so a page load never waits on a big
 * cleanup; the prune job and `getKV(payload).prune()` run until done).
 */
export const prune = async (ctx: StoreContext, rounds = Infinity): Promise<number> => {
	let removed = 0
	for (let round = 0; round < rounds; round += 1) {
		const handled = await pruneRound(ctx)
		removed += handled
		if (handled < PRUNE_CHUNK) {
			break
		}
	}
	return removed
}

const INDEX_KEY = /^[ejmz]:/u

/**
 * @description Writes the index entries of a batch, guarded on each document being stored as loaded:
 * an update landing in between (which writes only its diff) would otherwise leave the old entries.
 */
const reindexBatch = async (ctx: StoreContext, ids: string[]): Promise<number> => {
	let docs = await load(ctx, ids)
	for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
		const guards = docs.map((doc) => unchangedGuard(ctx, doc.id, doc))
		const commands = docs.flatMap((doc) => indexCommands(ctx, doc))
		const failed = new Set(await guarded(ctx, guards, commands))
		if (failed.size === 0) {
			return docs.length
		}
		// Nothing was written: reload only the documents that changed
		const changed = docs.filter((_, i) => failed.has(i)).map((doc) => doc.id)
		docs = [...docs.filter((_, i) => !failed.has(i)), ...(await load(ctx, changed))]
	}
	throw new Error(`[payload-kv] "${ctx.slug}" documents kept changing during reindex; try again`)
}

/**
 * @description Rebuilds every index of the collection from the stored documents (after adding an index, a
 * kvJoin, or upgrading). Documents themselves are not rewritten.
 */
export const reindex = async (ctx: StoreContext): Promise<{ documents: number }> => {
	const prefix = ctx.keys.collectionPrefix(ctx.slug)
	// Only index keys (`e:` / `z:` / `j:` / `m:` directly after the prefix), never documents
	const keys = await ctx.driver.keys(prefix)
	const stale = keys.filter((k) => INDEX_KEY.test(k.slice(prefix.length)))
	for (let i = 0; i < stale.length; i += 500) {
		await ctx.driver.exec([['del', ...stale.slice(i, i + 500)]])
	}
	const ids = await allIDs(ctx)
	let documents = 0
	for (let i = 0; i < ids.length; i += 200) {
		documents += await reindexBatch(ctx, ids.slice(i, i + 200))
	}
	return { documents }
}
