import type { KVCommand } from './drivers/types.js'
import { toNumber } from './drivers/types.js'
import type { FieldReadContext } from './field-read.js'
import { isCountSnapshot } from './fields.js'
import type { Keys } from './keys.js'
import type { KVFieldDef } from './types.js'

/*
 * Counts of kvSet fields, and the base count of count-synced sets (`sync: { mode: 'count' }`): the
 * count is SCARD + base. A missing base (or `~{survivors}`, written by the first write after a loss)
 * means "not initialised yet, or lost", never zero.
 */

export type SetDef = Extract<KVFieldDef, { kind: 'set' }>

/**
 * @description The member count of a set field (`null` for none): from its index when indexed, else
 * SCARD plus a count-synced set's base. `lost`: that base is missing or not initialised (unindexed
 * reads only; indexed ones are repaired by the next write).
 */
export const readSetCount = async (
	{ batcher, keys }: FieldReadContext,
	slug: string,
	id: number | string,
	def: SetDef,
	key: string,
): Promise<{ lost: boolean; n: null | number }> => {
	// The index holds the member count (kept by the same atomic script as the set), so one
	// ZMSCORE answers the whole page; a missing entry means no members
	if (def.index) {
		const n = toNumber(await batcher.load(['zscore', keys.fieldIndex(slug, def.name), String(id)]))
		return { lost: false, n: n === 0 ? null : n }
	}
	const counted = isCountSnapshot(def)
	const [size, base] = await Promise.all([
		batcher.load(['scard', key]),
		counted ? batcher.load(['get', keys.setBase(slug, id, def.name)]) : null,
	])
	const n = (toNumber(size) ?? 0) + (toNumber(base) ?? 0)
	return { lost: counted && toNumber(base) === null, n: n === 0 ? null : n }
}

/**
 * @description The atomic script that initialises a count-synced set's base from its snapshot
 * count (unless already set) and re-scores its index entry. It marks the document dirty only when
 * the count it initialised differs from the snapshot (members changed while the base was lost).
 */
export const setBaseCommand = (
	keys: Keys,
	slug: string,
	id: number | string,
	def: SetDef,
	snapshot: number,
): KVCommand => [
	'script',
	'set_base',
	[
		keys.field(slug, id, def.name),
		def.index ? keys.fieldIndex(slug, def.name) : '',
		keys.setBase(slug, id, def.name),
		keys.dirty(slug, def.name),
	],
	[String(id), String(snapshot)],
]

/** @description A count snapshot as a number (an array is one written before count mode). */
export const countOf = (raw: unknown): null | number =>
	toNumber(Array.isArray(raw) ? raw.length : raw)

/**
 * @description The count a count-synced set's snapshot gets (SCARD + base, not the index), or
 * `undefined` to keep the snapshot while the base is lost.
 */
export const readCountSnapshot = async (
	{ batcher, keys }: FieldReadContext,
	slug: string,
	id: number | string,
	def: SetDef,
): Promise<number | undefined> => {
	const [size, base] = await Promise.all([
		batcher.load(['scard', keys.field(slug, id, def.name)]),
		batcher.load(['get', keys.setBase(slug, id, def.name)]),
	])
	const restored = toNumber(base)
	return restored === null ? undefined : (toNumber(size) ?? 0) + restored
}
