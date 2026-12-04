import type { FlattenedField, PayloadRequest, SanitizedCollectionConfig, Where } from 'payload'

import { ValidationError } from 'payload'

import type { KVCommand, KVGuard, ScoreBound } from '../drivers/types.js'
import type { KVService } from '../service.js'
import type { ResolvedKVCollection } from '../types.js'

import { decodeValue, encodeValue, toNumber } from '../drivers/types.js'
import { encodeIndexValue, MAX_KEY_VALUE_LENGTH } from '../keys.js'
import { ulid } from '../utils/ulid.js'
import { coerce, KVQueryError, matchesWhere, parseSort, resolveFieldInfo, sortDocs, valuesAt } from './where.js'

type Doc = Record<string, unknown> & { id: string }
type Req = Partial<PayloadRequest> | undefined

type FindArgs = {
  limit?: number
  page?: number
  pagination?: boolean
  req?: Req
  sort?: unknown
  where?: Where
}

export type Paginated<T> = {
  docs: T[]
  hasNextPage: boolean
  hasPrevPage: boolean
  limit: number
  nextPage: null | number
  page: number
  pagingCounter: number
  prevPage: null | number
  totalDocs: number
  totalPages: number
}

/**
 * Result of planning a where clause against the indexes.
 *  - `ids`: candidate ids (undefined = every document)
 *  - `exact`: the indexes answer the clause completely, so documents never need to be loaded to
 *    filter them (only the requested page is loaded)
 */
export type Plan = { exact: boolean; ids?: string[] }

/** Keys per MGET when loading documents (all chunks still go out in one pipeline). */
const MGET_CHUNK = 500
/** Expired documents cleaned up per prune round. */
const PRUNE_CHUNK = 500
/** Documents per guarded delete (each guard carries the document's stored JSON). */
const DELETE_CHUNK = 100
/** Attempts at a guarded write before giving up when other writers keep changing the document. */
const WRITE_ATTEMPTS = 5

/**
 * Merges removals of many members from the same key into one variadic command
 * (`SREM key a b c` instead of three), and the `DEL`s into one.
 */
const groupCommands = (cmds: KVCommand[]): KVCommand[] => {
  const removals = new Map<string, Set<string>>()
  const dels = new Set<string>()
  const rest: KVCommand[] = []
  for (const cmd of cmds) {
    if (cmd[0] === 'srem' || cmd[0] === 'zrem') {
      const id = `${cmd[0]} ${cmd[1]}`
      const members = removals.get(id) ?? new Set<string>()
      for (const m of cmd.slice(2) as string[]) {
        members.add(m)
      }
      removals.set(id, members)
    } else if (cmd[0] === 'del') {
      for (const k of cmd.slice(1) as string[]) {
        dels.add(k)
      }
    } else {
      rest.push(cmd)
    }
  }
  const out: KVCommand[] = [...rest]
  for (const [id, members] of removals) {
    const space = id.indexOf(' ')
    out.push([id.slice(0, space) as 'srem', id.slice(space + 1), ...members])
  }
  if (dels.size) {
    out.push(['del', ...dels])
  }
  return out
}

const chunk = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size))
  }
  return out
}
/**
 * Up to this many candidates (or twice the page size, if larger), loading the candidates directly
 * (one MGET) beats sorting by index scores first (ZMSCORE, then MGET of the page).
 */
const DIRECT_LOAD_THRESHOLD = 10
const directLoad = (candidates: number, limit: number) => candidates <= Math.max(DIRECT_LOAD_THRESHOLD, limit * 2)
/** Documents cached per request between Payload's read and the following write (read-modify-write). */
const DOC_CACHE_MS = 5_000
const DOC_CACHE = 'payloadKV:docs'
/** Sort score for documents without a value in a kvJoin's sort field (they sort last). */
const NULL_SCORE = 9e15

export const paginate = <T>(
  all: T[],
  total: number,
  limitArg: number | undefined,
  pageArg: number | undefined,
  pagination: boolean | undefined,
  sliced = false,
): Paginated<T> => {
  const usePagination = pagination !== false && limitArg !== 0
  const limit = usePagination ? (limitArg ?? 10) : total
  const page = usePagination ? Math.max(1, pageArg ?? 1) : 1
  const docs = sliced || !usePagination ? all : all.slice((page - 1) * limit, page * limit)
  const totalPages = usePagination ? Math.max(1, Math.ceil(total / Math.max(1, limit))) : 1
  return {
    docs,
    hasNextPage: page < totalPages,
    hasPrevPage: page > 1,
    limit: usePagination ? limit : (limitArg ?? 0),
    nextPage: page < totalPages ? page + 1 : null,
    page,
    pagingCounter: (page - 1) * limit + 1,
    prevPage: page > 1 ? page - 1 : null,
    totalDocs: total,
    totalPages,
  }
}

const listOperand = (operand: unknown, op: string): unknown[] =>
  Array.isArray(operand) ? operand : typeof operand === 'string' && op === 'in' ? operand.split(',') : [operand]

const intersect = (sets: string[][]): string[] => {
  if (!sets.length) {
    return []
  }
  const sorted = [...sets].sort((a, b) => a.length - b.length)
  let result = new Set(sorted[0])
  for (const s of sorted.slice(1)) {
    const other = new Set(s)
    result = new Set([...result].filter((id) => other.has(id)))
  }
  return [...result]
}

