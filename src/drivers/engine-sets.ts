import type { CommandTable, EngineContext } from './engine-context.js'

/** @description Set commands of the command engine. */

type SetCommands = Pick<
	CommandTable,
	| 'sadd'
	| 'scard'
	| 'sinter'
	| 'sismember'
	| 'smembers'
	| 'smismember'
	| 'spop'
	| 'srem'
	| 'sscan'
	| 'sunion'
>

const members = async (ctx: EngineContext, key: string): Promise<string[] | undefined> => {
	const entry = await ctx.typed(key, 'set')
	return entry?.v
}

const allMembers = async (ctx: EngineContext, key: string): Promise<string[]> => {
	const found = await members(ctx, key)
	return [...(found ?? [])]
}

const memberSets = async (ctx: EngineContext, keys: string[]): Promise<Set<string>[]> =>
	Promise.all(keys.map(async (k) => new Set(await members(ctx, k))))

export const setCommands: SetCommands = {
	sadd: async (ctx, [, key, ...added]) => {
		const entry = (await ctx.typed(key, 'set')) ?? { t: 'set' as const, v: [] }
		const set = new Set(entry.v)
		let count = 0
		for (const m of added) {
			if (!set.has(m)) {
				set.add(m)
				count += 1
			}
		}
		entry.v = [...set]
		await ctx.write(key, entry)
		return count
	},
	scard: async (ctx, [, key]) => {
		const found = await members(ctx, key)
		return found?.length ?? 0
	},
	sinter: async (ctx, [, ...keys]) => {
		const [first, ...rest] = await memberSets(ctx, keys)
		return [...(first ?? [])].filter((m) => rest.every((s) => s.has(m)))
	},
	sismember: async (ctx, [, key, member]) => {
		const found = await members(ctx, key)
		return found?.includes(member) ? 1 : 0
	},
	smembers: async (ctx, [, key]) => allMembers(ctx, key),
	smismember: async (ctx, [, key, ...asked]) => {
		const set = new Set(await members(ctx, key))
		return asked.map((m) => (set.has(m) ? 1 : 0))
	},
	spop: async (ctx, [, key, count]) => {
		const entry = await ctx.typed(key, 'set')
		if (!entry) {
			return []
		}
		const popped = entry.v.slice(0, count)
		entry.v = entry.v.slice(count)
		await ctx.write(key, entry)
		return popped
	},
	srem: async (ctx, [, key, ...removed]) => {
		const entry = await ctx.typed(key, 'set')
		if (!entry) {
			return 0
		}
		const set = new Set(entry.v)
		let count = 0
		for (const m of removed) {
			if (set.delete(m)) {
				count += 1
			}
		}
		entry.v = [...set]
		await ctx.write(key, entry)
		return count
	},
	sscan: async (ctx, [, key]) => allMembers(ctx, key),
	sunion: async (ctx, [, ...keys]) => {
		const sets = await memberSets(ctx, keys)
		const union = new Set<string>()
		for (const set of sets) {
			for (const m of set) {
				union.add(m)
			}
		}
		return [...union]
	},
}
