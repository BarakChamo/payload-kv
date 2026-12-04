import type { KVCommand, KVDriver, ScriptName } from './types.js'

import { LUA_SCRIPTS, sha1 } from './scripts.js'

export type UpstashDriverOptions = {
  /** Custom fetch (e.g. for instrumentation). Defaults to the global `fetch`. */
  fetch?: typeof fetch
  /**
   * Read-your-writes for Upstash global databases (read replicas): the `upstash-sync-token` returned
   * by each response is sent with the next request so reads never observe state older than this
   * process's last write. Default `true` (same as the official SDK).
   */
  readYourWrites?: boolean
  /**
   * How often a failed request is retried (network error, timeout, HTTP 429 or 5xx), with
   * exponential backoff. Only batches that are safe to repeat are retried: anything containing a
   * counter increment, a list push, an SPOP or a script is sent once, because a request that timed
   * out may still have been applied. Default `2`.
   */
  retries?: number
  /** Milliseconds before a request is aborted. Default `10_000`; `0` disables the timeout. */
  timeout?: number
  /** REST token. Defaults to `UPSTASH_REDIS_REST_TOKEN`, then `KV_REST_API_TOKEN`. */
  token?: string
  /** REST URL. Defaults to `UPSTASH_REDIS_REST_URL`, then `KV_REST_API_URL`. */
  url?: string
}

type RestResult = { error?: string; result?: unknown }

/** A request failure that a retry may fix (network error, timeout, 429, 5xx). */
class Retryable extends Error {}

const env = (name: string): string | undefined =>
  typeof process !== 'undefined' && process.env ? process.env[name] : undefined