/** Manifest of index keys a document belongs to: `s` = sets (SREM), `z` = sorted sets (ZREM). */
type Manifest = { s: string[]; z: string[] }
const parseManifest = (raw: unknown): Manifest => {
  const value = decodeValue(raw)
  if (Array.isArray(value)) {
    return { s: value as string[], z: [] }
  }
  const m = value as Partial<Manifest> | null
  return { s: m?.s ?? [], z: m?.z ?? [] }
}

/**
 * Stores a Payload collection in KV: one JSON value per document plus sorted-set / set indexes.
 */
export class KVCollectionStore {
  constructor(
    private service: KVService,
    readonly options: ResolvedKVCollection,
  ) {}

  get slug() {
    return this.options.slug
  }

  private get keys() {
    return this.service.keys
  }

  private get driver() {
    return this.service.driver
  }

  private get config(): SanitizedCollectionConfig {
    const collection = this.service.payload?.collections[this.slug as never] as { config: SanitizedCollectionConfig } | undefined
    if (!collection) {
      throw new Error(`[payload-kv] collection "${this.slug}" is not initialized`)
    }
    return collection.config
  }

  private get fields(): FlattenedField[] {
    return this.config.flattenedFields
  }

  private now(): number {
    return Date.now()
  }

  matches(doc: Record<string, unknown>, where: undefined | Where): boolean {
    return matchesWhere(doc, where, this.fields)
  }

  // ---------------------------------------------------------------------------
  // Per-request document cache (Payload reads a document, then writes it in the same request)
  // ---------------------------------------------------------------------------

  private docCache(req: Req): Map<string, { at: number; doc: Doc }> | undefined {
    if (!req) {
      return undefined
    }
    req.context ??= {}
    const ctx = req.context as Record<string, unknown>
    ctx[DOC_CACHE] ??= new Map()
    return ctx[DOC_CACHE] as Map<string, { at: number; doc: Doc }>
  }

  private remember(req: Req, docs: Doc[]) {
    const cache = this.docCache(req)
    const at = this.now()
    for (const doc of docs) {
      cache?.set(`${this.slug}:${doc.id}`, { at, doc: structuredClone(doc) })
    }
  }

  private cached(req: Req, id: string): Doc | undefined {
    const hit = this.docCache(req)?.get(`${this.slug}:${id}`)
    return hit && this.now() - hit.at < DOC_CACHE_MS ? structuredClone(hit.doc) : undefined
  }

