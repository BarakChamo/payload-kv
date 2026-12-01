import type { PayloadRequest, Where } from 'payload'

import type { KVCommand, ScoreBound } from '../drivers/types.js'
import type { KVService } from '../service.js'
import type { KVFieldDef } from '../types.js'

import { KVQueryError, parseSort } from '../collections/where.js'
import { toNumber } from '../drivers/types.js'
import { refStorageName } from '../fields.js'
import { resolveCollectionAccess } from '../utils/access.js'

export const SORT_STATE: string = '__payloadKVSort'

export type SortState = { ids: string[]; limit: number; page: number; pagination: boolean; total: number }
export type CountState = { count: number }

type Range = [ScoreBound, ScoreBound]
type AnyArgs = Record<string, any>
type Condition = { def: KVFieldDef; op: string; operand: unknown }

const ID_NONE: Where = { id: { exists: false } }
const ALL: Range = ['-inf', '+inf']

/** The value a document without a stored KV value reads as. */
export const defaultOf = (def: KVFieldDef): null | number => {
  if (def.kind === 'counter') {
    return def.defaultValue ?? 0
  }
  if (def.kind === 'set') {
    return 0
  }
  return null
}

const list = (operand: unknown): unknown[] =>
  Array.isArray(operand) ? operand : typeof operand === 'string' ? operand.split(',') : [operand]

const unsupported = (op: string) =>
  new KVQueryError(
    `operator "${op}" is not supported on KV fields (use equals, not_equals, in, not_in, exists, greater_than(_equal), less_than(_equal))`,
  )

/** Whether a document with this stored score (null = nothing stored) matches the condition. */
export const testScore = (
  op: string,
  operand: unknown,
  stored: null | number,
  dflt: null | number,
  score: (v: unknown) => null | number,
): boolean => {
  if (op === 'exists') {
    const want = operand === true || operand === 'true'
    return want ? stored !== null : stored === null
  }
  const value = stored ?? dflt
  const target = op === 'in' || op === 'not_in' ? null : score(operand)
  switch (op) {
    case 'equals':
      return operand === null ? value === null : value !== null && value === target
    case 'not_equals':
      return operand === null ? value !== null : value !== target
    case 'greater_than':
      return value !== null && target !== null && value > target
    case 'greater_than_equal':
      return value !== null && target !== null && value >= target
    case 'less_than':
      return value !== null && target !== null && value < target
    case 'less_than_equal':
      return value !== null && target !== null && value <= target
    case 'in':
      return list(operand).map(score).includes(value)
    case 'not_in':
      return !list(operand).map(score).includes(value)
    default:
      throw unsupported(op)
  }
}

/** Score ranges of stored values matching (`pass`) and not matching (`fail`) a condition. */
export const ranges = (
  op: string,
  operand: unknown,
  score: (v: unknown) => null | number,
): { fail: 'all' | Range[]; pass: 'all' | Range[] } => {
  if (op === 'exists') {
    return operand === true || operand === 'true' ? { fail: [], pass: 'all' } : { fail: 'all', pass: [] }
  }
  if (op === 'in' || op === 'not_in') {
    const values = [...new Set(list(operand).map(score).filter((v): v is number => v !== null))]
    const exact: Range[] = values.map((v) => [v, v])
    return op === 'in' ? { fail: [['-inf', '+inf']], pass: exact } : { fail: exact, pass: [['-inf', '+inf']] }
  }
  const v = score(operand)
  if (v === null) {
    if (op === 'equals') {
      return { fail: 'all', pass: [] }
    }
    if (op === 'not_equals') {
      return { fail: [], pass: 'all' }
    }
    throw new KVQueryError(`invalid value for "${op}"`)
  }
  switch (op) {
    case 'equals':
      return { fail: [['-inf', `(${v}`], [`(${v}`, '+inf']], pass: [[v, v]] }
    case 'not_equals':
      return { fail: [[v, v]], pass: [['-inf', `(${v}`], [`(${v}`, '+inf']] }
    case 'greater_than':
      return { fail: [['-inf', v]], pass: [[`(${v}`, '+inf']] }
    case 'greater_than_equal':
      return { fail: [['-inf', `(${v}`]], pass: [[v, '+inf']] }
    case 'less_than':
      return { fail: [[v, '+inf']], pass: [['-inf', `(${v}`]] }
    case 'less_than_equal':
      return { fail: [[`(${v}`, '+inf']], pass: [['-inf', v]] }
    default:
      throw unsupported(op)
  }
}

