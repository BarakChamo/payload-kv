import type { KVCommand } from '../drivers/types.js'
import { decodeValue } from '../drivers/types.js'

/** @description Keys per MGET when loading documents (all chunks still go out in one pipeline). */
export const MGET_CHUNK = 500
/** @description Expired documents cleaned up per prune round. */
export const PRUNE_CHUNK = 500
/** @description Documents per guarded delete (each guard carries the document's stored JSON). */
export const DELETE_CHUNK = 100
/**
 * @description Attempts at a guarded write before giving up when other writers keep changing the
 * document.
 */
export const WRITE_ATTEMPTS = 5

/**
 * @description Merges removals of many members from the same key into one variadic command
 * (`SREM key a b c` instead of three), and the `DEL`s into one.
 */
export const groupCommands = (cmds: KVCommand[]): KVCommand[] => {
	const removals = new Map<string, Set<string>>()
	const dels = new Set<string>()
	const rest: KVCommand[] = []
	for (const cmd of cmds) {
		if (cmd[0] === 'srem' || cmd[0] === 'zrem') {
			const id = `${cmd[0]} ${cmd[1]}`
			const members = removals.get(id) ?? new Set<string>()
			for (const m of cmd.slice(2)) {
				members.add(m)
			}
			removals.set(id, members)
		} else if (cmd[0] === 'del') {
			for (const k of cmd.slice(1)) {
				dels.add(k)
			}
		} else {
			rest.push(cmd)
		}
	}
	const out: KVCommand[] = [...rest]
	for (const [id, members] of removals) {
		const space = id.indexOf(' ')
		out.push([id.slice(0, space) as 'srem', id.slice(space + 1), ...members])
	}
	if (dels.size > 0) {
		out.push(['del', ...dels])
	}
	return out
}

export const chunk = <T>(items: T[], size: number): T[][] => {
	const out: T[][] = []
	for (let i = 0; i < items.length; i += size) {
		out.push(items.slice(i, i + size))
	}
	return out
}

export const mgetCommand = (keys: string[]): KVCommand => ['mget', ...keys]

/**
 * @description Manifest of index keys a document belongs to: `s` = sets (SREM), `z` = sorted sets
 * (ZREM).
 */
export type Manifest = {
	s: string[]
	z: string[]
}

export const parseManifest = (raw: unknown): Manifest => {
	const value = decodeValue(raw)
	if (Array.isArray(value)) {
		return { s: value as string[], z: [] }
	}
	const m = value as Partial<Manifest> | null
	return { s: m?.s ?? [], z: m?.z ?? [] }
}
