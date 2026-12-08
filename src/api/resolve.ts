import type { CollectionSlug, Payload, PayloadRequest, Where } from 'payload'
import { Forbidden, isolateObjectProperty, NotFound } from 'payload'

import type { KVService } from '../service.js'
import type { KVFieldDef, KVWriteOp } from '../types.js'
import { resolveCollectionAccess } from '../utils/access.js'
import { toSeconds } from '../utils/duration.js'
import { createLocalRequest } from '../utils/local-req.js'
import { payloadMajorVersion } from '../utils/version.js'
import { KVError } from './errors.js'
import type { KVOpArgs, Resolved } from './types.js'

/** @description What resolving an operation needs: the Payload instance and its KV service. */
export type ResolveContext = {
	payload: Payload
	service: KVService
}

/**
 * @description The request an operation runs with. A full `req` is reused (same transaction and context); a
 * `user` given alongside applies to this operation only, never to the caller's request. A
 * partial `req` (e.g. `{ transactionID }`) is completed into a local request that keeps it.
 */
const requestFor = async (payload: Payload, args: KVOpArgs): Promise<PayloadRequest> => {
	if (args.req?.payload) {
		const req = args.req as PayloadRequest
		if (args.user === undefined) {
			return req
		}
		const own = isolateObjectProperty(req, 'user')
		own.user = args.user
		return own
	}
	return createLocalRequest(payload, {
		context: {},
		...(args.req ? { req: args.req } : {}),
		user: args.user ?? args.req?.user ?? null,
	})
}

/**
 * @description One count of the document under the collection's read access (and update access
 * for writes), remembered for the request so several operations on one document (e.g. GraphQL
 * aliases) share it. No read access → 403, missing or filtered out by a read Where → 404,
 * readable but not updatable → 403.
 */
const checkDocumentAccess = async (
	{ payload, service }: ResolveContext,
	slug: string,
	id: number | string,
	need: 'read' | 'update',
	req: PayloadRequest,
): Promise<void> => {
	const checks = service.accessChecksFor(req)
	const key = `${String(req.user?.collection)}:${String(req.user?.id)}:${slug}:${String(id)}:${need}`
	let check = checks.get(key)
	if (!check) {
		check = (async () => {
			const read = await resolveCollectionAccess({
				id,
				collectionSlug: slug,
				operation: 'read',
				req,
			})
			if (read === false) {
				throw new Forbidden(req.t)
			}
			const update =
				need === 'update'
					? await resolveCollectionAccess({ id, collectionSlug: slug, operation: 'update', req })
					: true
			if (update === false) {
				throw new Forbidden(req.t)
			}
			const count = async (constraints: (boolean | Where)[]) => {
				const counted = await payload.count({
					collection: slug as never,
					overrideAccess: true,
					req,
					where: {
						and: [
							{ id: { equals: id } },
							...constraints.filter((c): c is Where => typeof c === 'object'),
						],
					},
				})
				return counted.totalDocs
			}
			if (await count([read, update])) {
				return
			}
			throw typeof update === 'object' && (await count([read]))
				? new Forbidden(req.t)
				: new NotFound(req.t)
		})()
		checks.set(key, check)
		check.catch(() => checks.delete(key))
	}
	return check
}

/**
 * @description Existence check for `overrideAccess` calls: a cheap id-only count, remembered for
 * `verifyDocuments.cacheTTL` seconds (default 30) so high-volume writes skip the database.
 */
const assertExists = async (
	{ payload, service }: ResolveContext,
	slug: string,
	id: number | string,
	req: PayloadRequest,
) => {
	const verify = service.options.verifyDocuments
	const ttl =
		typeof verify === 'object' ? (toSeconds(verify.cacheTTL, 'verifyDocuments.cacheTTL') ?? 30) : 30
	const key = `${slug}:${String(id)}`
	const now = Date.now()
	if (ttl > 0 && (service.existing.get(key) ?? 0) > now) {
		return
	}
	const { totalDocs } = await payload.db.count({
		collection: slug as never,
		req,
		where: { id: { equals: id } },
	})
	if (!totalDocs) {
		service.existing.delete(key)
		throw new NotFound(req.t)
	}
	if (ttl > 0) {
		service.existing.set(key, now + ttl * 1000)
		if (service.existing.size > 50_000) {
			for (const k of [...service.existing.keys()].slice(0, 5000)) {
				service.existing.delete(k)
			}
		}
	}
}

