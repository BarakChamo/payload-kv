import type { PayloadRequest, Where } from 'payload'

import { KVQueryError, parseSort } from '../collections/where.js'
import { refStorageName } from '../fields.js'
import type { KVService } from '../service.js'
import type { KVFieldDef } from '../types.js'
import { defined } from '../utils/invariant.js'
import type { Condition } from './conditions.js'
import { and, headOf, refCondition } from './conditions.js'
import type { QueryContext } from './context.js'
import { inListThresholdOf } from './context.js'
import type { KVSort } from './database-first.js'
import { resolveConditions } from './index-lookup.js'
import type { NextArgs, OperationArgs } from './rewrite.js'
import { databaseFirst } from './rewrite.js'

export { ranges, testScore } from './conditions.js'
export type { SortState } from './database-first.js'
export type { CountState } from './rewrite.js'
export { applyQueryState, SORT_STATE } from './rewrite.js'

/**
 * @description Query planning for KV fields on database collections.
 *
 * Conditions on indexed KV fields become `id IN (…)` / `id NOT IN (…)` constraints when the id list
 * is small. When it would be large (> `query.inListThreshold`), or when sorting by a KV field, the
 * query runs "database first": matching ids come from one id-only database query (access applied),
 * KV scores for all of them come from one pipeline, and filtering / sorting / paging happen in
 * memory. Only the requested page is then loaded by Payload. Sorting by a KV field with no other
 * filter takes a leaderboard fast path straight from the Redis index.
 */
export class AttachedQuery {
	private readonly service: KVService
	private readonly slug: string
	private readonly ctx: QueryContext

	public constructor(service: KVService, slug: string) {
		this.service = service
		this.slug = slug
		this.ctx = { service, slug }
	}

	private get defs() {
		return this.service.fields.get(this.slug) ?? new Map<string, KVFieldDef>()
	}

	/** @description True when the where/sort references KV fields (so the query needs rewriting). */
	public touches(where: undefined | Where, sort: unknown): boolean {
		const names = new Set(this.defs.keys())
		const walk = (w: unknown): boolean =>
			Boolean(w) &&
			typeof w === 'object' &&
			Object.entries(w as Record<string, unknown>).some(([k, v]) =>
				k === 'and' || k === 'or' ? (v as unknown[]).some((x) => walk(x)) : names.has(headOf(k)),
			)
		return walk(where) || parseSort(sort).some((s) => names.has(headOf(s.path)))
	}

	private queryableDef(key: string): KVFieldDef | undefined {
		const [head, ...rest] = key.split('.')
		const def = this.defs.get(defined(head, 'path segment'))
		if (!def || def.kind === 'ref') {
			return undefined
		}
		if (def.kind === 'join' || def.kind === 'setHas' || def.kind === 'list') {
			throw new KVQueryError(`KV field "${def.name}" (${def.kind}) cannot be queried`)
		}
		if (rest.length > 0) {
			throw new KVQueryError(`cannot query nested path "${key}"`)
		}
		if (def.kind === 'set' && def.expose === 'members') {
			throw new KVQueryError(`kvSet "${def.name}" with expose: 'members' cannot be queried`)
		}
		if (!('index' in def) || !def.index) {
			throw new KVQueryError(
				`KV field "${def.name}" must have \`index: true\` to be used in a query`,
			)
		}
		return def
	}

	/**
	 * @description Sorts one field condition of a where: kvRef paths to `rest`, KV conditions to
	 * `conditions`, anything else to `out`.
	 */
	private splitField(
		key: string,
		value: unknown,
		parts: { conditions: Condition[]; out: Where; rest: Where[] },
	): void {
		const ref = this.defs.get(headOf(key))
		if (ref?.kind === 'ref') {
			parts.rest.push(refCondition(ref, key, value))
			return
		}
		const def = this.queryableDef(key)
		if (!def) {
			parts.out[key] = value as Where[string]
			return
		}
		for (const [op, operand] of Object.entries(value as Record<string, unknown>)) {
			parts.conditions.push({ def, op, operand })
		}
	}

