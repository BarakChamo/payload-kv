import type { CommandTable, EngineContext } from './engine-context.js'

/** @description String and generic key commands of the command engine. */

const incr = async (ctx: EngineContext, key: string, by: number): Promise<number> => {
	const entry = await ctx.typed(key, 'str')
	const value = entry ? Number(entry.v) : 0
	if (Number.isNaN(value)) {
		throw new TypeError('ERR value is not a number')
	}
	const next = value + by
	await ctx.write(key, { e: entry?.e, t: 'str', v: String(next) })
	return next
}

type StringCommands = Pick<
	CommandTable,
	| 'del'
	| 'exists'
	| 'expire'
	| 'get'
	| 'incrby'
	| 'incrbyfloat'
	| 'mget'
	| 'persist'
	| 'pexpireat'
	| 'pttl'
	| 'set'
>

export const stringCommands: StringCommands = {
	del: async (ctx, [, ...keys]) => {
		let n = 0
		for (const key of keys) {
			if (await ctx.read(key)) {
				n += 1
				await ctx.remove(key)
			}
		}
		return n
	},
	exists: async (ctx, cmd) => ((await ctx.read(cmd[1])) ? 1 : 0),
	expire: async (ctx, [, key, seconds]) => {
		const entry = await ctx.read(key)
		if (!entry) {
			return 0
		}
		entry.e = ctx.now() + seconds * 1000
		await ctx.write(key, entry)
		return 1
	},
	get: async (ctx, cmd) => {
		const entry = await ctx.typed(cmd[1], 'str')
		return entry?.v ?? null
	},
	incrby: async (ctx, cmd) => incr(ctx, cmd[1], cmd[2]),
	incrbyfloat: async (ctx, cmd) => incr(ctx, cmd[1], cmd[2]),
	mget: async (ctx, [, ...keys]) => {
		const out: (null | string)[] = []
		for (const key of keys) {
			const entry = await ctx.read(key)
			out.push(entry?.t === 'str' ? entry.v : null)
		}
		return out
	},
	persist: async (ctx, [, key]) => {
		const entry = await ctx.read(key)
		if (!entry || entry.e === undefined) {
			return 0
		}
		delete entry.e
		await ctx.write(key, entry)
		return 1
	},
	pexpireat: async (ctx, [, key, at]) => {
		const entry = await ctx.read(key)
		if (!entry) {
			return 0
		}
		entry.e = at
		await ctx.write(key, entry)
		return 1
	},
	pttl: async (ctx, [, key]) => {
		const entry = await ctx.read(key)
		if (!entry) {
			return -2
		}
		return entry.e === undefined ? -1 : Math.max(0, entry.e - ctx.now())
	},
	set: async (ctx, [, key, value, options = {}]) => {
		if (options.nx && (await ctx.read(key))) {
			return null
		}
		const e = options.pxat ?? (options.ex === undefined ? undefined : ctx.now() + options.ex * 1000)
		await ctx.write(key, { e, t: 'str', v: value })
		return 'OK'
	},
}
