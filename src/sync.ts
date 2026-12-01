import type { Payload, PayloadRequest } from 'payload'

import type { KVCommand } from './drivers/types.js'
import type { KVService } from './service.js'
import type { KVFieldDef } from './types.js'

import { isSynced, snapshotName } from './fields.js'
import { CONTEXT_SYNC } from './types.js'

/** Runs `fn` over `items` with at most `limit` in flight. */
const pool = async <T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> => {
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      await fn(items[next++]!)
    }
  })
  await Promise.all(workers)
}

/**
 * Write-behind: copies dirty KV values into their database snapshot columns.
 *
 * Each KV write adds the document id to a per-field dirty set. Per collection, a sync round:
 *  1. pops a batch of dirty ids from every synced field (SPOP — atomic, no double processing)
 *  2. reads every synced field of those documents in one pipeline
 *  3. reads their `updatedAt` in one database query (a snapshot is not an edit, so it is kept)
 *  4. writes one update per document with all its snapshot columns, `concurrency` at a time
 * Ids whose update fails are put back into the dirty sets for the next run.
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
    const syncedDefs = [...defs.values()].filter(isSynced)
    if (!syncedDefs.length) {
      continue
    }
    fields += syncedDefs.length
    for (;;) {
      const popped = (await service.driver.exec(
        syncedDefs.map((def) => ['spop', service.keys.dirty(slug, def.name), batchSize] as KVCommand),
      )) as string[][]
      const dirtyBy = new Map<string, KVFieldDef[]>()
      popped.forEach((ids, i) => {
        for (const id of ids ?? []) {
          dirtyBy.set(id, [...(dirtyBy.get(id) ?? []), syncedDefs[i]!])
        }
      })
      if (!dirtyBy.size) {
        break
      }
      const ids = [...dirtyBy.keys()]
      // through the read batcher: GETs of all documents merge into one MGET
      const values = await Promise.all(
        ids.flatMap((id) => syncedDefs.map((def) => service.batcher.load(service.snapshotCommand(slug, id, def)!))),
      )

      const existing = await payload.db.find({
        collection: slug as never,
        limit: 0,
        pagination: false,
        req,
        select: { updatedAt: true },
        where: { id: { in: ids.map((id) => service.castID(slug, id)) } },
      } as never)
      const updatedAt = new Map((existing.docs as { id: number | string; updatedAt?: string }[]).map((d) => [String(d.id), d.updatedAt]))

      const failed: [string, KVFieldDef[]][] = []
      await pool(ids, concurrency, async (id) => {
        if (!updatedAt.has(id)) {
          return // the document was deleted
        }
        const index = ids.indexOf(id)
        const data: Record<string, unknown> = { updatedAt: updatedAt.get(id) }
        syncedDefs.forEach((def, d) => {
          data[snapshotName(def)] = service.decodeSnapshot(def, values[index * syncedDefs.length + d])
        })
        try {
          await payload.db.updateOne({ id: service.castID(slug, id), collection: slug as never, data, req, returning: false } as never)
          synced += dirtyBy.get(id)!.length
        } catch (error) {
          failed.push([id, dirtyBy.get(id)!])
          payload.logger.warn({ err: error, msg: `[payload-kv] could not sync ${slug}/${id}` })
        }
      })
      if (failed.length) {
        await service.driver.exec(failed.flatMap(([id, ds]) => ds.map((def) => ['sadd', service.keys.dirty(slug, def.name), id] as KVCommand)))
        break // retry those on the next run instead of spinning
      }
      if (popped.every((p) => (p?.length ?? 0) < batchSize)) {
        break
      }
    }
  }
  return { fields, synced }
}
