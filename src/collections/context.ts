import type { FlattenedField, PayloadRequest, SanitizedCollectionConfig } from 'payload'

import type { KVDriver } from '../drivers/types.js'
import type { Keys } from '../keys.js'
import type { KVService } from '../service.js'
import type { ResolvedKVCollection } from '../types.js'

export type Doc = Record<string, unknown> & { id: string }
export type Req = Partial<PayloadRequest> | undefined

/** @description What the collection store's operations need: the KV connection and the collection. */
export type StoreContext = {
	readonly driver: KVDriver
	readonly fields: FlattenedField[]
	readonly keys: Keys
	readonly options: ResolvedKVCollection
	readonly slug: string
}

const collectionConfig = (service: KVService, slug: string): SanitizedCollectionConfig => {
	const collections: Partial<Record<string, { config: SanitizedCollectionConfig }>> | undefined =
		service.payload?.collections
	const collection = collections?.[slug]
	if (!collection) {
		throw new Error(`[payload-kv] collection "${slug}" is not initialized`)
	}
	return collection.config
}

/**
 * @description The store context of a collection. Read lazily: Payload initializes collections
 * after the store is created.
 */
export const createContext = (service: KVService, options: ResolvedKVCollection): StoreContext => ({
	get driver() {
		return service.driver
	},
	get fields() {
		return collectionConfig(service, options.slug).flattenedFields
	},
	get keys() {
		return service.keys
	},
	options,
	get slug() {
		return options.slug
	},
})

// ---------------------------------------------------------------------------
// Per-request document cache (Payload reads a document, then writes it in the same request)
// ---------------------------------------------------------------------------

/**
 * @description Documents cached per request between Payload's read and the following write
 * (read-modify-write).
 */
const DOC_CACHE_MS = 5000
const DOC_CACHE = 'payloadKV:docs'

type DocCache = Map<string, { at: number; doc: Doc }>

const docCache = (req: Req): DocCache | undefined => {
	if (!req) {
		return undefined
	}
	req.context ??= {}
	const ctx = req.context as Record<string, unknown>
	ctx[DOC_CACHE] ??= new Map()
	return ctx[DOC_CACHE] as DocCache
}

export const remember = (slug: string, req: Req, docs: Doc[]) => {
	const cache = docCache(req)
	const at = Date.now()
	for (const doc of docs) {
		cache?.set(`${slug}:${doc.id}`, { at, doc: structuredClone(doc) })
	}
}

export const cached = (slug: string, req: Req, id: string): Doc | undefined => {
	const hit = docCache(req)?.get(`${slug}:${id}`)
	return hit && Date.now() - hit.at < DOC_CACHE_MS ? structuredClone(hit.doc) : undefined
}

export const forget = (slug: string, req: Req, id: string) => {
	docCache(req)?.delete(`${slug}:${id}`)
}
