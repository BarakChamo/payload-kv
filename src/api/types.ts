import type { CollectionSlug, PayloadRequest } from 'payload'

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
