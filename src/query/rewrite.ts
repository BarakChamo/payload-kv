import type { PayloadRequest, Where } from 'payload'

import { resolveCollectionAccess } from '../utils/access.js'
import type { Condition } from './conditions.js'
import { and, ID_NONE } from './conditions.js'
import type { QueryContext } from './context.js'
import { castIDsOf } from './context.js'
import type { KVSort, SortState } from './database-first.js'
import { candidates, leaderboard } from './database-first.js'

export const SORT_STATE = '__payloadKVSort'

export type CountState = {
	count: number
}

/** @description An operation's arguments, as Payload passes them to beforeOperation. */
export type OperationArgs = Record<string, unknown>
/** @description Rewritten arguments: always with a where. */
export type NextArgs = OperationArgs & { where: Where }

/** @description Access + trash constraints Payload would add, for the id-only database queries. */
const baseWhere = async (
	ctx: QueryContext,
	args: OperationArgs,
	req: PayloadRequest,
): Promise<false | Where> => {
	const collection = req.payload.collections[ctx.slug as never] as {
		config: { trash?: boolean }
	}
	const parts: Where[] = []
	if (!args.overrideAccess) {
		const access = await resolveCollectionAccess({
			collectionSlug: ctx.slug,
			operation: 'read',
			req,
		})
		if (access === false) {
			return false
		}
		if (access !== true) {
			parts.push(access)
		}
	}
	if (collection.config.trash && !args.trash) {
		parts.push({ deletedAt: { exists: false } })
	}
	return and(...parts)
}

const finish = (
	ctx: QueryContext,
	next: NextArgs,
	operation: string,
	state: SortState,
): OperationArgs => {
	if (operation === 'count') {
		// Answered without sending the id list: afterOperation patches totalDocs
		next.where = ID_NONE
		next[SORT_STATE] = { count: state.total } satisfies CountState
		return next
	}
	next.where = state.ids.length > 0 ? { id: { in: castIDsOf(ctx, state.ids) } } : ID_NONE
	if (operation === 'read') {
		next.sort = undefined
		next.page = 1
		next.limit = undefined
		next.pagination = false
		next[SORT_STATE] = state
	}
	return next
}

/**
 * @description Database-first: answers the query from one id-only database query (or the
 * leaderboard fast path) and rewrites `next` to load just the resulting page.
 */
export const databaseFirst = async (
	ctx: QueryContext,
	{
		a,
		large,
		next,
		operation,
		req,
		sort,
	}: {
		a: OperationArgs
		large: Condition[]
		next: NextArgs
		operation: string
		req: PayloadRequest
		sort: { kv?: KVSort | undefined; rest: string[] }
	},
): Promise<OperationArgs> => {
	const usePagination = a.pagination !== false && a.limit !== 0
	// As Payload: `pagination: false` still honors a limit (first page only)
	const limit = (a.limit as number | undefined) ?? (usePagination ? 10 : 0)
	const page = usePagination ? Math.max(1, (a.page as number | undefined) ?? 1) : 1
	const base = await baseWhere(ctx, a, req)
	if (base === false) {
		return finish(ctx, next, operation, {
			ids: [],
			limit,
			page,
			pagination: usePagination,
			total: 0,
		})
	}

	if (
		operation === 'read' &&
		sort.kv &&
		large.length === 0 &&
		usePagination &&
		Object.keys(next.where).length === 0 &&
		Object.keys(base).length === 0
	) {
		const fast = await leaderboard(ctx, {
			limit,
			page,
			req,
			sort: sort.kv,
			sqlSort: sort.rest,
		})
		if (fast) {
			return finish(ctx, next, operation, fast)
		}
	}

	const ids = await candidates(ctx, {
		base,
		conditions: large,
		req,
		sort: sort.kv,
		sqlSort: sort.rest,
		where: next.where,
	})
	const pageIds =
		operation === 'read' && limit > 0 ? ids.slice((page - 1) * limit, page * limit) : ids
	return finish(ctx, next, operation, {
		ids: pageIds,
		limit,
		page,
		pagination: usePagination,
		total: usePagination ? ids.length : pageIds.length,
	})
}

/** @description AfterOperation: restores database-first page order/totals, or the count. */
export const applyQueryState = (
	operation: string,
	result: Record<string, unknown>,
	state: CountState | SortState,
): Record<string, unknown> => {
	if ('count' in state) {
		return operation === 'count' ? { ...result, totalDocs: state.count } : result
	}
	if (operation !== 'find') {
		return result
	}
	const docs = (result.docs as { id: number | string }[] | undefined) ?? []
	const byId = new Map(docs.map((d) => [String(d.id), d]))
	const ordered = state.ids.map((id) => byId.get(id)).filter(Boolean)
	const limit = state.limit
	const totalPages = state.pagination ? Math.max(1, Math.ceil(state.total / Math.max(1, limit))) : 1
	return {
		...result,
		docs: ordered,
		hasNextPage: state.page < totalPages,
		hasPrevPage: state.page > 1,
		limit,
		nextPage: state.page < totalPages ? state.page + 1 : null,
		page: state.page,
		pagingCounter: (state.page - 1) * limit + 1,
		prevPage: state.page > 1 ? state.page - 1 : null,
		totalDocs: state.total,
		totalPages,
	}
}
