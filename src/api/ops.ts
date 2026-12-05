import type { CollectionSlug, Payload, PayloadRequest, Where } from 'payload'
import { APIError, Forbidden, isolateObjectProperty, NotFound } from 'payload'

import type { KVCollectionStore } from '../collections/store.js'
import type { KVCommand } from '../drivers/types.js'
import { decodeValue, encodeValue, toNumber } from '../drivers/types.js'
import { isSynced } from '../fields.js'
import type { KVService } from '../service.js'
import { getService } from '../service.js'
import type { KVFieldDef, KVWriteOp } from '../types.js'
import { resolveCollectionAccess } from '../utils/access.js'
import { toSeconds } from '../utils/duration.js'
import { createLocalRequest } from '../utils/localReq.js'
import { ulid } from '../utils/ulid.js'
import { payloadMajorVersion } from '../utils/version.js'

export type KVOpArgs = {
	/** @description Collection slug (autocompleted from your generated Payload types). */
	collection: (string & {}) | CollectionSlug
	field: string
	id: number | string
	/**
	 * @description Defaults to the installed Payload's Local API default (v3: `true`, v4: `false`).
	 * Endpoints pass `false`.
	 */
	overrideAccess?: boolean
	req?: Partial<PayloadRequest>
	/** @description Run as this user (Local API). */
	user?: PayloadRequest['user']
}

export type KVListResult<T = Record<string, unknown>> = {
	hasMore: boolean
	items: T[]
	offset: number
	total: number
}

class KVError extends APIError {
	public constructor(message: string, status = 400) {
		super(`[payload-kv] ${message}`, status, undefined, true)
	}
}

type Resolved = {
	def: KVFieldDef
	id: number | string
	key: string
	req: PayloadRequest
	slug: string
}

/** @description The Local API for KV fields. Get it with `getKV(payload)`. */
export class KVApi {
	public constructor(
		private readonly payload: Payload,
		private readonly service: KVService,
	) {}

	/**
	 * @description The request an operation runs with. A full `req` is reused (same transaction and context); a
	 * `user` given alongside applies to this operation only, never to the caller's request. A
	 * partial `req` (e.g. `{ transactionID }`) is completed into a local request that keeps it.
	 */
	private async request(args: KVOpArgs): Promise<PayloadRequest> {
		if (args.req && (args.req as PayloadRequest).payload) {
			const req = args.req as PayloadRequest
			if (args.user === undefined) {
				return req
			}
			const own = isolateObjectProperty(req, 'user')
			own.user = args.user
			return own
		}
		return createLocalRequest(this.payload, {
			context: {},
			...(args.req ? { req: args.req } : {}),
			user: args.user ?? args.req?.user ?? null,
		})
	}