const and = (...parts: (undefined | Where)[]): Where => {
  const kept = parts.filter((w): w is Where => Boolean(w && Object.keys(w).length))
  return kept.length === 0 ? {} : kept.length === 1 ? kept[0]! : { and: kept }
}

/**
 * Query planning for KV fields on database collections.
 *
 * Conditions on indexed KV fields become `id IN (…)` / `id NOT IN (…)` constraints when the id list
 * is small. When it would be large (> `query.inListThreshold`), or when sorting by a KV field, the
 * query runs "database first": matching ids come from one id-only database query (access applied),
 * KV scores for all of them come from one pipeline, and filtering / sorting / paging happen in
 * memory. Only the requested page is then loaded by Payload. Sorting by a KV field with no other
 * filter takes a leaderboard fast path straight from the Redis index.
 */
export class AttachedQuery {
  constructor(
    private service: KVService,
    private slug: string,
  ) {}

  private get defs() {
    return this.service.fields.get(this.slug) ?? new Map<string, KVFieldDef>()
  }

  private get maxIds() {
    return this.service.options.query?.maxIndexIds ?? 10_000
  }

  private get maxCandidates() {
    return this.service.options.query?.maxSortCandidates ?? 10_000
  }

  private get threshold() {
    return this.service.options.query?.inListThreshold ?? 1000
  }

  private indexKey(def: KVFieldDef) {
    return this.service.keys.fieldIndex(this.slug, def.name)
  }

  private scorer(def: KVFieldDef) {
    return (v: unknown): null | number => this.service.scoreOf(def, v)
  }

  private castIDs(ids: string[]) {
    return ids.map((id) => this.service.castID(this.slug, id))
  }

  /** True when the where/sort references KV fields (so the query needs rewriting). */
  touches(where: undefined | Where, sort: unknown): boolean {
    const names = new Set(this.defs.keys())
    const walk = (w: unknown): boolean =>
      !!w &&
      typeof w === 'object' &&
      Object.entries(w as Record<string, unknown>).some(([k, v]) =>
        k === 'and' || k === 'or' ? (v as unknown[]).some(walk) : names.has(k.split('.')[0]!),
      )
    return walk(where) || parseSort(sort).some((s) => names.has(s.path.split('.')[0]!))
  }

  private queryableDef(key: string): KVFieldDef | undefined {
    const [head, ...rest] = key.split('.')
    const def = this.defs.get(head!)
    if (!def || def.kind === 'ref') {
      return undefined
    }
    if (def.kind === 'join' || def.kind === 'setHas' || def.kind === 'list') {
      throw new KVQueryError(`KV field "${def.name}" (${def.kind}) cannot be queried`)
    }
    if (rest.length) {
      throw new KVQueryError(`cannot query nested path "${key}"`)
    }
    if (def.kind === 'set' && def.expose === 'members') {
      throw new KVQueryError(`kvSet "${def.name}" with expose: 'members' cannot be queried`)
    }
    if (!('index' in def) || !def.index) {
      throw new KVQueryError(`KV field "${def.name}" must have \`index: true\` to be used in a query`)
    }
    return def
  }

  private refCondition(def: Extract<KVFieldDef, { kind: 'ref' }>, key: string, value: unknown): Where {
    const [, ...rest] = key.split('.')
    if (rest.length && rest[0] !== 'id') {
      throw new KVQueryError(`cannot query through kvRef "${key}" (only its id)`)
    }
    const conditions: Record<string, unknown> = {}
    for (const [op, operand] of Object.entries(value as Record<string, unknown>)) {
      conditions[op] = normalizeRefOperand(operand)
    }
    return { [refStorageName(def.name)]: conditions } as Where
  }

