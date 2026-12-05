import { createEngine } from './engine.js'
import type { StoredEntry } from './engine.js'
import type { KVDriver } from './types.js'

export type MemoryDriverOptions = {
	/** @description Clock used for TTLs (handy for tests). Defaults to `Date.now`. */
	now?: () => number
}

export type MemoryDriver = KVDriver & {
	/** @description Removes every key. */
	flush: () => void
	/** @description Number of `exec` round trips performed (useful to assert batching). */
	readonly roundTrips: number
}

/**
 * @description In-memory driver with full Redis semantics. Batches run under a mutex so they are atomic.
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
				// StructuredClone keeps callers from mutating stored state outside a write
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
		async exec(commands) {
			roundTrips += 1
			const result = queue.then(async () => engine.exec(commands))
			queue = result.catch(() => null)
			return result
		},
		flush() {
			data.clear()
		},
		async keys(prefix) {
			const result = queue.then(async () => engine.keys(prefix))
			queue = result.catch(() => null)
			return result
		},
		name: 'memory',
		get roundTrips() {
			return roundTrips
		},
	}
	return driver
}
