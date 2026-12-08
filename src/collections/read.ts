import type { Where } from 'payload'

import { coerce, toText } from './coerce.js'
import type { Doc, Req, StoreContext } from './context.js'
import { allIDs, guardScan, load } from './load.js'
import { alive, orderByIndex, sortSource } from './order.js'
import type { Paginated } from './paginate.js'
import { directLoad, paginate } from './paginate.js'
import type { Plan } from './plan.js'
import { plan } from './plan.js'
import { prune } from './prune.js'
import { matchesWhere, parseSort, resolveFieldInfo, sortDocs, valuesAt } from './where.js'

export type FindArgs = {
	limit?: number | undefined
	page?: number
	pagination?: boolean
	req?: Req | undefined
	sort?: unknown
	where?: Where | undefined
}

/** @description Live documents: index size minus documents that expired but are still indexed. */
const countAll = async (ctx: StoreContext): Promise<number> => {
	const [total, expired] = (await ctx.driver.exec([
		['zcard', ctx.keys.all(ctx.slug)],
		['zcount', ctx.keys.expiry(ctx.slug), '-inf', Date.now()],
	])) as [number, number]
	return total - expired
}

/**
 * @description All documents matching `where` (unsorted). Loads candidates and evaluates the full
 * where in memory.
 */
export const query = async (
	ctx: StoreContext,
	where: undefined | Where,
	req?: Req,
): Promise<Doc[]> => {
	const planned = await plan(ctx, where)
	let ids = planned.ids
	if (!ids) {
		guardScan(ctx, await countAll(ctx))
		ids = await allIDs(ctx)
	}
	guardScan(ctx, ids.length)
	const docs = await load(ctx, ids, req)
	return where && !planned.exact ? docs.filter((doc) => matchesWhere(doc, where, ctx.fields)) : docs
}

const pageWindow = (args: FindArgs) => {
	const usePagination = args.pagination !== false && args.limit !== 0
	// Unpaginated, a limit still caps the result (0: everything)
	const limit = usePagination ? (args.limit ?? 10) : (args.limit ?? 0)
	const page = usePagination ? Math.max(1, args.page ?? 1) : 1
	return { limit, page, usePagination }
}

/** @description Fast path: no filter and a createdAt sort → page straight from the sorted set. */
const fastPage = async (ctx: StoreContext, args: FindArgs): Promise<Paginated<Doc> | undefined> => {
	if (args.where && Object.keys(args.where).length > 0) {
		return undefined
	}
	const keys = parseSort(args.sort ?? '-createdAt')
	const [first] = keys
	if (keys.length !== 1 || first?.path !== 'createdAt') {
		return undefined
	}
	const desc = first.desc
	const zkey = ctx.keys.all(ctx.slug)
	const { limit, page, usePagination } = pageWindow(args)
	let pruned = false
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const start = usePagination ? (page - 1) * limit : 0
		const stop = usePagination || limit > 0 ? start + limit - 1 : -1
		const [total, expired, ids] = (await ctx.driver.exec([
			['zcard', zkey],
			['zcount', ctx.keys.expiry(ctx.slug), '-inf', Date.now()],
			['zrange', zkey, start, stop, { rev: desc }],
		])) as [number, number, string[]]
		if (!usePagination) {
			guardScan(ctx, limit > 0 ? Math.min(limit, total - expired) : total - expired)
		}
		if (expired > 0 && ctx.options.ttl) {
			if (pruned) {
				// More than one chunk expired: the index path skips the rest without loading them
				return undefined
			}
			// Expired documents are still indexed: clean up one chunk so totals and pages are exact
			await prune(ctx, 1)
			pruned = true
		} else {
			const docs = await load(ctx, ids, args.req)
			if (docs.length === ids.length) {
				return paginate(docs, total, args.limit, args.page, args.pagination, true)
			}
			// Some documents disappeared between index and read: they were cleaned up, try again
		}
	}
	return undefined
}

/**
 * @description Index-only plan: the indexes answer the filter, the sort key has a sorted set → order
 * ids by score and load only the requested page. Undefined when the slow path must run.
 */
