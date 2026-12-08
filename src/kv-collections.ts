import type { CollectionConfig, Field } from 'payload'

import type { FieldNode } from './field-tree.js'
import { asNode, collectTopLevel, containsJoinOrLocalized, hasField } from './field-tree.js'
import { getKVFieldDef } from './fields.js'
import type { KVCollectionOptions, KVPluginOptions, ResolvedKVCollection } from './types.js'
import { PLUGIN_KEY } from './types.js'
import { toSeconds } from './utils/duration.js'
import { ulid } from './utils/ulid.js'

export const fail = (message: string): never => {
	throw new Error(`[payload-kv] ${message}`)
}

type RawKVCollection = KVCollectionOptions | true | undefined

const RANGE_TYPES = new Set(['date', 'number'])

const indexType = (fieldType: string | undefined): 'eq' | 'range' =>
	fieldType !== undefined && RANGE_TYPES.has(fieldType) ? 'range' : 'eq'

const resolveIndexes = (
	collection: CollectionConfig,
	opts: KVCollectionOptions,
): Map<string, 'eq' | 'range'> => {
	const top = collectTopLevel(collection.fields)
	const byName = new Map(top.filter((f) => f.name).map((f) => [f.name, f]))
	const indexes = new Map<string, 'eq' | 'range'>()
	const typeOf = (path: string): string | undefined => {
		if (path === 'createdAt' || path === 'updatedAt') {
			return 'date'
		}
		const [head] = path.split('.')
		return byName.get(head)?.type
	}
	for (const field of top) {
		if (field.name && field.name !== 'id' && (field.index || field.unique)) {
			indexes.set(field.name, indexType(field.type))
		}
	}
	for (const path of opts.indexes ?? []) {
		const type =
			typeOf(path) ?? fail(`KV collection "${collection.slug}" indexes unknown field "${path}"`)
		indexes.set(path, indexType(type))
	}
	return indexes
}

const resolveTTL = (
	collection: CollectionConfig,
	opts: KVCollectionOptions,
): ResolvedKVCollection['ttl'] => {
	if (typeof opts.ttl === 'number' || typeof opts.ttl === 'string') {
		const seconds = toSeconds(opts.ttl, `KV collection "${collection.slug}": ttl`)
		if (!(seconds > 0)) {
			fail(`KV collection "${collection.slug}": ttl must be a positive duration`)
		}
		return { field: 'expiresAt', seconds }
	}
	if (opts.ttl && typeof opts.ttl === 'object') {
		const { field } = opts.ttl
		const f = collectTopLevel(collection.fields).find((top) => top.name === field)
		if (!f || f.type !== 'date') {
			fail(
				`KV collection "${collection.slug}": ttl.field "${field}" must be a top-level date field`,
			)
		}
		return { field }
	}
	return undefined
}

const resolveKVCollection = (
	collection: CollectionConfig,
	raw: RawKVCollection,
): ResolvedKVCollection => {
	const opts = raw === true || raw === undefined ? {} : raw
	const indexes = resolveIndexes(collection, opts)
	const ttl = resolveTTL(collection, opts)
	return {
		indexes: [...indexes.entries()].map(([field, type]) => ({ type, field })),
		joins: [],
		maxScan: opts.maxScan ?? 10_000,
		refreshTTLOnUpdate: Boolean(opts.refreshTTLOnUpdate),
		slug: collection.slug,
		ttl,
	}
}

const expiresAtField = (): Field => ({
	name: 'expiresAt',
	type: 'date',
	admin: {
		date: { pickerAppearance: 'dayAndTime' },
		description: 'Removed automatically after this time.',
		position: 'sidebar',
	},
	index: true,
})

const idField = (): Field => ({
	name: 'id',
	type: 'text',
	admin: { hidden: true },
	hooks: {
		beforeValidate: [
			({ operation, value }: { operation?: string; value?: unknown }) =>
				operation === 'create' && !value ? ulid() : value,
		],
	},
})

/**
 * @description Path of the first `unique` field the store can't enforce (only top-level single-value
 * fields have a unique index): one inside a named group, tab, array or block, or a hasMany field.
 */
