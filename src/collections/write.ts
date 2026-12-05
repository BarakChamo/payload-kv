import type { Where } from 'payload'
import { ValidationError } from 'payload'

import type { KVCommand, KVGuard } from '../drivers/types.js'
import { encodeValue } from '../drivers/types.js'
import { defined } from '../utils/invariant.js'
import { ulid } from '../utils/ulid.js'
import { coerce, toText } from './coerce.js'
import { WRITE_ATTEMPTS } from './commands.js'
import type { Doc, Req, StoreContext } from './context.js'
import { cached, remember } from './context.js'
import { eqKey, writeCommands } from './indexes.js'
import { load } from './load.js'
import { findOne, query } from './read.js'
import { resolveFieldInfo, sortDocs } from './where.js'

type UniqueGuard = { field: string; guard: KVGuard }

const strip = (ctx: StoreContext, data: Record<string, unknown>): Record<string, unknown> => {
	const out: Record<string, unknown> = {}
	const virtual = new Set(
		ctx.fields
			.filter((f) => 'virtual' in f && (f as { virtual?: unknown }).virtual)
			.map((f) => f.name),
	)
	for (const [key, value] of Object.entries(data)) {
		if (value !== undefined && !virtual.has(key)) {
			out[key] = value
		}
	}
	return out
}

/**
 * @description Guards enforcing `unique: true` fields through their index (what a DB unique constraint would
 * do). Checked inside the write itself, so two concurrent writes can't both claim a value.
 */
const uniqueGuards = (ctx: StoreContext, doc: Doc, previous?: Doc): UniqueGuard[] =>
	ctx.fields
		.filter((f) => (f as { unique?: boolean }).unique && f.name !== 'id')
		.map((f) => ({ name: f.name, value: doc[f.name] }))
		.filter((c) => c.value !== null && c.value !== undefined && c.value !== '')
		// Unchanged values were already unique
		.filter((c) => !previous || JSON.stringify(previous[c.name]) !== JSON.stringify(c.value))
		.map((c) => {
			const base = {
				docPrefix: ctx.keys.doc(ctx.slug, ''),
				id: doc.id,
				type: 'unique' as const,
			}
			const index = ctx.options.indexes.find((i) => i.field === c.name)
			if (index?.type === 'range') {
				const score = coerce(c.value, resolveFieldInfo(ctx.fields, c.name).type)
				if (typeof score === 'number') {
					return {
						field: c.name,
						guard: { ...base, key: ctx.keys.range(ctx.slug, c.name), score },
					}
				}
			}
			return { field: c.name, guard: { ...base, key: eqKey(ctx, c.name, c.value) } }
		})

/** @description Guard: the document is stored exactly as `doc` (or, for `null`, doesn't exist). */
export const unchangedGuard = (ctx: StoreContext, id: string, doc: Doc | null): KVGuard => ({
	key: ctx.keys.doc(ctx.slug, id),
	type: 'equals',
	value: doc ? encodeValue(doc) : null,
})

/**
 * @description Runs `commands` only if every guard holds; returns the indexes of the guards that
 * failed.
 */
export const guarded = async (
	ctx: StoreContext,
	guards: KVGuard[],
	commands: KVCommand[],
): Promise<number[]> => {
	const [failed] = (await ctx.driver.exec([['guarded', guards, commands]])) as [
		number[] | undefined,
	]
	return failed ?? []
}

const uniqueError = (ctx: StoreContext, fields: string[]): ValidationError =>
	new ValidationError({
		collection: ctx.slug,
		errors: fields.map((path) => ({ message: 'Value must be unique', path })),
	})

/** @description The field of the unique guard at `index` in a guard list led by the document guard. */
const guardField = (unique: UniqueGuard[], index: number): string =>
	defined(unique[index - 1], `unique guard ${index}`).field

export const create = async (
	ctx: StoreContext,
	args: { customID?: number | string; data: Record<string, unknown>; req?: Req },
): Promise<Doc> => {
	const now = new Date(Date.now()).toISOString()
	const data = strip(ctx, args.data)
	const id = toText(data.id ?? args.customID ?? ulid())
	const doc: Doc = {
		...data,
		id,
		createdAt: data.createdAt ?? now,
		updatedAt: data.updatedAt ?? now,
	}
	const ttl = ctx.options.ttl
	if (ttl?.seconds !== undefined && (doc[ttl.field] === undefined || doc[ttl.field] === null)) {
		doc[ttl.field] = new Date(Date.now() + ttl.seconds * 1000).toISOString()
	}
	// The id must be free and unique values unclaimed, checked atomically with the write
	const unique = uniqueGuards(ctx, doc)
	const failed = await guarded(
		ctx,
		[unchangedGuard(ctx, id, null), ...unique.map((u) => u.guard)],
		writeCommands(ctx, doc),
	)
	if (failed.length > 0) {
		throw uniqueError(
			ctx,
			failed.map((i) => (i === 0 ? 'id' : guardField(unique, i))),
		)
	}
	remember(ctx.slug, args.req, [doc])
	return doc
}

