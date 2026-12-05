import type { Collection, PayloadRequest, Where } from 'payload'

export type CollectionOperation = 'create' | 'delete' | 'read' | 'update'

/**
 * @description Raw result of a collection's access function: `true`, `false`, or a where constraint.
 * Without an access function, any logged-in user is allowed (Payload's default).
 */
export const resolveCollectionAccess = async ({
	id,
	collectionSlug,
	operation,
	req,
}: {
	collectionSlug: string
	id?: number | string
	operation: CollectionOperation
	req: PayloadRequest
}): Promise<boolean | Where> => {
	const collection = (req.payload.collections as Record<string, Collection | undefined>)[
		collectionSlug
	]
	if (!collection) {
		throw new Error(`[payload-kv] collection "${collectionSlug}" not found`)
	}
	const accessFn = collection.config.access[operation] as
		| ((args: Record<string, unknown>) => unknown)
		| undefined
	if (!accessFn) {
		return Boolean(req.user)
	}
	// A misbehaving access function can return anything; only booleans and objects count.
	const result: unknown = await accessFn(id === undefined ? { req } : { id, req })
	if (typeof result === 'boolean') {
		return result
	}
	return result !== null && typeof result === 'object' ? (result as Where) : false
}