	/**
	 * @description Splits a where into the conditions on KV fields in its top-level AND (extracted, so they can be
	 * answered either way) and the rest (kvRef paths mapped to their storage column; KV conditions
	 * nested inside `or` resolved in place to id constraints).
	 */
	private async split(
		where: undefined | Where,
		top: boolean,
	): Promise<{ conditions: Condition[]; where: Where }> {
		const conditions: Condition[] = []
		if (!where) {
			return { conditions, where: {} }
		}
		const rest: Where[] = []
		const out: Where = {}
		for (const [key, value] of Object.entries(where as Record<string, unknown>)) {
			if (value === undefined) {
				// An explicitly undefined condition constrains nothing
			} else if (key === 'and') {
				for (const w of value as Where[]) {
					const r = await this.split(w, top)
					conditions.push(...r.conditions)
					rest.push(r.where)
				}
			} else if (key === 'or') {
				const branches: Where[] = []
				for (const w of value as Where[]) {
					const r = await this.split(w, false)
					branches.push(r.where)
				}
				out.or = branches
			} else {
				this.splitField(key, value, { conditions, out, rest })
			}
		}
		if (!top && conditions.length > 0) {
			// Inside `or`: there is no database-first alternative, the conditions become id constraints
			const resolved = (await resolveConditions(this.ctx, conditions, Infinity)) as Where[]
			return { conditions: [], where: and(out, ...rest, ...resolved) }
		}
		return { conditions, where: and(out, ...rest) }
	}

	/**
	 * @description Splits a sort into a leading KV key (if any) and the rest (kvRef keys mapped to
	 * storage).
	 */
	public sortSplit(sort: unknown): { kv?: KVSort | undefined; rest: string[] } {
		const keys = parseSort(sort)
		const rest: string[] = []
		let kv: KVSort | undefined
		for (const [i, k] of keys.entries()) {
			const def = this.defs.get(k.path)
			if (!def) {
				rest.push(`${k.desc ? '-' : ''}${k.path}`)
			} else if (def.kind === 'ref') {
				rest.push(`${k.desc ? '-' : ''}${refStorageName(def.name)}`)
			} else if (i !== 0) {
				throw new KVQueryError(`KV field "${k.path}" can only be the first sort key`)
			} else if (!('index' in def) || !def.index) {
				throw new KVQueryError(`KV field "${k.path}" must have \`index: true\` to sort by it`)
			} else {
				kv = { def, desc: k.desc }
			}
		}
		return { kv, rest }
	}

	/**
	 * @description Rewrites the operation's arguments. For finds answered database-first, `SORT_STATE` carries the
	 * page order and totals for afterOperation; for counts, the total.
	 */
	public async run(
		a: OperationArgs,
		operation: string,
		req: PayloadRequest,
	): Promise<OperationArgs> {
		const sort = operation === 'read' || operation === 'update' ? a.sort : undefined
		const where = a.where as undefined | Where
		if (!this.touches(where, sort)) {
			return a
		}
		if (operation === 'readDistinct' && this.defs.has(headOf(String(a.field)))) {
			throw new KVQueryError('KV fields cannot be used with findDistinct')
		}
		const split = await this.split(where, true)
		const sortParts = sort === undefined ? { rest: [] as string[] } : this.sortSplit(sort)
		if (sortParts.kv && operation !== 'read') {
			throw new KVQueryError('sorting by KV fields is only supported for find')
		}

		const resolved = await resolveConditions(
			this.ctx,
			split.conditions,
			inListThresholdOf(this.ctx),
		)
		const large = split.conditions.filter((_, i) => resolved[i] === 'large')
		const small = resolved.filter((r): r is Where => r !== 'large')
		const next: NextArgs = { ...a, where: and(split.where, ...small) }
		if (sort !== undefined && !sortParts.kv) {
			next.sort = sortParts.rest.length > 0 ? sortParts.rest : undefined
		}
		if (!sortParts.kv && large.length === 0) {
			return next
		}
		return databaseFirst(this.ctx, { a, large, next, operation, req, sort: sortParts })
	}
}
