import type { KVCommand } from './types.js'

/**
 * @description Shared shapes of the command engine (see `engine.ts`): the stored value envelope, the
 * value store it runs over, and the context every command handler receives.
 */

export type StoredEntry =
	| { e?: number | undefined; t: 'list'; v: string[] }
	| { e?: number | undefined; t: 'set'; v: string[] }
	| { e?: number | undefined; t: 'str'; v: string }
	| { e?: number | undefined; t: 'zset'; v: Record<string, number> }

export type ValueStore = {
	delete: (key: string) => Promise<void>
	get: (key: string) => Promise<StoredEntry | undefined>
	/**
	 * @description Optional bulk read (one entry per key, in order), used for a batch's up-front
	 * reads.
	 */
	getMany?: (keys: string[]) => Promise<(StoredEntry | undefined)[]>
	list: (prefix: string) => Promise<string[]>
	put: (key: string, entry: StoredEntry) => Promise<void>
	/**
	 * @description Optional bulk write-back of a batch's changed keys: values to store and keys to
	 * delete.
	 */
	writeMany?: (puts: [string, StoredEntry][], deletes: string[]) => Promise<void>
}

class WrongTypeError extends Error {
	public constructor(key: string) {
		super(`WRONGTYPE Operation against a key holding the wrong kind of value: ${key}`)
		this.name = 'WrongTypeError'
	}
}

/** @description What command handlers operate through. */
export type EngineContext = {
	now: () => number
	/** @description Reads a live entry (an expired one is deleted and reads as missing). */
	read: (key: string) => Promise<StoredEntry | undefined>
	/** @description Deletes a key outright. */
	remove: (key: string) => Promise<void>
	/** @description Runs a nested command (scripts and guarded batches are built from commands). */
	run: (cmd: KVCommand) => Promise<unknown>
	/** @description Reads a live entry of `type`; any other type is a WRONGTYPE error. */
	typed: <T extends StoredEntry['t']>(
		key: string,
		type: T,
	) => Promise<Extract<StoredEntry, { t: T }> | undefined>
	/** @description Writes an entry; an empty list, set or sorted set deletes the key instead. */
	write: (key: string, entry: StoredEntry) => Promise<void>
}

export type CommandName = KVCommand[0]

export type CommandOf<N extends CommandName> = Extract<KVCommand, [N, ...unknown[]]>

export type CommandTable = {
	[N in CommandName]: (ctx: EngineContext, cmd: CommandOf<N>) => Promise<unknown>
}

const isEmpty = (entry: StoredEntry): boolean => {
	if (entry.t === 'list' || entry.t === 'set') {
		return entry.v.length === 0
	}
	if (entry.t === 'zset') {
		return Object.keys(entry.v).length === 0
	}
	return false
}

/**
 * @description Builds the handler context over whichever store is current (the backing store, or a
 * batch's working set).
 */
export const createContext = (
	getStore: () => ValueStore,
	now: () => number,
	run: (ctx: EngineContext, cmd: KVCommand) => Promise<unknown>,
	deleteExpired = true,
): EngineContext => {
	const read = async (key: string): Promise<StoredEntry | undefined> => {
		const store = getStore()
		const entry = await store.get(key)
		if (!entry) {
			return undefined
		}
		if (entry.e !== undefined && entry.e <= now()) {
			if (deleteExpired) {
				await store.delete(key)
			}
			return undefined
		}
		return entry
	}

	const ctx: EngineContext = {
		now,
		read,
		remove: async (key) => getStore().delete(key),
		run: async (cmd) => run(ctx, cmd),
		typed: async <T extends StoredEntry['t']>(key: string, type: T) => {
			const entry = await read(key)
			if (entry && entry.t !== type) {
				throw new WrongTypeError(key)
			}
			return entry as Extract<StoredEntry, { t: T }> | undefined
		},
		write: async (key, entry) => {
			if (isEmpty(entry)) {
				await getStore().delete(key)
				return
			}
			await getStore().put(key, entry)
		},
	}
	return ctx
}
