import type { Where } from 'payload'

import { KVQueryError } from '../collections/where.js'
import type { KVCommand } from '../drivers/types.js'
import { defined } from '../utils/invariant.js'
import type { Condition, Range } from './conditions.js'
import { ALL, defaultOf, ID_NONE, ranges, testScore } from './conditions.js'
import type { QueryContext } from './context.js'
import { castIDsOf, indexKeyOf, maxIdsOf, scorerOf } from './context.js'

type Spec = Condition & { exclude: Range[]; include: Range[]; missingMatches: boolean }
type Fetched = { complete: boolean; count: number; ids: string[] }

/** @description The ranges a condition has to list, and whether documents without a value match. */
const specOf = (ctx: QueryContext, c: Condition): Spec => {
	const dflt = defaultOf(c.def)
	const score = scorerOf(ctx, c.def)
	const missingMatches = testScore(c.op, c.operand, null, dflt, score)
	const { fail, pass } = ranges(c.op, c.operand, score)
	// The ids that have to be listed: failing stored ids (NOT IN) or passing stored ids (IN)
	const wanted = missingMatches ? fail : pass
	let exclude: Range[] = []
	if (!missingMatches && c.op === 'not_in') {
		exclude = fail as Range[]
	} else if (missingMatches && c.op === 'in') {
		exclude = pass as Range[]
	}
	return { ...c, exclude, include: wanted === 'all' ? [ALL] : wanted, missingMatches }
}

/** @description The id constraint a fully fetched condition resolves to. */
const constraintOf = (
	ctx: QueryContext,
	spec: Spec,
	include: Fetched[],
	exclude: Fetched[],
): Where => {
	const included = new Set(include.flatMap((r) => r.ids))
	for (const id of exclude.flatMap((r) => r.ids)) {
		included.delete(id)
	}
	const ids = [...included]
	if (spec.missingMatches) {
		return ids.length > 0 ? { id: { not_in: castIDsOf(ctx, ids) } } : {}
	}
	return ids.length > 0 ? { id: { in: castIDsOf(ctx, ids) } } : ID_NONE
}

/**
 * @description Resolves conditions to id constraints in two pipelined round trips (ZCOUNT sizes, then ids).
 * Returns 'large' for a condition whose id list would exceed `limit`.
 */
export const resolveConditions = async (
	ctx: QueryContext,
	conditions: Condition[],
	limit: number,
): Promise<('large' | Where)[]> => {
	if (conditions.length === 0) {
		return []
	}
	const specs = conditions.map((c) => specOf(ctx, c))
	const maxIds = maxIdsOf(ctx)
	// One pipeline: the size of every range (ZCOUNT) and its ids, capped just above the limit
	// (ZRANGEBYSCORE … LIMIT) so a large condition never transfers its whole id list
	const cap = Number.isFinite(limit) ? limit + 1 : Math.max(maxIds + 1, 1)
	const cmds: KVCommand[] = specs.flatMap((s) =>
		[...s.include, ...s.exclude].flatMap(([min, max]) => [
			['zcount', indexKeyOf(ctx, s.def), min, max] as KVCommand,
			['zrangebyscore', indexKeyOf(ctx, s.def), min, max, { count: cap, offset: 0 }] as KVCommand,
		]),
	)
	const results = await ctx.service.driver.exec(cmds)
	let k = 0
	const take = (n: number): Fetched[] =>
		Array.from({ length: n }, () => {
			const count = Number(results[k] ?? 0)
			const ids = (results[k + 1] as string[] | undefined) ?? []
			k += 2
			return { complete: ids.length >= count, count, ids }
		})
	const fetched = specs.map((spec) => {
		const include = take(spec.include.length)
		const exclude = take(spec.exclude.length)
		const size = include.reduce((n, r) => n + r.count, 0) - exclude.reduce((n, r) => n + r.count, 0)
		return { exclude, include, size, spec }
	})
	if (limit === Infinity) {
		for (const { size } of fetched) {
			if (size > maxIds) {
				throw new KVQueryError(
					`KV condition matched ${size} documents (maxIndexIds ${maxIds}); narrow the query`,
				)
			}
		}
	}
	// Rare: a small result whose ranges were truncated (e.g. "all minus a few") → fetch those fully
	const refetch: [Fetched, KVCommand][] = []
	for (const f of fetched) {
		if (f.size <= limit) {
			const all = [...f.spec.include, ...f.spec.exclude]
			for (const [j, r] of [...f.include, ...f.exclude].entries()) {
				if (!r.complete) {
					const [min, max] = defined(all[j], 'fetched score range')
					refetch.push([r, ['zrangebyscore', indexKeyOf(ctx, f.spec.def), min, max]])
				}
			}
		}
	}
	if (refetch.length > 0) {
		const more = (await ctx.service.driver.exec(refetch.map(([, c]) => c))) as string[][]
		for (const [i, [r]] of refetch.entries()) {
			r.ids = more[i] ?? []
		}
	}
	return fetched.map((f) =>
		f.size > limit ? 'large' : constraintOf(ctx, f.spec, f.include, f.exclude),
	)
}
