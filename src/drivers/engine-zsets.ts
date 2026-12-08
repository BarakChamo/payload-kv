import type { CommandTable, EngineContext } from './engine-context.js'
import { normRange } from './engine-lists.js'
import type { ScoreBound } from './types.js'

/** @description Sorted set commands of the command engine. */

type Bound = { exclusive: boolean; value: number }

const parseBound = (bound: ScoreBound, isMin: boolean): Bound => {
	if (bound === '-inf') {
		return { exclusive: false, value: -Infinity }
	}
	if (bound === '+inf') {
		return { exclusive: false, value: Infinity }
	}
	if (typeof bound === 'string' && bound.startsWith('(')) {
		return { exclusive: true, value: Number(bound.slice(1)) }
	}
	const value = Number(bound)
	if (!Number.isNaN(value)) {
		return { exclusive: false, value }
	}
	return { exclusive: false, value: isMin ? -Infinity : Infinity }
}

const inRange = (s: number, min: Bound, max: Bound): boolean =>
	(min.exclusive ? s > min.value : s >= min.value) &&
	(max.exclusive ? s < max.value : s <= max.value)

const compareMembers = (a: string, b: string): number => {
	if (a < b) {
		return -1
	}
	return a > b ? 1 : 0
}

const sortedZ = (z: Record<string, number>): [string, number][] =>
	Object.entries(z).toSorted((a, b) => a[1] - b[1] || compareMembers(a[0], b[0]))

const scores = async (ctx: EngineContext, key: string): Promise<Record<string, number>> => {
	const entry = await ctx.typed(key, 'zset')
	return entry?.v ?? {}
}

/**
 * @description A sorted set's members as a Map: member names like `__proto__` or `toString` are
 * plain keys there, never Object.prototype properties.
 */
const toMap = (v: Record<string, number> = {}): Map<string, number> => new Map(Object.entries(v))

const members = async (ctx: EngineContext, key: string): Promise<Map<string, number>> =>
	toMap(await scores(ctx, key))

/** @description Stores `z` (Object.fromEntries defines own properties, `__proto__` included). */
const save = async (ctx: EngineContext, key: string, z: Map<string, number>, e?: number) =>
	ctx.write(key, { e, t: 'zset', v: Object.fromEntries(z) })

type ZSetCommands = Pick<
	CommandTable,
	| 'zadd'
	| 'zcard'
	| 'zcount'
	| 'zincrby'
	| 'zmscore'
	| 'zrange'
	| 'zrangebyscore'
	| 'zrem'
	| 'zscore'
>

export const zsetCommands: ZSetCommands = {
	zadd: async (ctx, [, key, score, member]) => {
		const entry = await ctx.typed(key, 'zset')
		const z = toMap(entry?.v)
		const isNew = !z.has(member)
		z.set(member, score)
		await save(ctx, key, z, entry?.e)
		return isNew ? 1 : 0
	},
	zcard: async (ctx, [, key]) => {
		const entry = await ctx.typed(key, 'zset')
		return entry ? Object.keys(entry.v).length : 0
	},
	zcount: async (ctx, [, key, minB, maxB]) => {
		const z = await scores(ctx, key)
		const min = parseBound(minB, true)
		const max = parseBound(maxB, false)
		return Object.values(z).filter((s) => inRange(s, min, max)).length
	},
	zincrby: async (ctx, [, key, by, member]) => {
		const entry = await ctx.typed(key, 'zset')
		const z = toMap(entry?.v)
		const next = (z.get(member) ?? 0) + by
		z.set(member, next)
		await save(ctx, key, z, entry?.e)
		return next
	},
	zmscore: async (ctx, [, key, ...asked]) => {
		const z = await members(ctx, key)
		return asked.map((m) => z.get(m) ?? null)
	},
	zrange: async (ctx, [, key, start, stop, options = {}]) => {
		let items = sortedZ(await scores(ctx, key))
		if (options.rev) {
			items = items.toReversed()
		}
		const [s, e] = normRange(items.length, start, stop)
		return s > e ? [] : items.slice(s, e + 1).map(([m]) => m)
	},
	zrangebyscore: async (ctx, [, key, minB, maxB, options = {}]) => {
		const min = parseBound(minB, true)
		const max = parseBound(maxB, false)
		let items = sortedZ(await scores(ctx, key)).filter(([, s]) => inRange(s, min, max))
		if (options.rev) {
			items = items.toReversed()
		}
		const offset = options.offset ?? 0
		const sliced =
			options.count === undefined
				? items.slice(offset)
				: items.slice(offset, offset + options.count)
		return sliced.map(([m]) => m)
	},
	zrem: async (ctx, [, key, ...gone]) => {
		const entry = await ctx.typed(key, 'zset')
		if (!entry) {
			return 0
		}
		const z = toMap(entry.v)
		let removed = 0
		for (const m of gone) {
			if (z.delete(m)) {
				removed += 1
			}
		}
		await save(ctx, key, z, entry.e)
		return removed
	},
	zscore: async (ctx, [, key, member]) => {
		const z = await members(ctx, key)
		return z.get(member) ?? null
	},
}