const unenforcedUnique = (
	fields: Field[] | undefined,
	top: Set<FieldNode>,
	path = '',
): string | undefined => {
	for (const field of fields ?? []) {
		const f = asNode(field)
		if (f.unique && (f.hasMany || !top.has(f))) {
			return `${path}${f.name}`
		}
		const inner = f.name ? `${path}${f.name}.` : path
		const found =
			unenforcedUnique(f.fields, top, inner) ??
			f.tabs
				?.map((tab) => unenforcedUnique(tab.fields, top, tab.name ? `${path}${tab.name}.` : path))
				.find(Boolean) ??
			f.blocks?.map((block) => unenforcedUnique(block.fields, top, inner)).find(Boolean)
		if (found) {
			return found
		}
	}
	return undefined
}

/** @description Rejects collection features a KV collection can't support. */
const assertSupported = (c: CollectionConfig) => {
	if (c.versions) {
		fail(`KV collection "${c.slug}" cannot use versions/drafts`)
	}
	if (c.auth) {
		fail(`KV collection "${c.slug}" cannot be an auth collection`)
	}
	if (c.upload) {
		fail(`KV collection "${c.slug}" cannot be an upload collection`)
	}
	const unsupported = containsJoinOrLocalized(c.fields)
	if (unsupported) {
		fail(`KV collection "${c.slug}" cannot contain a ${unsupported}`)
	}
	const top = collectTopLevel(c.fields)
	if (top.some((f) => getKVFieldDef(f))) {
		fail(`KV collection "${c.slug}" cannot contain kv* fields (its documents already live in KV)`)
	}
	const unique = unenforcedUnique(c.fields, new Set(top))
	if (unique !== undefined) {
		fail(
			`KV collection "${c.slug}": unique field "${unique}" must be a top-level field without hasMany (only those can be enforced)`,
		)
	}
}

/** @description Turns a collection config into a KV collection (adds `id` / `expiresAt` fields). */
const prepareKVCollection = (
	original: CollectionConfig,
	raw: RawKVCollection,
): { collection: CollectionConfig; resolved: ResolvedKVCollection } => {
	const c: CollectionConfig = { ...original, fields: [...original.fields] }
	assertSupported(c)
	const rawTTL = raw === true ? undefined : raw?.ttl
	if (
		(typeof rawTTL === 'number' || typeof rawTTL === 'string') &&
		!hasField(c.fields, 'expiresAt')
	) {
		c.fields.push(expiresAtField())
	}
	if (!hasField(c.fields, 'id')) {
		c.fields.unshift(idField())
	}
	c.lockDocuments = false
	// Payload 4 enables versions by default; KV collections have no version storage
	c.versions = false
	const resolved = resolveKVCollection(c, raw)
	c.custom = { ...c.custom, [PLUGIN_KEY]: { kvCollection: true } }
	return { collection: c, resolved }
}

/**
 * @description Step 1: finds the KV collections (plugin options and `custom.kv`), validates them and,
 * unless the plugin is disabled, converts them.
 */
export const setupKVCollections = (
	input: CollectionConfig[],
	options: KVPluginOptions,
): {
	collections: CollectionConfig[]
	kvCollections: Map<string, ResolvedKVCollection>
	kvSlugs: Set<string>
} => {
	const kvCollections = new Map<string, ResolvedKVCollection>()
	const requested = new Map<string, RawKVCollection>(Object.entries(options.collections ?? {}))
	for (const c of input) {
		const custom = c.custom?.kv
		if (custom && !requested.has(c.slug)) {
			requested.set(c.slug, custom)
		}
	}
	for (const slug of requested.keys()) {
		if (!input.some((c) => c.slug === slug)) {
			fail(`KV collection "${slug}" is not in config.collections`)
		}
	}
	const kvSlugs = new Set(requested.keys())
	if (options.disabled) {
		return { collections: input, kvCollections, kvSlugs }
	}
	const collections = input.map((original) => {
		if (!kvSlugs.has(original.slug)) {
			return original
		}
		const { collection, resolved } = prepareKVCollection(original, requested.get(original.slug))
		kvCollections.set(collection.slug, resolved)
		return collection
	})
	return { collections, kvCollections, kvSlugs }
}
