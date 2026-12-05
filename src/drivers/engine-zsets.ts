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
		const entry = (await ctx.typed(key, 'zset')) ?? { t: 'zset' as const, v: {} }
		const isNew = !(member in entry.v)
		entry.v[member] = score
		await ctx.write(key, entry)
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
		const entry = (await ctx.typed(key, 'zset')) ?? { t: 'zset' as const, v: {} }
		const next = (entry.v[member] ?? 0) + by
		entry.v[member] = next
		await ctx.write(key, entry)
		return next
	},
	zmscore: async (ctx, [, key, ...members]) => {
		const z = await scores(ctx, key)
		return members.map((m) => z[m] ?? null)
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
	zrem: async (ctx, [, key, ...members]) => {
		const entry = await ctx.typed(key, 'zset')
		if (!entry) {
			return 0
		}
		let removed = 0
		for (const m of members) {
			if (m in entry.v) {
				Reflect.deleteProperty(entry.v, m)
				removed += 1
			}
		}
		await ctx.write(key, entry)
		return removed
	},
	zscore: async (ctx, [, key, member]) => {
		const z = await scores(ctx, key)
		return z[member] ?? null
	},
}
