import { Forbidden } from 'payload'

import { assertAtomic, baseKeyOf, dirtyKeyOf, expectKind, indexKeyOf, memberOf } from './guards.js'
import type { ResolveContext } from './resolve.js'
import { resolveTarget } from './resolve.js'
import type { KVOpArgs, PreparedWrite } from './types.js'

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
		result: ([result]) => {
			const [changed, isMember] = (result as [number, number] | undefined) ?? [0, 0]
			return { changed: Boolean(changed), isMember: Boolean(isMember) }
		},
	}
}
