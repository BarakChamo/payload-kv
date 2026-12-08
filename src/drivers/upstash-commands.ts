import type { CommandOf } from './engine-context.js'
import { LUA_SCRIPTS } from './scripts.js'
import type { KVCommand, KVGuard, ScriptName } from './types.js'

/** @description How payload-kv commands map onto Redis commands and replies (Upstash REST). */

export type ScriptCall = { args: (number | string)[]; keys: string[]; name: ScriptName }

/**
 * @description A `guarded` batch is sent as `guarded_write` with its guards and commands as JSON (every
 * argument as a string: Lua would round numbers to 14 digits).
 */
const guardedWrite = (guards: KVGuard[], commands: string[][]): ScriptCall => {
	const encoded = guards.map((g) =>
		g.type === 'unique' && g.score !== undefined ? { ...g, score: String(g.score) } : g,
	)
	return {
		args: [JSON.stringify(encoded), JSON.stringify(commands)],
		keys: [],
		name: 'guarded_write',
	}
}

const setArgs = ([, key, value, options]: CommandOf<'set'>): (number | string)[] => {
	const args: (number | string)[] = ['SET', key, value]
	if (options?.pxat !== undefined) {
		args.push('PXAT', Math.round(options.pxat))
	} else if (options?.ex !== undefined) {
		args.push('EX', Math.max(1, Math.round(options.ex)))
	}
	if (options?.nx) {
		args.push('NX')
	}
	return args
}

const zrangeByScoreArgs = ([, key, min, max, options]: CommandOf<'zrangebyscore'>): (
	| number
	| string
)[] => {
	const args: (number | string)[] = options?.rev
		? ['ZREVRANGEBYSCORE', key, max, min]
		: ['ZRANGEBYSCORE', key, min, max]
	if (options?.offset !== undefined || options?.count !== undefined) {
		args.push('LIMIT', options.offset ?? 0, options.count ?? -1)
	}
	return args
}

/** @description Translates a payload-kv command into raw Redis arguments. */
export const toRedisArgs = (cmd: KVCommand): (number | string)[] => {
	if (cmd[0] === 'set') {
		return setArgs(cmd)
	}
	if (cmd[0] === 'zrange') {
		const [, key, start, stop, options] = cmd
		return options?.rev ? ['ZRANGE', key, start, stop, 'REV'] : ['ZRANGE', key, start, stop]
	}
	if (cmd[0] === 'zrangebyscore') {
		return zrangeByScoreArgs(cmd)
	}
	if (cmd[0] === 'zadd') {
		const [, key, score, member] = cmd
		return ['ZADD', key, score, member]
	}
	if (cmd[0] === 'sscan') {
		return ['SMEMBERS', cmd[1]]
	}
	if (cmd[0] === 'guarded' || cmd[0] === 'script') {
		const { args, keys, name } =
			cmd[0] === 'script'
				? { args: cmd[3], keys: cmd[2], name: cmd[1] }
				: guardedWrite(
						cmd[1],
						cmd[2].map((c) => toRedisArgs(c).map(String)),
					)
		return ['EVAL', LUA_SCRIPTS[name], keys.length, ...keys, ...args]
	}
	const [op, ...rest] = cmd as [string, ...(number | string)[]]
	return [op.toUpperCase(), ...rest]
}

/** @description The Lua script behind a command, if any. */
export const scriptCall = (cmd: KVCommand): ScriptCall | undefined => {
	if (cmd[0] === 'script') {
		return { args: cmd[3], keys: cmd[2], name: cmd[1] }
	}
	if (cmd[0] === 'guarded') {
		return guardedWrite(
			cmd[1],
			cmd[2].map((c) => toRedisArgs(c).map(String)),
		)
	}
	return undefined
}

/**
 * @description Commands that change state differently when applied twice: batches holding them are
 * never retried.
 */
export const NOT_REPEATABLE = new Set<KVCommand[0]>([
	'guarded',
	'incrby',
	'incrbyfloat',
	'lpush',
	'rpush',
	'script',
	'spop',
	'zincrby',
])

/**
 * @description Whether a batch holding `cmd` may be retried. Also excludes `SET NX`: a retry of one
 * that was applied replies null, as if another writer had set the key first.
 */
export const isRepeatable = (cmd: KVCommand): boolean =>
	!NOT_REPEATABLE.has(cmd[0]) && !(cmd[0] === 'set' && cmd[3]?.nx)

const num = (v: unknown): null | number => (v === null || v === undefined ? null : Number(v))

/** @description Normalizes Redis replies so every driver returns the same shapes. */
export const normalizeReply = (cmd: KVCommand, reply: unknown): unknown => {
	const [op] = cmd
	if (op === 'incrbyfloat' || op === 'zincrby' || op === 'zscore') {
		return num(reply)
	}
	if (op === 'zmscore') {
		return Array.isArray(reply) ? reply.map((v) => num(v)) : reply
	}
	if (op === 'smismember') {
		return Array.isArray(reply) ? reply.map(Number) : reply
	}
	if (op === 'guarded') {
		return Array.isArray(reply) ? reply.map(Number) : []
	}
	return reply
}
