import type { Field } from 'payload'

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

/**
 * Field factories. Each returns an ordinary Payload field with `virtual: true` (so it never gets a
 * database column) carrying its KV definition in `custom.payloadKV`. The plugin wires the hooks.
 */

const base = (def: KVFieldDef, readOnly: boolean) => {
  const { access, admin, label, name } = def as KVFieldDef & { access?: unknown; admin?: Record<string, unknown> }
  return {
    name,
    ...(label !== undefined ? { label } : {}),
    ...(access ? { access } : {}),
    admin: { readOnly, ...admin },
    custom: { [CUSTOM_FIELD_KEY]: def },
    virtual: true as const,
  }
}

/** An atomic counter (likes, views, stock...). Change it with `incr`, not document updates. */
export const kvCounter = (options: KVCounterFieldOptions): Field =>
  ({
    ...base({ kind: 'counter', ...options }, true),
    type: 'number',
  }) as Field

/** A single value of a Payload field type, optionally with a TTL. Writable through document updates. */
export const kvValue = (options: KVValueFieldOptions): Field => {
  const { options: selectOptions, ...rest } = options
  const field: Record<string, unknown> = {
    ...base({ kind: 'value', ...rest }, false),
    type: options.type,
  }
  if (options.type === 'select') {
    field.options = selectOptions ?? []
  }
  return field as Field
}

/** A capped list (feed) of items, newest first. Append with `push`. */
export const kvList = (options: KVListFieldOptions): Field => {
  const { fields, ...rest } = options
  const hasCreatedAt = fields.some((f) => 'name' in f && f.name === 'createdAt')
  return {
    ...base({ kind: 'list', ...rest }, true),
    fields: hasCreatedAt ? fields : [...fields, { name: 'createdAt', type: 'date', admin: { readOnly: true } }],
    type: 'array',
  } as Field
}

/** A set of unique members (e.g. user ids who liked). Exposes the member count by default. */
export const kvSet = (options: KVSetFieldOptions): Field => {
  const expose = options.expose ?? 'count'
  return {
    ...base({ kind: 'set', ...options, expose }, true),
    ...(expose === 'members' ? { type: 'text', hasMany: true } : { type: 'number' }),
  } as Field
}

/** `true` when the current user is a member of a `kvSet` field (e.g. "liked by me"). */
export const kvSetHas = (options: KVSetHasFieldOptions): Field =>
  ({
    ...base({ kind: 'setHas', ...options }, true),
    type: 'checkbox',
  }) as Field

/**
 * A relationship from a database document to a KV collection document. The id is stored in a
 * hidden column (no foreign key); the field populates like a normal relationship.
 */
export const kvRef = (options: KVRefFieldOptions): Field =>
  ({
    ...base({ kind: 'ref', ...options }, false),
    hasMany: options.hasMany ?? false,
    relationTo: options.relationTo,
    type: 'relationship',
  }) as Field

/**
 * The reverse side: KV collection documents whose `on` field points at this document.
 * Read-only; populates like a hasMany relationship.
 */
export const kvJoin = (options: KVJoinFieldOptions): Field =>
  ({
    ...base({ kind: 'join', ...options }, true),
    hasMany: true,
    relationTo: options.collection,
    type: 'relationship',
  }) as Field

export const getKVFieldDef = (field: unknown): KVFieldDef | undefined => {
  const custom = (field as { custom?: Record<string, unknown> })?.custom
  return custom?.[CUSTOM_FIELD_KEY] as KVFieldDef | undefined
}

/** Name of the hidden column that stores a `kvRef` id. */
export const refStorageName = (name: string): string => `${name}KvRef`

/** Name of the stored snapshot column for a synced field. */
export const snapshotName = (def: KVFieldDef): string => {
  const sync = 'sync' in def ? def.sync : undefined
  return (typeof sync === 'object' && sync.field) || `${def.name}Snapshot`
}

export const isSynced = (def: KVFieldDef): boolean => 'sync' in def && Boolean(def.sync)
