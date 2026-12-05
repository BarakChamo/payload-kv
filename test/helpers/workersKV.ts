import type { KVNamespaceLike } from '../../src/drivers/cloudflare.js'

/**
 * In-process stand-in for a Workers KV namespace (same API and expiration semantics, values as
 * strings). Used for the high-volume integration matrix; the real Workers runtime (Miniflare) is
 * exercised by test/unit/miniflare.test.ts.
 */
export const workersKVNamespace = (): KVNamespaceLike & { operations: { reads: number; writes: number }; requests: number } => {
  const data = new Map<string, { expires?: number; value: string }>()
  /** Billed operations: one per key read, written or deleted. */
  const operations = { reads: 0, writes: 0 }
  const live = (key: string) => {
    const entry = data.get(key)
    if (entry?.expires !== undefined && entry.expires <= Date.now()) {
      data.delete(key)
      return undefined
    }
    return entry
  }
  const ns = {
    async delete(key: string) {
      ns.requests++
      operations.writes++
      data.delete(key)
    },
    /** Like Workers: one key, or up to 100 keys at once (a Map, null for missing keys). */
    async get(key: string | string[]) {
      ns.requests++
      if (Array.isArray(key)) {
        if (key.length > 100) {
          throw new Error('KV GET_BULK failed: 400 too many keys')
        }
        operations.reads += key.length
        return new Map(key.map((k) => [k, live(k)?.value ?? null]))
      }
      operations.reads++
      return live(key)?.value ?? null
    },
    async list({ prefix = '' }: { prefix?: string }) {
      ns.requests++
      return { keys: [...data.keys()].filter((k) => k.startsWith(prefix) && live(k)).map((name) => ({ name })), list_complete: true }
    },
    operations,
    async put(key: string, value: string, options: { expiration?: number; expirationTtl?: number } = {}) {
      ns.requests++
      operations.writes++
      const expires = options.expiration ? options.expiration * 1000 : options.expirationTtl ? Date.now() + options.expirationTtl * 1000 : undefined
      data.set(key, { expires, value })
    },
    /** HTTP requests or subrequests made (a bulk read is one). */
    requests: 0,
  }
  return ns as unknown as KVNamespaceLike & typeof ns
}
