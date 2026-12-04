import type { PayloadRequest, Where } from 'payload'

export type CollectionOperation = 'create' | 'delete' | 'read' | 'update'

/**
 * Raw result of a collection's access function: `true`, `false`, or a where constraint.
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
  const collection = req.payload.collections[collectionSlug as keyof typeof req.payload.collections]
  if (!collection) {
    throw new Error(`[payload-kv] collection "${collectionSlug}" not found`)
  }
  const accessFn = collection.config.access?.[operation] as
    | ((args: Record<string, unknown>) => boolean | Promise<boolean | Where> | Where)
    | undefined
  if (!accessFn) {
    return Boolean(req.user)
  }
  const result = await accessFn(id === undefined ? { req } : { id, req })
  if (typeof result === 'boolean') {
    return result
  }
  return result && typeof result === 'object' ? result : false
}
