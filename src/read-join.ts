import type { PayloadRequest, Where } from 'payload'

import type { KVCollectionStore } from './collections/store.js'
import { parseSort } from './collections/where.js'
import { decodeValue } from './drivers/types.js'
import type { KVService } from './service.js'
import type { KVFieldDef } from './types.js'
import { resolveCollectionAccess } from './utils/access.js'

type JoinDef = Extract<KVFieldDef, { kind: 'join' }>

/** @description Collection read access, resolved once per request and KV collection. */
const accessCache = new WeakMap<object, Map<string, Promise<boolean | Where>>>()
const readAccessFor = async (req: PayloadRequest, slug: string): Promise<boolean | Where> => {
	let byCollection = accessCache.get(req)
	if (!byCollection) {
		byCollection = new Map()
		accessCache.set(req, byCollection)
	}
	let result = byCollection.get(slug)
	if (!result) {
		result = resolveCollectionAccess({ collectionSlug: slug, operation: 'read', req })
		byCollection.set(slug, result)
	}
	return result
}

/**
 * @description Ids allowed by an index-answerable access Where (cached per request); undefined when
 * not exact or too many.
 */
const accessPlans = new WeakMap<object, Map<string, Promise<string[] | undefined>>>()
const MAX_ACCESS_IDS = 1000
const accessPlanFor = async (
	req: PayloadRequest,
	store: KVCollectionStore,
	access: Where,
): Promise<string[] | undefined> => {
	let byKey = accessPlans.get(req)
	if (!byKey) {
		byKey = new Map()
		accessPlans.set(req, byKey)
	}
	const cacheKey = `${store.slug}:${JSON.stringify(access)}`
	let result = byKey.get(cacheKey)
	if (!result) {
		result = store
			.plan(access)
			.then((plan) =>
				plan.exact && plan.ids && plan.ids.length <= MAX_ACCESS_IDS ? plan.ids : undefined,
			)
		byKey.set(cacheKey, result)
	}
	return result
}

/**
 * @description Drops ids whose documents expired but are still indexed (until prune runs).
 *
 * The probe goes out with the first batch: does the collection hold any expired document that is
 * still Indexed? Usually not (prune / lazy cleanup), and then the join needs no expiry check. The
 * bound is Rounded up to the second so every document of a page shares the same (merged) command.
 * (a failed probe counts as "maybe": the expiry check then runs, and reports the error)
 */
const unexpiredFilter = (
	service: KVService,
	store: KVCollectionStore,
	collection: string,
): ((ids: string[]) => Promise<string[]>) => {
	const expiredProbe = store.options.ttl
		? service.batcher
				.load([
					'zcount',
					service.keys.expiry(collection),
					'-inf',
					Math.ceil(Date.now() / 1000) * 1000,
				])
				.catch(() => 1)
		: undefined
	return async (ids) => {
		if (!expiredProbe || ids.length === 0 || !Number(await expiredProbe)) {
			return ids
		}
		const expiries = (await service.batcher.load([
			'zmscore',
			service.keys.expiry(collection),
			...ids,
		])) as unknown[]
		const now = Date.now()
		return ids.filter(
			(_, i) => expiries[i] === null || expiries[i] === undefined || Number(expiries[i]) > now,
		)
	}
}

/** @description Ids in ZRANGE's tie order (by code unit, close to Redis's byte order). */
const compareIDs = (a: string, b: string): number => {
	if (a === b) {
		return 0
	}
	return a < b ? -1 : 1
}

/**
 * @description Orders by score, then id, both descending when `desc`: as ZRANGE orders the join
 * index, so every reader sees the same order whichever path answers.
 */
const compareRanked =
	(desc: boolean) =>
	(a: { rid: string; score: number }, b: { rid: string; score: number }): number => {
		const order = a.score === b.score ? compareIDs(a.rid, b.rid) : a.score - b.score
		return desc ? -order : order
	}

/**
 * @description Access answered by indexes (e.g. `{ user: { equals: me } }`): intersect with the join index via
 * One ZMSCORE — no document loads, no scanning past documents the user can't see.
 */
const rankAllowed = async (
	service: KVService,
	key: string,
	allowed: string[],
	desc: boolean,
): Promise<string[]> => {
	if (allowed.length === 0) {
		return []
	}
	const scores = (await service.batcher.load(['zmscore', key, ...allowed])) as unknown[]
	return allowed
		.map((rid, i) => ({
			rid,
			score: scores[i] === null || scores[i] === undefined ? null : Number(scores[i]),
		}))
		.filter((x): x is { rid: string; score: number } => x.score !== null)
		.toSorted(compareRanked(desc))
		.map((x) => x.rid)
}

/** @description The ids among `ids` whose documents match the access Where. */
const matchingIds = async (
	service: KVService,
	store: KVCollectionStore,
	collection: string,
	ids: string[],
	access: Where,
): Promise<string[]> => {
	const raws = await Promise.all(
		ids.map(async (rid) => service.batcher.load(['get', service.keys.doc(collection, rid)])),
	)
	const out: string[] = []
	for (const [i, rid] of ids.entries()) {
		const raw = raws[i]
		const docValue =
			raw === null || raw === undefined ? null : (decodeValue(raw) as Record<string, unknown>)
		if (docValue && store.matches(docValue, access)) {
			out.push(rid)
		}
	}
	return out
}

/**
 * @description Windows a join scans under unindexed access, doubling from `limit`: at most 63 ×
 * `limit` candidates, so a user who can see few of many documents may get fewer than `limit`.
 */
const SCAN_ROUNDS = 6

/**
 * @description KvJoin: one ZRANGE on the join index (already sorted and limited in Redis), plus — only when the
 * KV collection's read access returns a Where — one batched MGET to filter the candidates. Both are
 * coalesced across every parent document of the page.
 */
export const readJoin = async (
	service: KVService,
	def: JoinDef,
	id: number | string,
	req: PayloadRequest | undefined,
): Promise<(number | string)[]> => {
	const store = (service as unknown as { stores?: Map<string, KVCollectionStore> }).stores?.get(
		def.collection,
	)
	if (!store) {
		return []
	}
	let access: boolean | Where = true
	if (req) {
		access = await readAccessFor(req, def.collection)
		if (access === false) {
			return []
		}
	}
	const { desc, path } = parseSort(def.sort ?? '-createdAt')[0] ?? { desc: true, path: 'createdAt' }
	const key = store.joinKey(def.on, path, desc, id)
	const limit = def.limit ?? 10
	const unexpired = unexpiredFilter(service, store, def.collection)

	if (access !== true && req) {
		const allowed = await accessPlanFor(req, store, access)
		if (allowed) {
			const ranked = await unexpired(await rankAllowed(service, key, allowed, desc))
			return ranked.slice(0, limit).map((rid) => store.outputID(rid))
		}
	}

	const out: string[] = []
	let offset = 0
	let window = limit
	for (let round = 0; round < SCAN_ROUNDS && out.length < limit; round += 1) {
		const ids = (await service.batcher.load([
			'zrange',
			key,
			offset,
			offset + window - 1,
			{ rev: desc },
		])) as string[] | null | undefined
		if (!ids?.length) {
			break
		}
		if (access === true) {
			out.push(...(await unexpired(ids)))
		} else {
			out.push(...(await matchingIds(service, store, def.collection, ids, access)))
		}
		if (ids.length < window) {
			break
		}
		offset += window
		window *= 2
	}
	return out.slice(0, limit).map((rid) => store.outputID(rid))
}