const merge = (ctx: StoreContext, previous: Doc, clean: Record<string, unknown>): Doc => {
	const doc: Doc = {
		...previous,
		...clean,
		id: previous.id,
		createdAt: previous.createdAt,
		updatedAt: clean.updatedAt ?? new Date(Date.now()).toISOString(),
	}
	const ttl = ctx.options.ttl
	// Payload passes the whole merged document, so an unchanged expiry is not an explicit one:
	// Restart the TTL unless this update actually sets a different expiry.
	const explicitExpiry =
		clean[ttl?.field ?? ''] !== undefined && clean[ttl?.field ?? ''] !== previous[ttl?.field ?? '']
	if (ttl?.seconds !== undefined && ctx.options.refreshTTLOnUpdate && !explicitExpiry) {
		doc[ttl.field] = new Date(Date.now() + ttl.seconds * 1000).toISOString()
	}
	return doc
}

/**
 * @description Writes an update. The write only lands if the document is still stored as `previous`, so the
 * index entries computed from it are right; if another request changed it in between, the update
 * is re-applied to the latest version (last writer wins, as in a database).
 */
const update = async (
	ctx: StoreContext,
	previous: Doc,
	data: Record<string, unknown>,
	req: Req,
): Promise<Doc | null> => {
	const clean = strip(ctx, data)
	let base: Doc | null = previous
	for (let attempt = 0; attempt < WRITE_ATTEMPTS && base; attempt += 1) {
		const doc = merge(ctx, base, clean)
		const unique = uniqueGuards(ctx, doc, base)
		const failed = await guarded(
			ctx,
			[unchangedGuard(ctx, base.id, base), ...unique.map((u) => u.guard)],
			writeCommands(ctx, doc, base),
		)
		if (failed.length === 0) {
			remember(ctx.slug, req, [doc])
			return doc
		}
		if (!failed.includes(0)) {
			throw uniqueError(
				ctx,
				failed.map((i) => guardField(unique, i)),
			)
		}
		// Changed (or deleted) by another request: retry on the stored version
		const [latest] = await load(ctx, [base.id], req)
		base = latest ?? null
	}
	if (!base) {
		return null
	}
	throw new Error(
		`[payload-kv] "${ctx.slug}" document ${previous.id} kept changing during the update; try again`,
	)
}

/**
 * @description The current document for a write: from this request's cache (Payload just read it)
 * or KV.
 */
export const current = async (
	ctx: StoreContext,
	args: { id?: number | string; req?: Req | undefined; where?: Where | undefined },
): Promise<Doc | null> => {
	if (args.id !== undefined) {
		const id = String(args.id)
		const hit = cached(ctx.slug, args.req, id)
		if (hit) {
			return hit
		}
		const [doc] = await load(ctx, [id], args.req)
		return doc ?? null
	}
	return findOne(ctx, { req: args.req, where: args.where })
}

export const updateOne = async (
	ctx: StoreContext,
	args: {
		data: Record<string, unknown>
		id?: number | string
		req?: Req | undefined
		where?: Where | undefined
	},
): Promise<Doc | null> => {
	const previous = await current(ctx, args)
	if (!previous) {
		return null
	}
	return update(ctx, previous, args.data, args.req)
}

export const updateMany = async (
	ctx: StoreContext,
	args: {
		data: Record<string, unknown>
		limit?: number
		req?: Req
		sort?: unknown
		where: Where
	},
): Promise<Doc[]> => {
	let docs = sortDocs(await query(ctx, args.where, args.req), args.sort, ctx.fields) as Doc[]
	if (args.limit) {
		docs = docs.slice(0, args.limit)
	}
	const out: Doc[] = []
	for (const doc of docs) {
		const updated = await update(ctx, doc, args.data, args.req)
		if (updated) {
			out.push(updated)
		}
	}
	return out
}

export const upsert = async (
	ctx: StoreContext,
	args: { data: Record<string, unknown>; req?: Req; where: Where },
): Promise<Doc> => {
	const existing = await findOne(ctx, { req: args.req, where: args.where })
	const updated = existing ? await update(ctx, existing, args.data, args.req) : null
	return updated ?? create(ctx, { data: args.data, req: args.req })
}
