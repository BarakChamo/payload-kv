import { env, hasCredentials } from '../env.js'
import { defined } from '../utils/invariant.js'
import { LUA_SCRIPTS, sha1 } from './scripts.js'
import type { KVCommand, KVDriver, ScriptName } from './types.js'
import { isRepeatable, normalizeReply, scriptCall, toRedisArgs } from './upstash-commands.js'

export { normalizeReply, toRedisArgs } from './upstash-commands.js'

export type UpstashDriverOptions = {
	/** @description Custom fetch (e.g. for instrumentation). Defaults to the global `fetch`. */
	fetch?: typeof fetch | undefined
	/**
	 * @description Read-your-writes for Upstash global databases (read replicas): the
	 * `upstash-sync-token` returned by each response is sent with the next request so reads never
	 * observe state older than this process's last write. Default `true` (same as the official SDK).
	 */
	readYourWrites?: boolean | undefined
	/**
	 * @description How often a failed request is retried (network error, timeout, HTTP 429 or 5xx),
	 * with exponential backoff. Only batches that are safe to repeat are retried: anything containing
	 * a counter increment, a list push, an SPOP, a `SET NX` or a script is sent once, because a
	 * request that timed out may still have been applied. Default `2`.
	 */
	retries?: number | undefined
	/**
	 * @description Milliseconds before a request is aborted. Default `10_000`; `0` disables the
	 * timeout.
	 */
	timeout?: number | undefined
	/** @description REST token. Defaults to `UPSTASH_REDIS_REST_TOKEN`, then `KV_REST_API_TOKEN`. */
	token?: string | undefined
	/** @description REST URL. Defaults to `UPSTASH_REDIS_REST_URL`, then `KV_REST_API_URL`. */
	url?: string | undefined
}

type RestResult = {
	error?: string
	result?: unknown
}

/** @description One entry of a pipeline reply, as sent (Upstash may send null or fewer entries). */
type RestReply = null | RestResult | undefined

/** @description A response as the client reads it; test doubles may omit headers. */
type LooseHeaders = { headers?: { get?: (name: string) => null | string } }

/** @description A request failure that a retry may fix (network error, timeout, 429, 5xx). */
class RetryableError extends Error {
	public constructor(message: string) {
		super(message)
		this.name = 'RetryableError'
	}
}

const sleep = async (ms: number) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms)
	})

/**
 * @description Upstash Redis over its REST API (edge/serverless safe, no SDK needed).
 * Batches use `/pipeline`, atomic batches use `/multi-exec`.
 * Works with any server speaking the Upstash REST protocol (e.g. serverless-redis-http).
 */
