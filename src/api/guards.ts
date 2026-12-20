import type { PayloadRequest } from 'payload'

import { isCountSnapshot, isSynced } from '../fields.js'
import type { KVService } from '../service.js'
import type { KVFieldDef } from '../types.js'
import { KVError } from './errors.js'
import type { Resolved } from './types.js'

/** @description Throws unless the resolved field is one of `kinds`. */
export function expectKind<R extends { def: KVFieldDef }, K extends KVFieldDef['kind']>(
	r: R,
	...kinds: K[]
): asserts r is R & { def: Extract<KVFieldDef, { kind: K }> } {
	if (!kinds.includes(r.def.kind as K)) {
		throw new KVError(`operation not supported on ${r.def.kind} field "${r.def.name}"`)
	}
}

/** @description The set member an operation targets: `args.member`, or the current user's id. */
export const memberOf = (
	args: { member?: null | number | string | undefined },
	req: PayloadRequest,
): string => {
	if (args.member !== undefined && args.member !== null && args.member !== '') {
		return String(args.member)
	}
	if (!req.user) {
		throw new KVError('a member is required (no user on the request)', 401)
	}
	return String(req.user.id)
}

/** @description Throws when the driver has no atomic operations and they were not opted out of. */
export const assertAtomic = (
	service: KVService,
	def: KVFieldDef,
	what = `${def.kind} fields`,
): void => {
	if (!service.driver.capabilities.atomic && !service.options.allowNonAtomic) {
		throw new KVError(
			`the ${service.driver.name} driver has no atomic operations; set allowNonAtomic: true to use ${what}`,
		)
	}
}

export const indexKeyOf = (service: KVService, r: Resolved): string =>
	service.keys.fieldIndex(r.slug, r.def.name)

export const dirtyKeyOf = (service: KVService, r: Resolved): string =>
	isSynced(r.def) ? service.keys.dirty(r.slug, r.def.name) : ''

export const baseKeyOf = (service: KVService, r: Resolved): string =>
	isCountSnapshot(r.def) ? service.keys.setBase(r.slug, r.id, r.def.name) : ''
