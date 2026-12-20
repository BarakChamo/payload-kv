import type { PayloadRequest } from 'payload'
import { Forbidden, isolateObjectProperty } from 'payload'

import type { KVFieldDef } from '../types.js'
import { resolveCollectionAccess } from '../utils/access.js'
import { expectKind, memberOf } from './guards.js'
import type { ResolveContext } from './resolve.js'
import {
	fieldReadAllowed,
	fieldReadRule,
	kvFieldOf,
	overridesAccess,
	possibleNumericID,
	requestFor,
} from './resolve.js'
import type { KVManyArgs } from './types.js'

type Target = { given: number | string; id: number | string }

/**
 * @description The readable documents among `ids`, each as given and as cast. With access enforced,
 * one database query applies the collection's read access (loading documents only when the field
 * has its own read rule); ids it filters out are left out. With `overrideAccess`, nothing is
 * queried: ids are not checked to exist.
 */
const resolveTargets = async (
	ctx: ResolveContext,
	args: KVManyArgs,
	def: KVFieldDef,
): Promise<{ req: PayloadRequest; targets: Target[] }> => {
	const { payload, service } = ctx
	const slug = args.collection
	const req = await requestFor(payload, args)
	// Ids the database would reject (e.g. Postgres) cannot be documents
	const all = [...new Set(args.ids)]
		.map((given) => ({ given, id: service.castID(slug, String(given)) }))
		.filter(({ id }) => !service.numericIDs(slug) || possibleNumericID(payload, slug, id))
	if (all.length === 0 || overridesAccess(args)) {
		return { req, targets: all }
	}
	const read = await resolveCollectionAccess({ collectionSlug: slug, operation: 'read', req })
	if (read === false) {
		throw new Forbidden(req.t)
	}
	const rule = fieldReadRule(def)
	// Local API, as `get`'s count: same trash filter and query hook. Own context: no KV reads, caller's req untouched
	const own = isolateObjectProperty(req, 'context')
	own.context = { ...req.context, skipKV: true }
	const { docs } = (await payload.find({
		collection: slug as never,
		depth: 0,
		overrideAccess: true,
		pagination: false,
		req: own,
		showHiddenFields: true,
		...(rule ? {} : { select: { id: true } as never }),
		where: {
			and: [
				{ id: { in: [...new Set(all.map(({ id }) => id))] } },
				...(read === true ? [] : [read]),
			],
		},
	})) as unknown as { docs: (Record<string, unknown> & { id: number | string })[] }
	const readable = new Set<string>()
	await Promise.all(
		docs.map(async (doc) => {
			if (!rule || (await fieldReadAllowed(rule, doc.id, doc, req))) {
				readable.add(String(doc.id))
			}
		}),
	)
	return { req, targets: all.filter(({ id }) => readable.has(String(id))) }
}

/** @description `get` for several documents: every KV read goes through the batcher. */
export const getMany = async (
	ctx: ResolveContext,
	args: KVManyArgs,
): Promise<Map<number | string, unknown>> => {
	const def = kvFieldOf(ctx.service, args)
	if (args.ids.length === 0) {
		return new Map()
	}
	const { req, targets } = await resolveTargets(ctx, args, def)
	const values = await Promise.all(
		targets.map(async ({ id }) => ctx.service.readField(args.collection, id, def, req)),
	)
	return new Map(targets.map(({ given }, i) => [given, values[i]]))
}

/** @description `has` for several documents: the SISMEMBERs merge into one SMISMEMBER per key. */
export const hasMany = async (
	ctx: ResolveContext,
	args: KVManyArgs & { member?: number | string | undefined },
): Promise<Map<number | string, boolean>> => {
	const { service } = ctx
	const def = kvFieldOf(service, args)
	expectKind({ def }, 'set')
	if (args.ids.length === 0) {
		return new Map()
	}
	const { req, targets } = await resolveTargets(ctx, args, def)
	if (targets.length === 0) {
		return new Map()
	}
	const member = memberOf(args, req)
	const found = await Promise.all(
		targets.map(async ({ id }) =>
			service.batcher.load([
				'sismember',
				service.keys.field(args.collection, id, def.name),
				member,
			]),
		),
	)
	return new Map(targets.map(({ given }, i) => [given, Boolean(found[i])]))
}