  /**
   * Splits a where into the conditions on KV fields in its top-level AND (extracted, so they can be
   * answered either way) and the rest (kvRef paths mapped to their storage column; KV conditions
   * nested inside `or` resolved in place to id constraints).
   */
  private async split(where: undefined | Where, top: boolean): Promise<{ conditions: Condition[]; where: Where }> {
    const conditions: Condition[] = []
    if (!where) {
      return { conditions, where: {} }
    }
    const rest: Where[] = []
    const out: Where = {}
    for (const [key, value] of Object.entries(where)) {
      if (value === undefined) {
        continue
      }
      if (key === 'and') {
        for (const w of value as Where[]) {
          const r = await this.split(w, top)
          conditions.push(...r.conditions)
          rest.push(r.where)
        }
        continue
      }
      if (key === 'or') {
        const branches: Where[] = []
        for (const w of value as Where[]) {
          const r = await this.split(w, false)
          branches.push(r.where)
        }
        out.or = branches
        continue
      }
      const ref = this.defs.get(key.split('.')[0]!)
      if (ref?.kind === 'ref') {
        rest.push(this.refCondition(ref, key, value))
        continue
      }
      const def = this.queryableDef(key)
      if (!def) {
        out[key] = value
        continue
      }
      for (const [op, operand] of Object.entries(value as Record<string, unknown>)) {
        conditions.push({ def, op, operand })
      }
    }
    if (!top && conditions.length) {
      // inside `or`: there is no database-first alternative, the conditions become id constraints
      const resolved = (await this.resolveConditions(conditions, Infinity)) as Where[]
      return { conditions: [], where: and(out, ...rest, ...resolved) }
    }
    return { conditions, where: and(out, ...rest) }
  }

  /**
   * Resolves conditions to id constraints in two pipelined round trips (ZCOUNT sizes, then ids).
   * Returns 'large' for a condition whose id list would exceed `limit`.
   */
  private async resolveConditions(conditions: Condition[], limit: number): Promise<('large' | Where)[]> {
    if (!conditions.length) {
      return []
    }
    const specs = conditions.map((c) => {
      const dflt = defaultOf(c.def)
      const score = this.scorer(c.def)
      const missingMatches = testScore(c.op, c.operand, null, dflt, score)
      const { fail, pass } = ranges(c.op, c.operand, score)
      // the ids that have to be listed: failing stored ids (NOT IN) or passing stored ids (IN)
      const wanted = missingMatches ? fail : pass
      const exclude = !missingMatches && c.op === 'not_in' ? (fail as Range[]) : missingMatches && c.op === 'in' ? (pass as Range[]) : []
      return { ...c, exclude, include: wanted === 'all' ? [ALL] : wanted, missingMatches }
    })
    // one pipeline: the size of every range (ZCOUNT) and its ids, capped just above the limit
    // (ZRANGEBYSCORE … LIMIT) so a large condition never transfers its whole id list
    const cap = Number.isFinite(limit) ? limit + 1 : Math.max(this.maxIds + 1, 1)
    const cmds: KVCommand[] = specs.flatMap((s) =>
      [...s.include, ...s.exclude].flatMap(([min, max]) => [
        ['zcount', this.indexKey(s.def), min, max] as KVCommand,
        ['zrangebyscore', this.indexKey(s.def), min, max, { count: cap, offset: 0 }] as KVCommand,
      ]),
    )
    const results = await this.service.driver.exec(cmds)
    let k = 0
    const fetched = specs.map((s) => {
      const take = (n: number) =>
        Array.from({ length: n }, () => {
          const count = Number(results[k++] ?? 0)
          const ids = (results[k++] as string[]) ?? []
          return { complete: ids.length >= count, count, ids }
        })
      const include = take(s.include.length)
      const exclude = take(s.exclude.length)
      const size = include.reduce((n, r) => n + r.count, 0) - exclude.reduce((n, r) => n + r.count, 0)
      return { exclude, include, size }
    })
    if (limit === Infinity) {
      fetched.forEach(({ size }) => {
        if (size > this.maxIds) {
          throw new KVQueryError(`KV condition matched ${size} documents (maxIndexIds ${this.maxIds}); narrow the query`)
        }
      })
    }
    // rare: a small result whose ranges were truncated (e.g. "all minus a few") → fetch those fully
    const refetch: [{ ids: string[] }, KVCommand][] = []
    specs.forEach((s, i) => {
      const f = fetched[i]!
      if (f.size > limit) {
        return
      }
      const all = [...s.include, ...s.exclude]
      ;[...f.include, ...f.exclude].forEach((r, j) => {
        if (!r.complete) {
          refetch.push([r, ['zrangebyscore', this.indexKey(s.def), all[j]![0], all[j]![1]]])
        }
      })
    })
    if (refetch.length) {
      const more = (await this.service.driver.exec(refetch.map(([, c]) => c))) as string[][]
      refetch.forEach(([r], i) => (r.ids = more[i] ?? []))
    }
    return specs.map((s, i) => {
      const f = fetched[i]!
      if (f.size > limit) {
        return 'large'
      }
      const included = new Set(f.include.flatMap((r) => r.ids))
      for (const id of f.exclude.flatMap((r) => r.ids)) {
        included.delete(id)
      }
      const ids = [...included]
      if (s.missingMatches) {
        return ids.length ? { id: { not_in: this.castIDs(ids) } } : {}
      }
      return ids.length ? { id: { in: this.castIDs(ids) } } : ID_NONE
    })
  }

