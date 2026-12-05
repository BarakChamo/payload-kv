import type { KVCollectionStore } from '../collections/store.js'
import { decodeValue, toNumber } from '../drivers/types.js'
import type { KVService } from '../service.js'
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

/** @description Rebuilds the sorted-set index of an indexed attached field from KV values. */
export const reindexField = async (
	service: KVService,
	args: { collection: string; field: string },
): Promise<{ indexed: number }> => {
	const def = service.fieldDef(args.collection, args.field)
	if (!def || !('index' in def) || !def.index) {
		throw new KVError(`"${args.field}" is not an indexed KV field of "${args.collection}"`)
	}
	const prefix = service.keys.field(args.collection, '', '').replace(/:$/u, '')
	const allKeys = await service.driver.keys(prefix)
	const keys = allKeys.filter((k) => k.endsWith(`:${def.name}`))
	const indexKey = service.keys.fieldIndex(args.collection, def.name)
	await service.driver.exec([['del', indexKey]])
	let indexed = 0
	for (const key of keys) {
		const id = key.slice(prefix.length).split(':').slice(0, -1).join(':')
		const r = { def, id, key, slug: args.collection }
		let score: null | number
		if (def.kind === 'set') {
			const [card] = await service.driver.exec([['scard', r.key]])
			score = toNumber(card)
		} else {
			const [raw] = await service.driver.exec([['get', r.key]])
			score = service.scoreOf(def, def.kind === 'counter' ? raw : decodeValue(raw))
		}
		if (score !== null) {
			await service.driver.exec([['zadd', indexKey, score, id]])
			indexed += 1
		}
	}
	return { indexed }
}