	private async resolve(
		args: KVOpArgs,
		mode: 'read' | KVWriteOp,
		value?: unknown,
	): Promise<Resolved> {
		const def = this.service.fieldDef(args.collection, args.field)
		if (!def || !['counter', 'list', 'set', 'value'].includes(def.kind)) {
			throw new KVError(`"${args.field}" is not a KV field of "${args.collection}"`, 404)
		}
		const req = await this.request(args)
		// Same default as the installed Payload's Local API (v3: true, v4: false)
		const overrideAccess = args.overrideAccess ?? payloadMajorVersion() === 3
		const id = this.service.castID(args.collection, String(args.id))

		if (!overrideAccess) {
			const custom =
				mode !== 'read' && def.kind !== 'join' && def.kind !== 'ref' && def.kind !== 'setHas'
					? def.writeAccess
					: undefined
			// The document must exist and be readable (and, for writes without `writeAccess`, updatable)
			await this.checkDocumentAccess(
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
				const readAccess = (def as { access?: { read?: (a: unknown) => unknown } }).access?.read
				if (readAccess) {
					// Field access gets the document, as it does in Payload (only loaded when there is a rule)
					const doc = await this.payload.db.findOne({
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
			}
		} else if (this.service.options.verifyDocuments !== false) {
			await this.assertExists(args.collection, id, req)
		}
		return {
			id,
			def,
			key: this.service.keys.field(args.collection, id, def.name),
			req,
			slug: args.collection,
		}
	}

	/**
	 * @description One count of the document under the collection's read access (and update access
	 * for writes), remembered for the request so several operations on one document (e.g. GraphQL
	 * aliases) share it. No read access → 403, missing or filtered out by a read Where → 404,
	 * readable but not updatable → 403.
	 */
	private async checkDocumentAccess(
		slug: string,
		id: number | string,
		need: 'read' | 'update',
		req: PayloadRequest,
	): Promise<void> {
		const checks = this.service.accessChecksFor(req)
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
				const count = async (constraints: (boolean | Where)[]) =>
					(
						await this.payload.count({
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
					).totalDocs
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
	private async assertExists(slug: string, id: number | string, req: PayloadRequest) {
		const verify = this.service.options.verifyDocuments
		const ttl =
			typeof verify === 'object'
				? (toSeconds(verify.cacheTTL, 'verifyDocuments.cacheTTL') ?? 30)
				: 30
		const key = `${slug}:${String(id)}`
		const now = Date.now()
		if (ttl > 0 && (this.service.existing.get(key) ?? 0) > now) {
			return
		}
		const { totalDocs } = await this.payload.db.count({
			collection: slug as never,
			req,
			where: { id: { equals: id } },
		})
		if (!totalDocs) {
			this.service.existing.delete(key)
			throw new NotFound(req.t)
		}
		if (ttl > 0) {
			this.service.existing.set(key, now + ttl * 1000)
			if (this.service.existing.size > 50_000) {
				for (const k of [...this.service.existing.keys()].slice(0, 5000)) {
					this.service.existing.delete(k)
				}
			}
		}
	}

	/** @description Runs write commands atomically and drops cached reads of the written keys. */
	private async write(commands: KVCommand[]): Promise<unknown[]> {
		const results = await this.service.driver.exec(commands, { atomic: true })
		this.service.invalidateWritten(commands)
		return results
	}

	private expect<K extends KVFieldDef['kind']>(
		r: Resolved,
		...kinds: K[]
	): asserts r is Resolved & { def: Extract<KVFieldDef, { kind: K }> } {
		if (!kinds.includes(r.def.kind as K)) {
			throw new KVError(`operation not supported on ${r.def.kind} field "${r.def.name}"`)
		}
	}

	private nonAtomic(def: KVFieldDef) {
		if (!this.service.driver.capabilities.atomic && !this.service.options.allowNonAtomic) {
			throw new KVError(
				`the ${this.service.driver.name} driver has no atomic operations; set allowNonAtomic: true to use ${def.kind} fields`,
			)
		}
	}

	/** @description The kind of a KV field (`counter`, `list`, `set`, `value`, ...), or undefined. */
	public kind(collection: string, field: string): KVFieldDef['kind'] | undefined {
		return this.service.fieldDef(collection, field)?.kind
	}

	/** @description Reads the field value (same as it appears on the document). */
	public async get(args: KVOpArgs): Promise<unknown> {
		const r = await this.resolve(args, 'read')
		return this.service.readField(r.slug, r.id, r.def, r.req)
	}

	/** @description Atomically increments a counter. Returns the new value. */
	public async incr(args: KVOpArgs & { by?: number }): Promise<number> {
		const by = args.by ?? 1
		if (typeof by !== 'number' || !Number.isFinite(by)) {
			throw new KVError('"by" must be a finite number')
		}
		const r = await this.resolve(args, 'incr', by)
		this.expect(r, 'counter')
		this.nonAtomic(r.def)
		if (!r.def.float && !Number.isInteger(by)) {
			throw new KVError(`"${r.def.name}" only accepts integer increments (set float: true)`)
		}
		// One atomic script: increment, clamp, index (absolute score, so it can't drift), dirty mark
		const [result] = await this.write([
			[
				'script',
				'incr',
				[r.key, r.def.index ? this.indexKey(r) : '', this.dirtyKey(r)],
				[String(r.id), by, r.def.float ? 1 : 0, r.def.min ?? '', r.def.max ?? ''],
			],
		])
		return toNumber(result) ?? 0
	}

	private indexKey(r: Resolved): string {
		return this.service.keys.fieldIndex(r.slug, r.def.name)
	}

	private dirtyKey(r: Resolved): string {
		return isSynced(r.def) ? this.service.keys.dirty(r.slug, r.def.name) : ''
	}

	/** @description Sets a counter or value field. */
	public async set(args: KVOpArgs & { value: unknown }): Promise<unknown> {
		const r = await this.resolve(args, 'set', args.value)
		this.expect(r, 'counter', 'value')
		if (args.value === null || args.value === undefined) {
			await this.clear(args)
			return null
		}
		let stored: string
		let value = args.value
		if (r.def.kind === 'counter') {
			const n = toNumber(value)
			if (n === null) {
				throw new KVError(`"${r.def.name}" must be a number`)
			}
			if (!r.def.float && !Number.isInteger(n)) {
				// INCRBY fails on a key holding a non-integer, so one bad set would break every later incr
				throw new KVError(`"${r.def.name}" only accepts integers (set float: true)`)
			}
			value = n
			stored = String(n)
		} else {
			stored = encodeValue(value)
		}
		const ttl = r.def.kind === 'value' ? r.def.ttl : undefined
		await this.write([
			['set', r.key, stored, ttl ? { ex: ttl } : undefined],
			...this.service.sideEffects(r.slug, r.id, r.def, this.service.scoreOf(r.def, value)),
		])
		return value
	}

	/** @description Removes the stored value (the field reads as its default). */
	public async clear(args: KVOpArgs): Promise<void> {
		const r = await this.resolve(args, 'clear')
		await this.write([
			['del', r.key],
			...this.service.sideEffects(r.slug, r.id, r.def, r.def.kind === 'set' ? 0 : null),
		])
	}

	/**
	 * @description Prepends an item to a list (newest first), trimming it to `max`. Returns the
	 * stored item.
	 */
	public async push<T extends Record<string, unknown>>(
		args: KVOpArgs & { item: T },
	): Promise<T & { createdAt: string; id: string }> {
		if (!args.item || typeof args.item !== 'object' || Array.isArray(args.item)) {
			throw new KVError('"item" must be an object')
		}
		const r = await this.resolve(args, 'push', args.item)
		this.expect(r, 'list')
		this.nonAtomic(r.def)
		const item = { ...args.item, id: ulid(), createdAt: new Date().toISOString() }
		const max = r.def.max ?? 1000
		await this.write([
			['lpush', r.key, encodeValue(item)],
			['ltrim', r.key, 0, max - 1],
			...this.service.markDirty(r.slug, r.id, r.def),
		])
		return item
	}

	/** @description Pages through a list (newest first). */
	public async list<T = Record<string, unknown>>(
		args: KVOpArgs & { limit?: number; offset?: number },
	): Promise<KVListResult<T>> {
		const r = await this.resolve(args, 'read')
		this.expect(r, 'list')
		const offset = Math.max(0, args.offset ?? 0)
		const limit = Math.min(1000, Math.max(1, args.limit ?? 10))
		const [items, total] = (await this.service.driver.exec([
			['lrange', r.key, offset, offset + limit - 1],
			['llen', r.key],
		])) as [string[], number]
		return {
			hasMore: offset + items.length < total,
			items: items.map(decodeValue) as T[],
			offset,
			total,
		}
	}

	/**
	 * @description Adds a member to a set. Returns `true` if it was added. Defaults to the current
	 * user's id.
	 */
	public async add(args: KVOpArgs & { member?: number | string }): Promise<boolean> {
		return (await this.setMembership(args, 'add')).changed
	}

	/**
	 * @description Removes a member (list item id for lists). Returns `true` if something was
	 * removed.
	 */
	public async remove(args: KVOpArgs & { member?: number | string }): Promise<boolean> {
		const def = this.service.fieldDef(args.collection, args.field)
		if (def?.kind === 'list') {
			const r = await this.resolve(args, 'remove', args.member)
			this.nonAtomic(r.def)
			if (args.member === undefined) {
				throw new KVError('"member" (the item id) is required to remove a list item')
			}
			// Found and removed server-side: the list never travels to the application
			const [removed] = await this.write([
				['script', 'list_remove', [r.key, this.dirtyKey(r)], [String(r.id), String(args.member)]],
			])
			return Number(removed) > 0
		}
		return (await this.setMembership(args, 'remove')).changed
	}

	/**
	 * @description Adds the member if absent, removes it otherwise (one atomic call). Returns
	 * membership after the toggle.
	 */
	public async toggle(args: KVOpArgs & { member?: number | string }): Promise<boolean> {
		return (await this.setMembership(args, 'toggle')).isMember
	}

	/** @description Whether `member` (default: current user) is in the set. */
	public async has(args: KVOpArgs & { member?: number | string }): Promise<boolean> {
		const r = await this.resolve(args, 'read')
		this.expect(r, 'set')
		const [isMember] = (await this.service.driver.exec([
			['sismember', r.key, this.member(args, r.req)],
		])) as [number]
		return Boolean(isMember)
	}

	/** @description All members of a set. */
	public async members(args: KVOpArgs): Promise<string[]> {
		const r = await this.resolve(args, 'read')
		this.expect(r, 'set')
		const [members] = (await this.service.driver.exec([['smembers', r.key]])) as [string[]]
		return [...members].toSorted()
	}

	/** @description Remaining time to live of a value field in seconds (`null` = no expiry / missing). */
	public async ttl(args: KVOpArgs): Promise<null | number> {
		const r = await this.resolve(args, 'read')
		const [ms] = (await this.service.driver.exec([['pttl', r.key]])) as [number]
		return ms >= 0 ? Math.ceil(ms / 1000) : null
	}

	private member(args: { member?: number | string }, req: PayloadRequest): string {
		if (args.member !== undefined && args.member !== null && args.member !== '') {
			return String(args.member)
		}
		if (!req.user) {
			throw new KVError('a member is required (no user on the request)', 401)
		}
		return String(req.user.id)
	}

	/**
	 * @description Set add / remove / toggle with the member count index and dirty mark, as one
	 * atomic script.
	 */
	private async setMembership(
		args: KVOpArgs & { member?: number | string },
		op: 'add' | 'remove' | 'toggle',
	): Promise<{ changed: boolean; isMember: boolean }> {
		const r = await this.resolve(args, op, args.member)
		this.expect(r, 'set')
		this.nonAtomic(r.def)
		if (
			args.member !== undefined &&
			args.overrideAccess === false &&
			r.req.user &&
			String(args.member) !== String(r.req.user.id)
		) {
			// Users acting through the API may only add/remove themselves
			throw new Forbidden(r.req.t)
		}
		const member = this.member(args, r.req)
		const [result] = await this.write([
			[
				'script',
				'set_member',
				[r.key, r.def.index ? this.indexKey(r) : '', this.dirtyKey(r)],
				[String(r.id), member, op],
			],
		])
		const [changed, isMember] = (result as [number, number]) ?? [0, 0]
		return { changed: Boolean(Number(changed)), isMember: Boolean(Number(isMember)) }
	}

	// ---------------------------------------------------------------------------
	// Maintenance
	// ---------------------------------------------------------------------------

	/** @description Writes dirty KV values to their database snapshot columns. */
	public async sync(
		options: { batchSize?: number; req?: Partial<PayloadRequest> } = {},
	): Promise<{ fields: number; synced: number }> {
		const { syncAll } = await import('../sync.js')
		return syncAll(this.payload, this.service, options)
	}

	/** @description Removes index entries of expired KV-collection documents. */
	public async prune(): Promise<{ removed: number }> {
		let removed = 0
		const stores = (this.service as unknown as { stores?: Map<string, KVCollectionStore> }).stores
		for (const store of stores?.values() ?? []) {
			removed += await store.prune()
		}
		return { removed }
	}

	/**
	 * @description Rebuilds every index of a KV collection from its stored documents (after adding an index or a
	 * kvJoin to existing data).
	 */
	public async reindexCollection(collection: string): Promise<{ documents: number }> {
		const store = (
			this.service as unknown as { stores?: Map<string, KVCollectionStore> }
		).stores?.get(collection)
		if (!store) {
			throw new KVError(`"${collection}" is not a KV collection`, 404)
		}
		return store.reindex()
	}

	/** @description Rebuilds the sorted-set index of an indexed attached field from KV values. */
	public async reindex(args: { collection: string; field: string }): Promise<{ indexed: number }> {
		const def = this.service.fieldDef(args.collection, args.field)
		if (!def || !('index' in def) || !def.index) {
			throw new KVError(`"${args.field}" is not an indexed KV field of "${args.collection}"`)
		}
		const prefix = this.service.keys.field(args.collection, '', '').replace(/:$/, '')
		const keys = (await this.service.driver.keys(prefix)).filter((k) => k.endsWith(`:${def.name}`))
		const indexKey = this.service.keys.fieldIndex(args.collection, def.name)
		await this.service.driver.exec([['del', indexKey]])
		let indexed = 0
		for (const key of keys) {
			const id = key.slice(prefix.length).split(':').slice(0, -1).join(':')
			const r = { def, id, key, slug: args.collection }
			let score: null | number = null
			if (def.kind === 'set') {
				score = toNumber((await this.service.driver.exec([['scard', r.key]]))[0])
			} else {
				const [raw] = await this.service.driver.exec([['get', r.key]])
				score = this.service.scoreOf(def, def.kind === 'counter' ? raw : decodeValue(raw))
			}
			if (score !== null) {
				await this.service.driver.exec([['zadd', indexKey, score, id]])
				indexed++
			}
		}
		return { indexed }
	}
}

/** @description The payload-kv Local API: atomic counters, lists and sets on your documents. */
export const getKV = (payload: Payload): KVApi => {
	const service = getService(payload)
	const cache = service as unknown as { api?: KVApi }
	cache.api ??= new KVApi(payload, service)
	return cache.api
}
