import type { Payload } from 'payload'

import type { KVCommand } from './drivers/types.js'
import { isCountSnapshot, isSynced } from './fields.js'
import type { Keys } from './keys.js'
import type { KVFieldDef } from './types.js'

/** @description Commands that keep the index / dirty set in step with a write that sets `score`. */
export const sideEffectCommands = (
	keys: Keys,
	slug: string,
	id: number | string,
	def: KVFieldDef,
	score: null | number | undefined,
): KVCommand[] => {
	const cmds: KVCommand[] = []
	const member = String(id)
	if ('index' in def && def.index) {
		if (score === null || score === undefined) {
			cmds.push(['zrem', keys.fieldIndex(slug, def.name), member])
		} else {
			cmds.push(['zadd', keys.fieldIndex(slug, def.name), score, member])
		}
	}
	if (isSynced(def)) {
		cmds.push(['sadd', keys.dirty(slug, def.name), member])
	}
	return cmds
}

/**
 * @description The keys a batch of commands may write (script keys, and every string argument of a
 * plain command: a superset, which is fine for dropping cached or remembered values).
 */
export const writtenKeys = (commands: KVCommand[]): string[] =>
	commands.flatMap((cmd) => {
		if (cmd[0] === 'script') {
			return cmd[2]
		}
		return cmd.slice(1).filter((k): k is string => typeof k === 'string')
	})

/** @description Commands removing every KV key that belongs to a document. */
export const cleanupCommandsFor = (
	keys: Keys,
	defs: Map<string, KVFieldDef> | undefined,
	slug: string,
	id: number | string,
): KVCommand[] => {
	if (!defs) {
		return []
	}
	const cmds: KVCommand[] = []
	for (const def of defs.values()) {
		if (['counter', 'list', 'set', 'value'].includes(def.kind)) {
			cmds.push(['del', keys.field(slug, id, def.name)])
			if (isCountSnapshot(def)) {
				cmds.push(['del', keys.setBase(slug, id, def.name)])
			}
			if ('index' in def && def.index) {
				cmds.push(['zrem', keys.fieldIndex(slug, def.name), String(id)])
			}
			if (isSynced(def)) {
				cmds.push(['srem', keys.dirty(slug, def.name), String(id)])
			}
		}
	}
	return cmds
}

/** @description Whether the collection uses numeric ids in the database. */
export const usesNumericIDs = (payload: Payload | undefined, slug: string): boolean => {
	const collection = payload?.collections[slug as never] as { customIDType?: string } | undefined
	if (collection?.customIDType) {
		return collection.customIDType === 'number'
	}
	return payload?.db.defaultIDType === 'number'
}
