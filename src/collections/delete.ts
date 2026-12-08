import type { Where } from 'payload'

import { chunk, DELETE_CHUNK, groupCommands, WRITE_ATTEMPTS } from './commands.js'
import type { Doc, Req, StoreContext } from './context.js'
import { forget } from './context.js'
import { guarded, unchangedGuard } from './guard.js'
import { deleteCommands } from './indexes.js'
import { load } from './load.js'
import { query } from './read.js'
import { current } from './write.js'

/**
 * @description Deletes documents and their index entries. Each delete only lands if the document is still
 * stored as read (so the right index entries are removed); documents changed in between are
 * re-read and deleted again. Returns the documents as they were deleted.
 */
const deleteDocs = async (ctx: StoreContext, docs: Doc[], req: Req): Promise<Doc[]> => {
	const deleted: Doc[] = []
	for (const part of chunk(docs, DELETE_CHUNK)) {
		let pending = part
		for (let attempt = 0; attempt < WRITE_ATTEMPTS && pending.length > 0; attempt += 1) {
			const guards = pending.map((doc) => unchangedGuard(ctx, doc.id, doc))
			const commands = groupCommands(pending.flatMap((doc) => deleteCommands(ctx, doc)))
			const failed = await guarded(ctx, guards, commands)
			if (failed.length === 0) {
				deleted.push(...pending)
				break
			}
			// Nothing was deleted: drop documents that are gone, re-read the changed ones, retry
			pending = await load(
				ctx,
				pending.map((doc) => doc.id),
			)
			if (attempt === WRITE_ATTEMPTS - 1 && pending.length > 0) {
				throw new Error(
					`[payload-kv] "${ctx.slug}" documents kept changing during the delete; try again`,
				)
			}
		}
	}
	for (const doc of docs) {
		forget(ctx.slug, req, doc.id)
	}
	return deleted
}

export const deleteOne = async (
	ctx: StoreContext,
	args: { id?: number | string; req?: Req; where: Where },
): Promise<Doc | null> => {
	const doc = await current(ctx, args)
	if (!doc) {
		return null
	}
	const [deleted] = await deleteDocs(ctx, [doc], args.req)
	return deleted ?? null
}

export const deleteMany = async (
	ctx: StoreContext,
	args: { req?: Req; where: Where },
): Promise<void> => {
	const docs = await query(ctx, args.where, args.req)
	if (docs.length > 0) {
		await deleteDocs(ctx, docs, args.req)
	}
}
