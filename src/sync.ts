import type { Payload, PayloadRequest } from 'payload'

import type { KVCommand } from './drivers/types.js'
import { isSynced, snapshotName } from './fields.js'
import type { KVService } from './service.js'
import type { KVFieldDef } from './types.js'
import { CONTEXT_SYNC } from './types.js'
import { defined } from './utils/invariant.js'

/** @description Runs `fn` over `items` with at most `limit` in flight. */
const pool = async <T>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<void>,
): Promise<void> => {
	let next = 0
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const item = defined(items[next], 'pool item')
			next += 1
			await fn(item)
		}
	})
	await Promise.all(workers)
}

type SyncContext = {
	batchSize: number
	concurrency: number
	payload: Payload
	req: never
	service: KVService
	slug: string
	syncedDefs: KVFieldDef[]
}

/** @description Groups popped dirty ids by document: which synced fields each one needs. */
const groupDirty = (
	popped: (string[] | null | undefined)[],
	syncedDefs: KVFieldDef[],
): Map<string, KVFieldDef[]> => {
	const dirtyBy = new Map<string, KVFieldDef[]>()
	for (const [i, ids] of popped.entries()) {
		const def = defined(syncedDefs[i], 'synced field definition')
		for (const id of ids ?? []) {
			dirtyBy.set(id, [...(dirtyBy.get(id) ?? []), def])
		}
	}
	return dirtyBy
}

/** @description Reads the `updatedAt` of the documents in one database query. */
const readUpdatedAt = async (
	ctx: SyncContext,
	ids: string[],
): Promise<Map<string, string | undefined>> => {
	const { payload, req, service, slug } = ctx
	const existing = await payload.db.find({
		collection: slug as never,
		limit: 0,
		pagination: false,
		req,
		select: { updatedAt: true },
		where: { id: { in: ids.map((id) => service.castID(slug, id)) } },
	} as never)
	return new Map(
		(existing.docs as { id: number | string; updatedAt?: string }[]).map((d) => [
			String(d.id),
			d.updatedAt,
		]),
	)
}

/**
 * @description Reads the popped documents' synced fields and `updatedAt`, and writes their snapshot
 * columns. Returns the ids whose update failed.
 */
const writeSnapshots = async (
	ctx: SyncContext,
	dirtyBy: Map<string, KVFieldDef[]>,
): Promise<{ failed: [string, KVFieldDef[]][]; synced: number }> => {
	const { concurrency, payload, req, service, slug, syncedDefs } = ctx
	const ids = [...dirtyBy.keys()]
	// Through the read batcher: GETs of all documents merge into one MGET
	const values = await Promise.all(
		ids.flatMap((id) =>
			syncedDefs.map(async (def) =>
				service.batcher.load(
					defined(service.snapshotCommand(slug, id, def), 'snapshot command of a synced field'),
				),
			),
		),
	)
	const updatedAt = await readUpdatedAt(ctx, ids)

	let synced = 0
	const failed: [string, KVFieldDef[]][] = []
	await pool(ids, concurrency, async (id) => {
		if (!updatedAt.has(id)) {
			// The document was deleted
			return
		}
		const index = ids.indexOf(id)
		const data: Record<string, unknown> = { updatedAt: updatedAt.get(id) }
		for (const [d, def] of syncedDefs.entries()) {
			data[snapshotName(def)] = service.decodeSnapshot(def, values[index * syncedDefs.length + d])
		}
		const dirtyDefs = defined(dirtyBy.get(id), 'dirty fields of a popped id')
		try {
			await payload.db.updateOne({
				id: service.castID(slug, id),
				collection: slug as never,
				data,
				req,
				returning: false,
			})
			synced += dirtyDefs.length
		} catch (error) {
			failed.push([id, dirtyDefs])
			payload.logger.warn({ err: error, msg: `[payload-kv] could not sync ${slug}/${id}` })
		}
	})
	return { failed, synced }
}

/** @description Puts popped ids back into their dirty sets, for the next run. */
const putBack = async ({ service, slug }: SyncContext, ids: [string, KVFieldDef[]][]) => {
	if (ids.length > 0) {
		await service.driver.exec(
			ids.flatMap(([id, ds]) =>
				ds.map((def) => ['sadd', service.keys.dirty(slug, def.name), id] as KVCommand),
			),
		)
	}
}

/**
 * @description One sync round of a collection: pops, reads and writes a batch. Returns how many
 * field values were synced and whether the collection is done for this run.
 */
const syncRound = async (ctx: SyncContext): Promise<{ done: boolean; synced: number }> => {
	const { batchSize, service, slug, syncedDefs } = ctx
	const popped = (await service.driver.exec(
		syncedDefs.map((def) => ['spop', service.keys.dirty(slug, def.name), batchSize] as KVCommand),
	)) as (string[] | null | undefined)[]
	const dirtyBy = groupDirty(popped, syncedDefs)
	if (dirtyBy.size === 0) {
		return { done: true, synced: 0 }
	}
	const { failed, synced } = await writeSnapshots(ctx, dirtyBy).catch(async (error: unknown) => {
		// Popped ids are only in memory now: never drop them
		await putBack(ctx, [...dirtyBy])
		throw error
	})
	if (failed.length > 0) {
		await putBack(ctx, failed)
		// Retry those on the next run instead of spinning
		return { done: true, synced }
	}
	return { done: popped.every((p) => (p?.length ?? 0) < batchSize), synced }
}

/**
 * @description Write-behind: copies dirty KV values into their database snapshot columns.
 *
 * Each KV write adds the document id to a per-field dirty set. Per collection, a sync round:
 *
 * 1. Pops a batch of dirty ids from every synced field (SPOP — atomic, no double processing)
 * 2. Reads every synced field of those documents in one pipeline
 * 3. Reads their `updatedAt` in one database query (a snapshot is not an edit, so it is kept)
 * 4. Writes one update per document with all its snapshot columns, `concurrency` at a time Ids whose
 *    update fails are put back into the dirty sets for the next run.
 */
export const syncAll = async (
	payload: Payload,
	service: KVService,
	options: { batchSize?: number; concurrency?: number; req?: Partial<PayloadRequest> } = {},
): Promise<{ fields: number; synced: number }> => {
	const batchSize = options.batchSize ?? service.options.sync?.batchSize ?? 500
	const concurrency = options.concurrency ?? service.options.sync?.concurrency ?? 10
	let synced = 0
	let fields = 0
	const req = { context: { [CONTEXT_SYNC]: true } } as never

	for (const [slug, defs] of service.fields) {
		const syncedDefs = [...defs.values()].filter((def) => isSynced(def))
		fields += syncedDefs.length
		const ctx: SyncContext = { batchSize, concurrency, payload, req, service, slug, syncedDefs }
		let done = syncedDefs.length === 0
		while (!done) {
			const round = await syncRound(ctx)
			synced += round.synced
			;({ done } = round)
		}
	}
	return { fields, synced }
}
