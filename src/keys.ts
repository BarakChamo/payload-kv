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

/** Values longer than this are hashed in index keys (Cloudflare KV keys are limited to 512 bytes). */
export const MAX_KEY_VALUE_LENGTH = 200

/** 64-bit FNV-1a (sync, dependency-free) as 16 hex characters. */
const fnv1a64 = (text: string): string => {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte)
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash.toString(16).padStart(16, '0')
}

/**
 * Encodes a value for an index key. Only printable characters (Cloudflare rejects control
 * characters in keys): "no value" is `!null`, and values starting with `!` get it doubled so they
 * can't collide with it. Long values are hashed (`!h:` + 64-bit hash); queries on them are not
 * treated as exact, so a collision can never return a wrong document.
 */
const enc = (value: unknown): string => {
  if (value === null || value === undefined) {
    return '!null'
  }
  if (typeof value === 'object' && 'value' in (value as object) && 'relationTo' in (value as object)) {
    const v = value as { relationTo: string; value: unknown }
    return `${v.relationTo}|${enc(v.value)}`
  }
  const text = value instanceof Date ? value.toISOString() : String(value)
  if (text.length > MAX_KEY_VALUE_LENGTH) {
    return `!h:${fnv1a64(text)}`
  }
  return text.startsWith('!') ? `!${text}` : text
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
