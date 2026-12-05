import type { KVCommand } from '../drivers/types.js'
import { encodeValue } from '../drivers/types.js'
import { coerce, toText } from './coerce.js'
import type { Manifest } from './commands.js'
import type { Doc, StoreContext } from './context.js'
import { resolveFieldInfo, valuesAt } from './where.js'

/** @description Sort score for documents without a value in a kvJoin's sort field (they sort last). */
const NULL_SCORE = 9e15

type Scored = [string, number][]

type IndexEntries = {
	eq: string[]
	joins: Scored
	range: Scored
}

export const eqKey = (ctx: StoreContext, field: string, value: unknown): string => {
	const info = resolveFieldInfo(ctx.fields, field)
	return ctx.keys.eq(ctx.slug, field, coerce(value, info.type))
}

/** @description KvJoin index key for documents whose `on` field references `value`. */
export const joinKey = (
	ctx: StoreContext,
	{ desc, on, sort }: { desc: boolean; on: string; sort: string },
	value: unknown,
): string => {
	const info = resolveFieldInfo(ctx.fields, on)
	return ctx.keys.join(ctx.slug, on, `${desc ? '-' : ''}${sort}`, coerce(value, info.type))
}

export const expiryOf = (ctx: StoreContext, doc: Doc): number | undefined => {
	const ttl = ctx.options.ttl
	if (!ttl) {
		return undefined
	}
	const raw = doc[ttl.field]
	if (raw === null || raw === undefined || raw === '') {
		return undefined
	}
	const ms = raw instanceof Date ? raw.getTime() : Date.parse(toText(raw))
	return Number.isNaN(ms) ? undefined : ms
}

const joinEntries = (ctx: StoreContext, doc: Doc): Scored => {
	const joins: Scored = []
	for (const join of ctx.options.joins) {
		const refs = valuesAt(doc, join.on).filter((v) => v !== undefined && v !== null)
		if (refs.length > 0) {
			let score: null | number
			if (join.sort === 'createdAt') {
				score = Date.parse(toText(doc.createdAt)) || 0
			} else {
				const v = coerce(valuesAt(doc, join.sort)[0], resolveFieldInfo(ctx.fields, join.sort).type)
				score = typeof v === 'number' ? v : null
			}
			for (const ref of refs) {
				joins.push([joinKey(ctx, join, ref), score ?? (join.desc ? -NULL_SCORE : NULL_SCORE)])
			}
		}
	}
	return joins
}

const indexEntries = (ctx: StoreContext, doc: Doc): IndexEntries => {
	const eq: string[] = []
	const range: Scored = []
	for (const index of ctx.options.indexes) {
		const info = resolveFieldInfo(ctx.fields, index.field)
		const values = valuesAt(doc, index.field).filter((v) => v !== undefined)
		if (index.type === 'eq') {
			for (const v of values.length > 0 ? values : [null]) {
				eq.push(ctx.keys.eq(ctx.slug, index.field, coerce(v, info.type)))
			}
		} else {
			const score = coerce(values[0], info.type)
			if (typeof score === 'number') {
				range.push([ctx.keys.range(ctx.slug, index.field), score])
			}
		}
	}
	const joins = joinEntries(ctx, doc)
	return { eq: [...new Set(eq)], joins, range }
}

const same = (a: Scored, key: string, score: number) => a.some(([k, s]) => k === key && s === score)

/** @description Commands adding / removing the set and sorted-set entries that changed. */
const entryCommands = (id: string, next: IndexEntries, prev: IndexEntries): KVCommand[] => {
	const cmds: KVCommand[] = []
	for (const key of prev.eq.filter((k) => !next.eq.includes(k))) {
		cmds.push(['srem', key, id])
	}
	for (const [key] of prev.range.filter(([k]) => !next.range.some(([n]) => n === k))) {
		cmds.push(['zrem', key, id])
	}
	for (const [key] of prev.joins.filter(([k]) => !next.joins.some(([n]) => n === k))) {
		cmds.push(['zrem', key, id])
	}
	for (const key of next.eq.filter((k) => !prev.eq.includes(k))) {
		cmds.push(['sadd', key, id])
	}
	for (const [key, score] of next.range.filter(([k, s]) => !same(prev.range, k, s))) {
		cmds.push(['zadd', key, score, id])
	}
	for (const [key, score] of next.joins.filter(([k, s]) => !same(prev.joins, k, s))) {
		cmds.push(['zadd', key, score, id])
	}
	return cmds
}

/**
 * @description Commands (re)building every index entry of a document (not the document value
 * itself).
 */
export const indexCommands = (ctx: StoreContext, doc: Doc, previous?: Doc): KVCommand[] => {
	const id = doc.id
	// On update only the entries that changed are written
	const next = indexEntries(ctx, doc)
	const prev = previous ? indexEntries(ctx, previous) : { eq: [], joins: [], range: [] }
	const cmds: KVCommand[] = []
	if (!previous) {
		cmds.push(['zadd', ctx.keys.all(ctx.slug), Date.parse(toText(doc.createdAt)) || Date.now(), id])
	}
	cmds.push(...entryCommands(id, next, prev))
	const manifest: Manifest = { s: next.eq, z: next.joins.map(([k]) => k) }
	const prevManifest: Manifest = { s: prev.eq, z: prev.joins.map(([k]) => k) }
	if (!previous || JSON.stringify(manifest) !== JSON.stringify(prevManifest)) {
		cmds.push(['set', ctx.keys.manifest(ctx.slug, id), encodeValue(manifest)])
	}
	const expiry = expiryOf(ctx, doc)
	const prevExpiry = previous ? expiryOf(ctx, previous) : undefined
	if (expiry !== undefined && expiry !== prevExpiry) {
		cmds.push(['zadd', ctx.keys.expiry(ctx.slug), expiry, id])
	} else if (expiry === undefined && prevExpiry !== undefined) {
		cmds.push(['zrem', ctx.keys.expiry(ctx.slug), id])
	}
	return cmds
}

export const writeCommands = (ctx: StoreContext, doc: Doc, previous?: Doc): KVCommand[] => {
	const expiry = expiryOf(ctx, doc)
	return [
		[
			'set',
			ctx.keys.doc(ctx.slug, doc.id),
			encodeValue(doc),
			expiry === undefined ? undefined : { pxat: expiry },
		],
		...indexCommands(ctx, doc, previous),
	]
}

export const deleteCommands = (ctx: StoreContext, doc: Doc): KVCommand[] => {
	const id = doc.id
	const entries = indexEntries(ctx, doc)
	return [
		['del', ctx.keys.doc(ctx.slug, id), ctx.keys.manifest(ctx.slug, id)],
		['zrem', ctx.keys.all(ctx.slug), id],
		['zrem', ctx.keys.expiry(ctx.slug), id],
		...entries.eq.map((k): KVCommand => ['srem', k, id]),
		...entries.joins.map(([k]): KVCommand => ['zrem', k, id]),
		...ctx.options.indexes
			.filter((i) => i.type === 'range')
			.map((i): KVCommand => ['zrem', ctx.keys.range(ctx.slug, i.field), id]),
	]
}
