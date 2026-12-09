import type { Payload, PayloadRequest } from 'payload'

import type { KVCommand } from '../drivers/types.js'
import { decodeValue, encodeValue, toNumber } from '../drivers/types.js'
import type { KVService } from '../service.js'
import { getService } from '../service.js'
import type { KVFieldDef } from '../types.js'
import type { Duration } from '../utils/duration.js'
import { ulid } from '../utils/ulid.js'
import type { KVConditionalArgs, KVConditionalResult } from './conditional.js'
import { conditionalWrite, touchValue } from './conditional.js'
import { KVError } from './errors.js'
import { assertAtomic, dirtyKeyOf, expectKind, indexKeyOf, memberOf } from './guards.js'
import { pruneStores, reindexField, reindexStore } from './maintenance.js'
import { setMembership } from './members.js'
import type { ResolveContext } from './resolve.js'
import { resolveTarget } from './resolve.js'
import type { KVListResult, KVOpArgs } from './types.js'

export type { KVConditionalArgs, KVConditionalResult } from './conditional.js'
export type { KVListResult, KVOpArgs } from './types.js'

/** @description The Local API for KV fields. Get it with `getKV(payload)`. */
export class KVApi {
	private readonly payload: Payload
	private readonly service: KVService
	private readonly ctx: ResolveContext

	public constructor(payload: Payload, service: KVService) {
		this.payload = payload
		this.service = service
		this.ctx = { payload, service }
	}

	/** @description Runs write commands atomically and drops cached reads of the written keys. */
	private async write(commands: KVCommand[]): Promise<unknown[]> {
		const results = await this.service.driver.exec(commands, { atomic: true })
		this.service.invalidateWritten(commands)
		return results
	}

	/** @description The kind of a KV field (`counter`, `list`, `set`, `value`, ...), or undefined. */
	public kind(collection: string, field: string): KVFieldDef['kind'] | undefined {
		return this.service.fieldDef(collection, field)?.kind
	}

	/** @description Reads the field value (same as it appears on the document). */
	public async get(args: KVOpArgs): Promise<unknown> {
		const r = await resolveTarget(this.ctx, args, 'read')
		return this.service.readField(r.slug, r.id, r.def, r.req)
	}

	/** @description Atomically increments a counter. Returns the new value. */
	public async incr(args: KVOpArgs & { by?: number | undefined }): Promise<number> {
		const by = args.by ?? 1
		if (typeof by !== 'number' || !Number.isFinite(by)) {
			throw new KVError('"by" must be a finite number')
		}
		const r = await resolveTarget(this.ctx, args, 'incr', by)
		expectKind(r, 'counter')
		assertAtomic(this.service, r.def)
		if (!r.def.float && !Number.isInteger(by)) {
			throw new KVError(`"${r.def.name}" only accepts integer increments (set float: true)`)
		}
		// One atomic script: increment, clamp, index (absolute score, so it can't drift), dirty mark
		const [result] = await this.write([
			[
				'script',
				'incr',
				[r.key, r.def.index ? indexKeyOf(this.service, r) : '', dirtyKeyOf(this.service, r)],
				[String(r.id), by, r.def.float ? 1 : 0, r.def.min ?? '', r.def.max ?? ''],
			],
		])
		return toNumber(result) ?? 0
	}

