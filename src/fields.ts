import type { Field } from 'payload'
import { validations } from 'payload'

import type {
	KVCounterFieldOptions,
	KVFieldDef,
	KVJoinFieldOptions,
	KVListFieldOptions,
	KVRefFieldOptions,
	KVSetFieldOptions,
	KVSetHasFieldOptions,
	KVValueFieldOptions,
} from './types.js'
import { CUSTOM_FIELD_KEY } from './types.js'
import { toSeconds } from './utils/duration.js'

/**
 * @description Field factories. Each returns an ordinary Payload field with `virtual: true` (so it never gets a
 * database column) carrying its KV definition in `custom.payloadKV`. The plugin wires the hooks.
 */

type Passthrough = {
	custom?: Record<string, unknown>
	hidden?: boolean
	hooks?: Record<string, unknown>
}

/** @description Splits Payload-only options off the KV definition and resolves durations to seconds. */
const define = (
	kind: KVFieldDef['kind'],
	options: Passthrough & { cacheTTL?: unknown; name: string; ttl?: unknown },
) => {
	const { custom, hidden, hooks, ...rest } = options
	const def = { kind, ...rest } as Record<string, unknown>
	if (rest.cacheTTL !== undefined) {
		def.cacheTTL = toSeconds(rest.cacheTTL as never, `"${rest.name}".cacheTTL`)
	}
	if (rest.ttl !== undefined) {
		def.ttl = toSeconds(rest.ttl as never, `"${rest.name}".ttl`)
	}
	return { def: def as KVFieldDef, extra: { custom, hidden, hooks } }
}

/**
 * @description A field config built from plugin options as a Payload `Field` (whose relationship
 * targets are narrowed to `CollectionSlug` by generated types).
 */
const toField = (config: Record<string, unknown>): Field => config as unknown as Field

const base = ({ def, extra }: ReturnType<typeof define>, readOnly: boolean) => {
	const { access, admin, label, name } = def as KVFieldDef & {
		access?: unknown
		admin?: Record<string, unknown>
	}
	return {
		name,
		...(label === undefined ? {} : { label }),
		...(access ? { access } : {}),
		...(extra.hidden === undefined ? {} : { hidden: extra.hidden }),
		...(extra.hooks ? { hooks: extra.hooks } : {}),
		admin: { readOnly, ...admin },
		custom: { ...extra.custom, [CUSTOM_FIELD_KEY]: def },
		virtual: true as const,
	}
}

/**
 * @description An atomic counter (likes, views, stock...). Change it with `incr`, not document
 * updates.
 */
export const kvCounter = (options: KVCounterFieldOptions): Field => {
	if (!options.float) {
		for (const bound of ['min', 'max', 'defaultValue'] as const) {
			const v = options[bound]
			if (typeof v === 'number' && !Number.isInteger(v)) {
				throw new TypeError(
					`[payload-kv] kvCounter "${options.name}": ${bound} must be an integer (or set float: true)`,
				)
			}
		}
	}
	return {
		...base(define('counter', options), true),
		type: 'number',
	}
}

/**
 * @description A single value of a Payload field type, optionally with a TTL. Writable through
 * document updates.
 */
export const kvValue = (options: KVValueFieldOptions): Field => {
	const { hasMany, options: selectOptions, required, validate, ...rest } = options
	const field: Record<string, unknown> = {
		...base(define('value', rest), false),
		type: options.type,
		...(required === undefined ? {} : { required }),
		...(validate ? { validate } : {}),
	}
	if (options.type === 'select') {
		field.options = selectOptions ?? []
		if (hasMany) {
			field.hasMany = true
		}
	}
	if (!validate) {
		// Payload skips validation of virtual fields that bring no validator; a kvValue is written through
		// documents, so give it the field type's own (required, email format, select options, ...)
		const builtIn = (validations as Record<string, (value: unknown, options: unknown) => unknown>)[
			options.type
		]
		if (builtIn) {
			field.validate = (value: unknown, validateOptions: Record<string, unknown>) =>
				builtIn(value, { ...field, ...validateOptions })
		}
	}
	return field as Field
}

/** @description A capped list (feed) of items, newest first. Append with `push`. */
export const kvList = (options: KVListFieldOptions): Field => {
	const { fields, ...rest } = options
	const hasCreatedAt = fields.some((f) => 'name' in f && f.name === 'createdAt')
	return {
		...base(define('list', rest), true),
		fields: hasCreatedAt
			? fields
			: [...fields, { name: 'createdAt', type: 'date', admin: { readOnly: true } }],
		type: 'array',
	}
}

/**
 * @description A set of unique members (e.g. user ids who liked). Exposes the member count by
 * default.
 */
export const kvSet = (options: KVSetFieldOptions): Field => {
	const expose = options.expose ?? 'count'
	const resolved: KVSetFieldOptions = { ...options, expose }
	return {
		...base(define('set', resolved), true),
		...(expose === 'members' ? { type: 'text', hasMany: true } : { type: 'number' }),
	}
}

/** @description `true` when the current user is a member of a `kvSet` field (e.g. "liked by me"). */
export const kvSetHas = (options: KVSetHasFieldOptions): Field => ({
	...base(define('setHas', options), true),
	type: 'checkbox',
})

/**
 * @description A relationship from a database document to a KV collection document. The id is stored in a
 * hidden column (no foreign key); the field populates like a normal relationship.
 */
export const kvRef = (options: KVRefFieldOptions): Field =>
	({
		...base(define('ref', options), false),
		hasMany: options.hasMany ?? false,
		relationTo: options.relationTo,
		type: 'relationship',
	}) as Field

/**
 * @description The reverse side: KV collection documents whose `on` field points at this document.
 * Read-only; populates like a hasMany relationship.
 */
export const kvJoin = (options: KVJoinFieldOptions): Field =>
	toField({
		...base(define('join', options), true),
		hasMany: true,
		relationTo: options.collection,
		type: 'relationship',
	})

export const getKVFieldDef = (field: unknown): KVFieldDef | undefined => {
	if (typeof field !== 'object' || field === null) {
		return undefined
	}
	const { custom } = field as { custom?: Record<string, unknown> }
	return custom?.[CUSTOM_FIELD_KEY] as KVFieldDef | undefined
}

/** @description Name of the hidden column that stores a `kvRef` id. */
export const refStorageName = (name: string): string => `${name}KvRef`

/** @description Name of the stored snapshot column for a synced field. */
export const snapshotName = (def: KVFieldDef): string => {
	const sync = 'sync' in def ? def.sync : undefined
	if (typeof sync === 'object' && sync.field) {
		return sync.field
	}
	return `${def.name}Snapshot`
}

export const isSynced = (def: KVFieldDef): boolean => 'sync' in def && Boolean(def.sync)

/** @description A kvSet whose snapshot is only its member count (`sync: { mode: 'count' }`). */
export const isCountSnapshot = (def: KVFieldDef): boolean =>
	def.kind === 'set' && typeof def.sync === 'object' && def.sync.mode === 'count'
