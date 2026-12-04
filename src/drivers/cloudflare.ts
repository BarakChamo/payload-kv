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

/** Builds a namespace-like client on top of the Cloudflare REST API. */
export const cloudflareKVRestNamespace = (options: {
  accountId: string
  apiBaseUrl?: string
  apiToken: string
  fetch?: typeof fetch
  namespaceId: string
}): KVNamespaceLike => {
  const base = `${options.apiBaseUrl ?? 'https://api.cloudflare.com/client/v4'}/accounts/${options.accountId}/storage/kv/namespaces/${options.namespaceId}`
  const doFetch = options.fetch ?? fetch
  const headers = { authorization: `Bearer ${options.apiToken}` }
  const enc = encodeURIComponent
  return {
    async delete(key) {
      const res = await doFetch(`${base}/values/${enc(key)}`, { headers, method: 'DELETE' })
      if (!res.ok && res.status !== 404) {
        throw new Error(`[payload-kv] Cloudflare KV delete failed (${res.status}): ${await res.text()}`)
      }
    },
    async get(key) {
      const res = await doFetch(`${base}/values/${enc(key)}`, { headers })
      if (res.status === 404) {
        return null
      }
      if (!res.ok) {
        throw new Error(`[payload-kv] Cloudflare KV get failed (${res.status}): ${await res.text()}`)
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
        throw new Error(`[payload-kv] Cloudflare KV list failed (${res.status}): ${await res.text()}`)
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
        throw new Error(`[payload-kv] Cloudflare KV put failed (${res.status}): ${await res.text()}`)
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
  const ns = 'binding' in options ? options.binding : cloudflareKVRestNamespace(options)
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
