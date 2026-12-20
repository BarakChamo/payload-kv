import { Forbidden } from 'payload'

import { isCountSnapshot, snapshotName } from '../fields.js'
import { countOf, setBaseCommand } from '../set-count.js'
import type { KVFieldDef } from '../types.js'
import { assertAtomic, baseKeyOf, dirtyKeyOf, expectKind, indexKeyOf, memberOf } from './guards.js'
import type { ResolveContext } from './resolve.js'
import { resolveTarget } from './resolve.js'
import type { KVOpArgs, PreparedWrite, Resolved } from './types.js'

/**
 * @description After the first write to a count-synced set since its base was lost (the script's
 * third reply element), initialises the base from the snapshot column (one database read; none or
 * a missing document counts as 0) and re-scores. The write already happened, so a failure is
 * logged, not thrown: the base stays uninitialised and the next read or write retries.
 */
const initBase = async (
	{ payload, service }: ResolveContext,
	r: Resolved & { def: Extract<KVFieldDef, { kind: 'set' }> },
	[reply]: unknown[],
): Promise<void> => {
	if (!(reply as number[] | undefined)?.[2]) {
		return
	}
	const column = snapshotName(r.def)
	try {
		const { docs } = await payload.db.find({
			collection: r.slug as never,
			limit: 1,
			pagination: false,
			req: r.req,
			select: { [column]: true },
			where: { id: { equals: service.castID(r.slug, String(r.id)) } },
		} as never)
		const snapshot = countOf((docs[0] as Record<string, unknown> | undefined)?.[column]) ?? 0
		const cmd = setBaseCommand(service.keys, r.slug, r.id, r.def, snapshot)
		try {
			await service.driver.exec([cmd])
		} finally {
			service.invalidateWritten([cmd])
		}
	} catch (error) {
		payload.logger.warn({
			err: error,
			msg: `[payload-kv] could not restore the count of ${r.slug}/${String(r.id)}.${r.def.name}; retried on its next read or write`,
		})
	}
}

/**
 * @description Set add / remove / toggle with the member count index and dirty mark, as one atomic
 * script.
 */
export const prepareMembership = async (
	ctx: ResolveContext,
	args: KVOpArgs & { member?: number | string | undefined },
	op: 'add' | 'remove' | 'toggle',
): Promise<PreparedWrite<{ changed: boolean; isMember: boolean }>> => {
	const { service } = ctx
	const r = await resolveTarget(ctx, args, op, args.member)
	expectKind(r, 'set')
	assertAtomic(service, r.def)
	if (
		!r.overrideAccess &&
		args.member !== undefined &&
		(!r.req.user || String(args.member) !== String(r.req.user.id))
	) {
		// With access enforced, users may only add/remove themselves (anonymous: nobody)
		throw new Forbidden(r.req.t)
	}
	return {
		commands: [
			[
				'script',
				'set_member',
				[
					r.key,
					r.def.index ? indexKeyOf(service, r) : '',
					dirtyKeyOf(service, r),
					baseKeyOf(service, r),
				],
				[String(r.id), memberOf(args, r.req), op],
			],
		],
		after: isCountSnapshot(r.def) ? async (replies) => initBase(ctx, r, replies) : undefined,
		result: ([result]) => {
			const [changed, isMember] = (result as [number, number] | undefined) ?? [0, 0]
			return { changed: Boolean(changed), isMember: Boolean(isMember) }
		},
	}
}
