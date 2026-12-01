import type { KVDriver } from './types.js'

import { createEngine, type StoredEntry } from './engine.js'

export type MemoryDriverOptions = {
  /** Clock used for TTLs (handy for tests). Defaults to `Date.now`. */
  now?: () => number
}

export type MemoryDriver = KVDriver & {
  /** Removes every key. */
  flush(): void
  /** Number of `exec` round trips performed (useful to assert batching). */
  readonly roundTrips: number
}

/**
 * In-memory driver with full Redis semantics. Batches run under a mutex so they are atomic.
 * Intended for tests and local development — data lives only in this process.
 */
export const memoryDriver = (options: MemoryDriverOptions = {}): MemoryDriver => {
  const now = options.now ?? (() => Date.now())
  const data = new Map<string, StoredEntry>()
  const engine = createEngine(
    {
      delete: async (key) => {
        data.delete(key)
      },
      get: async (key) => {
        const entry = data.get(key)
        // structuredClone keeps callers from mutating stored state outside a write
        return entry ? structuredClone(entry) : undefined
      },
      list: async (prefix) => [...data.keys()].filter((k) => k.startsWith(prefix)),
      put: async (key, entry) => {
        data.set(key, structuredClone(entry))
      },
    },
    now,
  )

  let queue: Promise<unknown> = Promise.resolve()
  let roundTrips = 0

  const driver: MemoryDriver = {
    capabilities: { atomic: true, consistency: 'strong', minTTLSeconds: 0 },
    exec(commands) {
      roundTrips++
      const result = queue.then(() => engine.exec(commands))
      queue = result.catch(() => undefined)
      return result
    },
    flush() {
      data.clear()
    },
    keys(prefix) {
      const result = queue.then(() => engine.keys(prefix))
      queue = result.catch(() => undefined)
      return result
    },
    name: 'memory',
    get roundTrips() {
      return roundTrips
    },
  }
  return driver
}
