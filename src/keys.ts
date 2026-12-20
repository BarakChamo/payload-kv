/**
 * @description Key schema. Everything lives under `{prefix}:v1:` so the layout can be versioned.
 *
 * Attached fields (on SQL documents):
 * f:{slug}:{id}:{field}         value / counter / list / set
 * b:{slug}:{id}:{field}         count-synced set: members lost from KV (count = base + SCARD)
 * i:{slug}:{field}              sorted-set index (member = doc id, score = value)
 * d:{slug}:{field}              dirty set for write-behind sync.
 * s:{slug}:{field}              ids a sync round popped and has not written yet
 * p:{slug}                      sync rounds moving ids from dirty to in-flight (a counter)
 *
 * KV collections: c:{slug}:d:{id} document JSON c:{slug}:all sorted set of ids, score = createdAt
 * (ms) c:{slug}:z:{field} range index (number / date) c:{slug}:e:{field}:{value} equality index
 * (set of ids) c:{slug}:j:{on}:{sort}:{val} kvJoin index: ids referencing {val}, scored by the
 * join's sort field c:{slug}:m:{id} manifest: index keys a doc belongs to (for cleanup after
 * expiry) c:{slug}:exp sorted set of ids, score = expiry (ms)
 *
 * Payload's built-in KV:
 * kv:{key}
 */
export type Keys = ReturnType<typeof createKeys>

/**
 * @description Values over this many UTF-8 bytes are hashed in index keys (Cloudflare KV keys are
 * limited to 512 bytes).
 */
export const MAX_KEY_VALUE_LENGTH = 200

/** @description 64-bit FNV-1a (sync, dependency-free) of UTF-8 bytes, as 16 hex characters. */
const fnv1a64 = (bytes: Uint8Array): string => {
	let hash = 0xcb_f2_9c_e4_84_22_23_25n
	for (const byte of bytes) {
		// oxlint-disable-next-line eslint/no-bitwise -- FNV-1a is defined by XOR; another hash would change stored index keys
		hash ^= BigInt(byte)
		hash = BigInt.asUintN(64, hash * 0x1_00_00_00_01_b3n)
	}
	return hash.toString(16).padStart(16, '0')
}

/** @description The value's string form (`String(value)`; dates as ISO strings). */
const toText = (value: unknown): string => {
	if (value instanceof Date) {
		return value.toISOString()
	}
	if (
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean' ||
		typeof value === 'bigint' ||
		typeof value === 'symbol'
	) {
		return String(value)
	}
	// Arrays and other objects keep their own string form (`a,b`, `[object Object]`)
	return (value as { toString: () => string }).toString()
}

/**
 * @description Encodes a value for an index key. Only printable characters (Cloudflare rejects
 * control characters in keys): "no value" is `!null`, and values starting with `!` get it doubled
 * so they can't collide with it. Values over 200 UTF-8 bytes are hashed (`!h:` + 64-bit hash);
 * queries on them are not treated as exact, so a collision can never return a wrong document.
 */
const enc = (value: unknown): string => {
	if (value === null || value === undefined) {
		return '!null'
	}
	if (typeof value === 'object' && 'value' in value && 'relationTo' in value) {
		const v = value as { relationTo: string; value: unknown }
		return `${v.relationTo}|${enc(v.value)}`
	}
	const text = toText(value)
	const bytes = new TextEncoder().encode(text)
	if (bytes.length > MAX_KEY_VALUE_LENGTH) {
		return `!h:${fnv1a64(bytes)}`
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
		join: (slug: string, on: string, sort: string, value: unknown) =>
			`${p}:c:${slug}:j:${on}:${sort}:${enc(value)}`,
		manifest: (slug: string, id: number | string) => `${p}:c:${slug}:m:${id}`,
		popping: (slug: string) => `${p}:p:${slug}`,
		prefix: p,
		range: (slug: string, field: string) => `${p}:c:${slug}:z:${field}`,
		setBase: (slug: string, id: number | string, field: string) => `${p}:b:${slug}:${id}:${field}`,
		syncing: (slug: string, field: string) => `${p}:s:${slug}:${field}`,
	}
}
