import type { KVCommand, KVGuard } from '../drivers/types.js'
import { decodeValue, encodeValue } from '../drivers/types.js'
import { groupCommands, WRITE_ATTEMPTS } from './commands.js'
import type { Doc, StoreContext } from './context.js'

/** @description Guard: the document is stored exactly as `doc` (or, for `null`, doesn't exist). */
export const unchangedGuard = (ctx: StoreContext, id: string, doc: Doc | null): KVGuard => ({
	key: ctx.keys.doc(ctx.slug, id),
	type: 'equals',
	value: doc ? encodeValue(doc) : null,
})

/**
 * @description Guard: the document's manifest is still `raw` as read (or, for `null`, doesn't
 * exist).
 */
export const manifestGuard = (ctx: StoreContext, id: string, raw: unknown): KVGuard => ({
	key: ctx.keys.manifest(ctx.slug, id),
	type: 'equals',
	value: raw === null || raw === undefined ? null : encodeValue(decodeValue(raw)),
})

/**
 * @description Runs `commands` only if every guard holds; returns the indexes of the guards that
 * failed.
 */
export const guarded = async (
	ctx: StoreContext,
	guards: KVGuard[],
	commands: KVCommand[],
): Promise<number[]> => {
	const [failed] = (await ctx.driver.exec([['guarded', guards, commands]])) as [
		number[] | undefined,
	]
	return failed ?? []
}

/**
 * @description Cleanup of many ids in one guarded write: each id has `perId` guards. Ids whose guards
 * fail (changed by another request since they were read) are skipped and the rest retried.
 */
export const guardedCleanup = async (
	ctx: StoreContext,
	ids: string[],
	perId: { commands: (id: string) => KVCommand[]; guards: (id: string) => KVGuard[] },
): Promise<void> => {
	let pending = ids
	for (let attempt = 0; attempt < WRITE_ATTEMPTS && pending.length > 0; attempt += 1) {
		const guards = pending.map((id) => perId.guards(id))
		const size = guards[0]?.length ?? 1
		const commands = groupCommands(pending.flatMap((id) => perId.commands(id)))
		const failed = await guarded(ctx, guards.flat(), commands)
		const skip = new Set(failed.map((i) => Math.floor(i / size)))
		pending = failed.length === 0 ? [] : pending.filter((_, i) => !skip.has(i))
	}
}
