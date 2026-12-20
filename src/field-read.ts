import type { PayloadRequest } from 'payload'

import type { ReadBatcher } from './batcher.js'
import type { KVCommand, KVDriver } from './drivers/types.js'
import { decodeValue, encodeValue, toNumber } from './drivers/types.js'
import { isCountSnapshot, isSynced, snapshotName } from './fields.js'
import type { Keys } from './keys.js'
import { requestSnapshot } from './request-context.js'
import type { SetDef } from './set-count.js'
import { countOf, readCountSnapshot, readSetCount, setBaseCommand } from './set-count.js'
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
		// Set counts go through readSetCount
		const raw = (await batcher.load(['smembers', key])) as null | string[]
		return raw?.length ? [...raw].toSorted() : null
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

/** @description Restores a lost set: its members, or for a count snapshot only its count (base). */
const reseedSet = async (
	{ driver, keys }: FieldReadContext,
	slug: string,
	id: number | string,
	def: SetDef,
	snap: unknown,
): Promise<void> => {
	const key = keys.field(slug, id, def.name)
	if (isCountSnapshot(def)) {
		// One atomic step; members are not restored
		const n = countOf(snap)
		if (n !== null) {
			await driver.exec([setBaseCommand(keys, slug, id, def, n)])
		}
		return
	}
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

/**
 * @description Restores a missing KV value from its database snapshot (never overwrites a newer
 * value).
 */
export const reseedField = async (
	ctx: FieldReadContext,
	slug: string,
	id: number | string,
	def: KVFieldDef,
	snap: unknown,
): Promise<void> => {
	const { driver, keys } = ctx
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
		await reseedSet(ctx, slug, id, def, snap)
	}
}

/**
 * @description Re-seeds a lost value from the request's snapshot, unless the field has a pending
 * change. Returns whether it did.
 */
const restoreFromSnapshot = async (
	ctx: FieldReadContext,
	slug: string,
	id: number | string,
	def: KVFieldDef,
	req: Partial<PayloadRequest> | undefined,
): Promise<boolean> => {
	const sync = 'sync' in def && typeof def.sync === 'object' ? def.sync : undefined
	if (!isSynced(def) || sync?.hydrateOnMiss === false) {
		return false
	}
	const snap = requestSnapshot(req, `${slug}:${id}:${snapshotName(def)}`)
	// A count snapshot of 0 has nothing to restore: zero-count reads stay free
	if (snap === null || snap === undefined || (isCountSnapshot(def) && !countOf(snap))) {
		return false
	}
	// A pending (not yet synced) change means KV is authoritative and the value is empty on
	// purpose (cleared, last member removed): only a lost key is restored from the snapshot.
	// Pending includes a sync round that popped the id but has not written the snapshot yet.
	const pending = await Promise.all([
		ctx.batcher.load(['sismember', ctx.keys.dirty(slug, def.name), String(id)]),
		ctx.batcher.load(['sismember', ctx.keys.syncing(slug, def.name), String(id)]),
		ctx.batcher.load(['get', ctx.keys.popping(slug)]),
	])
	if (pending.some(Number)) {
		return false
	}
	await reseedField(ctx, slug, id, def, snap)
	return true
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
	const counted =
		def.kind === 'set' && def.expose !== 'members'
			? await readSetCount(ctx, slug, id, def, key)
			: undefined
	const value = counted ? counted.n : await readStored(ctx, slug, id, def, key)
	// A count-synced set whose base was lost has a value, but not the whole count
	if ((value === null || counted?.lost) && (await restoreFromSnapshot(ctx, slug, id, def, req))) {
		return ctx.readField(slug, id, def)
	}
	return value === null ? emptyValue(def) : value
}

/** @description The command reading a snapshot's full value (lists and sets completely). */
const snapshotCommandFor = (key: string, def: KVFieldDef): KVCommand | undefined => {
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

/**
 * @description Reads the raw value a write-behind snapshot is made of (batched; lists and sets are
 * read completely, count-synced sets as their count).
 */
export const readSnapshotRaw = async (
	ctx: FieldReadContext,
	slug: string,
	id: number | string,
	def: KVFieldDef,
): Promise<unknown> => {
	const key = ctx.keys.field(slug, id, def.name)
	if (def.kind === 'set' && isCountSnapshot(def)) {
		return readCountSnapshot(ctx, slug, id, def)
	}
	const command = snapshotCommandFor(key, def)
	return command ? ctx.batcher.load(command) : undefined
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
	if (isCountSnapshot(def)) {
		return countOf(raw)
	}
	if (def.kind === 'set') {
		return Array.isArray(raw) && raw.length > 0
			? (raw as (number | string)[]).map(String).toSorted()
			: null
	}
	return null
}
