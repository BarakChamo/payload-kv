import { WRITE_ATTEMPTS } from '../collections/commands.js'
import type { KVCollectionStore } from '../collections/store.js'
import type { KVCommand } from '../drivers/types.js'
import { decodeValue, toNumber } from '../drivers/types.js'
import type { KVService } from '../service.js'
import type { KVFieldDef } from '../types.js'
import { KVError } from './errors.js'

const storesOf = (service: KVService): Map<string, KVCollectionStore> | undefined =>
	(service as unknown as { stores?: Map<string, KVCollectionStore> }).stores

/** @description Removes index entries of expired KV-collection documents. */
export const pruneStores = async (service: KVService): Promise<{ removed: number }> => {
	let removed = 0
	for (const store of storesOf(service)?.values() ?? []) {
		removed += await store.prune()
	}
	return { removed }
}

/**
 * @description Rebuilds every index of a KV collection from its stored documents (after adding an index or a
 * kvJoin to existing data).
 */
export const reindexStore = async (
	service: KVService,
	collection: string,
): Promise<{ documents: number }> => {
	const store = storesOf(service)?.get(collection)
	if (!store) {
		throw new KVError(`"${collection}" is not a KV collection`, 404)
	}
	return store.reindex()
}

type IndexedDef = Extract<KVFieldDef, { index?: boolean }>
type Target = {
	def: IndexedDef
	indexKey: string
	keyOf: (id: string) => string
	service: KVService
}

/** @description Index scores of the field's values for `ids` (null: no value, so no index entry). */
const scoresOf = async ({ def, keyOf, service }: Target, ids: string[]) => {
	const values = await service.driver.exec(
		ids.map((id): KVCommand => (def.kind === 'set' ? ['scard', keyOf(id)] : ['get', keyOf(id)])),
	)
	return values.map((raw): null | number => {
		if (def.kind === 'set') {
			// As the set scripts: the member count, 0 included
			return toNumber(raw)
		}
		return service.scoreOf(def, def.kind === 'counter' ? raw : decodeValue(raw))
	})
}

/**
 * @description One write of a batch's scores, then a re-read: the ids whose value changed
 * meanwhile.
 */
const writeAndCheck = async (
	target: Target,
	ids: string[],
	scores: (null | number)[],
	final: Map<string, null | number>,
): Promise<{ ids: string[]; scores: (null | number)[] }> => {
	const { indexKey, service } = target
	await service.driver.exec(
		ids.map((id, j): KVCommand => {
			const score = scores[j] ?? null
			return score === null ? ['zrem', indexKey, id] : ['zadd', indexKey, score, id]
		}),
	)
	const again = await scoresOf(target, ids)
	const changed = { ids: [] as string[], scores: [] as (null | number)[] }
	for (const [j, id] of ids.entries()) {
		const score = again[j] ?? null
		final.set(id, score)
		if (score !== (scores[j] ?? null)) {
			changed.ids.push(id)
			changed.scores.push(score)
		}
	}
	return changed
}

/**
 * @description Indexes one batch; returns how many ids have a value. Writers update a value and its
 * index entry atomically, so a value that still matches when read again after the index write is
 * indexed right; the others are redone.
 */
const indexBatch = async (target: Target, ids: string[]): Promise<number> => {
	const final = new Map<string, null | number>()
	let pending = { ids, scores: await scoresOf(target, ids) }
	for (let attempt = 0; attempt < WRITE_ATTEMPTS && pending.ids.length > 0; attempt += 1) {
		pending = await writeAndCheck(target, pending.ids, pending.scores, final)
	}
	if (pending.ids.length > 0) {
		throw new KVError(`"${target.def.name}" values kept changing during reindex; try again`, 409)
	}
	return [...final.values()].filter((score) => score !== null).length
}

/**
 * @description Rebuilds the sorted-set index of an indexed attached field from KV values, in
 * batches, without emptying it first (queries keep working meanwhile).
 */
export const reindexField = async (
	service: KVService,
	args: { collection: string; field: string },
): Promise<{ indexed: number }> => {
	const def = service.fieldDef(args.collection, args.field)
	if (!def || !('index' in def) || !def.index) {
		throw new KVError(`"${args.field}" is not an indexed KV field of "${args.collection}"`)
	}
	const prefix = service.keys.field(args.collection, '', '').replace(/:$/u, '')
	const indexKey = service.keys.fieldIndex(args.collection, def.name)
	const keys = await service.driver.keys(prefix)
	const ids = new Set(
		keys
			.filter((k) => k.endsWith(`:${def.name}`))
			.map((k) => k.slice(prefix.length).split(':').slice(0, -1).join(':')),
	)
	// Entries without a value are checked too, so they are removed
	const [entries] = (await service.driver.exec([['zrange', indexKey, 0, -1]])) as [string[]]
	for (const id of entries) {
		ids.add(id)
	}
	const target: Target = {
		def,
		indexKey,
		keyOf: (id) => service.keys.field(args.collection, id, def.name),
		service,
	}
	const all = [...ids]
	let indexed = 0
	for (let i = 0; i < all.length; i += 500) {
		indexed += await indexBatch(target, all.slice(i, i + 500))
	}
	return { indexed }
}