  /** Splits a sort into a leading KV key (if any) and the rest (kvRef keys mapped to storage). */
  sortSplit(sort: unknown): { kv?: { def: KVFieldDef; desc: boolean }; rest: string[] } {
    const keys = parseSort(sort)
    const rest: string[] = []
    let kv: { def: KVFieldDef; desc: boolean } | undefined
    keys.forEach((k, i) => {
      const def = this.defs.get(k.path)
      if (!def) {
        rest.push(`${k.desc ? '-' : ''}${k.path}`)
        return
      }
      if (def.kind === 'ref') {
        rest.push(`${k.desc ? '-' : ''}${refStorageName(def.name)}`)
        return
      }
      if (i !== 0) {
        throw new KVQueryError(`KV field "${k.path}" can only be the first sort key`)
      }
      if (!('index' in def) || !def.index) {
        throw new KVQueryError(`KV field "${k.path}" must have \`index: true\` to sort by it`)
      }
      kv = { def, desc: k.desc }
    })
    return { kv, rest }
  }

  /** Access + trash constraints Payload would add, for the id-only database queries. */
  private async baseWhere(args: AnyArgs, req: PayloadRequest): Promise<false | Where> {
    const collection = req.payload.collections[this.slug as never] as { config: { trash?: boolean } }
    const parts: Where[] = []
    if (!args.overrideAccess) {
      const access = await resolveCollectionAccess({ collectionSlug: this.slug, operation: 'read', req })
      if (access === false) {
        return false
      }
      if (access !== true) {
        parts.push(access)
      }
    }
    if (collection.config.trash && !args.trash) {
      parts.push({ deletedAt: { exists: false } })
    }
    return and(...parts)
  }

  private dbSort(req: PayloadRequest, sqlSort: string[]): string | string[] {
    if (sqlSort.length) {
      return sqlSort
    }
    const collection = req.payload.collections[this.slug as never] as { config: { defaultSort?: unknown } }
    const s = collection.config.defaultSort
    return typeof s === 'string' && s ? s : 'id'
  }

  /** Database-first: candidates from one id-only query, filtered and ordered by KV scores. */
  private async candidates(args: {
    base: Where
    conditions: Condition[]
    req: PayloadRequest
    sort?: { def: KVFieldDef; desc: boolean }
    sqlSort: string[]
    where: Where
  }): Promise<string[]> {
    const result = await args.req.payload.db.find({
      collection: this.slug as never,
      limit: this.maxCandidates + 1,
      pagination: false,
      req: args.req,
      select: { id: true },
      sort: this.dbSort(args.req, args.sqlSort),
      where: and(args.where, args.base),
    } as never)
    const ids = (result.docs as { id: number | string }[]).map((d) => String(d.id))
    if (ids.length > this.maxCandidates) {
      throw new KVQueryError(
        `the query matched more than ${this.maxCandidates} documents before KV filtering/sorting (maxSortCandidates); add filters`,
      )
    }
    if (!ids.length) {
      return ids
    }
    // scores of every needed field for every candidate, in one pipeline
    const defs = [...new Set([...args.conditions.map((c) => c.def), ...(args.sort ? [args.sort.def] : [])])]
    const cmds: KVCommand[] = []
    for (const def of defs) {
      for (let i = 0; i < ids.length; i += 1000) {
        cmds.push(['zmscore', this.indexKey(def), ...ids.slice(i, i + 1000)])
      }
    }
    const results = (await this.service.driver.exec(cmds)) as unknown[][]
    const scores = new Map<KVFieldDef, (null | number)[]>()
    let r = 0
    for (const def of defs) {
      const values: (null | number)[] = []
      for (let i = 0; i < ids.length; i += 1000) {
        values.push(...(results[r++] ?? []).map(toNumber))
      }
      scores.set(def, values)
    }
    let order = ids.map((id, i) => ({ i, id }))
    for (const c of args.conditions) {
      const s = scores.get(c.def)!
      const dflt = defaultOf(c.def)
      const scorer = this.scorer(c.def)
      order = order.filter((o) => testScore(c.op, c.operand, s[o.i] ?? null, dflt, scorer))
    }
    if (args.sort) {
      const s = scores.get(args.sort.def)!
      const dflt = defaultOf(args.sort.def)
      const desc = args.sort.desc
      order.sort((a, b) => {
        const va = s[a.i] ?? dflt
        const vb = s[b.i] ?? dflt
        if (va === vb) {
          return a.i - b.i
        }
        if (va === null) {
          return 1
        }
        if (vb === null) {
          return -1
        }
        return desc ? vb - va : va - vb
      })
    }
    return order.map((o) => o.id)
  }

