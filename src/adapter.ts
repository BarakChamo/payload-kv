import type { BaseDatabaseAdapter, DatabaseAdapterObj, Payload, PayloadRequest } from 'payload'

import type { KVCommand } from './drivers/types.js'
import type { KVService } from './service.js'
import type { KVFieldDef } from './types.js'

import { KVCollectionStore } from './collections/store.js'
import { encodeValue } from './drivers/types.js'
import { isSynced, refStorageName, snapshotName } from './fields.js'

type AnyArgs = Record<string, any> & { collection?: string; req?: Partial<PayloadRequest> }
type Method = (this: BaseDatabaseAdapter, args: AnyArgs) => Promise<any>

/**
 * Wraps the user's database adapter:
 *  - collections stored in KV are routed to a KVCollectionStore and hidden from the SQL/Mongo schema
 *  - `kvValue` writes on database documents are applied to KV after the transaction commits
 */
export const wrapDatabaseAdapter = (inner: DatabaseAdapterObj, service: KVService): DatabaseAdapterObj => ({
  ...inner,
  init: (initArgs: { payload: Payload }) => {
    const adapter = inner.init(initArgs) as BaseDatabaseAdapter
    patchAdapter(adapter, initArgs.payload, service)
    return adapter
  },
})

const patchAdapter = (adapter: BaseDatabaseAdapter, payload: Payload, service: KVService) => {
  const a = adapter as unknown as Record<string, unknown>
  const stores = new Map<string, KVCollectionStore>()
  for (const [slug, options] of service.collections) {
    stores.set(slug, new KVCollectionStore(service, options))
  }
  service.payload = payload
  ;(service as unknown as { stores: Map<string, KVCollectionStore> }).stores = stores

  // Hide KV collections from schema building (drizzle tables / mongoose models).
  const originalInit = adapter.init
  if (typeof originalInit === 'function') {
    adapter.init = async function (this: BaseDatabaseAdapter, ...rest: unknown[]) {
      const all = payload.config.collections
      payload.config.collections = all.filter((c) => !stores.has(c.slug))
      try {
        return await (originalInit as (...a: unknown[]) => Promise<void>).apply(this, rest)
      } finally {
        payload.config.collections = all
      }
    } as typeof adapter.init
  }

  const route = (name: string, kv: (store: KVCollectionStore, args: AnyArgs) => Promise<unknown>) => {
    const original = a[name] as Method | undefined
    if (typeof original !== 'function') {
      return
    }
    a[name] = function (this: BaseDatabaseAdapter, args: AnyArgs) {
      const store = args?.collection ? stores.get(args.collection) : undefined
      return store ? kv(store, args) : original.call(this, args)
    }
  }

  route('find', (s, args) => s.find(args as never))
  route('findOne', (s, args) => s.findOne(args as never))
  route('count', (s, args) => s.count(args as never))
  route('findDistinct', (s, args) => s.findDistinct(args as never))
  route('create', (s, args) => s.create(args as never))
  route('updateOne', (s, args) => s.updateOne(args as never))
  route('updateMany', (s, args) => s.updateMany(args as never))
  route('upsert', (s, args) => s.upsert(args as never))
  route('deleteOne', (s, args) => s.deleteOne(args as never))
  route('deleteMany', (s, args) => s.deleteMany(args as never))
  route('queryDrafts', (s, args) => s.find(args as never))
  route('findDocumentLocks' as never, async () => ({ docs: [] }))

  // Database collections with KV fields:
  //  - kvValue values in written data are applied to KV (after commit)
  //  - kvRef ids are exposed from their storage column; snapshots are remembered for hydration
  const capture = (name: string, writes: boolean) => {
    const original = a[name] as Method | undefined
    if (typeof original !== 'function') {
      return
    }
    a[name] = async function (this: BaseDatabaseAdapter, args: AnyArgs) {
      const result = await original.call(this, args)
      const defs = args?.collection ? service.fields.get(args.collection) : undefined
      if (!defs || !result) {
        return result
      }
      const docs = (
        Array.isArray(result) ? result : Array.isArray((result as { docs?: unknown }).docs) ? (result as { docs: unknown[] }).docs : [result]
      ) as Record<string, unknown>[]
      mapReadDocs(service, args.collection!, defs, docs, args.req)
      if (writes && args.data) {
        await applyDocumentWrites(service, args.collection!, defs, docs as { id?: number | string }[], args.data, args.req)
      }
      return result
    }
  }
  capture('create', true)
  capture('updateOne', true)
  capture('updateMany', true)
  capture('upsert', true)
  capture('find', false)
  capture('findOne', false)
  capture('queryDrafts', false)
  capture('deleteOne', false)
  capture('createVersion', false)
  capture('updateVersion', false)
  capture('findVersions', false)

  // a write may change what the request's user can access (e.g. `locked: true`, or a delete)
  for (const name of ['updateOne', 'updateMany', 'upsert', 'deleteOne', 'deleteMany']) {
    const original = a[name] as Method | undefined
    if (typeof original === 'function') {
      a[name] = async function (this: BaseDatabaseAdapter, args: AnyArgs) {
        try {
          return await original.call(this, args)
        } finally {
          service.forgetAccessChecks(args?.req)
        }
      }
    }
  }

  const commit = adapter.commitTransaction
  if (typeof commit === 'function') {
    adapter.commitTransaction = async function (this: BaseDatabaseAdapter, id) {
      const result = await commit.call(this, id)
      await service.onCommit(id)
      return result
    } as typeof adapter.commitTransaction
  }
  const rollback = adapter.rollbackTransaction
  if (typeof rollback === 'function') {
    adapter.rollbackTransaction = async function (this: BaseDatabaseAdapter, id) {
      const result = await rollback.call(this, id)
      await service.onRollback(id)
      return result
    } as typeof adapter.rollbackTransaction
  }
}

