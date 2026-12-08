import type { PayloadRequest } from 'payload'

import type { ReadBatcher } from './batcher.js'
import type { KVCommand, KVDriver } from './drivers/types.js'
import { decodeValue, encodeValue, toNumber } from './drivers/types.js'
import { isSynced, snapshotName } from './fields.js'
import type { Keys } from './keys.js'
import { requestSnapshot } from './request-context.js'
import type { KVFieldDef } from './types.js'

/** @description What reading and restoring KV fields needs from the service. */
export type FieldReadContext = {
	batcher: ReadBatcher
	driver: KVDriver
	keys: Keys
	readField: (
		slug: string,
		id: number | string,
		def: KVFieldDef,
		req?: Partial<PayloadRequest>,
	) => Promise<unknown>
}

/** @description The score an indexed `value` field contributes to its index. */
export const scoreOfValue = (def: KVFieldDef, value: unknown): null | number => {
	if (value === null || value === undefined) {
		return null
	}
	if (def.kind === 'value' && def.type === 'date') {
		// Date.parse converts its argument to a string itself
		const ms = value instanceof Date ? value.getTime() : Date.parse(value as string)
		return Number.isNaN(ms) ? null : ms
	}
	return toNumber(value)
}

/** @description The member count of a set field: from its index when indexed, else SCARD. */
const readSetCount = async (
	{ batcher, keys }: FieldReadContext,
	slug: string,
	id: number | string,
	def: Extract<KVFieldDef, { kind: 'set' }>,
	key: string,
): Promise<null | number> => {
	// The index holds the member count (kept by the same atomic script as the set), so one
	// ZMSCORE answers the whole page; a missing entry means no members
	const n = def.index
		? toNumber(await batcher.load(['zscore', keys.fieldIndex(slug, def.name), String(id)]))
		: toNumber(await batcher.load(['scard', key]))
	if (!n) {
		return null
	}
	return n
}

/**
 * @description The stored value of a field (batched), `null` when missing, or `undefined` for a
 * kind that has no KV value of its own.
 */
const readStored = async (
	ctx: FieldReadContext,
	slug: string,
	id: number | string,
	def: KVFieldDef,
	key: string,
): Promise<unknown> => {
	const { batcher } = ctx
	if (def.kind === 'counter') {
		return toNumber(await batcher.load(['get', key]))
	}
	if (def.kind === 'value') {
		const raw = await batcher.load(['get', key])
		return raw === null || raw === undefined ? null : decodeValue(raw)
	}
	if (def.kind === 'list') {
		const limit = def.readLimit ?? 10
		const raw = (await batcher.load(['lrange', key, 0, Math.max(0, limit - 1)])) as null | unknown[]
		return raw?.length ? raw.map((item) => decodeValue(item)) : null
	}
	if (def.kind === 'set') {
		if (def.expose === 'members') {
			const raw = (await batcher.load(['smembers', key])) as null | string[]
			return raw?.length ? [...raw].toSorted() : null
		}
		return readSetCount(ctx, slug, id, def, key)
	}
	return undefined
}

/** @description What a missing field reads as. */
const emptyValue = (
	def: Extract<KVFieldDef, { kind: 'counter' | 'list' | 'set' | 'value' }>,
): unknown => {
	if (def.kind === 'counter') {
		return def.defaultValue ?? 0
	}
	if (def.kind === 'set') {
		return def.expose === 'members' ? [] : 0
	}
	if (def.kind === 'list') {
		return []
	}
	return def.defaultValue ?? null
}

/**
 * @description Restores a missing KV value from its database snapshot (never overwrites a newer
 * value).
 */
