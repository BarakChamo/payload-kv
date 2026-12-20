import type { CollectionConfig, Config } from 'payload'

import { parseSort } from './collections/where.js'
import type { KVDriver } from './drivers/types.js'
import { findReferences, mapTopLevel } from './field-tree.js'
import { getKVFieldDef, isSynced } from './fields.js'
import { fail } from './kv-collections.js'
import type { FieldRegistry } from './service.js'
import type { KVFieldDef, KVPluginOptions, ResolvedKVCollection } from './types.js'

type DefContext = {
	defs: Map<string, KVFieldDef>
	kvCollections: Map<string, ResolvedKVCollection>
	kvSlugs: Set<string>
	requireAtomic: (what: string) => void
	slug: string
}

const validateIndex = (def: KVFieldDef, where: string, ctx: DefContext) => {
	if (!('index' in def) || !def.index) {
		return
	}
	ctx.requireAtomic(`indexed field "${where}"`)
	const indexable =
		def.kind === 'counter' ||
		(def.kind === 'set' && def.expose !== 'members') ||
		(def.kind === 'value' && (def.type === 'number' || def.type === 'date'))
	if (!indexable) {
		fail(`"${where}": only counters, kvSet counts and number/date values can be indexed`)
	}
	if (def.kind === 'value' && def.ttl) {
		fail(`"${where}": a value with a ttl cannot be indexed`)
	}
}

/** @description Registers the join's reverse index on the KV collection it points at. */
const validateJoin = (
	def: Extract<KVFieldDef, { kind: 'join' }>,
	where: string,
	ctx: DefContext,
) => {
	const target =
		ctx.kvCollections.get(def.collection) ??
		fail(`kvJoin "${where}" must point to a KV collection ("${def.collection}" is not one)`)
	if (!target.indexes.some((i) => i.field === def.on)) {
		target.indexes.push({ type: 'eq', field: def.on })
	}
	const sort = parseSort(def.sort ?? '-createdAt')[0] ?? { desc: true, path: 'createdAt' }
	if (
		sort.path !== 'createdAt' &&
		!target.indexes.some((i) => i.field === sort.path && i.type === 'range')
	) {
		fail(
			`kvJoin "${where}": sort field "${sort.path}" must be a range-indexed (number/date) field of "${def.collection}"`,
		)
	}
	if (!target.joins.some((j) => j.on === def.on && j.sort === sort.path && j.desc === sort.desc)) {
		target.joins.push({ desc: sort.desc, on: def.on, sort: sort.path })
	}
}

const validateSnapshot = (def: KVFieldDef, where: string) => {
	if (def.kind === 'value' && def.ttl && isSynced(def)) {
		fail(
			`"${where}": a value with a ttl cannot be synced (the snapshot would bring expired values back)`,
		)
	}
	const mode = 'sync' in def && typeof def.sync === 'object' ? def.sync.mode : undefined
	if (mode === undefined) {
		return
	}
	if (def.kind !== 'set' || !['count', 'members'].includes(mode)) {
		fail(`"${where}": sync.mode must be 'count' or 'members', on a kvSet field`)
	}
	if (def.kind === 'set' && mode === 'count' && def.expose === 'members') {
		fail(
			`"${where}": sync: { mode: 'count' } needs expose: 'count' (members are not restored from a count snapshot)`,
		)
	}
}

const validateDef = (def: KVFieldDef, ctx: DefContext) => {
	const where = `${ctx.slug}.${def.name}`
	if (def.kind === 'counter' || def.kind === 'list' || def.kind === 'set') {
		ctx.requireAtomic(`${def.kind} field "${where}"`)
	}
	validateIndex(def, where, ctx)
	validateSnapshot(def, where)
	if (def.kind === 'ref' && !ctx.kvSlugs.has(def.relationTo)) {
		fail(`kvRef "${where}" must point to a KV collection ("${def.relationTo}" is not one)`)
	}
	if (def.kind === 'join') {
		validateJoin(def, where, ctx)
	}
	if (def.kind === 'setHas') {
		const set = ctx.defs.get(def.set)
		if (!set || set.kind !== 'set') {
			fail(`kvSetHas "${where}" must reference a kvSet field of "${ctx.slug}" ("${def.set}")`)
		}
	}
}

/** @description The KV field definitions of a collection (top-level only, names unique). */
const collectDefs = (c: CollectionConfig): Map<string, KVFieldDef> => {
	const defs = new Map<string, KVFieldDef>()
	mapTopLevel(
		c.fields,
		(f) => {
			const def = getKVFieldDef(f)
			if (def) {
				if (defs.has(def.name)) {
					fail(`duplicate KV field "${def.name}" on "${c.slug}"`)
				}
				defs.set(def.name, def)
			}
			return f
		},
		(_f, path) =>
			fail(
				`KV field "${path}" on "${c.slug}" must be top-level (or inside rows/collapsibles/unnamed tabs)`,
			),
	)
	return defs
}

/**
 * @description Step 2, pass 1: collects the KV field definitions of database collections and
 * validates them.
 */
export const collectFieldDefs = (
	collections: CollectionConfig[],
	options: KVPluginOptions,
	driver: KVDriver | undefined,
	kvSlugs: Set<string>,
	kvCollections: Map<string, ResolvedKVCollection>,
): FieldRegistry => {
	const registry: FieldRegistry = new Map()
	const requireAtomic = (what: string) => {
		if (driver && !driver.capabilities.atomic && !options.allowNonAtomic) {
			fail(
				`${what} needs atomic operations, which the ${driver.name} driver lacks; set allowNonAtomic: true to accept lost updates`,
			)
		}
	}
	for (const c of collections) {
		const defs = collectDefs(c)
		if (defs.size > 0 && !kvSlugs.has(c.slug)) {
			const ctx: DefContext = { defs, kvCollections, kvSlugs, requireAtomic, slug: c.slug }
			for (const def of defs.values()) {
				validateDef(def, ctx)
			}
			registry.set(c.slug, defs)
		}
	}
	return registry
}

/** @description Database fields must not reference KV collections (only kvRef / kvJoin can). */
export const assertNoReferences = (
	collections: CollectionConfig[],
	globals: Config['globals'],
	kvSlugs: Set<string>,
): void => {
	const refs: string[] = []
	for (const c of collections) {
		if (!kvSlugs.has(c.slug)) {
			findReferences(c.fields, kvSlugs, `${c.slug}.`, refs)
		}
	}
	for (const g of globals ?? []) {
		findReferences(g.fields, kvSlugs, `${g.slug}.`, refs)
	}
	if (refs.length > 0) {
		fail(
			`database fields cannot reference KV collections with relationship/upload/join fields: ${refs.join(', ')}. Use kvRef() / kvJoin() instead.`,
		)
	}
}
