import type { BaseDatabaseAdapter, DatabaseAdapterObj, Payload, PayloadRequest } from 'payload'

import { KVCollectionStore } from './collections/store.js'
import type { KVCommand } from './drivers/types.js'
import { encodeValue } from './drivers/types.js'
import { isID } from './field-hooks.js'
import { isCountSnapshot, isSynced, refStorageName, snapshotName } from './fields.js'
import type { KVService } from './service.js'
import { countOf } from './set-count.js'
import type { KVFieldDef } from './types.js'

type AnyArgs = Record<string, unknown> & {
	collection?: string
	data?: Record<string, unknown>
	req?: Partial<PayloadRequest>
}
type Method = (this: BaseDatabaseAdapter, args: AnyArgs) => Promise<unknown>

const isRecord = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === 'object'

/** @description The documents of an adapter result: an array, a paginated `{ docs }`, or one doc. */
const docsOf = (result: unknown): unknown[] => {
	if (Array.isArray(result)) {
		return result
	}
	const { docs } = result as { docs?: unknown }
	return Array.isArray(docs) ? docs : [result]
}

/** @description A kvRef storage column's value as the virtual field shows it. */
const refValue = (def: Extract<KVFieldDef, { kind: 'ref' }>, raw: unknown): unknown => {
	if (def.hasMany) {
		return Array.isArray(raw) ? raw : []
	}
	return raw ?? null
}

/** @description Copies kvRef storage columns onto the virtual field and stashes sync snapshots. */
const mapReadDocs = (
	service: KVService,
	slug: string,
	defs: Map<string, KVFieldDef>,
	docs: unknown[],
	req: Partial<PayloadRequest> | undefined,
) => {
	for (const outer of docs.filter((d) => isRecord(d))) {
		// Version documents keep the data under `version`
		const doc = isRecord(outer.version) ? outer.version : outer
		if (doc !== outer && doc.id === undefined && outer.parent !== undefined) {
			// Snapshots are keyed by the parent document id
		}
		for (const def of defs.values()) {
			if (def.kind === 'ref') {
				const storage = refStorageName(def.name)
				if (storage in doc) {
					doc[def.name] = refValue(def, doc[storage])
				}
			} else if (isSynced(def) && isID(doc.id)) {
				const snap = snapshotName(def)
				if (snap in doc) {
					service.stashSnapshot(req, `${slug}:${String(doc.id)}:${snap}`, doc[snap])
				}
			}
		}
	}
}

type ValueWrite = { def: Extract<KVFieldDef, { kind: 'value' }>; value: unknown }

