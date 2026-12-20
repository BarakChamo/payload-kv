import type { CommandTable, EngineContext } from './engine-context.js'
import type { KVGuard } from './types.js'
import { toNumber } from './types.js'

/**
 * @description Script and guarded-batch commands of the command engine: JavaScript equivalents of
 * the Lua scripts in scripts.ts (same keys/args/results).
 */

type Script = (ctx: EngineContext, keys: string[], args: string[]) => Promise<unknown>

const optionalNumber = (value: string | undefined): number | undefined =>
	value === '' || value === undefined ? undefined : Number(value)

const clamp = (value: number, min: number | undefined, max: number | undefined): number => {
	let c = value
	if (min !== undefined && c < min) {
		c = min
	}
	if (max !== undefined && c > max) {
		c = max
	}
	return c
}

const incr: Script = async (ctx, keys, args) => {
	const [value = '', index = '', dirty = ''] = keys
	const [docId = '', by = '0', float, min, max] = args
	let v = (await ctx.run([float === '1' ? 'incrbyfloat' : 'incrby', value, Number(by)])) as number
	const c = clamp(v, optionalNumber(min), optionalNumber(max))
	if (c !== v) {
		await ctx.run(['set', value, String(c)])
		v = c
	}
	if (index) {
		await ctx.run(['zadd', index, v, docId])
	}
	if (dirty) {
		await ctx.run(['sadd', dirty, docId])
	}
	return String(v)
}

/** @description Lua's `tonumber` on a reply: blank strings are not numbers (unlike `Number('')`). */
const luaNumber = (value: unknown): null | number =>
	typeof value === 'string' && value.trim() === '' ? null : toNumber(value)

/**
 * @description A count-synced set's base: a missing one (marked with the surviving SCARD) or one
 * holding that mark is not initialised.
 */
const readBase = async (ctx: EngineContext, base: string, set: string) => {
	const stored = await ctx.run(['get', base])
	if (stored === null || stored === undefined) {
		await ctx.run(['set', base, `~${String(await ctx.run(['scard', set]))}`])
	}
	return { stored, uninit: luaNumber(stored) === null }
}

const setMember: Script = async (ctx, keys, args) => {
	const [set = '', index = '', dirty = '', base = ''] = keys
	const [docId = '', member = '', modeArg = 'add'] = args
	let mode = modeArg
	if (mode === 'toggle') {
		mode = (await ctx.run(['sismember', set, member])) ? 'remove' : 'add'
	}
	const { stored, uninit } = base ? await readBase(ctx, base, set) : { stored: null, uninit: false }
	const changed = (await ctx.run([mode === 'add' ? 'sadd' : 'srem', set, member])) as number
	if (changed === 1 && !uninit) {
		if (index) {
			const size = (await ctx.run(['scard', set])) as number
			await ctx.run(['zadd', index, size + (luaNumber(stored) ?? 0), docId])
		}
		if (dirty) {
			await ctx.run(['sadd', dirty, docId])
		}
	}
	const isMember = mode === 'add' ? 1 : 0
	return uninit ? [changed, isMember, 1] : [changed, isMember]
}

const setBase: Script = async (ctx, keys, args) => {
	const [set = '', index = '', base = '', dirty = ''] = keys
	const [docId = '', snapshot = '0'] = args
	const stored = await ctx.run(['get', base])
	const target = Math.floor(Number(snapshot))
	let n = luaNumber(stored)
	const initialises = n === null
	if (n === null) {
		const survivors =
			luaNumber(typeof stored === 'string' ? stored.slice(1) : null) ??
			((await ctx.run(['scard', set])) as number)
		n = Math.max(0, target - survivors)
		await ctx.run(['set', base, String(n)])
	}
	const count = ((await ctx.run(['scard', set])) as number) + n
	if (index) {
		await ctx.run(['zadd', index, count, docId])
	}
	if (initialises && count !== target && dirty) {
		await ctx.run(['sadd', dirty, docId])
	}
	return count
}

/** @description Whether a stored list item is the JSON object with `id` equal to `itemId`. */
const isItem = (raw: string, itemId: string): boolean => {
	try {
		const obj: unknown = JSON.parse(raw)
		return (
			typeof obj === 'object' && obj !== null && String((obj as { id?: unknown }).id) === itemId
		)
	} catch {
		// Not JSON: skip
		return false
	}
}

const listRemove: Script = async (ctx, keys, args) => {
	const [list = '', dirty = ''] = keys
	const [docId = '', itemId = ''] = args
	const items = (await ctx.run(['lrange', list, 0, -1])) as string[]
	const raw = items.find((item) => isItem(item, itemId))
	if (raw === undefined) {
		return 0
	}
	await ctx.run(['lrem', list, 1, raw])
	if (dirty) {
		await ctx.run(['sadd', dirty, docId])
	}
	return 1
}

const scripts: Record<string, Script> = {
	incr,
	list_remove: listRemove,
	set_base: setBase,
	set_member: setMember,
}

/** @description Same checks as the `guarded_write` Lua script. */
const guardHolds = async (ctx: EngineContext, guard: KVGuard): Promise<boolean> => {
	if (guard.type === 'equals') {
		const entry = await ctx.typed(guard.key, 'str')
		return (entry?.v ?? null) === guard.value
	}
	const members = (
		guard.score === undefined
			? await ctx.run(['smembers', guard.key])
			: await ctx.run(['zrangebyscore', guard.key, guard.score, guard.score])
	) as string[]
	for (const member of members) {
		if (member !== guard.id && (await ctx.read(`${guard.docPrefix}${member}`))) {
			return false
		}
	}
	return true
}

export const scriptCommands: Pick<CommandTable, 'guarded' | 'script'> = {
	guarded: async (ctx, [, guards, commands]) => {
		const failed: number[] = []
		for (const [i, guard] of guards.entries()) {
			if (!(await guardHolds(ctx, guard))) {
				failed.push(i)
			}
		}
		if (failed.length === 0) {
			for (const inner of commands) {
				await ctx.run(inner)
			}
		}
		return failed
	},
	script: async (ctx, [, name, keys, args]) => {
		const script = Object.hasOwn(scripts, name) ? scripts[name] : undefined
		if (!script) {
			throw new Error(`[payload-kv] unknown script ${name}`)
		}
		return script(ctx, keys, args.map(String))
	},
}