/** Translates a payload-kv command into raw Redis arguments. */
export const toRedisArgs = (cmd: KVCommand): (number | string)[] => {
  switch (cmd[0]) {
    case 'set': {
      const [, key, value, options] = cmd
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
    case 'zrange': {
      const [, key, start, stop, options] = cmd
      return options?.rev ? ['ZRANGE', key, start, stop, 'REV'] : ['ZRANGE', key, start, stop]
    }
    case 'zrangebyscore': {
      const [, key, min, max, options] = cmd
      const args: (number | string)[] = options?.rev
        ? ['ZREVRANGEBYSCORE', key, max, min]
        : ['ZRANGEBYSCORE', key, min, max]
      if (options?.offset !== undefined || options?.count !== undefined) {
        args.push('LIMIT', options.offset ?? 0, options.count ?? -1)
      }
      return args
    }
    case 'zadd': {
      const [, key, score, member] = cmd
      return ['ZADD', key, score, member]
    }
    case 'sscan':
      return ['SMEMBERS', cmd[1]]
    case 'guarded':
    case 'script': {
      const { args, keys, name } = scriptCall(cmd)!
      return ['EVAL', LUA_SCRIPTS[name], keys.length, ...keys, ...args]
    }
    default: {
      const [op, ...rest] = cmd as [string, ...(number | string)[]]
      return [op.toUpperCase(), ...rest]
    }
  }
}

/**
 * The Lua script behind a command, if any. A `guarded` batch is sent as `guarded_write` with its
 * guards and commands as JSON (every argument as a string: Lua would round numbers to 14 digits).
 */
const scriptCall = (cmd: KVCommand): undefined | { args: (number | string)[]; keys: string[]; name: ScriptName } => {
  if (cmd[0] === 'script') {
    return { args: cmd[3], keys: cmd[2], name: cmd[1] }
  }
  if (cmd[0] === 'guarded') {
    const guards = cmd[1].map((g) => (g.type === 'unique' && g.score !== undefined ? { ...g, score: String(g.score) } : g))
    const commands = cmd[2].map((c) => toRedisArgs(c).map(String))
    return { args: [JSON.stringify(guards), JSON.stringify(commands)], keys: [], name: 'guarded_write' }
  }
  return undefined
}

/** Commands that change state differently when applied twice: batches holding them are never retried. */
const NOT_REPEATABLE = new Set<KVCommand[0]>(['guarded', 'incrby', 'incrbyfloat', 'lpush', 'rpush', 'script', 'spop', 'zincrby'])

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const num = (v: unknown): null | number => (v === null || v === undefined ? null : Number(v))

/** Normalizes Redis replies so every driver returns the same shapes. */
export const normalizeReply = (cmd: KVCommand, reply: unknown): unknown => {
  switch (cmd[0]) {
    case 'incrbyfloat':
    case 'zincrby':
    case 'zscore':
      return num(reply)
    case 'zmscore':
      return Array.isArray(reply) ? reply.map(num) : reply
    case 'smismember':
      return Array.isArray(reply) ? reply.map(Number) : reply
    case 'guarded':
      return Array.isArray(reply) ? reply.map(Number) : []
    default:
      return reply
  }
}

/**
 * Upstash Redis over its REST API (edge/serverless safe, no SDK needed).
 * Batches use `/pipeline`, atomic batches use `/multi-exec`.
 * Works with any server speaking the Upstash REST protocol (e.g. serverless-redis-http).
 */
export const upstashDriver = (options: UpstashDriverOptions = {}): KVDriver => {
  // UPSTASH_REDIS_REST_* unless only Vercel's KV_REST_API_* pair is complete; url and token always
  // come from the same pair
  const complete = (prefix: string) => Boolean(env(`${prefix}_URL`) && env(`${prefix}_TOKEN`))
  const vercel = !complete('UPSTASH_REDIS_REST') && complete('KV_REST_API')
  const url = (options.url ?? env(vercel ? 'KV_REST_API_URL' : 'UPSTASH_REDIS_REST_URL'))?.replace(/\/+$/, '')
  const token = options.token ?? env(vercel ? 'KV_REST_API_TOKEN' : 'UPSTASH_REDIS_REST_TOKEN')
  if (!url || !token) {
    throw new Error('[payload-kv] upstashDriver requires `url` and `token` (or UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN, or Vercel\'s KV_REST_API_URL / KV_REST_API_TOKEN)')
  }
  const doFetch = options.fetch ?? fetch
  const readYourWrites = options.readYourWrites !== false
  const timeout = options.timeout ?? 10_000
  const retries = Math.max(0, options.retries ?? 2)
  let syncToken = ''

  /** POSTs once; throws `Retryable` for failures a retry may fix. */
  const postOnce = async (path: string, body: string): Promise<unknown> => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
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
      throw new Retryable(`[payload-kv] Upstash ${path} request failed: ${(error as Error)?.message ?? error}`)
    }
    if (res.status === 429 || res.status >= 500) {
      const text = await res.text().catch(() => '')
      throw new Retryable(`[payload-kv] Upstash ${path} failed (${res.status}): ${text.slice(0, 200)}`)
    }
    if (readYourWrites) {
      syncToken = res.headers?.get?.('upstash-sync-token') ?? syncToken
    }
    const text = await res.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(`[payload-kv] Upstash ${path} failed (${res.status}): ${text.slice(0, 200)}`)
    }
    if (!res.ok && !Array.isArray(parsed)) {
      const message = (parsed as RestResult)?.error ?? text
      throw new Error(`[payload-kv] Upstash ${path} failed (${res.status}): ${message}`)
    }
    return parsed
  }

  const post = async (path: string, body: unknown, repeatable: boolean): Promise<unknown> => {
    const text = JSON.stringify(body)
    for (let attempt = 0; ; attempt++) {
      try {
        return await postOnce(path, text)
      } catch (error) {
        if (!(error instanceof Retryable) || !repeatable || attempt >= retries) {
          throw error instanceof Retryable ? new Error(error.message) : error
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

  const send = async (commands: KVCommand[], atomic: boolean, useSha: boolean): Promise<RestResult[]> => {
    const body = await Promise.all(
      commands.map(async (cmd) => {
        const script = scriptCall(cmd)
        if (script && useSha && loaded.has(script.name)) {
          return ['EVALSHA', await scriptSha(script.name), script.keys.length, ...script.keys, ...script.args]
        }
        return toRedisArgs(cmd)
      }),
    )
    const repeatable = commands.every((cmd) => !NOT_REPEATABLE.has(cmd[0]))
    const results = (await post(atomic && commands.length > 1 ? '/multi-exec' : '/pipeline', body, repeatable)) as RestResult[]
    if (!Array.isArray(results)) {
      throw new Error('[payload-kv] Upstash returned an unexpected response')
    }
    return results
  }

  const exec: KVDriver['exec'] = async (commands, { atomic = false } = {}) => {
    if (commands.length === 0) {
      return []
    }
    let results = await send(commands, atomic, true)
    if (results.some((r) => typeof r?.error === 'string' && r.error.includes('NOSCRIPT'))) {
      // the script cache was flushed (or another process never loaded it): resend as EVAL.
      // Only scripts failed with NOSCRIPT, but a MULTI aborts as a whole, so the batch is retried.
      for (const cmd of commands) {
        const script = scriptCall(cmd)
        if (script) {
          loaded.delete(script.name)
        }
      }
      results = atomic ? await send(commands, atomic, false) : await retryScripts(commands, results)
    }
    return results.map((r, i) => {
      if (r?.error) {
        throw new Error(`[payload-kv] Redis error for ${commands[i]![0]}: ${r.error}`)
      }
      const cmd = commands[i]!
      const script = scriptCall(cmd)
      if (script) {
        loaded.add(script.name)
      }
      return normalizeReply(cmd, r?.result ?? null)
    })
  }

  /** Pipelines are not transactional: only re-run the script commands that hit NOSCRIPT. */
  const retryScripts = async (commands: KVCommand[], results: RestResult[]): Promise<RestResult[]> => {
    const failed = results.map((r, i) => (typeof r?.error === 'string' && r.error.includes('NOSCRIPT') ? i : -1)).filter((i) => i >= 0)
    const retried = await send(failed.map((i) => commands[i]!), false, false)
    const out = [...results]
    failed.forEach((index, j) => {
      out[index] = retried[j]!
    })
    return out
  }

  return {
    capabilities: { atomic: true, consistency: 'strong', minTTLSeconds: 1 },
    exec,
    async keys(prefix) {
      const out: string[] = []
      let cursor = '0'
      const pattern = `${prefix.replace(/[*?[\]\\]/g, (c) => `\\${c}`)}*`
      do {
        const [r] = (await post('/pipeline', [['SCAN', cursor, 'MATCH', pattern, 'COUNT', 1000]], true)) as RestResult[]
        if (r?.error) {
          throw new Error(`[payload-kv] Redis SCAN failed: ${r.error}`)
        }
        const [next, keys] = r!.result as [string, string[]]
        cursor = String(next)
        out.push(...keys)
      } while (cursor !== '0')
      return [...new Set(out)]
    },
    name: 'upstash',
  }
}

/**
 * Vercel KV / Upstash for Vercel (Marketplace). Same REST protocol as Upstash; reads
 * `KV_REST_API_URL` / `KV_REST_API_TOKEN` by default.
 */
export const vercelKVDriver = (options: UpstashDriverOptions = {}): KVDriver => {
  const driver = upstashDriver({
    ...options,
    token: options.token ?? env('KV_REST_API_TOKEN') ?? env('UPSTASH_REDIS_REST_TOKEN'),
    url: options.url ?? env('KV_REST_API_URL') ?? env('UPSTASH_REDIS_REST_URL'),
  })
  return { ...driver, name: 'vercel-kv' }
}
