import type {
	CollectionAfterDeleteHook,
	CollectionAfterOperationHook,
	CollectionBeforeChangeHook,
	CollectionBeforeOperationHook,
	CollectionConfig,
	Field,
	PayloadRequest,
	TypeWithID,
} from 'payload'
import { ValidationError } from 'payload'

import { collectionEndpoints } from './api/endpoints.js'
import { isID, readHook, rememberHook } from './field-hooks.js'
import type { FieldNode } from './field-tree.js'
import { ignoreNested, mapTopLevel } from './field-tree.js'
import { getKVFieldDef, isCountSnapshot, isSynced, refStorageName, snapshotName } from './fields.js'
import { applyQueryState, AttachedQuery, SORT_STATE } from './query/attached.js'
import type { CountState, SortState } from './query/attached.js'
import type { KVService } from './service.js'
import type { KVFieldDef, ResolvedKVPluginOptions } from './types.js'
import { CONTEXT_SYNC } from './types.js'
import { payloadMajorVersion } from './utils/version.js'

type Doc = Record<string, unknown>
type RefDef = Extract<KVFieldDef, { kind: 'ref' }>
type Hooks = NonNullable<CollectionConfig['hooks']>

/** @description A collection's `select` function (Payload 4). */
type SelectFunction = (args: { select?: Record<string, unknown> | undefined }) => unknown

/**
 * @description The collection options this module sets, in either major: Payload 3 takes
 * `forceSelect` (not in Payload 4's types), Payload 4 a `select` function (not in Payload 3's).
 */
type SelectableCollection = { forceSelect?: Record<string, unknown>; select?: SelectFunction }

const forceSelect = (config: CollectionConfig, forced: Record<string, true>) => {
	if (Object.keys(forced).length === 0) {
		return
	}
	// The two majors type these options differently (Payload 4's select function also takes `req` and
	// `operation`), so the config is viewed through the subset both accept
	const collection = config as unknown as SelectableCollection
	if (payloadMajorVersion() === 3) {
		collection.forceSelect = { ...collection.forceSelect, ...forced }
		return
	}
	const previous = collection.select
	collection.select = (args) => {
		const base = (previous ? previous(args) : args.select) as Doc | null | undefined
		if (!base || Object.values(base).some((v) => v === false)) {
			return base ?? undefined
		}
		// No exclusions: `base` lists fields to include, and the forced ones join them
		return { ...base, ...forced }
	}
}

/** @description A relationship value (id, `{ relationTo, value }` or populated doc) as a stored id. */
const refID = (v: unknown): null | string => {
	if (v === null || v === undefined || v === '') {
		return null
	}
	if (typeof v === 'object') {
		const o = v as Doc
		return refID('value' in o && 'relationTo' in o ? o.value : o.id)
	}
	if (
		typeof v === 'string' ||
		typeof v === 'number' ||
		typeof v === 'boolean' ||
		typeof v === 'bigint'
	) {
		return String(v)
	}
	return (v as { toString: () => string }).toString()
}

const normalizeRef = (value: unknown, hasMany: boolean): unknown => {
	if (!hasMany) {
		return refID(Array.isArray(value) ? value[0] : value)
	}
	let list: unknown[] = [value]
	if (Array.isArray(value)) {
		list = value
	} else if (value === null) {
		list = []
	}
	return list.map((v) => refID(v)).filter((v): v is string => v !== null)
}

type FieldWiring = { extraFields: Field[]; fields: Field[]; forced: Record<string, true> }

/** @description Adds read hooks to the KV fields, plus their hidden storage / snapshot columns. */
const wireFields = (
	original: CollectionConfig,
	service: KVService,
	disabled: boolean,
): FieldWiring => {
	const slug = original.slug
	const extraFields: Field[] = []
	const forced: Record<string, true> = {}
	const wire = (f: FieldNode): FieldNode => {
		const def = getKVFieldDef(f)
		if (!def) {
			return f
		}
		if (def.kind === 'ref') {
			const storage = refStorageName(def.name)
			extraFields.push({
				name: storage,
				type: 'text',
				admin: { disabled: true },
				hasMany: def.hasMany ?? false,
				hidden: true,
				index: true,
			})
			forced[storage] = true
			if (disabled) {
				return f
			}
			const refHook = readHook(service, slug, def)
			return { ...f, hooks: { ...f.hooks, afterRead: [refHook, ...(f.hooks?.afterRead ?? [])] } }
		}
		if (isSynced(def)) {
			const snap = snapshotName(def)
			extraFields.push({
				name: snap,
				type: def.kind === 'counter' || isCountSnapshot(def) ? 'number' : 'json',
				admin: { disabled: true },
				hidden: true,
			} as Field)
			forced[snap] = true
		}
		if (disabled) {
			return f
		}
		// First, so the field's own afterRead hooks see the KV value
		const hook = readHook(service, slug, def)
		const afterRead = [hook, ...(f.hooks?.afterRead ?? [])]
		if (def.kind === 'value') {
			// Last: what the document shows (after the field's own hooks) is what an unchanged save
			// submits back, so that is the value to compare writes against
			afterRead.push(rememberHook(service, slug, def.name))
		}
		return { ...f, hooks: { ...f.hooks, afterRead } }
	}
	const fields = mapTopLevel(original.fields, wire, ignoreNested)
	return { extraFields, fields, forced }
}