  /**
   * Leaderboard fast path: no other filter and unrestricted read access → read the page straight
   * from the Redis index. Returns undefined (general path) when the page reaches documents without
   * a stored value, when equal scores straddle a page boundary, or when an indexed id is stale.
   */
  private async leaderboard(args: {
    limit: number
    page: number
    req: PayloadRequest
    sort: { def: KVFieldDef; desc: boolean }
    sqlSort: string[]
  }): Promise<SortState | undefined> {
    const { def, desc } = args.sort
    const dflt = defaultOf(def)
    // the stored scores that sort before documents without a stored value
    const min: ScoreBound = desc ? (dflt === null ? '-inf' : `(${dflt}`) : '-inf'
    const max: ScoreBound = desc ? '+inf' : dflt === null ? '+inf' : `(${dflt}`
    const offset = (args.page - 1) * args.limit
    const need = offset + args.limit
    const key = this.indexKey(def)
    const from = Math.max(0, offset - 1) // one item before the page, to detect boundary ties
    const [regionSize, ids] = (await this.service.driver.exec([
      ['zcount', key, min, max],
      ['zrangebyscore', key, min, max, { count: need + 1 - from, offset: from, rev: desc }],
    ])) as [number, string[]]
    if (regionSize < need || !ids.length) {
      return undefined
    }
    const [raw] = (await this.service.driver.exec([['zmscore', key, ...ids]])) as [unknown[]]
    const s = raw.map(toNumber)
    const first = offset > 0 ? 1 : 0
    const last = first + args.limit - 1
    if ((first > 0 && s[first - 1] === s[first]) || (ids.length > last + 1 && s[last] === s[last + 1])) {
      return undefined
    }
    const pageIds = ids.slice(first, last + 1)
    const pageScores = new Map(pageIds.map((id, i) => [id, s[first + i] ?? 0]))
    const [found, count] = await Promise.all([
      args.req.payload.db.find({
        collection: this.slug as never,
        limit: 0,
        pagination: false,
        req: args.req,
        select: { id: true },
        sort: this.dbSort(args.req, args.sqlSort),
        where: { id: { in: this.castIDs(pageIds) } },
      } as never),
      args.req.payload.db.count({ collection: this.slug as never, req: args.req, where: {} } as never),
    ])
    const dbOrder = (found.docs as { id: number | string }[]).map((d) => String(d.id))
    if (dbOrder.length !== pageIds.length) {
      return undefined
    }
    // equal scores inside the page keep the database tie-break order (same as the general path)
    const ordered = dbOrder
      .map((id, i) => ({ i, id, score: pageScores.get(id)! }))
      .sort((a, b) => (a.score === b.score ? a.i - b.i : desc ? b.score - a.score : a.score - b.score))
      .map((o) => o.id)
    return { ids: ordered, limit: args.limit, page: args.page, pagination: true, total: (count as { totalDocs: number }).totalDocs }
  }