const indexPage = async (
	ctx: StoreContext,
	args: FindArgs,
	planned: Plan,
	single: { desc: boolean; path: string },
): Promise<Paginated<Doc> | undefined> => {
	if (!planned.ids) {
		guardScan(ctx, await countAll(ctx))
	}
	const ids = planned.ids ?? (await allIDs(ctx))
	const { limit, page, usePagination } = pageWindow(args)
	if (usePagination && directLoad(ids.length, limit * page)) {
		// Few candidates: one MGET is cheaper than sorting by index first
		const docs = sortDocs(await load(ctx, ids, args.req), args.sort, ctx.fields) as Doc[]
		return paginate(docs, docs.length, args.limit, args.page, args.pagination)
	}
	const ordered = await orderByIndex(ctx, ids, single.path, single.desc)
	const pageIds = ordered.slice((page - 1) * limit, limit > 0 ? page * limit : undefined)
	guardScan(ctx, pageIds.length)
	const docs = await load(ctx, pageIds, args.req)
	if (docs.length === pageIds.length) {
		return paginate(docs, ordered.length, args.limit, args.page, args.pagination, true)
	}
	// A document vanished without an expiry entry (evicted): fall through to the slow path
	return undefined
}

export const find = async (ctx: StoreContext, args: FindArgs): Promise<Paginated<Doc>> => {
	const fast = await fastPage(ctx, args)
	if (fast) {
		return fast
	}
	const planned = await plan(ctx, args.where)
	const sortKeys = parseSort(args.sort ?? '-createdAt')
	const single = sortKeys.length === 1 ? sortKeys[0] : undefined

	if (planned.exact && single && sortSource(ctx, single.path)) {
		const indexed = await indexPage(ctx, args, planned, single)
		if (indexed) {
			return indexed
		}
	}

	const docs = sortDocs(await query(ctx, args.where, args.req), args.sort, ctx.fields)
	return paginate(docs as Doc[], docs.length, args.limit, args.page, args.pagination)
}

export const findOne = async (
	ctx: StoreContext,
	args: { req?: Req | undefined; where?: Where | undefined },
): Promise<Doc | null> => {
	const planned = await plan(ctx, args.where)
	if (planned.ids && directLoad(planned.ids.length, 1)) {
		const docs = await load(ctx, planned.ids, args.req)
		const matching = planned.exact
			? docs
			: docs.filter((d) => matchesWhere(d, args.where, ctx.fields))
		return (sortDocs(matching, undefined, ctx.fields)[0] as Doc | undefined) ?? null
	}
	const found = await find(ctx, { limit: 1, req: args.req, where: args.where })
	return found.docs[0] ?? null
}

export const count = async (
	ctx: StoreContext,
	args: { where?: Where },
): Promise<{ totalDocs: number }> => {
	const planned = await plan(ctx, args.where)
	if (planned.exact) {
		if (!planned.ids) {
			return { totalDocs: await countAll(ctx) }
		}
		const live = await alive(ctx, planned.ids)
		return { totalDocs: live.length }
	}
	const docs = await query(ctx, args.where)
	return { totalDocs: docs.length }
}

export const findDistinct = async (
	ctx: StoreContext,
	args: {
		field: string
		limit?: number
		page?: number
		req?: Req
		sort?: unknown
		where?: Where
	},
) => {
	const info = resolveFieldInfo(ctx.fields, args.field)
	const docs = await query(ctx, args.where, args.req)
	const seen = new Map<string, unknown>()
	for (const doc of docs) {
		for (const v of valuesAt(doc, args.field).filter((x) => x !== undefined)) {
			const key = JSON.stringify(coerce(v, info.type))
			if (!seen.has(key)) {
				seen.set(key, v)
			}
		}
	}
	const rows = [...seen.values()].map((v) => ({ [args.field]: v }))
	const desc = parseSort(args.sort)[0]?.desc ?? false
	rows.sort((a, b) => {
		const va = coerce(a[args.field], info.type)
		const vb = coerce(b[args.field], info.type)
		const c =
			typeof va === 'number' && typeof vb === 'number'
				? va - vb
				: toText(va).localeCompare(toText(vb))
		return desc ? -c : c
	})
	const { docs: values, ...rest } = paginate(rows, rows.length, args.limit ?? 0, args.page, true)
	return { ...rest, values }
}
