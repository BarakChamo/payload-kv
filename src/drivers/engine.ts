import { createContext } from './engine-context.js'
import type {
	CommandName,
	CommandOf,
	CommandTable,
	EngineContext,
	StoredEntry,
	ValueStore,
} from './engine-context.js'
import { listCommands } from './engine-lists.js'
import { scriptCommands } from './engine-scripts.js'
import { setCommands } from './engine-sets.js'
import { stringCommands } from './engine-strings.js'
import { zsetCommands } from './engine-zsets.js'
import type { KVCommand } from './types.js'

/**
 * @description A Redis command interpreter over a plain "string value store" (get/put/delete).
 *
 * Used by the in-memory driver (atomic, guarded by a mutex) and the Cloudflare KV driver
 * (non-atomic read-modify-write emulation). Structured values (lists, sets, sorted sets) are
 * stored as a typed JSON envelope.
 */

export type { StoredEntry, ValueStore } from './engine-context.js'

/** @description One handler per command, grouped by command family. */
const handlers: CommandTable = {
	...stringCommands,
	...listCommands,
	...setCommands,
	...zsetCommands,
	...scriptCommands,
}

const dispatch = async <N extends CommandName>(
	ctx: EngineContext,
	name: N,
	cmd: CommandOf<N>,
): Promise<unknown> => handlers[name](ctx, cmd)

const runCommand = async (ctx: EngineContext, cmd: KVCommand): Promise<unknown> => {
	if (!Object.hasOwn(handlers, cmd[0])) {
		throw new Error(`[payload-kv] unsupported command ${cmd[0]}`)
	}
	return dispatch(ctx, cmd[0], cmd)
}

/** @description Keys a command touches (for prefetching a batch's working set). */
const keysOf = (cmd: KVCommand): string[] => {
	if (cmd[0] === 'script') {
		return cmd[2].filter(Boolean)
	}
	if (cmd[0] === 'guarded') {
		return [...cmd[1].map((g) => g.key), ...cmd[2].flatMap((inner) => keysOf(inner))]
	}
	if (cmd[0] === 'del' || cmd[0] === 'mget' || cmd[0] === 'sinter' || cmd[0] === 'sunion') {
		return cmd.slice(1)
	}
	return [cmd[1]]
}

const isExpired = (entry: StoredEntry | undefined, t: number): boolean =>
	entry?.e !== undefined && entry.e <= t

/**
 * @description A batch's working set: every key the batch touches, read once up front, with the
 * keys it changed.
 */
type WorkingSet = {
	cache: Map<string, StoredEntry | undefined>
	dirty: Set<string>
	/**
	 * @description Each key's value as read at the start of the batch, to skip writes that change
	 * nothing.
	 */
	original: Map<string, string | undefined>
}

const loadWorkingSet = async (store: ValueStore, keys: string[]): Promise<WorkingSet> => {
	const set: WorkingSet = { cache: new Map(), dirty: new Set(), original: new Map() }
	const fetched = store.getMany
		? await store.getMany(keys)
		: await Promise.all(keys.map(async (k) => store.get(k)))
	for (const [i, k] of keys.entries()) {
		set.cache.set(k, fetched[i])
		set.original.set(k, JSON.stringify(fetched[i]))
	}
	return set
}

const workingStore = (store: ValueStore, { cache, dirty, original }: WorkingSet): ValueStore => ({
	delete: async (k) => {
		cache.set(k, undefined)
		dirty.add(k)
	},
	get: async (k) => {
		if (!cache.has(k)) {
			const entry = await store.get(k)
			cache.set(k, entry)
			original.set(k, JSON.stringify(entry))
		}
		const entry = cache.get(k)
		return entry ? structuredClone(entry) : undefined
	},
	list: async (prefix) => store.list(prefix),
	put: async (k, entry) => {
		cache.set(k, structuredClone(entry))
		dirty.add(k)
	},
})

/** @description Writes back only the keys a batch actually changed. */
const writeBack = async (store: ValueStore, { cache, dirty, original }: WorkingSet) => {
	const changed = [...dirty].filter(
		(k) => !original.has(k) || JSON.stringify(cache.get(k)) !== original.get(k),
	)
	if (store.writeMany) {
		const puts: [string, StoredEntry][] = []
		const deletes: string[] = []
		for (const k of changed) {
			const entry = cache.get(k)
			if (entry) {
				puts.push([k, entry])
			} else {
				deletes.push(k)
			}
		}
		if (puts.length > 0 || deletes.length > 0) {
			await store.writeMany(puts, deletes)
		}
	} else {
		await Promise.all(
			changed.map(async (k) => {
				const entry = cache.get(k)
				return entry ? store.put(k, entry) : store.delete(k)
			}),
		)
	}
}

/**
 * @description `deleteExpired: false` treats expired entries as missing without deleting them, for
 * stores that expire keys themselves and may serve a stale read (Cloudflare's edge cache): deleting
 * then could remove a newer write from another instance.
 */
export const createEngine = (
	store: ValueStore,
	now: () => number,
	{ deleteExpired = true }: { deleteExpired?: boolean } = {},
) => {
	/**
	 * @description The store commands operate on: the backing store, or a batch's working set during
	 * exec.
	 */
	let current: ValueStore = store
	const ctx = createContext(() => current, now, runCommand, deleteExpired)

	return {
		/**
		 * @description Runs a batch against a working set: every key the batch touches is read once (in parallel)
		 * up front, commands run in memory, and only changed keys are written back at the end. For
		 * Cloudflare KV that turns N sequential operations into one parallel read + one parallel write
		 * wave, and billed operations drop to one read / one write per distinct key.
		 *
		 * Like a Redis pipeline or MULTI, a failing command does not stop the others; the first error
		 * is thrown once the whole batch ran (as the Upstash driver does).
		 */
		async exec(commands: KVCommand[]): Promise<unknown[]> {
			const keys = [...new Set(commands.flatMap((cmd) => keysOf(cmd)))]
			const working = await loadWorkingSet(store, keys)
			current = workingStore(store, working)
			const out: unknown[] = []
			const errors: unknown[] = []
			try {
				for (const cmd of commands) {
					out.push(
						await ctx.run(cmd).catch((error: unknown) => {
							errors.push(error)
							return null
						}),
					)
				}
			} finally {
				current = store
				await writeBack(store, working)
			}
			if (errors.length > 0) {
				throw errors[0]
			}
			return out
		},
		async keys(prefix: string): Promise<string[]> {
			const keys = await store.list(prefix)
			if (!store.getMany) {
				const live: string[] = []
				for (const key of keys) {
					if (await ctx.read(key)) {
						live.push(key)
					}
				}
				return live
			}
			// Listed keys can be expired (or already gone): read them in bulk and drop the dead ones
			const entries = keys.length > 0 ? await store.getMany(keys) : []
			const t = now()
			const expired = keys.filter((_, i) => isExpired(entries[i], t))
			if (deleteExpired && expired.length > 0) {
				await (store.writeMany
					? store.writeMany([], expired)
					: Promise.all(expired.map(async (k) => store.delete(k))))
			}
			return keys.filter((_, i) => Boolean(entries[i]) && !isExpired(entries[i], t))
		},
	}
}