/** @description The field's own read access, given the document as in Payload. */
const checkFieldReadAccess = async (
	{ payload }: ResolveContext,
	def: KVFieldDef,
	args: KVOpArgs,
	id: number | string,
	req: PayloadRequest,
) => {
	const readAccess = (def as { access?: { read?: (a: unknown) => unknown } }).access?.read
	if (!readAccess) {
		return
	}
	// Field access gets the document, as it does in Payload (only loaded when there is a rule)
	const doc = await payload.db.findOne({
		collection: args.collection as CollectionSlug,
		req,
		where: { id: { equals: id } },
	})
	if (
		!(await readAccess({
			id,
			data: doc ?? undefined,
			doc: doc ?? undefined,
			req,
			siblingData: doc ?? undefined,
		}))
	) {
		throw new Forbidden(req.t)
	}
}

/** @description Access checks for an operation that does not override access. */
const checkAccess = async (
	ctx: ResolveContext,
	{
		args,
		def,
		id,
		mode,
		req,
		value,
	}: {
		args: KVOpArgs
		def: KVFieldDef
		id: number | string
		mode: 'read' | KVWriteOp
		req: PayloadRequest
		value: unknown
	},
) => {
	const custom =
		mode !== 'read' && def.kind !== 'join' && def.kind !== 'ref' && def.kind !== 'setHas'
			? def.writeAccess
			: undefined
	// The document must exist and be readable (and, for writes without `writeAccess`, updatable)
	await checkDocumentAccess(
		ctx,
		args.collection,
		id,
		mode === 'read' || custom ? 'read' : 'update',
		req,
	)
	if (
		custom &&
		!(await custom({
			id,
			collection: args.collection,
			field: args.field,
			op: mode as KVWriteOp,
			req,
			value,
		}))
	) {
		throw new Forbidden(req.t)
	}
	if (mode === 'read') {
		await checkFieldReadAccess(ctx, def, args, id, req)
	}
}

/** @description A finite number, and an integer unless the collection has a custom number id. */
const possibleNumericID = (payload: Payload, slug: string, id: number | string): boolean => {
	const { customIDType } = payload.collections[slug as CollectionSlug] as { customIDType?: string }
	return customIDType === 'number' ? Number.isFinite(id) : Number.isSafeInteger(id)
}

/**
 * @description Resolves an operation's field, request and document id, running the access checks
 * (or, with `overrideAccess`, the existence check).
 */
export const resolveTarget = async (
	ctx: ResolveContext,
	args: KVOpArgs,
	mode: 'read' | KVWriteOp,
	value?: unknown,
): Promise<Resolved> => {
	const { service } = ctx
	const def = service.fieldDef(args.collection, args.field)
	if (!def || !['counter', 'list', 'set', 'value'].includes(def.kind)) {
		throw new KVError(`"${args.field}" is not a KV field of "${args.collection}"`, 404)
	}
	const req = await requestFor(ctx.payload, args)
	// Same default as the installed Payload's Local API (v3: true, v4: false)
	const overrideAccess = args.overrideAccess ?? payloadMajorVersion() === 3
	const id = service.castID(args.collection, String(args.id))
	if (service.numericIDs(args.collection) && !possibleNumericID(ctx.payload, args.collection, id)) {
		// The database would reject it (e.g. Postgres): no such document
		throw new NotFound(req.t)
	}

	if (!overrideAccess) {
		await checkAccess(ctx, { args, def, id, mode, req, value })
	} else if (service.options.verifyDocuments !== false) {
		await assertExists(ctx, args.collection, id, req)
	}
	return {
		id,
		def,
		key: service.keys.field(args.collection, id, def.name),
		overrideAccess,
		req,
		slug: args.collection,
	}
}
