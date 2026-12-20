import type { Payload, PayloadRequest } from 'payload'

import type { KVCommand } from '../drivers/types.js'
import { decodeValue } from '../drivers/types.js'
import type { KVService } from '../service.js'
import { getService } from '../service.js'
import type { KVFieldDef } from '../types.js'
import type { Duration } from '../utils/duration.js'
import type { KVConditionalArgs, KVConditionalResult } from './conditional.js'
import { conditionalWrite, touchValue } from './conditional.js'
import { expectKind, memberOf } from './guards.js'
import { pruneStores, reindexField, reindexStore } from './maintenance.js'
import { getMany, hasMany } from './many.js'
import { prepareMembership } from './members.js'
import type { ResolveContext } from './resolve.js'
import { resolveTarget } from './resolve.js'
import type {
	KVListResult,
	KVManyArgs,
	KVOpArgs,
	KVPipelineOp,
	KVPipelineOptions,
	KVPipelineResult,
	PreparedWrite,
} from './types.js'
import {
	prepareClear,
	prepareIncr,
	preparePipelineOp,
	preparePush,
	prepareRemove,
	prepareSet,
} from './writes.js'

export type { KVConditionalArgs, KVConditionalResult } from './conditional.js'
export type {
	KVListResult,
	KVManyArgs,
	KVOpArgs,
	KVPipelineOp,
	KVPipelineOptions,
	KVPipelineResult,
} from './types.js'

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
		try {
			return await this.service.driver.exec(commands, { atomic: true })
		} finally {
			// A failing command does not undo the others in the batch
			this.service.invalidateWritten(commands)
		}
	}

	/** @description Sends one prepared write and reads its result. */
	private async run<T>(prepared: PreparedWrite<T>): Promise<T> {
		const replies = await this.write(prepared.commands)
		await prepared.after?.(replies)
		return prepared.result(replies)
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

	/**
	 * @description Values of one field on several documents in one round trip, keyed by the ids as
	 * given. With access enforced, one database query; unreadable or missing documents are left out.
	 * With `overrideAccess`, no database query: ids are not checked to exist.
	 */
	public async getMany(args: KVManyArgs): Promise<Map<number | string, unknown>> {
		return getMany(this.ctx, args)
	}

	/** @description `has` for several documents in one round trip; documents left out as in `getMany`. */
	public async hasMany(
		args: KVManyArgs & { member?: number | string | undefined },
	): Promise<Map<number | string, boolean>> {
		return hasMany(this.ctx, args)
	}

	/**
	 * @description Runs several writes (any documents and fields) in one atomic round trip. Every op
	 * is resolved, access-checked and validated first: if one is rejected, nothing is written.
	 * Returns each op's result, as its method would.
	 */
	public async pipeline<const T extends readonly KVPipelineOp[]>(
		ops: T,
		options: KVPipelineOptions = {},
	): Promise<{ -readonly [K in keyof T]: KVPipelineResult<T[K]> }> {
		const settled = await Promise.allSettled(
			ops.map(async (op) => preparePipelineOp(this.ctx, op, options)),
		)
		const prepared: PreparedWrite<unknown>[] = []
		for (const s of settled) {
			if (s.status === 'rejected') {
				// The first rejected op in order, so the error doesn't depend on timing
				throw s.reason
			}
			prepared.push(s.value)
		}
		if (prepared.length === 0) {
			return [] as never
		}
		const replies = await this.write(prepared.flatMap((p) => p.commands))
		let offset = 0
		const parts = prepared.map((p) => {
			const own = replies.slice(offset, offset + p.commands.length)
			offset += p.commands.length
			return { own, p }
		})
		// Together: initialising a lost base is atomic and only the first of two takes effect
		await Promise.all(parts.map(async ({ own, p }) => p.after?.(own)))
		return parts.map(({ own, p }) => p.result(own)) as never
	}

	/** @description Atomically increments a counter. Returns the new value. */
	public async incr(args: KVOpArgs & { by?: number | undefined }): Promise<number> {
		return this.run(await prepareIncr(this.ctx, args))
	}

	/** @description Sets a counter or value field. */
	public async set(args: KVOpArgs & { value: unknown }): Promise<unknown> {
		return this.run(await prepareSet(this.ctx, args))
	}

	/** @description Removes the stored value (the field reads as its default). */
	public async clear(args: KVOpArgs): Promise<void> {
		return this.run(await prepareClear(this.ctx, args))
	}

	/**
	 * @description Prepends an item to a list (newest first), trimming it to `max`. Returns the
	 * stored item.
	 */
	public async push<T extends Record<string, unknown>>(
		args: KVOpArgs & { item: T },
	): Promise<T & { createdAt: string; id: string }> {
		return this.run(await preparePush(this.ctx, args))
	}

	/** @description Pages through a list (newest first). */
	public async list<T = Record<string, unknown>>(
		args: KVOpArgs & { limit?: number | undefined; offset?: number | undefined },
	): Promise<KVListResult<T>> {
		const r = await resolveTarget(this.ctx, args, 'read')
		expectKind(r, 'list')
		const offset = Math.max(0, args.offset ?? 0)
		const limit = Math.min(1000, Math.max(1, args.limit ?? 10))
		const [items, total] = (await Promise.all([
			this.service.batcher.load(['lrange', r.key, offset, offset + limit - 1]),
			this.service.batcher.load(['llen', r.key]),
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
		const { changed } = await this.run(await prepareMembership(this.ctx, args, 'add'))
		return changed
	}

	/**
	 * @description Removes a member (list item id for lists). Returns `true` if something was
	 * removed.
	 */
	public async remove(args: KVOpArgs & { member?: number | string | undefined }): Promise<boolean> {
		return this.run(await prepareRemove(this.ctx, args))
	}

	/**
	 * @description Adds the member if absent, removes it otherwise (one atomic call). Returns
	 * membership after the toggle.
	 */
	public async toggle(args: KVOpArgs & { member?: number | string | undefined }): Promise<boolean> {
		const { isMember } = await this.run(await prepareMembership(this.ctx, args, 'toggle'))
		return isMember
	}

	/** @description Whether `member` (default: current user) is in the set. */
	public async has(args: KVOpArgs & { member?: number | string | undefined }): Promise<boolean> {
		const r = await resolveTarget(this.ctx, args, 'read')
		expectKind(r, 'set')
		// Batched: concurrent calls share one round trip (SISMEMBERs merge into SMISMEMBER)
		return Boolean(await this.service.batcher.load(['sismember', r.key, memberOf(args, r.req)]))
	}

	/** @description All members of a set. */
	public async members(args: KVOpArgs): Promise<string[]> {
		const r = await resolveTarget(this.ctx, args, 'read')
		expectKind(r, 'set')
		const members = (await this.service.batcher.load(['smembers', r.key])) as null | string[]
		return [...(members ?? [])].toSorted()
	}

	/** @description Remaining time to live of a value field in seconds (`null` = no expiry / missing). */
	public async ttl(args: KVOpArgs): Promise<null | number> {
		const r = await resolveTarget(this.ctx, args, 'read')
		const ms = Number(await this.service.batcher.load(['pttl', r.key]))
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
