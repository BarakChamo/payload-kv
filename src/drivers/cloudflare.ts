import type { KVDriver } from './types.js'

import { createEngine, type StoredEntry } from './engine.js'

/** The subset of a Workers KV namespace binding that payload-kv uses. */
export type KVNamespaceLike = {
  delete(key: string): Promise<void>
  get(key: string, type: 'text'): Promise<null | string>
  list(options: { cursor?: string; limit?: number; prefix?: string }): Promise<{
    cursor?: string
    keys: { name: string }[]
    list_complete: boolean
  }>
  put(key: string, value: string, options?: { expiration?: number; expirationTtl?: number }): Promise<void>
}

type CommonOptions = {
  /**
   * How often a KV call is retried when Cloudflare answers with a rate limit (429: about one write
   * per second per key) or a server error, with exponential backoff and jitter (or `Retry-After`).
   * Every KV call is safe to repeat (puts write a whole value). The daily free-plan quota is never
   * retried. Default `3`.
   */
  retries?: number
  /** First retry delay in milliseconds; each retry doubles it (capped at 2s). Default `250`. */
  retryDelayMs?: number
  /**
   * Read-your-writes: remember this process's writes for `seconds` and serve reads of those keys
   * locally. Cloudflare caches KV reads at the edge (~60s), so without it an overwrite can stay
   * invisible to the next read for up to a minute. Writes from other instances are still seen only
   * after Cloudflare's cache expires. Default `{ seconds: 65, maxKeys: 10000 }`; `false` disables.
   */
  readYourWrites?: { maxKeys?: number; seconds?: number } | false
}

export type CloudflareKVDriverOptions = CommonOptions &
  (
  | {
      /** Cloudflare account id (REST API mode). */
      accountId: string
      /** API token with Workers KV Storage edit permission. */
      apiToken: string
      /** Override the API base (tests). */
      apiBaseUrl?: string
      fetch?: typeof fetch
      namespaceId: string
    }
  | {
      /** A Workers KV namespace binding (when running on Workers / OpenNext / Miniflare). */
      binding: KVNamespaceLike
      now?: () => number
    }
  )

/** Cloudflare KV rejects TTLs under 60s; shorter TTLs are enforced on read, and stored with 60s. */
const CF_MIN_TTL_MS = 60_000

/** A failed Cloudflare REST API call, with its HTTP status (0: the request never got a response). */
export class CloudflareKVError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(message)
  }
}

/** The free plan's daily operation quota: retrying won't help until it resets (00:00 UTC). */
const QUOTA = /free usage limit|\b10048\b/i

/**
 * Whether a failed KV call may succeed if tried again: rate limits (429), server errors and
 * network failures. Never the daily free-plan quota, nor client errors such as an invalid key.
 */
export const isRetryableKVError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error)
  if (QUOTA.test(message)) {
    return false
  }
  if (error instanceof CloudflareKVError) {
    return error.status === 0 || error.status === 429 || error.status >= 500
  }
  // Workers binding errors carry the cause in the message, e.g. "KV PUT failed: 429 Too Many Requests"
  return /\b429\b|too many requests/i.test(message)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Wraps a namespace so each call is retried on rate limits and transient failures. */
export const withKVRetries = (
  ns: KVNamespaceLike,
  options: { retries?: number; retryDelayMs?: number; sleep?: (ms: number) => Promise<unknown> } = {},
): KVNamespaceLike => {
  const retries = Math.max(0, options.retries ?? 3)
  const base = Math.max(0, options.retryDelayMs ?? 250)
  const wait = options.sleep ?? sleep
  const retrying = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn()
      } catch (error) {
        if (attempt >= retries || !isRetryableKVError(error)) {
          throw error
        }
        const retryAfter = error instanceof CloudflareKVError ? error.retryAfterMs : undefined
        await wait(retryAfter ?? Math.min(2000, base * 2 ** attempt) * (0.5 + Math.random()))
      }
    }
  }
  return {
    delete: (key) => retrying(() => ns.delete(key)),
    get: (key, type) => retrying(() => ns.get(key, type)),
    list: (listOptions) => retrying(() => ns.list(listOptions)),
    put: (key, value, putOptions) => retrying(() => ns.put(key, value, putOptions)),
  }
}

