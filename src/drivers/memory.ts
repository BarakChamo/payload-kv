import { createEngine } from './engine.js'
import type { StoredEntry } from './engine.js'
import { fileStore } from './memory-file.js'
import type { KVDriver } from './types.js'

export type MemoryDriverOptions = {
	/** @description Clock used for TTLs (handy for tests). Defaults to `Date.now`. */
	now?: () => number
	/**
	 * @description Keep the data in this JSON file (Node only), so it survives restarts: loaded on
	 * first use, saved shortly after each write and when the process exits. Use one file per
	 * process; two processes on one file overwrite each other's writes.
	 */
	file?: string
}

export type MemoryDriver = KVDriver & {
	/** @description Removes every key. */
	flush: () => void
	/** @description Writes pending changes to `file` now (a no-op without `file`). */
	save: () => Promise<void>
	/** @description Number of `exec` round trips performed (useful to assert batching). */
	readonly roundTrips: number
}

/**
 * @description In-memory driver with full Redis semantics. Batches run under a mutex so they are
 * atomic. Intended for tests and local development. Data lives in this process, and with `file`
 * also on disk.
 */
export const memoryDriver = (options: MemoryDriverOptions = {}): MemoryDriver => {
	const now = options.now ?? (() => Date.now())
	const data = new Map<string, StoredEntry>()
	const file = options.file === undefined ? undefined : fileStore(options.file, data, now)
	// Every operation waits for the file; one that can't be read fails them all, and is never overwritten
	const ready = file ? file.load() : Promise.resolve()
	ready.catch(() => null)
	const engine = createEngine(
		{
			delete: async (key) => {
				data.delete(key)
				file?.changed()
			},
			get: async (key) => {
				const entry = data.get(key)
				// StructuredClone keeps callers from mutating stored state outside a write
				return entry ? structuredClone(entry) : undefined
			},
			list: async (prefix) => [...data.keys()].filter((k) => k.startsWith(prefix)),
			put: async (key, entry) => {
				data.set(key, structuredClone(entry))
				file?.changed()
			},
		},
		now,
	)

	let queue: Promise<unknown> = Promise.resolve()
	let roundTrips = 0
	/** @description Runs `fn` after every earlier operation (batches are atomic) and the file load. */
	const serial = async <T>(fn: () => Promise<T>): Promise<T> => {
		const result = queue.then(async () => {
			await ready
			return fn()
		})
		queue = result.catch(() => null)
		return result
	}

	const driver: MemoryDriver = {
		capabilities: { atomic: true, consistency: 'strong', minTTLSeconds: 0 },
		async exec(commands) {
			roundTrips += 1
			return serial(async () => engine.exec(commands))
		},
		flush() {
			if (!file) {
				data.clear()
				return
			}
			// After the file load, so loading can't refill the store
			serial(async () => {
				data.clear()
				file.changed()
			}).catch(() => null)
		},
		async keys(prefix) {
			return serial(async () => engine.keys(prefix))
		},
		name: 'memory',
		get roundTrips() {
			return roundTrips
		},
		async save() {
			await serial(async () => file?.save())
		},
	}
	return driver
}
