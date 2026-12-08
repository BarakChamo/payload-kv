import type { PayloadRequest, Where } from 'payload'

import { chunk } from '../collections/commands.js'
import { KVQueryError } from '../collections/where.js'
import type { KVCommand, ScoreBound } from '../drivers/types.js'
import { toNumber } from '../drivers/types.js'
import type { KVFieldDef } from '../types.js'
import { defined } from '../utils/invariant.js'
import type { Condition } from './conditions.js'
import { and, defaultOf, testScore } from './conditions.js'
import type { QueryContext } from './context.js'
import { castIDsOf, indexKeyOf, maxCandidatesOf, scorerOf } from './context.js'

/** @description A database-first find's page: its ids in order, and the totals for afterOperation. */
export type SortState = {
	ids: string[]
	limit: number
	page: number
	pagination: boolean
	total: number
}

export type KVSort = { def: KVFieldDef; desc: boolean }

/**
 * @description The database order of the id-list path: the SQL sort keys, else the collection's
 * `defaultSort`, else the adapters' default (`-createdAt`, or `-id` without timestamps), then their
 * `-createdAt` fallback and `-id`, so equal keys never reorder between queries.
 */
const dbSort = (ctx: QueryContext, req: PayloadRequest, sqlSort: string[]): string[] => {
	const { config } = req.payload.collections[ctx.slug as never] as {
		config: { defaultSort?: unknown; timestamps?: boolean }
	}
	const timestamps = config.timestamps !== false
	const fallback = [config.defaultSort]
		.flat()
		.filter((s): s is string => typeof s === 'string' && s !== '')
	const given = sqlSort.length > 0 ? sqlSort : fallback
	const sort = given.length > 0 ? [...given] : [timestamps ? '-createdAt' : '-id']
	const has = (path: string) => sort.some((s) => s.replace(/^-/u, '') === path)
	if (timestamps && !has('createdAt')) {
		sort.push('-createdAt')
	}
	if (!has('id')) {
		sort.push('-id')
	}
	return sort
}

/** @description Orders candidates by a KV score: documents without one last, ties by position. */
const byScore =
	(s: (null | number)[], dflt: null | number, desc: boolean) =>
	(a: { i: number }, b: { i: number }): number => {
		const va = s[a.i] ?? dflt
		const vb = s[b.i] ?? dflt
		if (va === vb) {
			return a.i - b.i
		}
		if (va === null) {
			return 1
		}
		if (vb === null) {
			return -1
		}
		return desc ? vb - va : va - vb
	}

/** @description Scores of every needed field for every candidate, in one pipeline. */
const scoresOf = async (
	ctx: QueryContext,
	defs: KVFieldDef[],
	ids: string[],
): Promise<Map<KVFieldDef, (null | number)[]>> => {
	const cmds: KVCommand[] = []
	for (const def of defs) {
		for (let i = 0; i < ids.length; i += 1000) {
			cmds.push(['zmscore', indexKeyOf(ctx, def), ...ids.slice(i, i + 1000)])
		}
	}
	const results = (await ctx.service.driver.exec(cmds)) as unknown[][]
	const scores = new Map<KVFieldDef, (null | number)[]>()
	let r = 0
	for (const def of defs) {
		const values: (null | number)[] = []
		for (let i = 0; i < ids.length; i += 1000) {
			values.push(...(results[r] ?? []).map((v) => toNumber(v)))
			r += 1
		}
		scores.set(def, values)
	}
	return scores
}

/**
 * @description Database-first: candidates from one id-only query, filtered and ordered by KV
 * scores.
 */
export const candidates = async (
	ctx: QueryContext,
	args: {
		base: Where
		conditions: Condition[]
		req: PayloadRequest
		sort?: KVSort | undefined
		sqlSort: string[]
		where: Where
	},
): Promise<string[]> => {
	const maxCandidates = maxCandidatesOf(ctx)
	const result = await args.req.payload.db.find({
		collection: ctx.slug as never,
		limit: maxCandidates + 1,
		pagination: false,
		req: args.req,
		select: { id: true },
		sort: dbSort(ctx, args.req, args.sqlSort),
		where: and(args.where, args.base),
	} as never)
	const ids = (result.docs as { id: number | string }[]).map((d) => String(d.id))
	if (ids.length > maxCandidates) {
		throw new KVQueryError(
			`the query matched more than ${maxCandidates} documents before KV filtering/sorting (maxSortCandidates); add filters`,
		)
	}
	if (ids.length === 0) {
		return ids
	}
	const defs = [
		...new Set([...args.conditions.map((c) => c.def), ...(args.sort ? [args.sort.def] : [])]),
	]
	const scores = await scoresOf(ctx, defs, ids)
	let order = ids.map((id, i) => ({ i, id }))
	for (const c of args.conditions) {
		const s = defined(scores.get(c.def), 'scores of a condition field')
		const dflt = defaultOf(c.def)
		const scorer = scorerOf(ctx, c.def)
		order = order.filter((o) => testScore(c.op, c.operand, s[o.i] ?? null, dflt, scorer))
	}
	if (args.sort) {
		const s = defined(scores.get(args.sort.def), 'scores of the sort field')
		order.sort(byScore(s, defaultOf(args.sort.def), args.sort.desc))
	}
	return order.map((o) => o.id)
}

