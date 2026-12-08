import type { CommandTable, EngineContext } from './engine-context.js'

/** @description String and generic key commands of the command engine. */

/**
 * @description Canonical integers only, as Redis parses them: no sign "+", spaces, leading zeros,
 * "-0".
 */
const INTEGER = /^(?:0|-?[1-9]\d*)$/u

const incr = async (
	ctx: EngineContext,
	key: string,
	by: number,
	integer: boolean,
): Promise<number> => {
	const entry = await ctx.typed(key, 'str')
	const value = entry ? Number(entry.v) : 0
	if (integer && !(Number.isSafeInteger(by) && (!entry || INTEGER.test(entry.v)))) {
		throw new TypeError('ERR value is not an integer or out of range')
	}
	// As Redis's strtold parse: no empty value, no surrounding whitespace (Number accepts both)
	if (Number.isNaN(value) || (entry && (entry.v === '' || entry.v.trim() !== entry.v))) {
		throw new TypeError('ERR value is not a valid float')
	}
	const next = value + by
	if (integer && !Number.isSafeInteger(next)) {
		throw new TypeError('ERR increment or decrement would overflow')
	}
	if (!Number.isFinite(next)) {
		throw new TypeError('ERR increment would produce NaN or Infinity')
	}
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
	incrby: async (ctx, cmd) => incr(ctx, cmd[1], cmd[2], true),
	incrbyfloat: async (ctx, cmd) => incr(ctx, cmd[1], cmd[2], false),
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
