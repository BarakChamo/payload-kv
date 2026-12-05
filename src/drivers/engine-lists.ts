import type { CommandTable, EngineContext } from './engine-context.js'

/** @description List commands of the command engine. */

export const normRange = (len: number, start: number, stop: number): [number, number] => {
	let s = start < 0 ? len + start : start
	let e = stop < 0 ? len + stop : stop
	s = Math.max(0, s)
	e = Math.min(len - 1, e)
	return [s, e]
}

/** @description Indexes of the first `count` occurrences of `value` (from the end when negative). */
const indexesToDrop = (items: string[], count: number, value: string): Set<number> => {
	const limit = count === 0 ? Infinity : Math.abs(count)
	const indexes = items.map((_, i) => i)
	if (count < 0) {
		indexes.reverse()
	}
	const drop = new Set<number>()
	for (const i of indexes) {
		if (drop.size >= limit) {
			break
		}
		if (items[i] === value) {
			drop.add(i)
		}
	}
	return drop
}

type ListCommands = Pick<CommandTable, 'llen' | 'lpush' | 'lrange' | 'lrem' | 'ltrim' | 'rpush'>

const push = async (
	ctx: EngineContext,
	front: boolean,
	key: string,
	values: string[],
): Promise<number> => {
	const entry = (await ctx.typed(key, 'list')) ?? { t: 'list' as const, v: [] }
	for (const value of values) {
		if (front) {
			entry.v.unshift(value)
		} else {
			entry.v.push(value)
		}
	}
	await ctx.write(key, entry)
	return entry.v.length
}

export const listCommands: ListCommands = {
	llen: async (ctx, cmd) => {
		const entry = await ctx.typed(cmd[1], 'list')
		return entry?.v.length ?? 0
	},
	lpush: async (ctx, [, key, ...values]) => push(ctx, true, key, values),
	lrange: async (ctx, [, key, start, stop]) => {
		const entry = await ctx.typed(key, 'list')
		if (!entry) {
			return []
		}
		const [s, e] = normRange(entry.v.length, start, stop)
		return s > e ? [] : entry.v.slice(s, e + 1)
	},
	lrem: async (ctx, [, key, count, value]) => {
		const entry = await ctx.typed(key, 'list')
		if (!entry) {
			return 0
		}
		const drop = indexesToDrop(entry.v, count, value)
		entry.v = entry.v.filter((_, i) => !drop.has(i))
		await ctx.write(key, entry)
		return drop.size
	},
	ltrim: async (ctx, [, key, start, stop]) => {
		const entry = await ctx.typed(key, 'list')
		if (!entry) {
			return 'OK'
		}
		const [s, e] = normRange(entry.v.length, start, stop)
		entry.v = s > e ? [] : entry.v.slice(s, e + 1)
		await ctx.write(key, entry)
		return 'OK'
	},
	rpush: async (ctx, [, key, ...values]) => push(ctx, false, key, values),
}