  private forget(req: Req, id: string) {
    this.docCache(req)?.delete(`${this.slug}:${id}`)
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  /** Loads documents by id in one round trip, preserving order and dropping (and cleaning up) expired ones. */
  async load(ids: string[], req?: Req): Promise<Doc[]> {
    if (!ids.length) {
      return []
    }
    const chunks: string[][] = []
    for (let i = 0; i < ids.length; i += MGET_CHUNK) {
      chunks.push(ids.slice(i, i + MGET_CHUNK))
    }
    const results = (await this.driver.exec(
      chunks.map((chunk) => ['mget', ...chunk.map((id) => this.keys.doc(this.slug, id))] as KVCommand),
    )) as unknown[][]
    const out: Doc[] = []
    const missing: string[] = []
    chunks.forEach((chunk, c) => {
      chunk.forEach((id, j) => {
        const value = results[c]?.[j]
        if (value === null || value === undefined) {
          missing.push(id)
          return
        }
        const doc = decodeValue(value) as Doc
        if (doc && typeof doc === 'object') {
          out.push(doc)
        }
      })
    })
    if (missing.length) {
      await this.cleanupMissing(missing)
    }
    this.remember(req, out)
    return out
  }

  /** Removes index entries of documents whose value is gone (expired or evicted). */
  async cleanupMissing(ids: string[]): Promise<void> {
    if (!ids.length) {
      return
    }
    const manifests = (
      (await this.driver.exec(
        chunk(ids, MGET_CHUNK).map((c) => ['mget', ...c.map((id) => this.keys.manifest(this.slug, id))] as KVCommand),
      )) as unknown[][]
    ).flat()
    const cmds: KVCommand[] = []
    ids.forEach((id, i) => {
      const manifest = parseManifest(manifests[i])
      for (const key of manifest.s) {
        cmds.push(['srem', key, id])
      }
      for (const key of manifest.z) {
        cmds.push(['zrem', key, id])
      }
      cmds.push(['zrem', this.keys.all(this.slug), id])
      cmds.push(['zrem', this.keys.expiry(this.slug), id])
      for (const idx of this.options.indexes) {
        if (idx.type === 'range') {
          cmds.push(['zrem', this.keys.range(this.slug, idx.field), id])
        }
      }
      cmds.push(['del', this.keys.manifest(this.slug, id)])
    })
    await this.driver.exec(groupCommands(cmds), { atomic: true })
  }

  /**
   * Plans a where clause against the indexes. All lookups of one conjunction go out in one
   * pipeline; equality conditions are intersected inside Redis (SINTER), `in` lists are unioned
   * (SUNION) and range conditions use ZRANGEBYSCORE.
   */
  async plan(where: undefined | Where): Promise<Plan> {
    if (!where || !Object.keys(where).length) {
      return { exact: true }
    }
    const conditions: [string, Record<string, unknown>][] = []
    const ors: Where[][] = []
    let exact = true
    const collect = (w: Where) => {
      for (const [key, value] of Object.entries(w)) {
        if (value === undefined) {
          continue
        }
        if (key === 'and') {
          ;(value as Where[]).forEach(collect)
        } else if (key === 'or') {
          const branches = (value as Where[]).filter((b) => b && Object.keys(b).length)
          if (branches.length) {
            ors.push(branches)
          }
        } else if (value && typeof value === 'object') {
          conditions.push([key, value as Record<string, unknown>])
        } else {
          exact = false
        }
      }
    }
    collect(where)

    const eqKeys: string[] = []
    const unions: string[][] = []
    const ranges: [string, ScoreBound, ScoreBound][] = []
    const idLists: string[][] = []

    for (const [path, condition] of conditions) {
      for (const [op, operand] of Object.entries(condition)) {
        if (path === 'id' && (op === 'equals' || op === 'in')) {
          idLists.push(
            listOperand(operand, op)
              .filter((v) => v !== null && v !== undefined)
              .map((v) => String(coerce(v, 'text'))),
          )
          continue
        }
        const index = this.options.indexes.find((i) => i.field === path)
        if (!index) {
          exact = false
          continue
        }
        const info = resolveFieldInfo(this.fields, path)
        if (index.type === 'eq' && (op === 'equals' || op === 'in')) {
          const values = listOperand(operand, op).map((v) => coerce(v, info.type))
          if (values.some((v) => v !== null && String(v).length > MAX_KEY_VALUE_LENGTH)) {
            exact = false // hashed index key: verify matches against the documents
          }
          const keys = [...new Set(values.map((v) => this.keys.eq(this.slug, path, v)))]
          if (!keys.length) {
            idLists.push([]) // `in: []` matches nothing
          } else if (keys.length === 1) {
            eqKeys.push(keys[0]!)
          } else {
            unions.push(keys)
          }
          continue
        }
        if (index.type === 'range' && !info.hasMany) {
          const value = coerce(operand, info.type)
          const bounds: Record<string, [ScoreBound, ScoreBound]> =
            typeof value === 'number'
              ? {
                  equals: [value, value],
                  greater_than: [`(${value}`, '+inf'],
                  greater_than_equal: [value, '+inf'],
                  less_than: ['-inf', `(${value}`],
                  less_than_equal: ['-inf', value],
                }
              : {}
          const b = bounds[op]
          if (b) {
            ranges.push([this.keys.range(this.slug, path), b[0], b[1]])
            continue
          }
        }
        exact = false
      }
    }

    const cmds: KVCommand[] = []
    if (eqKeys.length === 1) {
      cmds.push(['smembers', eqKeys[0]!])
    } else if (eqKeys.length > 1) {
      cmds.push(['sinter', ...eqKeys])
    }
    for (const keys of unions) {
      cmds.push(['sunion', ...keys])
    }
    for (const [key, min, max] of ranges) {
      cmds.push(['zrangebyscore', key, min, max])
    }
    const sets: string[][] = [...idLists, ...((cmds.length ? await this.driver.exec(cmds) : []) as string[][])]

    // `or` branches: exact when every branch is exact (union of branch results)
    for (const branches of ors) {
      const plans = await Promise.all(branches.map((b) => this.plan(b)))
      if (plans.every((p) => p.exact)) {
        if (plans.some((p) => !p.ids)) {
          continue // one branch matches everything: the `or` does not narrow
        }
        sets.push([...new Set(plans.flatMap((p) => p.ids!))])
      } else {
        exact = false
      }
    }

    return { exact, ids: sets.length ? intersect(sets) : undefined }
  }

  private async allIDs(): Promise<string[]> {
    const [ids] = (await this.driver.exec([['zrange', this.keys.all(this.slug), 0, -1, { rev: true }]])) as [string[]]
    return ids
  }

  private guardScan(n: number) {
    if (n > this.options.maxScan) {
      throw new KVQueryError(
        `query on "${this.slug}" would load ${n} documents (maxScan ${this.options.maxScan}); add an index for the queried fields`,
      )
    }
  }

  /** All documents matching `where` (unsorted). Loads candidates and evaluates the full where in memory. */
  async query(where: undefined | Where, req?: Req): Promise<Doc[]> {
    const plan = await this.plan(where)
    let ids = plan.ids
    if (!ids) {
      const [count] = (await this.driver.exec([['zcard', this.keys.all(this.slug)]])) as [number]
      this.guardScan(count)
      ids = await this.allIDs()
    }
    this.guardScan(ids.length)
    const docs = await this.load(ids, req)
    return where && !plan.exact ? docs.filter((doc) => matchesWhere(doc, where, this.fields)) : docs
  }

  /** Ids that are still alive (drops ids whose documents have expired but are not cleaned up yet). */
  /**
   * Ids that exist (are in the `all` index — id lists in a where come straight from the operand)
   * and have not expired. One pipeline.
   */
  private async alive(ids: string[]): Promise<string[]> {
    if (!ids.length) {
      return ids
    }
    const withTTL = Boolean(this.options.ttl)
    const cmds: KVCommand[] = []
    for (let i = 0; i < ids.length; i += 1000) {
      const chunk = ids.slice(i, i + 1000)
      cmds.push(['zmscore', this.keys.all(this.slug), ...chunk])
      if (withTTL) {
        cmds.push(['zmscore', this.keys.expiry(this.slug), ...chunk])
      }
    }
    const results = (await this.driver.exec(cmds)) as unknown[][]
    const exists: (null | number)[] = []
    const expiries: (null | number)[] = []
    let r = 0
    for (let i = 0; i < ids.length; i += 1000) {
      exists.push(...(results[r++] ?? []).map(toNumber))
      if (withTTL) {
        expiries.push(...(results[r++] ?? []).map(toNumber))
      }
    }
    const now = this.now()
    return ids.filter((_, i) => exists[i] !== null && (!withTTL || expiries[i] === null || expiries[i]! > now))
  }

  /** The sorted set holding sort scores for `path`, or `'id'` for id ordering, or undefined. */
  private sortSource(path: string): 'id' | string | undefined {
    if (path === 'createdAt') {
      return this.keys.all(this.slug)
    }
    if (path === 'id') {
      return 'id'
    }
    if (this.options.indexes.some((i) => i.field === path && i.type === 'range')) {
      return this.keys.range(this.slug, path)
    }
    return undefined
  }

  /**
   * Drops expired ids and orders the rest by index scores (nulls last, ties by id desc — the same
   * order as sortDocs). Expiry and sort scores come from one pipeline.
   */
  private async orderByIndex(all: string[], path: string, desc: boolean): Promise<string[]> {
    const source = this.sortSource(path)!
    const cmds: KVCommand[] = []
    const chunks: string[][] = []
    for (let i = 0; i < all.length; i += 1000) {
      chunks.push(all.slice(i, i + 1000))
    }
    const withTTL = Boolean(this.options.ttl)
    const allKey = this.keys.all(this.slug)
    const separateScores = source !== 'id' && source !== allKey
    for (const chunk of chunks) {
      cmds.push(['zmscore', allKey, ...chunk]) // existence (and createdAt scores)
      if (withTTL) {
        cmds.push(['zmscore', this.keys.expiry(this.slug), ...chunk])
      }
      if (separateScores) {
        cmds.push(['zmscore', source, ...chunk])
      }
    }
    const results = (await this.driver.exec(cmds)) as unknown[][]
    const exists: (null | number)[] = []
    const expiries: (null | number)[] = []
    const scores: (null | number)[] = []
    let r = 0
    for (const chunk of chunks) {
      const created = (results[r++] ?? chunk.map(() => null)).map(toNumber)
      exists.push(...created)
      if (withTTL) {
        expiries.push(...(results[r++] ?? chunk.map(() => null)).map(toNumber))
      }
      if (separateScores) {
        scores.push(...(results[r++] ?? chunk.map(() => null)).map(toNumber))
      } else if (source === allKey) {
        scores.push(...created)
      }
    }
    const now = this.now()
    const live = all
      .map((id, i) => ({ i, id }))
      .filter(({ i }) => exists[i] !== null && (!withTTL || expiries[i] === null || expiries[i]! > now))
    if (source === 'id') {
      return live.map((x) => x.id).sort((a, b) => (desc ? b.localeCompare(a) : a.localeCompare(b)))
    }
    return live
      .map(({ i, id }) => ({ id, score: scores[i] ?? null }))
      .sort((a, b) => {
        if (a.score === b.score) {
          return b.id.localeCompare(a.id)
        }
        if (a.score === null) {
          return 1
        }
        if (b.score === null) {
          return -1
        }
        return desc ? b.score - a.score : a.score - b.score
      })
      .map((x) => x.id)
  }

  /** Fast path: no filter and a createdAt sort → page straight from the sorted set. */
  private async fastPage(args: FindArgs): Promise<Paginated<Doc> | undefined> {
    if (args.where && Object.keys(args.where).length) {
      return undefined
    }
    const keys = parseSort(args.sort ?? '-createdAt')
    if (keys.length !== 1 || keys[0]!.path !== 'createdAt') {
      return undefined
    }
    const desc = keys[0]!.desc
    const zkey = this.keys.all(this.slug)
    const usePagination = args.pagination !== false && args.limit !== 0
    const limit = usePagination ? (args.limit ?? 10) : 0
    const page = usePagination ? Math.max(1, args.page ?? 1) : 1
    for (let attempt = 0; attempt < 3; attempt++) {
      const start = usePagination ? (page - 1) * limit : 0
      const stop = usePagination ? start + limit - 1 : -1
      const [total, expired, ids] = (await this.driver.exec([
        ['zcard', zkey],
        ['zcount', this.keys.expiry(this.slug), '-inf', this.now()],
        ['zrange', zkey, start, stop, { rev: desc }],
      ])) as [number, number, string[]]
      if (expired > 0 && this.options.ttl) {
        // expired documents are still indexed: clean them up so totals and pages are exact
        await this.prune(1)
        continue
      }
      const docs = await this.load(ids, args.req)
      if (docs.length === ids.length) {
        return paginate(docs, total, args.limit, args.page, args.pagination, true)
      }
      // some documents disappeared between index and read: they were cleaned up, try again
    }
    return undefined
  }

  async find(args: FindArgs): Promise<Paginated<Doc>> {
    const fast = await this.fastPage(args)
    if (fast) {
      return fast
    }
    const plan = await this.plan(args.where)
    const sortKeys = parseSort(args.sort ?? '-createdAt')
    const single = sortKeys.length === 1 ? sortKeys[0]! : undefined

    // Index-only plan: the indexes answer the filter, the sort key has a sorted set → order ids by
    // score and load only the requested page.
    if (plan.exact && single && this.sortSource(single.path)) {
      if (!plan.ids) {
        const [count] = (await this.driver.exec([['zcard', this.keys.all(this.slug)]])) as [number]
        this.guardScan(count)
      }
      const ids = plan.ids ?? (await this.allIDs())
      const usePagination = args.pagination !== false && args.limit !== 0
      const limit = usePagination ? (args.limit ?? 10) : 0
      const page = usePagination ? Math.max(1, args.page ?? 1) : 1
      if (!usePagination || !directLoad(ids.length, limit * page)) {
        const ordered = await this.orderByIndex(ids, single.path, single.desc)
        const pageIds = usePagination ? ordered.slice((page - 1) * limit, page * limit) : ordered
        this.guardScan(pageIds.length)
        const docs = await this.load(pageIds, args.req)
        if (docs.length === pageIds.length) {
          return paginate(docs, ordered.length, args.limit, args.page, args.pagination, true)
        }
        // a document vanished without an expiry entry (evicted): fall through to the slow path
      } else {
        // few candidates: one MGET is cheaper than sorting by index first
        const docs = sortDocs(await this.load(ids, args.req), args.sort, this.fields) as Doc[]
        return paginate(docs, docs.length, args.limit, args.page, args.pagination)
      }
    }

    const docs = sortDocs(await this.query(args.where, args.req), args.sort, this.fields)
    return paginate(docs as Doc[], docs.length, args.limit, args.page, args.pagination)
  }

  async findOne(args: { req?: Req; where?: Where }): Promise<Doc | null> {
    const plan = await this.plan(args.where)
    if (plan.ids && directLoad(plan.ids.length, 1)) {
      const docs = await this.load(plan.ids, args.req)
      const matching = plan.exact ? docs : docs.filter((d) => matchesWhere(d, args.where, this.fields))
      return (sortDocs(matching, undefined, this.fields)[0] as Doc | undefined) ?? null
    }
    return (await this.find({ limit: 1, req: args.req, where: args.where })).docs[0] ?? null
  }

  async count(args: { where?: Where }): Promise<{ totalDocs: number }> {
    const plan = await this.plan(args.where)
    if (plan.exact) {
      if (!plan.ids) {
        // every document: index size minus documents that expired but are still indexed
        const [total, expired] = (await this.driver.exec([
          ['zcard', this.keys.all(this.slug)],
          ['zcount', this.keys.expiry(this.slug), '-inf', this.now()],
        ])) as [number, number]
        return { totalDocs: total - expired }
      }
      return { totalDocs: (await this.alive(plan.ids)).length }
    }
    return { totalDocs: (await this.query(args.where)).length }
  }

  async findDistinct(args: { field: string; limit?: number; page?: number; req?: Req; sort?: unknown; where?: Where }) {
    const info = resolveFieldInfo(this.fields, args.field)
    const docs = await this.query(args.where, args.req)
    const seen = new Map<string, unknown>()
    for (const doc of docs) {
      for (const v of valuesAt(doc, args.field)) {
        if (v === undefined) {
          continue
        }
        const key = JSON.stringify(coerce(v, info.type))
        if (!seen.has(key)) {
          seen.set(key, v)
        }
      }
    }
    const rows = [...seen.values()].map((v) => ({ [args.field]: v }))
    const desc = parseSort(args.sort)[0]?.desc ?? false
    rows.sort((a, b) => {
      const va = coerce(a[args.field], info.type)
      const vb = coerce(b[args.field], info.type)
      const c = typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb))
      return desc ? -c : c
    })
    const { docs: values, ...rest } = paginate(rows, rows.length, args.limit ?? 0, args.page, true)
    return { ...rest, values }
  }

  // ---------------------------------------------------------------------------
  // Writing
  // ---------------------------------------------------------------------------

  private strip(data: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    const virtual = new Set(this.fields.filter((f) => 'virtual' in f && (f as { virtual?: unknown }).virtual).map((f) => f.name))
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined || virtual.has(key)) {
        continue
      }
      out[key] = value
    }
    return out
  }

  private expiryOf(doc: Doc): number | undefined {
    const ttl = this.options.ttl
    if (!ttl) {
      return undefined
    }
    const raw = doc[ttl.field]
    if (raw === null || raw === undefined || raw === '') {
      return undefined
    }
    const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw))
    return Number.isNaN(ms) ? undefined : ms
  }

  /** kvJoin index key for documents whose `on` field references `value`. */
  joinKey(on: string, sort: string, desc: boolean, value: unknown): string {
    const info = resolveFieldInfo(this.fields, on)
    return this.keys.join(this.slug, on, `${desc ? '-' : ''}${sort}`, coerce(value, info.type))
  }

  private indexEntries(doc: Doc): { eq: string[]; joins: [string, number][]; range: [string, number][] } {
    const eq: string[] = []
    const range: [string, number][] = []
    const joins: [string, number][] = []
    for (const index of this.options.indexes) {
      const info = resolveFieldInfo(this.fields, index.field)
      const values = valuesAt(doc, index.field).filter((v) => v !== undefined)
      if (index.type === 'eq') {
        for (const v of values.length ? values : [null]) {
          eq.push(this.keys.eq(this.slug, index.field, coerce(v, info.type)))
        }
      } else {
        const score = coerce(values[0], info.type)
        if (typeof score === 'number') {
          range.push([this.keys.range(this.slug, index.field), score])
        }
      }
    }
    for (const join of this.options.joins) {
      const refs = valuesAt(doc, join.on).filter((v) => v !== undefined && v !== null)
      if (!refs.length) {
        continue
      }
      let score: null | number
      if (join.sort === 'createdAt') {
        score = Date.parse(String(doc.createdAt)) || 0
      } else {
        const v = coerce(valuesAt(doc, join.sort)[0], resolveFieldInfo(this.fields, join.sort).type)
        score = typeof v === 'number' ? v : null
      }
      for (const ref of refs) {
        joins.push([this.joinKey(join.on, join.sort, join.desc, ref), score ?? (join.desc ? -NULL_SCORE : NULL_SCORE)])
      }
    }
    return { eq: [...new Set(eq)], joins, range }
  }

  /** Commands (re)building every index entry of a document (not the document value itself). */
  private indexCommands(doc: Doc, previous?: Doc): KVCommand[] {
    const id = doc.id
    // on update only the entries that changed are written
    const next = this.indexEntries(doc)
    const prev = previous ? this.indexEntries(previous) : { eq: [], joins: [], range: [] }
    const same = (a: [string, number][], key: string, score: number) => a.some(([k, s]) => k === key && s === score)
    const cmds: KVCommand[] = []
    if (!previous) {
      cmds.push(['zadd', this.keys.all(this.slug), Date.parse(String(doc.createdAt)) || this.now(), id])
    }
    for (const key of prev.eq.filter((k) => !next.eq.includes(k))) {
      cmds.push(['srem', key, id])
    }
    for (const [key] of prev.range.filter(([k]) => !next.range.some(([n]) => n === k))) {
      cmds.push(['zrem', key, id])
    }
    for (const [key] of prev.joins.filter(([k]) => !next.joins.some(([n]) => n === k))) {
      cmds.push(['zrem', key, id])
    }
    for (const key of next.eq.filter((k) => !prev.eq.includes(k))) {
      cmds.push(['sadd', key, id])
    }
    for (const [key, score] of next.range.filter(([k, s]) => !same(prev.range, k, s))) {
      cmds.push(['zadd', key, score, id])
    }
    for (const [key, score] of next.joins.filter(([k, s]) => !same(prev.joins, k, s))) {
      cmds.push(['zadd', key, score, id])
    }
    const manifest: Manifest = { s: next.eq, z: next.joins.map(([k]) => k) }
    const prevManifest: Manifest = { s: prev.eq, z: prev.joins.map(([k]) => k) }
    if (!previous || JSON.stringify(manifest) !== JSON.stringify(prevManifest)) {
      cmds.push(['set', this.keys.manifest(this.slug, id), encodeValue(manifest)])
    }
    const expiry = this.expiryOf(doc)
    const prevExpiry = previous ? this.expiryOf(previous) : undefined
    if (expiry !== undefined && expiry !== prevExpiry) {
      cmds.push(['zadd', this.keys.expiry(this.slug), expiry, id])
    } else if (expiry === undefined && prevExpiry !== undefined) {
      cmds.push(['zrem', this.keys.expiry(this.slug), id])
    }
    return cmds
  }

  private writeCommands(doc: Doc, previous?: Doc): KVCommand[] {
    const expiry = this.expiryOf(doc)
    return [
      ['set', this.keys.doc(this.slug, doc.id), encodeValue(doc), expiry !== undefined ? { pxat: expiry } : undefined],
      ...this.indexCommands(doc, previous),
    ]
  }

  /**
   * Guards enforcing `unique: true` fields through their index (what a DB unique constraint would
   * do). Checked inside the write itself, so two concurrent writes can't both claim a value.
   */
  private uniqueGuards(doc: Doc, previous?: Doc): { field: string; guard: KVGuard }[] {
    return this.fields
      .filter((f) => (f as { unique?: boolean }).unique && f.name !== 'id')
      .map((f) => ({ name: f.name, value: doc[f.name] }))
      .filter((c) => c.value !== null && c.value !== undefined && c.value !== '')
      // unchanged values were already unique
      .filter((c) => !previous || JSON.stringify(previous[c.name]) !== JSON.stringify(c.value))
      .map((c) => {
        const base = { docPrefix: this.keys.doc(this.slug, ''), id: doc.id, type: 'unique' as const }
        const index = this.options.indexes.find((i) => i.field === c.name)
        if (index?.type === 'range') {
          const score = coerce(c.value, resolveFieldInfo(this.fields, c.name).type)
          if (typeof score === 'number') {
            return { field: c.name, guard: { ...base, key: this.keys.range(this.slug, c.name), score } }
          }
        }
        return { field: c.name, guard: { ...base, key: this.eqKey(c.name, c.value) } }
      })
  }

  /** Guard: the document is stored exactly as `doc` (or, for `null`, doesn't exist). */
  private unchangedGuard(id: string, doc: Doc | null): KVGuard {
    return { key: this.keys.doc(this.slug, id), type: 'equals', value: doc ? encodeValue(doc) : null }
  }

  /** Runs `commands` only if every guard holds; returns the indexes of the guards that failed. */
  private async guarded(guards: KVGuard[], commands: KVCommand[]): Promise<number[]> {
    const [failed] = (await this.driver.exec([['guarded', guards, commands]])) as [number[]]
    return failed ?? []
  }

  private uniqueError(fields: string[]): ValidationError {
    return new ValidationError({
      collection: this.slug,
      errors: fields.map((path) => ({ message: 'Value must be unique', path })),
    } as never)
  }

  async create(args: { customID?: number | string; data: Record<string, unknown>; req?: Req }): Promise<Doc> {
    const now = new Date(this.now()).toISOString()
    const data = this.strip(args.data)
    const id = String(data.id ?? args.customID ?? ulid())
    const doc: Doc = { ...data, id, createdAt: data.createdAt ?? now, updatedAt: data.updatedAt ?? now }
    const ttl = this.options.ttl
    if (ttl?.seconds !== undefined && (doc[ttl.field] === undefined || doc[ttl.field] === null)) {
      doc[ttl.field] = new Date(this.now() + ttl.seconds * 1000).toISOString()
    }
    // the id must be free and unique values unclaimed, checked atomically with the write
    const unique = this.uniqueGuards(doc)
    const failed = await this.guarded(
      [this.unchangedGuard(id, null), ...unique.map((u) => u.guard)],
      this.writeCommands(doc),
    )
    if (failed.length) {
      throw this.uniqueError(failed.map((i) => (i === 0 ? 'id' : unique[i - 1]!.field)))
    }
    this.remember(args.req, [doc])
    return doc
  }

  /**
   * Writes an update. The write only lands if the document is still stored as `previous`, so the
   * index entries computed from it are right; if another request changed it in between, the update
   * is re-applied to the latest version (last writer wins, as in a database).
   */
  private async update(previous: Doc, data: Record<string, unknown>, req: Req): Promise<Doc | null> {
    const clean = this.strip(data)
    let base: Doc | null = previous
    for (let attempt = 0; attempt < WRITE_ATTEMPTS && base; attempt++) {
      const doc = this.merge(base, clean)
      const unique = this.uniqueGuards(doc, base)
      const failed = await this.guarded(
        [this.unchangedGuard(base.id, base), ...unique.map((u) => u.guard)],
        this.writeCommands(doc, base),
      )
      if (!failed.length) {
        this.remember(req, [doc])
        return doc
      }
      if (!failed.includes(0)) {
        throw this.uniqueError(failed.map((i) => unique[i - 1]!.field))
      }
      // changed (or deleted) by another request: retry on the stored version
      base = (await this.load([base.id], req))[0] ?? null
    }
    if (!base) {
      return null
    }
    throw new Error(`[payload-kv] "${this.slug}" document ${previous.id} kept changing during the update; try again`)
  }

  private merge(previous: Doc, clean: Record<string, unknown>): Doc {
    const doc: Doc = {
      ...previous,
      ...clean,
      id: previous.id,
      createdAt: previous.createdAt,
      updatedAt: clean.updatedAt ?? new Date(this.now()).toISOString(),
    }
    const ttl = this.options.ttl
    // Payload passes the whole merged document, so an unchanged expiry is not an explicit one:
    // restart the TTL unless this update actually sets a different expiry.
    const explicitExpiry = clean[ttl?.field ?? ''] !== undefined && clean[ttl?.field ?? ''] !== previous[ttl?.field ?? '']
    if (ttl?.seconds !== undefined && this.options.refreshTTLOnUpdate && !explicitExpiry) {
      doc[ttl.field] = new Date(this.now() + ttl.seconds * 1000).toISOString()
    }
    return doc
  }

  /** The current document for a write: from this request's cache (Payload just read it) or KV. */
  private async current(args: { id?: number | string; req?: Req; where?: Where }): Promise<Doc | null> {
    if (args.id !== undefined) {
      return this.cached(args.req, String(args.id)) ?? (await this.load([String(args.id)], args.req))[0] ?? null
    }
    return this.findOne({ req: args.req, where: args.where })
  }

  async updateOne(args: { data: Record<string, unknown>; id?: number | string; req?: Req; where?: Where }): Promise<Doc | null> {
    const previous = await this.current(args)
    if (!previous) {
      return null
    }
    return this.update(previous, args.data, args.req)
  }

  async updateMany(args: { data: Record<string, unknown>; limit?: number; req?: Req; sort?: unknown; where: Where }): Promise<Doc[]> {
    let docs = sortDocs(await this.query(args.where, args.req), args.sort, this.fields) as Doc[]
    if (args.limit) {
      docs = docs.slice(0, args.limit)
    }
    const out: Doc[] = []
    for (const doc of docs) {
      const updated = await this.update(doc, args.data, args.req)
      if (updated) {
        out.push(updated)
      }
    }
    return out
  }

  async upsert(args: { data: Record<string, unknown>; req?: Req; where: Where }): Promise<Doc> {
    const existing = await this.findOne({ req: args.req, where: args.where })
    const updated = existing ? await this.update(existing, args.data, args.req) : null
    return updated ?? this.create({ data: args.data, req: args.req })
  }

  private deleteCommands(doc: Doc): KVCommand[] {
    const id = doc.id
    const entries = this.indexEntries(doc)
    return [
      ['del', this.keys.doc(this.slug, id), this.keys.manifest(this.slug, id)],
      ['zrem', this.keys.all(this.slug), id],
      ['zrem', this.keys.expiry(this.slug), id],
      ...entries.eq.map((k) => ['srem', k, id] as KVCommand),
      ...entries.joins.map(([k]) => ['zrem', k, id] as KVCommand),
      ...this.options.indexes
        .filter((i) => i.type === 'range')
        .map((i) => ['zrem', this.keys.range(this.slug, i.field), id] as KVCommand),
    ]
  }

  /**
   * Deletes documents and their index entries. Each delete only lands if the document is still
   * stored as read (so the right index entries are removed); documents changed in between are
   * re-read and deleted again. Returns the documents as they were deleted.
   */
  private async deleteDocs(docs: Doc[], req: Req): Promise<Doc[]> {
    const deleted: Doc[] = []
    for (const part of chunk(docs, DELETE_CHUNK)) {
      let pending = part
      for (let attempt = 0; attempt < WRITE_ATTEMPTS && pending.length; attempt++) {
        const failed = new Set(
          await this.guarded(
            pending.map((doc) => this.unchangedGuard(doc.id, doc)),
            groupCommands(pending.flatMap((doc) => this.deleteCommands(doc))),
          ),
        )
        if (!failed.size) {
          deleted.push(...pending)
          break
        }
        // nothing was deleted: drop documents that are gone, re-read the changed ones, retry
        pending = await this.load(pending.map((doc) => doc.id))
        if (attempt === WRITE_ATTEMPTS - 1 && pending.length) {
          throw new Error(`[payload-kv] "${this.slug}" documents kept changing during the delete; try again`)
        }
      }
    }
    for (const doc of docs) {
      this.forget(req, doc.id)
    }
    return deleted
  }

  async deleteOne(args: { id?: number | string; req?: Req; where: Where }): Promise<Doc | null> {
    const doc = await this.current(args)
    if (!doc) {
      return null
    }
    return (await this.deleteDocs([doc], args.req))[0] ?? null
  }

  async deleteMany(args: { req?: Req; where: Where }): Promise<void> {
    const docs = await this.query(args.where, args.req)
    if (docs.length) {
      await this.deleteDocs(docs, args.req)
    }
  }

  /**
   * Cleans index entries of expired documents, `PRUNE_CHUNK` at a time. Returns how many were
   * removed. `rounds` bounds the work (reads call it with 1 so a page load never waits on a big
   * cleanup; the prune job and `getKV(payload).prune()` run until done).
   */
  async prune(rounds = Infinity): Promise<number> {
    let removed = 0
    for (let round = 0; round < rounds; round++) {
      const [ids] = (await this.driver.exec([
        ['zrangebyscore', this.keys.expiry(this.slug), '-inf', this.now(), { count: PRUNE_CHUNK, offset: 0 }],
      ])) as [string[]]
      if (!ids.length) {
        break
      }
      const [values] = (await this.driver.exec([['mget', ...ids.map((id) => this.keys.doc(this.slug, id))]])) as [unknown[]]
      const gone = ids.filter((_, i) => values[i] === null || values[i] === undefined)
      // keys that have not been evicted yet: delete them now
      const still = ids.filter((_, i) => values[i] !== null && values[i] !== undefined)
      if (still.length) {
        await this.driver.exec(
          groupCommands(still.flatMap((id) => this.deleteCommands(decodeValue(values[ids.indexOf(id)]) as Doc))),
          { atomic: true },
        )
      }
      await this.cleanupMissing(gone)
      removed += ids.length
      if (ids.length < PRUNE_CHUNK) {
        break
      }
    }
    return removed
  }

  /**
   * Rebuilds every index of the collection from the stored documents (after adding an index, a
   * kvJoin, or upgrading). Documents themselves are not rewritten.
   */
  async reindex(): Promise<{ documents: number }> {
    const prefix = this.keys.collectionPrefix(this.slug)
    // only index keys (`e:` / `z:` / `j:` / `m:` directly after the prefix), never documents
    const stale = (await this.driver.keys(prefix)).filter((k) => /^(e|z|j|m):/.test(k.slice(prefix.length)))
    for (let i = 0; i < stale.length; i += 500) {
      await this.driver.exec([['del', ...stale.slice(i, i + 500)]])
    }
    const ids = await this.allIDs()
    let documents = 0
    for (let i = 0; i < ids.length; i += 200) {
      const docs = await this.load(ids.slice(i, i + 200))
      if (docs.length) {
        await this.driver.exec(docs.flatMap((doc) => this.indexCommands(doc)))
      }
      documents += docs.length
    }
    return { documents }
  }

  eqKey(field: string, value: unknown): string {
    const info = resolveFieldInfo(this.fields, field)
    return this.keys.eq(this.slug, field, coerce(value, info.type))
  }
}

export { encodeIndexValue }
