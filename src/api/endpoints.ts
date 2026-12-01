import type { Endpoint, PayloadHandler, PayloadRequest } from 'payload'

import { getKV } from './ops.js'
import { errorResponse, jsonResponse, readJsonBody, routeParam, searchParam } from '../utils/request.js'

const handle =
  (fn: (req: PayloadRequest) => Promise<Response>): PayloadHandler =>
  async (req) => {
    try {
      return await fn(req)
    } catch (err) {
      if (err instanceof SyntaxError) {
        return errorResponse(400, 'Invalid JSON body')
      }
      const status = (err as { status?: number }).status
      if (typeof status === 'number' && status >= 400 && status < 600) {
        return errorResponse(status, (err as Error).message)
      }
      req.payload.logger.error({ err, msg: '[payload-kv] endpoint error' })
      return errorResponse(500, 'Something went wrong')
    }
  }

const params = (req: PayloadRequest, slug: string) => ({
  collection: slug,
  field: routeParam(req, 'field')!,
  id: routeParam(req, 'id')!,
  overrideAccess: false,
  req,
})

/**
 * REST endpoints for the atomic API, mounted on each collection with KV fields:
 *   GET  /api/{slug}/:id/kv/:field            value (lists: ?offset=&limit=, sets: ?member= to test membership)
 *   POST /api/{slug}/:id/kv/:field/incr       { by }
 *   POST /api/{slug}/:id/kv/:field/set        { value }
 *   POST /api/{slug}/:id/kv/:field/clear
 *   POST /api/{slug}/:id/kv/:field/push       { item }
 *   POST /api/{slug}/:id/kv/:field/remove     { member } (list item id or set member)
 *   POST /api/{slug}/:id/kv/:field/add        { member? }  (defaults to the current user)
 *   POST /api/{slug}/:id/kv/:field/toggle     { member? }
 */
export const collectionEndpoints = (slug: string): Endpoint[] => [
  {
    handler: handle(async (req) => {
      const kv = getKV(req.payload)
      const p = params(req, slug)
      const offset = searchParam(req, 'offset')
      const limit = searchParam(req, 'limit')
      const member = searchParam(req, 'member')
      const kind = kv.kind(slug, p.field)
      if (kind === 'list' && (offset !== undefined || limit !== undefined)) {
        return jsonResponse(await kv.list({ ...p, limit: limit ? Number(limit) : undefined, offset: offset ? Number(offset) : undefined }))
      }
      if (kind === 'set' && member !== undefined) {
        return jsonResponse({ member, value: await kv.has({ ...p, member }) })
      }
      return jsonResponse({ value: await kv.get(p) })
    }),
    method: 'get',
    path: '/:id/kv/:field',
  },
  {
    handler: handle(async (req) => {
      const kv = getKV(req.payload)
      const p = params(req, slug)
      const op = routeParam(req, 'op')
      const body = await readJsonBody<Record<string, unknown>>(req)
      const member = body.member as number | string | undefined
      switch (op) {
        case 'incr':
          return jsonResponse({ value: await kv.incr({ ...p, by: body.by === undefined ? 1 : Number(body.by) }) })
        case 'set':
          return jsonResponse({ value: await kv.set({ ...p, value: body.value }) })
        case 'clear':
          await kv.clear(p)
          return jsonResponse({ ok: true })
        case 'push':
          return jsonResponse({ item: await kv.push({ ...p, item: body.item as Record<string, unknown> }) }, { status: 201 })
        case 'remove':
          return jsonResponse({ removed: await kv.remove({ ...p, member }) })
        case 'add':
          return jsonResponse({ added: await kv.add({ ...p, member }) })
        case 'toggle':
          return jsonResponse({ value: await kv.toggle({ ...p, member }) })
        default:
          return errorResponse(404, `Unknown KV operation "${op}"`)
      }
    }),
    method: 'post',
    path: '/:id/kv/:field/:op',
  },
]

const authorizedMaintenance = (req: PayloadRequest, secret: string | undefined): boolean => {
  const header = req.headers.get('authorization')
  if (secret && header === `Bearer ${secret}`) {
    return true
  }
  // logged-in users of the admin collection
  const adminSlug = req.payload.config.admin?.user
  return Boolean(req.user && (!adminSlug || req.user.collection === adminSlug))
}

/** Maintenance endpoints for cron (e.g. Vercel Cron): `/api/_kv/sync` and `/api/_kv/prune`. */
export const rootEndpoints = (secret: string | undefined): Endpoint[] =>
  (['sync', 'prune'] as const).flatMap((name) =>
    (['get', 'post'] as const).map((method) => ({
      handler: handle(async (req) => {
        if (!authorizedMaintenance(req, secret)) {
          return errorResponse(401, 'Unauthorized')
        }
        const kv = getKV(req.payload)
        return jsonResponse(name === 'sync' ? await kv.sync() : await kv.prune())
      }),
      method,
      path: `/_kv/${name}`,
    })),
  )