/** Builds a namespace-like client on top of the Cloudflare REST API. */
export const cloudflareKVRestNamespace = (options: {
  accountId: string
  apiBaseUrl?: string
  apiToken: string
  fetch?: typeof fetch
  namespaceId: string
}): KVNamespaceLike => {
  const base = `${options.apiBaseUrl ?? 'https://api.cloudflare.com/client/v4'}/accounts/${options.accountId}/storage/kv/namespaces/${options.namespaceId}`
  const rawFetch = options.fetch ?? fetch
  const doFetch = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await rawFetch(url, init)
    } catch (error) {
      throw new CloudflareKVError(`[payload-kv] Cloudflare KV request failed: ${(error as Error)?.message ?? error}`, 0)
    }
  }
  const fail = async (what: string, res: Response): Promise<never> => {
    // Retry-After in seconds, when Cloudflare sends one (capped: a request shouldn't hang for long)
    const header = res.headers?.get?.('retry-after')
    const seconds = header === null || header === undefined || header === '' ? Number.NaN : Number(header)
    const retryAfterMs = Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds, 10) * 1000 : undefined
    throw new CloudflareKVError(`[payload-kv] Cloudflare KV ${what} failed (${res.status}): ${await res.text()}`, res.status, retryAfterMs)
  }
  const headers = { authorization: `Bearer ${options.apiToken}` }
  const enc = encodeURIComponent
  return {
    async delete(key) {
      const res = await doFetch(`${base}/values/${enc(key)}`, { headers, method: 'DELETE' })
      if (!res.ok && res.status !== 404) {
        await fail('delete', res)
      }
    },
    async get(key) {
      const res = await doFetch(`${base}/values/${enc(key)}`, { headers })
      if (res.status === 404) {
        return null
      }
      if (!res.ok) {
        await fail('get', res)
      }
      return res.text()
    },
    async list({ cursor, limit = 1000, prefix }) {
      const params = new URLSearchParams({ limit: String(limit) })
      if (prefix) {
        params.set('prefix', prefix)
      }
      if (cursor) {
        params.set('cursor', cursor)
      }
      const res = await doFetch(`${base}/keys?${params}`, { headers })
      if (!res.ok) {
        await fail('list', res)
      }
      const body = (await res.json()) as { result: { name: string }[]; result_info?: { cursor?: string } }
      const next = body.result_info?.cursor
      return { cursor: next || undefined, keys: body.result, list_complete: !next }
    },
    async put(key, value, putOptions = {}) {
      const params = new URLSearchParams()
      if (putOptions.expiration) {
        params.set('expiration', String(putOptions.expiration))
      }
      if (putOptions.expirationTtl) {
        params.set('expiration_ttl', String(putOptions.expirationTtl))
      }
      const qs = params.size ? `?${params}` : ''
      const res = await doFetch(`${base}/values/${enc(key)}${qs}`, { body: value, headers, method: 'PUT' })
      if (!res.ok) {
        await fail('put', res)
      }
    },
  }
}

/**
 * Cloudflare Workers KV. KV has no atomic counters, lists or sorted sets, so payload-kv emulates
 * them with read-modify-write on JSON values. That is **not atomic** and KV is eventually
 * consistent across locations: concurrent increments can be lost. Features that need atomicity
 * require `allowNonAtomic: true` on the plugin.
 */
export const cloudflareKVDriver = (options: CloudflareKVDriverOptions): KVDriver => {
  const ns = withKVRetries('binding' in options ? options.binding : cloudflareKVRestNamespace(options), options)
  const now = ('now' in options && options.now) || (() => Date.now())
  const ryw = options.readYourWrites === false ? undefined : { maxKeys: 10_000, seconds: 65, ...options.readYourWrites }
  /** This process's recent writes: key → value written (undefined = deleted) and until when to trust it. */
  const recent = new Map<string, { raw: null | string; until: number }>()
  const remember = (key: string, raw: null | string) => {
    if (!ryw) {
      return
    }
    recent.delete(key) // re-insert to keep Map order = recency
    recent.set(key, { raw, until: Date.now() + ryw.seconds * 1000 })
    if (recent.size > ryw.maxKeys) {
      recent.delete(recent.keys().next().value!)
    }
  }
  const getRaw = async (key: string): Promise<null | string> => {
    const hit = recent.get(key)
    if (hit) {
      if (hit.until > Date.now()) {
        return hit.raw
      }
      recent.delete(key)
    }
    return ns.get(key, 'text')
  }
  const engine = createEngine(
    {
      delete: async (key) => {
        await ns.delete(key)
        remember(key, null)
      },
      get: async (key) => {
        const raw = await getRaw(key)
        if (raw === null) {
          return undefined
        }
        try {
          const parsed = JSON.parse(raw) as StoredEntry
          return parsed && typeof parsed === 'object' && 't' in parsed ? parsed : { t: 'str', v: raw }
        } catch {
          return { t: 'str', v: raw }
        }
      },
      list: async (prefix) => {
        const out: string[] = []
        let cursor: string | undefined
        do {
          const page = await ns.list({ cursor, prefix })
          out.push(...page.keys.map((k) => k.name))
          cursor = page.list_complete ? undefined : page.cursor
        } while (cursor)
        return out
      },
      put: async (key, entry) => {
        // A relative TTL (not an absolute expiration) so clock skew can't push it under Cloudflare's
        // minimum. Shorter TTLs are stored with the minimum: reads already treat the key as gone at
        // its exact expiry (`e`), and Cloudflare removes it shortly after.
        const putOptions: { expirationTtl?: number } = {}
        if (entry.e !== undefined) {
          putOptions.expirationTtl = Math.max(CF_MIN_TTL_MS / 1000, Math.ceil((entry.e - now()) / 1000))
        }
        const raw = JSON.stringify(entry)
        await ns.put(key, raw, putOptions)
        remember(key, raw)
      },
    },
    now,
  )
  // Batches run one at a time within this process so emulated structures (index sets, counters)
  // are not clobbered by concurrent read-modify-writes. Other isolates/instances can still race.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = queue.then(fn)
    queue = result.catch(() => undefined)
    return result
  }
  return {
    capabilities: { atomic: false, consistency: 'eventual', minTTLSeconds: 60 },
    exec: (commands) => serial(() => engine.exec(commands)),
    keys: (prefix) => serial(() => engine.keys(prefix)),
    name: 'cloudflare-kv',
  }
}