	/** @description Sets a counter or value field. */
	public async set(args: KVOpArgs & { value: unknown }): Promise<unknown> {
		const r = await resolveTarget(this.ctx, args, 'set', args.value)
		expectKind(r, 'counter', 'value')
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
		const r = await resolveTarget(this.ctx, args, 'clear')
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
		// Callers outside TypeScript (REST, GraphQL) can send anything
		const candidate: unknown = args.item
		if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
			throw new KVError('"item" must be an object')
		}
		const r = await resolveTarget(this.ctx, args, 'push', args.item)
		expectKind(r, 'list')
		assertAtomic(this.service, r.def)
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
		args: KVOpArgs & { limit?: number | undefined; offset?: number | undefined },
	): Promise<KVListResult<T>> {
		const r = await resolveTarget(this.ctx, args, 'read')
		expectKind(r, 'list')
		const offset = Math.max(0, args.offset ?? 0)
		const limit = Math.min(1000, Math.max(1, args.limit ?? 10))
		const [items, total] = (await this.service.driver.exec([
			['lrange', r.key, offset, offset + limit - 1],
			['llen', r.key],
		])) as [string[], number]
		return {
			hasMore: offset + items.length < total,
			items: items.map((item) => decodeValue(item)) as T[],
			offset,
			total,
		}
	}

	/**
	 * @description Adds a member to a set. Returns `true` if it was added. Defaults to the current
	 * user's id.
	 */
	public async add(args: KVOpArgs & { member?: number | string | undefined }): Promise<boolean> {
		const { changed } = await setMembership(this.ctx, args, 'add')
		return changed
	}

	/**
	 * @description Removes a member (list item id for lists). Returns `true` if something was
	 * removed.
	 */
	public async remove(args: KVOpArgs & { member?: number | string | undefined }): Promise<boolean> {
		const def = this.service.fieldDef(args.collection, args.field)
		if (def?.kind === 'list') {
			const r = await resolveTarget(this.ctx, args, 'remove', args.member)
			assertAtomic(this.service, r.def)
			if (args.member === undefined) {
				throw new KVError('"member" (the item id) is required to remove a list item')
			}
			// Found and removed server-side: the list never travels to the application
			const [removed] = await this.write([
				[
					'script',
					'list_remove',
					[r.key, dirtyKeyOf(this.service, r)],
					[String(r.id), String(args.member)],
				],
			])
			return Number(removed) > 0
		}
		const { changed } = await setMembership(this.ctx, args, 'remove')
		return changed
	}

	/**
	 * @description Adds the member if absent, removes it otherwise (one atomic call). Returns
	 * membership after the toggle.
	 */
	public async toggle(args: KVOpArgs & { member?: number | string | undefined }): Promise<boolean> {
		const { isMember } = await setMembership(this.ctx, args, 'toggle')
		return isMember
	}

	/** @description Whether `member` (default: current user) is in the set. */
	public async has(args: KVOpArgs & { member?: number | string | undefined }): Promise<boolean> {
		const r = await resolveTarget(this.ctx, args, 'read')
		expectKind(r, 'set')
		const [isMember] = (await this.service.driver.exec([
			['sismember', r.key, memberOf(args, r.req)],
		])) as [number]
		return Boolean(isMember)
	}

	/** @description All members of a set. */
	public async members(args: KVOpArgs): Promise<string[]> {
		const r = await resolveTarget(this.ctx, args, 'read')
		expectKind(r, 'set')
		const [members] = (await this.service.driver.exec([['smembers', r.key]])) as [string[]]
		return [...members].toSorted()
	}

	/** @description Remaining time to live of a value field in seconds (`null` = no expiry / missing). */
	public async ttl(args: KVOpArgs): Promise<null | number> {
		const r = await resolveTarget(this.ctx, args, 'read')
		const [ms] = (await this.service.driver.exec([['pttl', r.key]])) as [number]
		return ms >= 0 ? Math.ceil(ms / 1000) : null
	}

	/**
	 * @description Sets a value field only if its stored value equals `expected` (`null`: only if it has
	 * none), in one atomic write. Returns whether it ran, and the stored value.
	 */
	public async setIf(args: KVConditionalArgs & { value: unknown }): Promise<KVConditionalResult> {
		return conditionalWrite(this.ctx, args, 'set')
	}

	/** @description Removes a value field only if its stored value equals `expected` (atomic). */
	public async clearIf(args: KVConditionalArgs): Promise<KVConditionalResult> {
		return conditionalWrite(this.ctx, { ...args, value: null }, 'clear')
	}

	/**
	 * @description Restarts a value field's TTL (its own, or `ttl`) without rewriting it. False when
	 * empty.
	 */
	public async touch(args: KVOpArgs & { ttl?: Duration | undefined }): Promise<boolean> {
		return touchValue(this.ctx, args)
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
		return pruneStores(this.service)
	}

	/**
	 * @description Rebuilds every index of a KV collection from its stored documents (after adding an index or a
	 * kvJoin to existing data).
	 */
	public async reindexCollection(collection: string): Promise<{ documents: number }> {
		return reindexStore(this.service, collection)
	}

	/** @description Rebuilds the sorted-set index of an indexed attached field from KV values. */
	public async reindex(args: { collection: string; field: string }): Promise<{ indexed: number }> {
		return reindexField(this.service, args)
	}
}

/** @description The payload-kv Local API: atomic counters, lists and sets on your documents. */
export const getKV = (payload: Payload): KVApi => {
	const service = getService(payload)
	const cache = service as unknown as { api?: KVApi }
	cache.api ??= new KVApi(payload, service)
	return cache.api
}
