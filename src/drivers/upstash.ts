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
  /** REST token. Defaults to `UPSTASH_REDIS_REST_TOKEN`, then `KV_REST_API_TOKEN`. */
  token?: string
  /** REST URL. Defaults to `UPSTASH_REDIS_REST_URL`, then `KV_REST_API_URL`. */
  url?: string
}

type RestResult = { error?: string; result?: unknown }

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
    case 'script': {
      const [, name, keys, args] = cmd
      return ['EVAL', LUA_SCRIPTS[name], keys.length, ...keys, ...args]
    }
    default: {
      const [op, ...rest] = cmd as [string, ...(number | string)[]]
      return [op.toUpperCase(), ...rest]
    }
  }
}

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
  let syncToken = ''

  const post = async (path: string, body: unknown): Promise<unknown> => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    if (readYourWrites && syncToken) {
      headers['upstash-sync-token'] = syncToken
    }
    const res = await doFetch(`${url}${path}`, { body: JSON.stringify(body), headers, method: 'POST' })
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
        if (cmd[0] === 'script' && useSha && loaded.has(cmd[1])) {
          const [, name, keys, args] = cmd
          return ['EVALSHA', await scriptSha(name), keys.length, ...keys, ...args]
        }
        return toRedisArgs(cmd)
      }),
    )
    const results = (await post(atomic && commands.length > 1 ? '/multi-exec' : '/pipeline', body)) as RestResult[]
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
        if (cmd[0] === 'script') {
          loaded.delete(cmd[1])
        }
      }
      results = atomic ? await send(commands, atomic, false) : await retryScripts(commands, results)
    }
    return results.map((r, i) => {
      if (r?.error) {
        throw new Error(`[payload-kv] Redis error for ${commands[i]![0]}: ${r.error}`)
      }
      const cmd = commands[i]!
      if (cmd[0] === 'script') {
        loaded.add(cmd[1])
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
        const [r] = (await post('/pipeline', [['SCAN', cursor, 'MATCH', pattern, 'COUNT', 1000]])) as RestResult[]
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
