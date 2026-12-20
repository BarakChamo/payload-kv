import type { CollectionSlug, PayloadRequest } from 'payload'

import type { KVCommand } from '../drivers/types.js'
import type { KVFieldDef } from '../types.js'

export type KVOpArgs = {
	/** @description Collection slug (autocompleted from your generated Payload types). */
	collection: (string & Record<never, never>) | CollectionSlug
	field: string
	id: number | string
	/**
	 * @description Defaults to the installed Payload's Local API default (v3: `true`, v4: `false`).
	 * Endpoints pass `false`.
	 */
	overrideAccess?: boolean | undefined
	req?: Partial<PayloadRequest> | undefined
	/** @description Run as this user (Local API). */
	user?: PayloadRequest['user'] | undefined
}

/** @description One write of `kv.pipeline`: the method's name in `op`, plus its arguments. */
export type KVPipelineOp = Omit<KVOpArgs, 'overrideAccess' | 'req' | 'user'> &
	(
		| { by?: number | undefined; op: 'incr' }
		| { item: Record<string, unknown>; op: 'push' }
		| { member?: number | string | undefined; op: 'add' | 'remove' | 'toggle' }
		| { op: 'clear' }
		| { op: 'set'; value: unknown }
	)

/** @description Applies to every operation of a pipeline (operations can't set their own). */
export type KVPipelineOptions = Pick<KVOpArgs, 'overrideAccess' | 'req' | 'user'>

/** @description What one pipeline operation returns: the same as its method. */
export type KVPipelineResult<O> = O extends { op: 'incr' }
	? number
	: O extends { op: 'add' | 'remove' | 'toggle' }
		? boolean
		: O extends { op: 'clear' }
			? undefined
			: O extends { item: infer T; op: 'push' }
				? T & { createdAt: string; id: string }
				: unknown

/**
 * @description A validated write: its commands, how its result reads from their replies, and an
 * optional follow-up run once they are written.
 */
export type PreparedWrite<T> = {
	after?: ((replies: unknown[]) => Promise<void>) | undefined
	commands: KVCommand[]
	result: (replies: unknown[]) => T
}

/** @description Arguments of `getMany` / `hasMany`: one field on several documents. */
export type KVManyArgs = Omit<KVOpArgs, 'id'> & { ids: readonly (number | string)[] }

export type KVListResult<T = Record<string, unknown>> = {
	hasMore: boolean
	items: T[]
	offset: number
	total: number
}

/** @description An operation's target: the field, the document id, its key and the request. */
export type Resolved = {
	def: KVFieldDef
	id: number | string
	key: string
	/** @description Whether access checks were skipped (`overrideAccess`, after its default). */
	overrideAccess: boolean
	req: PayloadRequest
	slug: string
}