/** @description Copies kvRef values into their storage columns and enforces `required` on create. */
const refBeforeChange =
	(slug: string, refs: RefDef[]): CollectionBeforeChangeHook<TypeWithID & Doc> =>
	({ data, operation, req }) => {
		for (const def of refs) {
			const value = data[def.name]
			if (value !== undefined) {
				data[refStorageName(def.name)] = normalizeRef(value, def.hasMany ?? false)
			}
			const stored = data[refStorageName(def.name)]
			const missing =
				stored === undefined || stored === null || (Array.isArray(stored) && stored.length === 0)
			if (def.required && operation === 'create' && missing) {
				throw new ValidationError(
					{
						collection: slug,
						errors: [{ message: 'This field is required.', path: def.name }],
					},
					req.t,
				)
			}
		}
		return data
	}

/**
 * @description The deleted document's id (the hook's `id`, else the document's; either may be
 * missing at runtime).
 */
const docIDOf = (id: unknown, doc: { id?: unknown } | null | undefined): unknown => id ?? doc?.id

const cleanupAfterDelete =
	(service: KVService, slug: string): CollectionAfterDeleteHook<TypeWithID> =>
	async ({ doc, id, req }) => {
		const docID = docIDOf(id, doc)
		if (!isID(docID)) {
			return
		}
		service.existing.delete(`${slug}:${String(docID)}`)
		await service.afterCommit(req, service.cleanupCommands(slug, docID))
	}

const isDoc = (value: unknown): value is Doc => Boolean(value) && typeof value === 'object'

const applySortState: CollectionAfterOperationHook = ({ args, operation, result }) => {
	const state = (args as Doc | undefined)?.[SORT_STATE] as CountState | SortState | undefined
	if (state && isDoc(result)) {
		return applyQueryState(operation, result, state)
	}
	return result
}

/**
 * @description Routes queries on KV fields (where / sort on KV values) through the attached query
 * planner.
 */
const queryHook = (service: KVService, slug: string): CollectionBeforeOperationHook => {
	const query = new AttachedQuery(service, slug)
	const beforeOperation = async ({
		args,
		operation,
		req,
	}: {
		args: unknown
		operation: string
		req: PayloadRequest
	}) => {
		const a = args as Doc
		if (req.context[CONTEXT_SYNC]) {
			return args
		}
		if (!['count', 'delete', 'read', 'readDistinct', 'update'].includes(operation)) {
			return args
		}
		if (operation === 'read' && a.id !== undefined) {
			return args
		}
		return query.run(a, operation, req)
	}
	return beforeOperation as unknown as CollectionBeforeOperationHook
}

/**
 * @description Step 2, pass 2: wires the KV fields of a database collection (hooks, columns,
 * endpoints).
 */
export const wireCollection = (
	original: CollectionConfig,
	defs: Map<string, KVFieldDef>,
	service: KVService,
	options: ResolvedKVPluginOptions,
): CollectionConfig => {
	const slug = original.slug
	const disabled = Boolean(options.disabled)
	const hooks: Hooks = { ...original.hooks }
	const c: CollectionConfig = { ...original, hooks }
	const { extraFields, fields, forced } = wireFields(original, service, disabled)
	c.fields = [...fields, ...extraFields]
	forceSelect(c, forced)

	if (disabled) {
		return c
	}

	const refs = [...defs.values()].filter((d): d is RefDef => d.kind === 'ref')
	const hasData = [...defs.values()].some((d) =>
		['counter', 'list', 'set', 'value'].includes(d.kind),
	)

	if (refs.length > 0) {
		hooks.beforeChange = [refBeforeChange(slug, refs), ...(hooks.beforeChange ?? [])]
	}
	if (hasData) {
		hooks.afterDelete = [...(hooks.afterDelete ?? []), cleanupAfterDelete(service, slug)]
	}

	hooks.beforeOperation = [...(hooks.beforeOperation ?? []), queryHook(service, slug)]
	hooks.afterOperation = [applySortState, ...(hooks.afterOperation ?? [])]

	// `endpoints: false` turns the collection's REST API off: leave it off
	if (options.endpoints !== false && hasData && c.endpoints !== false) {
		c.endpoints = [...(c.endpoints ?? []), ...collectionEndpoints(slug)]
	}
	return c
}