export const upstashDriver = (options: UpstashDriverOptions = {}): KVDriver => {
	// UPSTASH_REDIS_REST_* unless only Vercel's KV_REST_API_* pair is complete; url and token always
	// come from the same pair
	const vercel = !hasCredentials('UPSTASH_REDIS_REST') && hasCredentials('KV_REST_API')
	const url = (options.url ?? env(vercel ? 'KV_REST_API_URL' : 'UPSTASH_REDIS_REST_URL'))?.replace(
		/\/+$/u,
		'',
	)
	const token = options.token ?? env(vercel ? 'KV_REST_API_TOKEN' : 'UPSTASH_REDIS_REST_TOKEN')
	if (!url || !token) {
		throw new Error(
			"[payload-kv] upstashDriver requires `url` and `token` (or UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN, or Vercel's KV_REST_API_URL / KV_REST_API_TOKEN)",
		)
	}
	const doFetch = options.fetch ?? fetch
	const readYourWrites = options.readYourWrites !== false
	const timeout = options.timeout ?? 10_000
	const retries = Math.max(0, options.retries ?? 2)
	let syncToken = ''

	/** @description POSTs once; throws `RetryableError` for failures a retry may fix. */
	const postOnce = async (path: string, body: string): Promise<unknown> => {
		const headers: Record<string, string> = {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json',
		}
		if (readYourWrites && syncToken) {
			headers['upstash-sync-token'] = syncToken
		}
		let res: Response
		try {
			res = await doFetch(`${url}${path}`, {
				body,
				headers,
				method: 'POST',
				...(timeout > 0 ? { signal: AbortSignal.timeout(timeout) } : {}),
			})
		} catch (error) {
			const reason = (error as null | undefined | { message?: unknown })?.message ?? error
			throw new RetryableError(`[payload-kv] Upstash ${path} request failed: ${String(reason)}`)
		}
		if (res.status === 429 || res.status >= 500) {
			const text = await res.text().catch(() => '')
			throw new RetryableError(
				`[payload-kv] Upstash ${path} failed (${res.status}): ${text.slice(0, 200)}`,
			)
		}
		if (readYourWrites) {
			syncToken = (res as LooseHeaders).headers?.get?.('upstash-sync-token') ?? syncToken
		}
		const text = await res.text()
		let parsed: unknown
		try {
			parsed = JSON.parse(text)
		} catch {
			throw new Error(`[payload-kv] Upstash ${path} failed (${res.status}): ${text.slice(0, 200)}`)
		}
		if (!res.ok && !Array.isArray(parsed)) {
			const message = (parsed as RestReply)?.error ?? text
			throw new Error(`[payload-kv] Upstash ${path} failed (${res.status}): ${message}`)
		}
		return parsed
	}

	const post = async (path: string, body: unknown, repeatable: boolean): Promise<unknown> => {
		const text = JSON.stringify(body)
		for (let attempt = 0; ; attempt += 1) {
			try {
				return await postOnce(path, text)
			} catch (error) {
				if (!(error instanceof RetryableError) || !repeatable || attempt >= retries) {
					throw error instanceof RetryableError ? new Error(error.message) : error
				}
				await sleep(Math.min(1000, 50 * 2 ** attempt) * (0.5 + Math.random()))
			}
		}
	}

	// Scripts are sent as EVALSHA once Redis has seen them (EVAL caches the script server-side).
	const loaded = new Set<ScriptName>()
	const shas = new Map<ScriptName, string>()
	const scriptSha = async (name: ScriptName) => {
		let sha = shas.get(name)
		if (!sha) {
			sha = await sha1(LUA_SCRIPTS[name])
			shas.set(name, sha)
		}
		return sha
	}

	const send = async (
		commands: KVCommand[],
		atomic: boolean,
		useSha: boolean,
	): Promise<RestReply[]> => {
		const multi = atomic && commands.length > 1
		const body = await Promise.all(
			commands.map(async (cmd) => {
				const script = scriptCall(cmd)
				// Never EVALSHA inside MULTI: Redis applies the other commands even when one fails with
				// NOSCRIPT, so the batch could be neither resent nor rolled back
				if (script && useSha && !multi && loaded.has(script.name)) {
					return [
						'EVALSHA',
						await scriptSha(script.name),
						script.keys.length,
						...script.keys,
						...script.args,
					]
				}
				return toRedisArgs(cmd)
			}),
		)
		const repeatable = commands.every((cmd) => isRepeatable(cmd))
		const results = (await post(
			multi ? '/multi-exec' : '/pipeline',
			body,
			repeatable,
		)) as RestReply[]
		if (!Array.isArray(results)) {
			throw new TypeError('[payload-kv] Upstash returned an unexpected response')
		}
		return results
	}

	/**
	 * @description Re-runs, as EVAL, only the script commands that hit NOSCRIPT (a pipeline is not
	 * transactional, so the rest already ran). The re-run scripts therefore run after the commands
	 * that followed them in the batch.
	 */
	const retryScripts = async (
		commands: KVCommand[],
		results: RestReply[],
	): Promise<RestReply[]> => {
		const failed = results
			.map((r, i) => (typeof r?.error === 'string' && r.error.includes('NOSCRIPT') ? i : -1))
			.filter((i) => i >= 0)
		const retried = await send(
			failed.map((i) => defined(commands[i], 'a failed script command')),
			false,
			false,
		)
		const out = [...results]
		for (const [j, index] of failed.entries()) {
			out[index] = retried[j]
		}
		return out
	}

	const exec: KVDriver['exec'] = async (commands, { atomic = false } = {}) => {
		if (commands.length === 0) {
			return []
		}
		let results = await send(commands, atomic, true)
		// Only a pipeline sends EVALSHA (see `send`), so this never resends a MULTI
		if (results.some((r) => typeof r?.error === 'string' && r.error.includes('NOSCRIPT'))) {
			// The script cache was flushed (or another process never loaded it): resend as EVAL.
			for (const cmd of commands) {
				const script = scriptCall(cmd)
				if (script) {
					loaded.delete(script.name)
				}
			}
			results = await retryScripts(commands, results)
		}
		return results.map((r, i) => {
			const cmd = defined(commands[i], 'the command for a reply')
			if (r?.error) {
				throw new Error(`[payload-kv] Redis error for ${cmd[0]}: ${r.error}`)
			}
			const script = scriptCall(cmd)
			if (script) {
				loaded.add(script.name)
			}
			return normalizeReply(cmd, r?.result ?? null)
		})
	}

	return {
		capabilities: { atomic: true, consistency: 'strong', minTTLSeconds: 1 },
		exec,
		async keys(prefix) {
			const out: string[] = []
			let cursor = '0'
			const pattern = `${prefix.replaceAll(/[*?[\]\\]/gu, (c) => `\\${c}`)}*`
			do {
				const [r] = (await post(
					'/pipeline',
					[['SCAN', cursor, 'MATCH', pattern, 'COUNT', 1000]],
					true,
				)) as RestReply[]
				if (r?.error) {
					throw new Error(`[payload-kv] Redis SCAN failed: ${r.error}`)
				}
				const [next, keys] = defined(r, 'the SCAN reply').result as [string, string[]]
				cursor = next
				out.push(...keys)
			} while (cursor !== '0')
			return [...new Set(out)]
		},
		name: 'upstash',
	}
}

/**
 * @description Vercel KV / Upstash for Vercel (Marketplace). Same REST protocol as Upstash; reads
 * `KV_REST_API_URL` / `KV_REST_API_TOKEN` by default.
 */
export const vercelKVDriver = (options: UpstashDriverOptions = {}): KVDriver => {
	// KV_REST_API_* unless only the UPSTASH_REDIS_REST_* pair is complete; never a mix of the two
	const prefix =
		!hasCredentials('KV_REST_API') && hasCredentials('UPSTASH_REDIS_REST')
			? 'UPSTASH_REDIS_REST'
			: 'KV_REST_API'
	const driver = upstashDriver({
		...options,
		token: options.token ?? env(`${prefix}_TOKEN`),
		url: options.url ?? env(`${prefix}_URL`),
	})
	return { ...driver, name: 'vercel-kv' }
}
