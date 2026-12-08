import type { KVCommand } from '../drivers/types.js'
import { decodeValue } from '../drivers/types.js'
import { chunk, MGET_CHUNK, mgetCommand, parseManifest, PRUNE_CHUNK } from './commands.js'
import type { Doc, Req, StoreContext } from './context.js'
import { remember } from './context.js'
import { KVQueryError } from './errors.js'
import { guardedCleanup, manifestGuard, unchangedGuard } from './guard.js'

/**
 * @description Commands removing every index entry (and the manifest) of a document whose value is
 * gone, from its stored manifest `raw`.
 */
export const staleCommands = (ctx: StoreContext, id: string, raw: unknown): KVCommand[] => {
	const manifest = parseManifest(raw)
	return [
		...manifest.s.map((key): KVCommand => ['srem', key, id]),
		...manifest.z.map((key): KVCommand => ['zrem', key, id]),
		['zrem', ctx.keys.all(ctx.slug), id],
		['zrem', ctx.keys.expiry(ctx.slug), id],
		...ctx.options.indexes
			.filter((idx) => idx.type === 'range')
			.map((idx): KVCommand => ['zrem', ctx.keys.range(ctx.slug, idx.field), id]),
		['del', ctx.keys.manifest(ctx.slug, id)],
	]
}

/**
 * @description Removes index entries of documents whose value is gone (expired or evicted). Ids
 * recreated (or whose manifest changed) since they were found missing are skipped.
 */
export const cleanupMissing = async (ctx: StoreContext, ids: string[]): Promise<void> => {
	if (ids.length === 0) {
		return
	}
	const results = (await ctx.driver.exec(
		chunk(ids, MGET_CHUNK).map((c) => mgetCommand(c.map((id) => ctx.keys.manifest(ctx.slug, id)))),
	)) as unknown[][]
	const manifests = new Map(results.flat().map((raw, i) => [ids[i], raw]))
	await guardedCleanup(ctx, ids, {
		commands: (id) => staleCommands(ctx, id, manifests.get(id)),
		guards: (id) => [unchangedGuard(ctx, id, null), manifestGuard(ctx, id, manifests.get(id))],
	})
}

/**
 * @description Loads documents by id in one round trip, preserving order and dropping (and
 * cleaning up) expired ones.
 */
export const load = async (ctx: StoreContext, ids: string[], req?: Req): Promise<Doc[]> => {
	if (ids.length === 0) {
		return []
	}
	const chunks = chunk(ids, MGET_CHUNK)
	const results = (await ctx.driver.exec(
		chunks.map((part) => mgetCommand(part.map((id) => ctx.keys.doc(ctx.slug, id)))),
	)) as unknown[][]
	const out: Doc[] = []
	const missing: string[] = []
	for (const [c, part] of chunks.entries()) {
		for (const [j, id] of part.entries()) {
			const value = results[c]?.[j]
			if (value === null || value === undefined) {
				missing.push(id)
			} else {
				const doc = decodeValue(value)
				if (doc && typeof doc === 'object') {
					out.push(doc as Doc)
				}
			}
		}
	}
	// At most one chunk per load, so a read never waits on a big cleanup
	await cleanupMissing(ctx, missing.slice(0, PRUNE_CHUNK))
	remember(ctx.slug, req, out)
	return out
}

export const allIDs = async (ctx: StoreContext): Promise<string[]> => {
	const [ids] = (await ctx.driver.exec([
		['zrange', ctx.keys.all(ctx.slug), 0, -1, { rev: true }],
	])) as [string[]]
	return ids
}

export const guardScan = (ctx: StoreContext, n: number) => {
	if (n > ctx.options.maxScan) {
		throw new KVQueryError(
			`query on "${ctx.slug}" would load ${n} documents (maxScan ${ctx.options.maxScan}); add an index for the queried fields`,
		)
	}
}