  /**
   * Rewrites the operation's arguments. For finds answered database-first, `SORT_STATE` carries the
   * page order and totals for afterOperation; for counts, the total.
   */
  async run(a: AnyArgs, operation: string, req: PayloadRequest): Promise<AnyArgs> {
    const sort = operation === 'read' || operation === 'update' ? a.sort : undefined
    if (!this.touches(a.where, sort)) {
      return a
    }
    if (operation === 'readDistinct' && this.defs.has(String(a.field).split('.')[0]!)) {
      throw new KVQueryError('KV fields cannot be used with findDistinct')
    }
    const { conditions, where } = await this.split(a.where, true)
    const sortParts = sort !== undefined ? this.sortSplit(sort) : { rest: [] as string[] }
    if (sortParts.kv && operation !== 'read') {
      throw new KVQueryError('sorting by KV fields is only supported for find')
    }

    const resolved = await this.resolveConditions(conditions, this.threshold)
    const large = conditions.filter((_, i) => resolved[i] === 'large')
    const small = resolved.filter((r): r is Where => r !== 'large')
    const next: AnyArgs = { ...a, where: and(where, ...small) }
    if (sort !== undefined && !sortParts.kv) {
      next.sort = sortParts.rest.length ? sortParts.rest : undefined
    }
    if (!sortParts.kv && !large.length) {
      return next
    }

    // database-first
    const usePagination = a.pagination !== false && a.limit !== 0
    const limit = usePagination ? (a.limit ?? 10) : 0
    const page = usePagination ? Math.max(1, a.page ?? 1) : 1
    const base = await this.baseWhere(a, req)
    if (base === false) {
      return this.finish(next, operation, { ids: [], limit, page, pagination: usePagination, total: 0 })
    }

    if (operation === 'read' && sortParts.kv && !large.length && usePagination && !Object.keys(next.where).length && !Object.keys(base).length) {
      const fast = await this.leaderboard({ limit, page, req, sort: sortParts.kv, sqlSort: sortParts.rest })
      if (fast) {
        return this.finish(next, operation, fast)
      }
    }

    const ids = await this.candidates({
      base,
      conditions: large,
      req,
      sort: sortParts.kv,
      sqlSort: sortParts.rest,
      where: next.where,
    })
    const pageIds = usePagination && operation === 'read' ? ids.slice((page - 1) * limit, page * limit) : ids
    return this.finish(next, operation, { ids: pageIds, limit, page, pagination: usePagination, total: ids.length })
  }

  private finish(next: AnyArgs, operation: string, state: SortState): AnyArgs {
    if (operation === 'count') {
      // answered without sending the id list: afterOperation patches totalDocs
      next.where = ID_NONE
      next[SORT_STATE] = { count: state.total } satisfies CountState
      return next
    }
    next.where = state.ids.length ? { id: { in: this.castIDs(state.ids) } } : ID_NONE
    if (operation === 'read') {
      next.sort = undefined
      next.page = 1
      next.limit = undefined
      next.pagination = false
      next[SORT_STATE] = state
    }
    return next
  }
}

const normalizeRefOperand = (operand: unknown): unknown => {
  if (Array.isArray(operand)) {
    return operand.map(normalizeRefOperand)
  }
  if (operand && typeof operand === 'object' && 'id' in (operand as object)) {
    return String((operand as { id: unknown }).id)
  }
  if (typeof operand === 'number') {
    return String(operand)
  }
  return operand
}

/** afterOperation: restores database-first page order/totals, or the count. */
export const applyQueryState = (
  operation: string,
  result: Record<string, unknown>,
  state: CountState | SortState,
): Record<string, unknown> => {
  if ('count' in state) {
    return operation === 'count' ? { ...result, totalDocs: state.count } : result
  }
  if (operation !== 'find') {
    return result
  }
  const docs = (result.docs as { id: number | string }[]) ?? []
  const byId = new Map(docs.map((d) => [String(d.id), d]))
  const ordered = state.ids.map((id) => byId.get(id)).filter(Boolean)
  const limit = state.limit
  const totalPages = state.pagination ? Math.max(1, Math.ceil(state.total / Math.max(1, limit))) : 1
  return {
    ...result,
    docs: ordered,
    hasNextPage: state.page < totalPages,
    hasPrevPage: state.page > 1,
    limit: state.pagination ? limit : 0,
    nextPage: state.page < totalPages ? state.page + 1 : null,
    page: state.page,
    pagingCounter: (state.page - 1) * limit + 1,
    prevPage: state.page > 1 ? state.page - 1 : null,
    totalDocs: state.total,
    totalPages,
  }
}