/** Copies kvRef storage columns onto the virtual field and stashes sync snapshots. */
const mapReadDocs = (
  service: KVService,
  slug: string,
  defs: Map<string, KVFieldDef>,
  docs: Record<string, unknown>[],
  req: Partial<PayloadRequest> | undefined,
) => {
  for (const outer of docs) {
    if (!outer || typeof outer !== 'object') {
      continue
    }
    // version documents keep the data under `version`
    const doc = outer.version && typeof outer.version === 'object' ? (outer.version as Record<string, unknown>) : outer
    if (doc !== outer && doc.id === undefined && outer.parent !== undefined) {
      // snapshots are keyed by the parent document id
    }
    for (const def of defs.values()) {
      if (def.kind === 'ref') {
        const storage = refStorageName(def.name)
        if (storage in doc) {
          const raw = doc[storage]
          doc[def.name] = def.hasMany ? (Array.isArray(raw) ? raw : []) : (raw ?? null)
        }
      } else if (isSynced(def) && doc.id !== undefined) {
        const snap = snapshotName(def)
        if (snap in doc) {
          service.stashSnapshot(req, `${slug}:${String(doc.id)}:${snap}`, doc[snap])
        }
      }
    }
  }
}

/** Only `kvValue` fields can be written through document create/update. */
const applyDocumentWrites = async (
  service: KVService,
  slug: string,
  defs: Map<string, KVFieldDef>,
  docs: { id?: number | string }[],
  data: Record<string, unknown>,
  req: Partial<PayloadRequest> | undefined,
) => {
  const writes: { def: Extract<KVFieldDef, { kind: 'value' }>; value: unknown }[] = []
  for (const def of defs.values()) {
    if (def.kind === 'value' && data[def.name] !== undefined) {
      writes.push({ def, value: data[def.name] })
    }
  }
  if (!writes.length) {
    return
  }
  // every document of a create/update(Many) goes out as one atomic batch (after the commit)
  const cmds: KVCommand[] = []
  for (const doc of docs) {
    if (doc?.id === undefined || doc.id === null) {
      continue
    }
    const id = doc.id
    for (const { def, value } of writes) {
      const key = service.keys.field(slug, id, def.name)
      // Payload passes the whole merged document: leave values this request read and that did not
      // change alone (no write, the TTL keeps running, concurrent `kv.set`s are not overwritten)
      if (service.unchanged(req, key, value)) {
        continue
      }
      service.rememberRead(req, key, value)
      if (value === null) {
        cmds.push(['del', key])
      } else {
        cmds.push(['set', key, encodeValue(value), def.ttl ? { ex: def.ttl } : undefined])
      }
      cmds.push(...service.sideEffects(slug, id, def, service.scoreOf(def, value)))
      service.setOverlay(req, key, value)
    }
  }
  await service.afterCommit(req, cmds)
}
