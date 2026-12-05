/**
 * @description Driver layer: a small, Redis-shaped command set that every KV backend implements.
 *
 * Commands are plain tuples so they can be queued, batched into one pipeline / MULTI and
 * executed by any backend (Upstash REST, Cloudflare KV emulation, in-memory).
 */

export type ScoreBound = number | `(${number}` | '-inf' | '+inf'

export type KVCommand =
	| ['del', ...string[]]
	| ['exists', string]
	| ['expire', string, number]
	| ['get', string]
	| ['guarded', KVGuard[], KVCommand[]]
	| ['incrby', string, number]
	| ['incrbyfloat', string, number]
	| ['llen', string]
	| ['lpush', string, ...string[]]
	| ['lrange', string, number, number]
	| ['lrem', string, number, string]
	| ['ltrim', string, number, number]
	| ['mget', ...string[]]
	| ['pexpireat', string, number]
	| ['persist', string]
	| ['pttl', string]
	| ['rpush', string, ...string[]]
	| ['sadd', string, ...string[]]
	| ['scard', string]
	| ['script', ScriptName, string[], (number | string)[]]
	| ['set', string, string, SetOptions?]
	| ['sinter', ...string[]]
	| ['sismember', string, string]
	| ['smembers', string]
	| ['smismember', string, ...string[]]
	| ['spop', string, number]
	| ['srem', string, ...string[]]
	| ['sscan', string]
	| ['sunion', ...string[]]
	| ['zadd', string, number, string]
	| ['zcard', string]
	| ['zcount', string, ScoreBound, ScoreBound]
	| ['zincrby', string, number, string]
	| ['zmscore', string, ...string[]]
	| ['zrange', string, number, number, { rev?: boolean }?]
	| ['zrangebyscore', string, ScoreBound, ScoreBound, ZRangeByScoreOptions?]
	| ['zrem', string, ...string[]]
	| ['zscore', string, string]

/**
 * @description Server-side atomic operations. Redis drivers run them as Lua scripts (one round trip);
 * the command engine (memory / Cloudflare) runs equivalent JavaScript. See `scripts.ts`.
 */
export type ScriptName = 'guarded_write' | 'incr' | 'list_remove' | 'set_member'

/**
 * @description A condition checked atomically right before a `guarded` batch of writes runs.
 *
 * - `equals`: the string at `key` must be `value` (`null`: the key must not exist).
 * - `unique`: no live document other than `id` may be in the index at `key` (a set, or a sorted set
 *   entry with `score`). A member counts as live when `{docPrefix}{member}` exists.
 */
export type KVGuard =
	| { key: string; type: 'equals'; value: null | string }
	| { docPrefix: string; id: string; key: string; score?: number; type: 'unique' }

export type SetOptions = {
	/** @description TTL in seconds. */
	ex?: number
	/** @description Only set when the key does not exist. */
	nx?: boolean
	/** @description Absolute expiry as a unix timestamp in milliseconds. */
	pxat?: number
}

export type ZRangeByScoreOptions = {
	count?: number
	offset?: number
	/**
	 * @description Highest score first. `min`/`max` keep their meaning (min is still the lower
	 * bound).
	 */
	rev?: boolean
}

export type KVCapabilities = {
	/**
	 * @description Commands in a batch run atomically and counters/sets cannot lose concurrent
	 * updates.
	 */
	atomic: boolean
	/** @description Reads always observe the latest write. */
	consistency: 'eventual' | 'strong'
	/** @description Smallest TTL (seconds) the backend supports. */
	minTTLSeconds: number
}

export type KVDriver = {
	readonly capabilities: KVCapabilities
	/**
	 * @description Runs commands in one round trip. With `atomic: true` they run as a transaction
	 * (MULTI) when supported.
	 */
	exec: (commands: KVCommand[], options?: { atomic?: boolean }) => Promise<unknown[]>
	/** @description Lists keys that start with `prefix` (SCAN). */
	keys: (prefix: string) => Promise<string[]>
	readonly name: string
}

export type KVDriverFactory = () => KVDriver

/**
 * @description Decodes a stored value: strings that look like JSON are parsed, everything else is
 * returned as-is.
 */
export const decodeValue = (value: unknown): unknown => {
	if (typeof value !== 'string') {
		return value
	}
	try {
		return JSON.parse(value)
	} catch {
		return value
	}
}

export const encodeValue = (value: unknown): string =>
	JSON.stringify(value === undefined ? null : value)

export const toNumber = (value: unknown): null | number => {
	if (value === null || value === undefined) {
		return null
	}
	const n = typeof value === 'number' ? value : Number(value)
	return Number.isFinite(n) ? n : null
}
