import type { KVNamespaceLike } from '../../src/drivers/cloudflare.js'

/**
 * In-process stand-in for a Workers KV namespace (same API and expiration semantics, values as
 * strings). Used for the high-volume integration matrix; the real Workers runtime (Miniflare) is
 * exercised by test/unit/miniflare.test.ts.
 */
export const workersKVNamespace = (): KVNamespaceLike & { operations: { reads: number; writes: number } } => {
  const data = new Map<string, { expires?: number; value: string }>()
  const operations = { reads: 0, writes: 0 }
  const live = (key: string) => {
    const entry = data.get(key)
    if (entry?.expires !== undefined && entry.expires <= Date.now()) {
      data.delete(key)
      return undefined
    }
    return entry
  }
  return {
    async delete(key) {
      operations.writes++
      data.delete(key)
    },
    async get(key) {
      operations.reads++
      return live(key)?.value ?? null
    },
    async list({ prefix = '' }) {
      return { keys: [...data.keys()].filter((k) => k.startsWith(prefix) && live(k)).map((name) => ({ name })), list_complete: true }
    },
    operations,
    async put(key, value, options = {}) {
      operations.writes++
      const expires = options.expiration ? options.expiration * 1000 : options.expirationTtl ? Date.now() + options.expirationTtl * 1000 : undefined
      data.set(key, { expires, value })
    },
  }
}