export const reseedField = async (
	{ driver, keys }: FieldReadContext,
	slug: string,
	id: number | string,
	def: KVFieldDef,
	snap: unknown,
): Promise<void> => {
	const key = keys.field(slug, id, def.name)
	if (def.kind === 'counter') {
		const n = toNumber(snap)
		if (n === null) {
			return
		}
		const [ok] = await driver.exec([['set', key, String(n), { nx: true }]])
		if (ok === 'OK' && def.index) {
			await driver.exec([['zadd', keys.fieldIndex(slug, def.name), n, String(id)]])
		}
	} else if (def.kind === 'value') {
		const [ok] = await driver.exec([['set', key, encodeValue(snap), { nx: true }]])
		const score = scoreOfValue(def, snap)
		if (ok === 'OK' && def.index && score !== null) {
			await driver.exec([['zadd', keys.fieldIndex(slug, def.name), score, String(id)]])
		}
	} else if (def.kind === 'list') {
		if (!Array.isArray(snap) || snap.length === 0) {
			return
		}
		const [exists] = await driver.exec([['exists', key]])
		if (!exists) {
			await driver.exec([['rpush', key, ...snap.map((item) => encodeValue(item))]])
		}
	} else if (def.kind === 'set') {
		if (!Array.isArray(snap) || snap.length === 0) {
			return
		}
		const [exists] = await driver.exec([['exists', key]])
		if (!exists) {
			const members = (snap as unknown[]).map(String)
			const cmds: KVCommand[] = [['sadd', key, ...members]]
			if (def.index) {
				cmds.push(['zadd', keys.fieldIndex(slug, def.name), members.length, String(id)])
			}
			await driver.exec(cmds, { atomic: true })
		}
	}
}

/**
 * @description Reads a field from KV, restoring a lost key from the request's snapshot and
 * filling in the field's empty value.
 */
export const readFieldFromKV = async (
	ctx: FieldReadContext,
	slug: string,
	id: number | string,
	def: KVFieldDef,
	key: string,
	req?: Partial<PayloadRequest>,
): Promise<unknown> => {
	if (def.kind !== 'counter' && def.kind !== 'list' && def.kind !== 'set' && def.kind !== 'value') {
		return undefined
	}
	const value = await readStored(ctx, slug, id, def, key)

	if (value === null && isSynced(def)) {
		const sync = 'sync' in def && typeof def.sync === 'object' ? def.sync : {}
		if (sync.hydrateOnMiss !== false) {
			const snap = requestSnapshot(req, `${slug}:${id}:${snapshotName(def)}`)
			if (snap !== null && snap !== undefined) {
				// A pending (not yet synced) change means KV is authoritative and the value is empty on
				// purpose (cleared, last member removed): only a lost key is restored from the snapshot.
				// Pending includes a sync round that popped the id but has not written the snapshot yet.
				const pending = await Promise.all([
					ctx.batcher.load(['sismember', ctx.keys.dirty(slug, def.name), String(id)]),
					ctx.batcher.load(['sismember', ctx.keys.syncing(slug, def.name), String(id)]),
					ctx.batcher.load(['get', ctx.keys.popping(slug)]),
				])
				if (!pending.some(Number)) {
					await reseedField(ctx, slug, id, def, snap)
					return ctx.readField(slug, id, def)
				}
			}
		}
	}

	return value === null ? emptyValue(def) : value
}

/** @description Full value used for write-behind snapshots (lists and sets are read completely). */
export const snapshotCommandFor = (
	keys: Keys,
	slug: string,
	id: number | string,
	def: KVFieldDef,
): KVCommand | undefined => {
	const key = keys.field(slug, id, def.name)
	if (def.kind === 'counter' || def.kind === 'value') {
		return ['get', key]
	}
	if (def.kind === 'list') {
		return ['lrange', key, 0, -1]
	}
	if (def.kind === 'set') {
		return ['smembers', key]
	}
	return undefined
}

export const decodeSnapshotValue = (def: KVFieldDef, raw: unknown): unknown => {
	if (def.kind === 'counter') {
		return toNumber(raw)
	}
	if (def.kind === 'value') {
		return raw === null || raw === undefined ? null : decodeValue(raw)
	}
	if (def.kind === 'list') {
		return Array.isArray(raw) && raw.length > 0
			? (raw as unknown[]).map((item) => decodeValue(item))
			: null
	}
	if (def.kind === 'set') {
		return Array.isArray(raw) && raw.length > 0
			? (raw as (number | string)[]).map(String).toSorted()
			: null
	}
	return null
}
