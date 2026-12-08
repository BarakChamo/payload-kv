import type { Where } from 'payload'

import type { KVCommand, ScoreBound } from '../drivers/types.js'
import { MAX_KEY_VALUE_LENGTH } from '../keys.js'
import { coerce, isList, toText } from './coerce.js'
import type { StoreContext } from './context.js'
import { resolveFieldInfo } from './where.js'

/**
 * @description Result of planning a where clause against the indexes.
 *
 * - `ids`: candidate ids (undefined = every document)
 * - `exact`: the indexes answer the clause completely, so documents never need to be loaded to filter
 *   them (only the requested page is loaded)
 */
export type Plan = {
	exact: boolean
	ids?: string[] | undefined
}

/** @description The conditions of one conjunction, flattened out of nested `and`s. */
type Conjunction = {
	conditions: [string, Record<string, unknown>][]
	exact: boolean
	ors: Where[][]
}

/** @description Index lookups planned for one conjunction. */
type Lookups = {
	eqKeys: string[]
	idLists: string[][]
	ranges: [string, ScoreBound, ScoreBound][]
	unions: string[][]
}

const listOperand = (operand: unknown, op: string): unknown[] => {
	if (isList(operand)) {
		return operand
	}
	return typeof operand === 'string' && op === 'in' ? operand.split(',') : [operand]
}

const intersect = (sets: string[][]): string[] => {
	const [first, ...others] = [...sets].toSorted((a, b) => a.length - b.length)
	if (!first) {
		return []
	}
	let result = new Set(first)
	for (const s of others) {
		const other = new Set(s)
		result = new Set([...result].filter((id) => other.has(id)))
	}
	return [...result]
}

const collect = (w: Where, into: Conjunction): void => {
	for (const [key, value] of Object.entries(w as Record<string, unknown>)) {
		if (value === undefined) {
			// Absent condition: ignored
		} else if (key === 'and') {
			for (const branch of value as Where[]) {
				collect(branch, into)
			}
		} else if (key === 'or') {
			const branches = (value as Where[]).filter(
				(b) => Boolean(b) && Object.keys(b as object).length > 0,
			)
			if (branches.length > 0) {
				into.ors.push(branches)
			}
		} else if (value && typeof value === 'object') {
			into.conditions.push([key, value as Record<string, unknown>])
		} else {
			into.exact = false
		}
	}
}

/** @description Plans an equality / `in` lookup; returns false when matches must still be verified. */
const planEq = (ctx: StoreContext, path: string, values: unknown[], into: Lookups): boolean => {
	// Hashed index key (over MAX_KEY_VALUE_LENGTH UTF-8 bytes): verify matches against the documents
	const exact = !values.some(
		(v) => v !== null && new TextEncoder().encode(toText(v)).length > MAX_KEY_VALUE_LENGTH,
	)
	const keys = [...new Set(values.map((v) => ctx.keys.eq(ctx.slug, path, v)))]
	const [first] = keys
	if (first === undefined) {
		// `in: []` matches nothing
		into.idLists.push([])
	} else if (keys.length === 1) {
		into.eqKeys.push(first)
	} else {
		into.unions.push(keys)
	}
	return exact
}

const rangeBounds = (value: unknown, op: string): [ScoreBound, ScoreBound] | undefined => {
	const bounds: Record<string, [ScoreBound, ScoreBound]> =
		typeof value === 'number'
			? {
					equals: [value, value],
					greater_than: [`(${value}`, '+inf'],
					greater_than_equal: [value, '+inf'],
					less_than: ['-inf', `(${value}`],
					less_than_equal: ['-inf', value],
				}
			: {}
	return bounds[op]
}

/** @description Plans one operator of a condition; returns false when the indexes can't answer it. */
const planOperator = (
	ctx: StoreContext,
	path: string,
	[op, operand]: [string, unknown],
	into: Lookups,
): boolean => {
	if (path === 'id' && (op === 'equals' || op === 'in')) {
		into.idLists.push(
			listOperand(operand, op)
				.filter((v) => v !== null && v !== undefined)
				.map((v) => toText(coerce(v, 'text'))),
		)
		return true
	}
	const index = ctx.options.indexes.find((i) => i.field === path)
	if (!index) {
		return false
	}
	const info = resolveFieldInfo(ctx.fields, path)
	if (index.type === 'eq' && (op === 'equals' || op === 'in')) {
		const values = listOperand(operand, op).map((v) => coerce(v, info.type))
		return planEq(ctx, path, values, into)
	}
	if (index.type === 'range' && !info.hasMany) {
		const b = rangeBounds(coerce(operand, info.type), op)
		if (b) {
			into.ranges.push([ctx.keys.range(ctx.slug, path), b[0], b[1]])
			return true
		}
	}
	return false
}

const lookupCommands = ({ eqKeys, ranges, unions }: Lookups): KVCommand[] => {
	const cmds: KVCommand[] = []
	const [firstEq, ...moreEq] = eqKeys
	if (firstEq !== undefined) {
		cmds.push(moreEq.length === 0 ? ['smembers', firstEq] : ['sinter', firstEq, ...moreEq])
	}
	for (const keys of unions) {
		cmds.push(['sunion', ...keys])
	}
	for (const [key, min, max] of ranges) {
		cmds.push(['zrangebyscore', key, min, max])
	}
	return cmds
}

/**
 * @description Plans a where clause against the indexes. All lookups of one conjunction go out in one
 * pipeline; equality conditions are intersected inside Redis (SINTER), `in` lists are unioned
 * (SUNION) and range conditions use ZRANGEBYSCORE.
 */
export const plan = async (ctx: StoreContext, where: undefined | Where): Promise<Plan> => {
	if (!where || Object.keys(where).length === 0) {
		return { exact: true }
	}
	const conjunction: Conjunction = { conditions: [], exact: true, ors: [] }
	collect(where, conjunction)
	let exact = conjunction.exact

	const lookups: Lookups = { eqKeys: [], idLists: [], ranges: [], unions: [] }
	for (const [path, condition] of conjunction.conditions) {
		for (const entry of Object.entries(condition)) {
			if (!planOperator(ctx, path, entry, lookups)) {
				exact = false
			}
		}
	}

	const cmds = lookupCommands(lookups)
	const sets: string[][] = [
		...lookups.idLists,
		...((cmds.length > 0 ? await ctx.driver.exec(cmds) : []) as string[][]),
	]

	// `or` branches: exact when every branch is exact (union of branch results)
	for (const branches of conjunction.ors) {
		const plans = await Promise.all(branches.map(async (b) => plan(ctx, b)))
		if (!plans.every((p) => p.exact)) {
			exact = false
		} else if (plans.every((p) => p.ids !== undefined)) {
			sets.push([...new Set(plans.flatMap((p) => p.ids ?? []))])
		}
		// Otherwise one branch matches everything: the `or` does not narrow
	}

	return { exact, ids: sets.length > 0 ? intersect(sets) : undefined }
}