/** @description The KV commands that write `writes` for one document (skipping unchanged values). */
const documentWriteCommands = (
	service: KVService,
	slug: string,
	id: number | string,
	writes: ValueWrite[],
	req: Partial<PayloadRequest> | undefined,
): KVCommand[] => {
	const cmds: KVCommand[] = []
	for (const { def, value } of writes) {
		const key = service.keys.field(slug, id, def.name)
		// Payload passes the whole merged document: leave values this request read and that did not
		// change alone (no write, the TTL keeps running, concurrent `kv.set`s are not overwritten)
		if (!service.unchanged(req, key, value)) {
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
	return cmds
}

/**
 * @description Only `kvValue` fields can be written through document create/update. A created
 * document also gets the base (0) of its count-synced sets, so its first member write needs no
 * snapshot read.
 */
const applyDocumentWrites = async (
	service: KVService,
	slug: string,
	defs: Map<string, KVFieldDef>,
	docs: unknown[],
	{ data, req }: { data: Record<string, unknown>; req?: Partial<PayloadRequest> | undefined },
	created: boolean,
) => {
	const writes: ValueWrite[] = []
	for (const def of defs.values()) {
		if (def.kind === 'value' && data[def.name] !== undefined) {
			writes.push({ def, value: data[def.name] })
		}
	}
	const counted = created ? [...defs.values()].filter((def) => isCountSnapshot(def)) : []
	if (writes.length === 0 && counted.length === 0) {
		return
	}
	// Every document of a create/update(Many) goes out as one atomic batch (after the commit)
	const cmds: KVCommand[] = []
	for (const doc of docs) {
		const id = isRecord(doc) ? (doc.id as null | number | string | undefined) : undefined
		if (id !== undefined && id !== null) {
			cmds.push(...documentWriteCommands(service, slug, id, writes, req))
			for (const def of counted) {
				// A document created with a snapshot (an import) starts from that count
				const base = Math.max(0, countOf((doc as Record<string, unknown>)[snapshotName(def)]) ?? 0)
				cmds.push(['set', service.keys.setBase(slug, id, def.name), String(base), { nx: true }])
			}
		}
	}
	await service.afterCommit(req, cmds)
}

/** @description Hides KV collections from schema building (drizzle tables / mongoose models). */
const hideKVCollections = (
	adapter: BaseDatabaseAdapter,
	payload: Payload,
	stores: Map<string, KVCollectionStore>,
) => {
	const originalInit = adapter.init
	if (typeof originalInit === 'function') {
		adapter.init = async function init(this: BaseDatabaseAdapter, ...rest: unknown[]) {
			const all = payload.config.collections
			payload.config.collections = all.filter((c) => !stores.has(c.slug))
			try {
				await (originalInit as (...a: unknown[]) => Promise<void>).apply(this, rest)
			} finally {
				payload.config.collections = all
			}
		}
	}
}

/** @description Runs the service's commit / rollback handlers after the adapter's own. */
const patchTransactions = (adapter: BaseDatabaseAdapter, service: KVService) => {
	const commit = adapter.commitTransaction
	if (typeof commit === 'function') {
		adapter.commitTransaction = async function commitTransaction(this: BaseDatabaseAdapter, id) {
			await commit.call(this, id)
			await service.onCommit(id)
		}
	}
	const rollback = adapter.rollbackTransaction
	if (typeof rollback === 'function') {
		adapter.rollbackTransaction = async function rollbackTransaction(
			this: BaseDatabaseAdapter,
			id,
		) {
			await rollback.call(this, id)
			await service.onRollback(id)
		}
	}
}

const patchAdapter = (adapter: BaseDatabaseAdapter, payload: Payload, service: KVService) => {
	const a = adapter as unknown as Record<string, unknown>
	const stores = new Map<string, KVCollectionStore>()
	for (const [slug, options] of service.collections) {
		stores.set(slug, new KVCollectionStore(service, options))
	}
	service.payload = payload
	;(service as unknown as { stores: Map<string, KVCollectionStore> }).stores = stores

	hideKVCollections(adapter, payload, stores)

	const route = (
		name: string,
		kv: (store: KVCollectionStore, args: AnyArgs) => Promise<unknown>,
	) => {
		const original = a[name] as Method | undefined
		if (typeof original !== 'function') {
			return
		}
		a[name] = async function routed(this: BaseDatabaseAdapter, args: AnyArgs) {
			const store = args.collection ? stores.get(args.collection) : undefined
			return store ? store.output(await kv(store, args)) : original.call(this, args)
		}
	}

	route('find', async (s, args) => s.find(args satisfies AnyArgs))
	route('findOne', async (s, args) => s.findOne(args))
	route('count', async (s, args) => s.count(args as never))
	route('findDistinct', async (s, args) => s.findDistinct(args as never))
	route('create', async (s, args) => s.create(args as never))
	route('updateOne', async (s, args) => s.updateOne(args as never))
	route('updateMany', async (s, args) => s.updateMany(args as never))
	route('upsert', async (s, args) => s.upsert(args as never))
	route('deleteOne', async (s, args) => s.deleteOne(args as never))
	route('deleteMany', async (s, args) => s.deleteMany(args as never))
	route('queryDrafts', async (s, args) => s.find(args satisfies AnyArgs))
	route('findDocumentLocks', async () => ({ docs: [] }))

	// Database collections with KV fields:
	//  - kvValue values in written data are applied to KV (after commit)
	//  - kvRef ids are exposed from their storage column; snapshots are remembered for hydration
	const capture = (name: string, writes: boolean) => {
		const original = a[name] as Method | undefined
		if (typeof original !== 'function') {
			return
		}
		a[name] = async function captured(this: BaseDatabaseAdapter, args: AnyArgs) {
			const result = await original.call(this, args)
			const { collection } = args
			const defs = collection ? service.fields.get(collection) : undefined
			if (!collection || !defs || !result) {
				return result
			}
			const docs = docsOf(result)
			mapReadDocs(service, collection, defs, docs, args.req)
			const { data, req } = args
			if (writes && data) {
				await applyDocumentWrites(service, collection, defs, docs, { data, req }, name === 'create')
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

	// A write may change what the request's user can access (e.g. `locked: true`, or a delete)
	for (const name of ['updateOne', 'updateMany', 'upsert', 'deleteOne', 'deleteMany']) {
		const original = a[name] as Method | undefined
		if (typeof original === 'function') {
			a[name] = async function forgettingAccess(this: BaseDatabaseAdapter, args: AnyArgs) {
				try {
					return await original.call(this, args)
				} finally {
					service.forgetAccessChecks(args.req)
				}
			}
		}
	}

	patchTransactions(adapter, service)
}

/**
 * @description Wraps the user's database adapter:
 *
 * - Collections stored in KV are routed to a KVCollectionStore and hidden from the SQL/Mongo schema
 * - `kvValue` writes on database documents are applied to KV after the transaction commits
 */
export const wrapDatabaseAdapter = (
	inner: DatabaseAdapterObj,
	service: KVService,
): DatabaseAdapterObj => ({
	...inner,
	init: (initArgs: { payload: Payload }) => {
		const adapter = inner.init(initArgs)
		patchAdapter(adapter, initArgs.payload, service)
		return adapter
	},
})
