import type { KVCommand } from '../drivers/types.js'
import { decodeValue } from '../drivers/types.js'
import { chunk, groupCommands, MGET_CHUNK, mgetCommand, parseManifest } from './commands.js'
import type { Doc, Req, StoreContext } from './context.js'
import { remember } from './context.js'
import { KVQueryError } from './errors.js'

/** @description Removes index entries of documents whose value is gone (expired or evicted). */
export const cleanupMissing = async (ctx: StoreContext, ids: string[]): Promise<void> => {
	if (ids.length === 0) {
		return
	}
	const results = (await ctx.driver.exec(
		chunk(ids, MGET_CHUNK).map((c) => mgetCommand(c.map((id) => ctx.keys.manifest(ctx.slug, id)))),
	)) as unknown[][]
	const manifests = results.flat()
	const cmds: KVCommand[] = []
	for (const [i, id] of ids.entries()) {
		const manifest = parseManifest(manifests[i])
		for (const key of manifest.s) {
			cmds.push(['srem', key, id])
		}
		for (const key of manifest.z) {
			cmds.push(['zrem', key, id])
		}
		cmds.push(['zrem', ctx.keys.all(ctx.slug), id], ['zrem', ctx.keys.expiry(ctx.slug), id])
		for (const idx of ctx.options.indexes) {
			if (idx.type === 'range') {
				cmds.push(['zrem', ctx.keys.range(ctx.slug, idx.field), id])
			}
		}
		cmds.push(['del', ctx.keys.manifest(ctx.slug, id)])
	}
	await ctx.driver.exec(groupCommands(cmds), { atomic: true })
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
	if (missing.length > 0) {
		await cleanupMissing(ctx, missing)
	}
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
