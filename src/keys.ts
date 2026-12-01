/**
 * Key schema. Everything lives under `{prefix}:v1:` so the layout can be versioned.
 *
 * Attached fields (on SQL documents):
 *   f:{slug}:{id}:{field}         value / counter / list / set
 *   i:{slug}:{field}              sorted-set index (member = doc id, score = value)
 *   d:{slug}:{field}              dirty set for write-behind sync
 *
 * KV collections:
 *   c:{slug}:d:{id}               document JSON
 *   c:{slug}:all                  sorted set of ids, score = createdAt (ms)
 *   c:{slug}:z:{field}            range index (number / date)
 *   c:{slug}:e:{field}:{value}    equality index (set of ids)
 *   c:{slug}:j:{on}:{sort}:{val}  kvJoin index: ids referencing {val}, scored by the join's sort field
 *   c:{slug}:m:{id}               manifest: index keys a doc belongs to (for cleanup after expiry)
 *   c:{slug}:exp                  sorted set of ids, score = expiry (ms)
 *
 * Payload's built-in KV:
 *   kv:{key}
 */
export type Keys = ReturnType<typeof createKeys>

const enc = (value: unknown): string => {
  if (value === null || value === undefined) {
    return '\u0000null'
  }
  if (typeof value === 'object' && 'value' in (value as object) && 'relationTo' in (value as object)) {
    const v = value as { relationTo: string; value: unknown }
    return `${v.relationTo}|${enc(v.value)}`
  }
  if (value instanceof Date) {
    return value.toISOString()
  }
  return String(value)
}

export const createKeys = (prefix: string) => {
  const p = `${prefix}:v1`
  return {
    all: (slug: string) => `${p}:c:${slug}:all`,
    builtin: (key: string) => `${p}:kv:${key}`,
    builtinPrefix: () => `${p}:kv:`,
    collectionPrefix: (slug: string) => `${p}:c:${slug}:`,
    dirty: (slug: string, field: string) => `${p}:d:${slug}:${field}`,
    doc: (slug: string, id: number | string) => `${p}:c:${slug}:d:${id}`,
    eq: (slug: string, field: string, value: unknown) => `${p}:c:${slug}:e:${field}:${enc(value)}`,
    expiry: (slug: string) => `${p}:c:${slug}:exp`,
    field: (slug: string, id: number | string, field: string) => `${p}:f:${slug}:${id}:${field}`,
    fieldIndex: (slug: string, field: string) => `${p}:i:${slug}:${field}`,
    join: (slug: string, on: string, sort: string, value: unknown) => `${p}:c:${slug}:j:${on}:${sort}:${enc(value)}`,
    manifest: (slug: string, id: number | string) => `${p}:c:${slug}:m:${id}`,
    prefix: p,
    range: (slug: string, field: string) => `${p}:c:${slug}:z:${field}`,
  }
}

export const encodeIndexValue = enc
