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

const setMember: Script = async (ctx, keys, args) => {
	const [set = '', index = '', dirty = '', base = ''] = keys
	const [docId = '', member = '', modeArg = 'add'] = args
	let mode = modeArg
	if (mode === 'toggle') {
		mode = (await ctx.run(['sismember', set, member])) ? 'remove' : 'add'
	}
	const changed = (await ctx.run([mode === 'add' ? 'sadd' : 'srem', set, member])) as number
	if (changed === 1) {
		if (index) {
			const size = (await ctx.run(['scard', set])) as number
			const restored = base ? (toNumber(await ctx.run(['get', base])) ?? 0) : 0
			await ctx.run(['zadd', index, size + restored, docId])
		}
		if (dirty) {
			await ctx.run(['sadd', dirty, docId])
		}
	}
	return [changed, mode === 'add' ? 1 : 0]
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
