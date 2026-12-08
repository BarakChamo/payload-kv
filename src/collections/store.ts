import type { Where } from 'payload'

import type { KVService } from '../service.js'
import type { ResolvedKVCollection } from '../types.js'
import type { Doc, Req, StoreContext } from './context.js'
import { createContext } from './context.js'
import { deleteMany, deleteOne } from './delete.js'
import { eqKey, joinKey } from './indexes.js'
import { cleanupMissing, load } from './load.js'
import type { Paginated } from './paginate.js'
import type { Plan } from './plan.js'
import { plan } from './plan.js'
import { prune, reindex } from './prune.js'
import type { FindArgs } from './read.js'
import { count, find, findDistinct, findOne, query } from './read.js'
import { matchesWhere, resolveFieldInfo } from './where.js'
import { create, updateMany, updateOne, upsert } from './write.js'

export type { Paginated } from './paginate.js'
export { paginate } from './paginate.js'
export type { Plan } from './plan.js'

/**
 * @description Stores a Payload collection in KV: one JSON value per document plus sorted-set / set
 * indexes. Reading, planning, writing and pruning live in their own modules; this class binds them
 * to one collection.
 */
export class KVCollectionStore {
	public readonly options: ResolvedKVCollection
	private readonly ctx: StoreContext

	public constructor(service: KVService, options: ResolvedKVCollection) {
		this.options = options
		this.ctx = createContext(service, options)
	}

	public get slug() {
		return this.options.slug
	}

	/** @description An id as Payload expects it: numeric custom ids are stored as text. */
	public outputID = (id: string): number | string =>
		resolveFieldInfo(this.ctx.fields, 'id').type === 'number' ? Number(id) : id

	/**
	 * @description An adapter result (one document, a list, or a page) with ids as Payload expects
	 * them. Documents are copied: the store keeps its own for the request's following write.
	 */
	public output(result: unknown): unknown {
		const doc = (d: unknown) => {
			const id = d && typeof d === 'object' ? (d as Doc).id : undefined
			return typeof id === 'string' ? { ...(d as Doc), id: this.outputID(id) } : d
		}
		if (!result || resolveFieldInfo(this.ctx.fields, 'id').type !== 'number') {
			return result
		}
		if (Array.isArray(result)) {
			return result.map((d) => doc(d))
		}
		const { docs } = result as { docs?: unknown }
		return Array.isArray(docs) ? { ...result, docs: docs.map((d) => doc(d)) } : doc(result)
	}

	public matches(doc: Record<string, unknown>, where: undefined | Where): boolean {
		return matchesWhere(doc, where, this.ctx.fields)
	}

	/**
	 * @description Loads documents by id in one round trip, preserving order and dropping (and
	 * cleaning up) expired ones.
	 */
	public async load(ids: string[], req?: Req): Promise<Doc[]> {
		return load(this.ctx, ids, req)
	}

	/** @description Removes index entries of documents whose value is gone (expired or evicted). */
	public async cleanupMissing(ids: string[]): Promise<void> {
		return cleanupMissing(this.ctx, ids)
	}

	/** @description Plans a where clause against the indexes. */
	public async plan(where: undefined | Where): Promise<Plan> {
		return plan(this.ctx, where)
	}

	/** @description All documents matching `where` (unsorted). */
	public async query(where: undefined | Where, req?: Req): Promise<Doc[]> {
		return query(this.ctx, where, req)
	}

	public async find(args: FindArgs): Promise<Paginated<Doc>> {
		return find(this.ctx, args)
	}

	public async findOne(args: { req?: Req; where?: Where }): Promise<Doc | null> {
		return findOne(this.ctx, args)
	}

	public async count(args: { where?: Where }): Promise<{ totalDocs: number }> {
		return count(this.ctx, args)
	}

	public async findDistinct(args: Parameters<typeof findDistinct>[1]) {
		return findDistinct(this.ctx, args)
	}

	/** @description KvJoin index key for documents whose `on` field references `value`. */
	public joinKey(on: string, sort: string, desc: boolean, value: unknown): string {
		return joinKey(this.ctx, { desc, on, sort }, value)
	}

	public async create(args: Parameters<typeof create>[1]): Promise<Doc> {
		return create(this.ctx, args)
	}

	public async updateOne(args: Parameters<typeof updateOne>[1]): Promise<Doc | null> {
		return updateOne(this.ctx, args)
	}

	public async updateMany(args: Parameters<typeof updateMany>[1]): Promise<Doc[]> {
		return updateMany(this.ctx, args)
	}

	public async upsert(args: Parameters<typeof upsert>[1]): Promise<Doc> {
		return upsert(this.ctx, args)
	}

	public async deleteOne(args: Parameters<typeof deleteOne>[1]): Promise<Doc | null> {
		return deleteOne(this.ctx, args)
	}

	public async deleteMany(args: Parameters<typeof deleteMany>[1]): Promise<void> {
		return deleteMany(this.ctx, args)
	}

	/**
	 * @description Cleans index entries of expired documents. `rounds` bounds the work (reads call it
	 * with 1; the prune job and `getKV(payload).prune()` run until done).
	 */
	public async prune(rounds = Infinity): Promise<number> {
		return prune(this.ctx, rounds)
	}

	/** @description Rebuilds every index of the collection from the stored documents. */
	public async reindex(): Promise<{ documents: number }> {
		return reindex(this.ctx)
	}

	public eqKey(field: string, value: unknown): string {
		return eqKey(this.ctx, field, value)
	}
}