/** @description The stored scores that sort before documents without a stored value. */
const regionBounds = (desc: boolean, dflt: null | number): [ScoreBound, ScoreBound] => {
	if (dflt === null) {
		return ['-inf', '+inf']
	}
	return desc ? [`(${dflt}`, '+inf'] : ['-inf', `(${dflt}`]
}

/** @description How many of these ids the database holds: id-only counts of up to 1000 ids each. */
const existing = async (ctx: QueryContext, req: PayloadRequest, ids: string[]): Promise<number> => {
	const counts = await Promise.all(
		chunk(ids, 1000).map(async (part) =>
			req.payload.db.count({
				collection: ctx.slug as never,
				req,
				where: { id: { in: castIDsOf(ctx, part) } },
			}),
		),
	)
	return counts.reduce((n, c) => n + c.totalDocs, 0)
}

/**
 * @description Leaderboard fast path: no other filter and unrestricted read access → read the page straight
 * from the Redis index. Returns undefined (general path) when the page reaches documents without
 * a stored value, when equal scores straddle a page boundary, or when an indexed id on or before
 * the page is stale.
 */
export const leaderboard = async (
	ctx: QueryContext,
	args: {
		limit: number
		page: number
		req: PayloadRequest
		sort: KVSort
		sqlSort: string[]
	},
): Promise<SortState | undefined> => {
	const { def, desc } = args.sort
	const [min, max] = regionBounds(desc, defaultOf(def))
	const offset = (args.page - 1) * args.limit
	const need = offset + args.limit
	const key = indexKeyOf(ctx, def)
	// One item before the page, to detect boundary ties
	const from = Math.max(0, offset - 1)
	// Every rank up to the page: a stale id before it would shift the page
	const [regionSize, ranked] = (await ctx.service.driver.exec([
		['zcount', key, min, max],
		['zrangebyscore', key, min, max, { count: need + 1, offset: 0, rev: desc }],
	])) as [number, string[]]
	if (regionSize < need || ranked.length === 0) {
		return undefined
	}
	const ids = ranked.slice(from)
	const [raw] = (await ctx.service.driver.exec([['zmscore', key, ...ids]])) as [unknown[]]
	const s = raw.map((v) => toNumber(v))
	const first = offset > 0 ? 1 : 0
	const last = first + args.limit - 1
	if (
		(first > 0 && s[first - 1] === s[first]) ||
		(ids.length > last + 1 && s[last] === s[last + 1])
	) {
		return undefined
	}
	const pageIds = ids.slice(first, last + 1)
	const pageScores = new Map(pageIds.map((id, i) => [id, s[first + i] ?? 0]))
	const [found, count, before] = await Promise.all([
		args.req.payload.db.find({
			collection: ctx.slug as never,
			limit: 0,
			pagination: false,
			req: args.req,
			select: { id: true },
			sort: dbSort(ctx, args.req, args.sqlSort),
			where: { id: { in: castIDsOf(ctx, pageIds) } },
		} as never),
		args.req.payload.db.count({
			collection: ctx.slug as never,
			req: args.req,
			where: {},
		}),
		existing(ctx, args.req, ranked.slice(0, offset)),
	])
	const dbOrder = (found.docs as { id: number | string }[]).map((d) => String(d.id))
	if (dbOrder.length !== pageIds.length || before !== offset) {
		return undefined
	}
	// Equal scores inside the page keep the database tie-break order (same as the general path)
	const ordered = dbOrder
		.map((id, i) => ({ i, id, score: defined(pageScores.get(id), 'score of a page id') }))
		.toSorted((a, b) => {
			if (a.score === b.score) {
				return a.i - b.i
			}
			return desc ? b.score - a.score : a.score - b.score
		})
		.map((o) => o.id)
	return {
		ids: ordered,
		limit: args.limit,
		page: args.page,
		pagination: true,
		total: count.totalDocs,
	}
}
