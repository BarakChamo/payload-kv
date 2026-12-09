import type { Endpoint, PayloadHandler, PayloadRequest } from 'payload'

import { defined } from '../utils/invariant.js'
import {
	errorResponse,
	jsonResponse,
	readJsonBody,
	routeParam,
	searchParam,
} from '../utils/request.js'
import { KVError } from './errors.js'
import { getKV } from './ops.js'

const handle =
	(fn: (req: PayloadRequest) => Promise<Response>): PayloadHandler =>
	async (req) => {
		try {
			return await fn(req)
		} catch (error) {
			if (error instanceof SyntaxError) {
				return errorResponse(400, 'Invalid JSON body')
			}
			const status = (error as { status?: number }).status
			if (typeof status === 'number' && status >= 400 && status < 600) {
				return errorResponse(status, (error as Error).message)
			}
			req.payload.logger.error({ error, msg: '[payload-kv] endpoint error' })
			return errorResponse(500, 'Something went wrong')
		}
	}

/** @description An integer query parameter, undefined when absent; anything else is a 400. */
const intParam = (req: PayloadRequest, name: string): number | undefined => {
	const raw = searchParam(req, name)
	if (raw === undefined) {
		return undefined
	}
	const n = Number(raw)
	if (!Number.isInteger(n)) {
		throw new KVError(`"${name}" must be an integer`)
	}
	return n
}

const params = (req: PayloadRequest, slug: string) => ({
	collection: slug,
	field: defined(routeParam(req, 'field'), 'the :field route parameter'),
	id: defined(routeParam(req, 'id'), 'the :id route parameter'),
	overrideAccess: false,
	req,
})

/**
 * @description REST endpoints for the atomic API, mounted on each collection with KV fields: GET
 * /api/{slug}/:id/kv/:field value (lists: ?offset=&limit=, sets: ?member= to test membership) POST
 * /api/{slug}/:id/kv/:field/incr { by } POST /api/{slug}/:id/kv/:field/set { value } POST
 * /api/{slug}/:id/kv/:field/clear POST /api/{slug}/:id/kv/:field/push { item } POST
 * /api/{slug}/:id/kv/:field/remove { member } (list item id or set member) POST
 * /api/{slug}/:id/kv/:field/add { member? } (defaults to the current user) POST
 * /api/{slug}/:id/kv/:field/toggle { member? } POST /api/{slug}/:id/kv/:field/setIf { expected,
 * value } POST /api/{slug}/:id/kv/:field/clearIf { expected } POST /api/{slug}/:id/kv/:field/touch
 * { ttl? }
 */
export const collectionEndpoints = (slug: string): Endpoint[] => [
	{
		handler: handle(async (req) => {
			const kv = getKV(req.payload)
			const p = params(req, slug)
			const offset = intParam(req, 'offset')
			const limit = intParam(req, 'limit')
			const member = searchParam(req, 'member')
			const kind = kv.kind(slug, p.field)
			if (kind === 'list' && (offset !== undefined || limit !== undefined)) {
				return jsonResponse(await kv.list({ ...p, limit, offset }))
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
			switch (op ?? '') {
				case 'incr': {
					return jsonResponse({
						value: await kv.incr({ ...p, by: body.by === undefined ? 1 : Number(body.by) }),
					})
				}
				case 'set': {
					return jsonResponse({ value: await kv.set({ ...p, value: body.value }) })
				}
				case 'clear': {
					await kv.clear(p)
					return jsonResponse({ ok: true })
				}
				case 'setIf': {
					return jsonResponse(await kv.setIf({ ...p, expected: body.expected, value: body.value }))
				}
				case 'clearIf': {
					return jsonResponse(await kv.clearIf({ ...p, expected: body.expected }))
				}
				case 'touch': {
					return jsonResponse({ touched: await kv.touch({ ...p, ttl: body.ttl as never }) })
				}
				case 'push': {
					return jsonResponse(
						{ item: await kv.push({ ...p, item: body.item as Record<string, unknown> }) },
						{ status: 201 },
					)
				}
				case 'remove': {
					return jsonResponse({ removed: await kv.remove({ ...p, member }) })
				}
				case 'add': {
					return jsonResponse({ added: await kv.add({ ...p, member }) })
				}
				case 'toggle': {
					return jsonResponse({ value: await kv.toggle({ ...p, member }) })
				}
				default: {
					return errorResponse(404, `Unknown KV operation "${op}"`)
				}
			}
		}),
		method: 'post',
		path: '/:id/kv/:field/:op',
	},
]

/**
 * @description Compares two strings in time that doesn't depend on where they differ (edge-safe, no
 * node:crypto).
 */
const safeEqual = (a: string, b: string): boolean => {
	let diff = Math.abs(a.length - b.length)
	for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
		diff += Math.abs((a.codePointAt(i) ?? 0) - (b.codePointAt(i) ?? 0))
	}
	return diff === 0
}

/**
 * @description Who may run sync/prune: a request with the cron secret, or (POST only, so a link or
 * redirect can't trigger it with someone's session cookie) a user allowed into the admin panel —
 * the admin user collection's `access.admin`, or any user of that collection when it has none, as
 * in Payload.
 */
const authorizedMaintenance = async (
	req: PayloadRequest,
	secret: string | undefined,
	method: 'get' | 'post',
): Promise<boolean> => {
	const header = req.headers.get('authorization') ?? ''
	if (secret && safeEqual(header, `Bearer ${secret}`)) {
		return true
	}
	if (method !== 'post' || !req.user) {
		return false
	}
	const adminSlug = req.payload.config.admin.user
	if (adminSlug && req.user.collection !== adminSlug) {
		return false
	}
	const adminAccess = adminSlug
		? (
				req.payload.collections[adminSlug as never] as
					| { config: { access?: { admin?: (a: { req: PayloadRequest }) => unknown } } }
					| undefined
			)?.config.access?.admin
		: undefined
	return adminAccess ? Boolean(await adminAccess({ req })) : true
}

/**
 * @description Maintenance endpoints for cron (e.g. Vercel Cron): `/api/_kv/sync` and
 * `/api/_kv/prune`.
 */
export const rootEndpoints = (secret: string | undefined): Endpoint[] =>
	(['sync', 'prune'] as const).flatMap((name) =>
		(['get', 'post'] as const).map((method) => ({
			handler: handle(async (req) => {
				if (!(await authorizedMaintenance(req, secret, method))) {
					return errorResponse(401, 'Unauthorized')
				}
				const kv = getKV(req.payload)
				return jsonResponse(name === 'sync' ? await kv.sync() : await kv.prune())
			}),
			method,
			path: `/_kv/${name}`,
		})),
	)
