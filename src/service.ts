import type { Payload, PayloadRequest } from 'payload'

import type { KVCommand, KVDriver } from './drivers/types.js'
import type { Keys } from './keys.js'
import type { KVFieldDef, ResolvedKVCollection, ResolvedKVPluginOptions } from './types.js'

import { decodeValue, encodeValue, toNumber } from './drivers/types.js'
import { isSynced, snapshotName } from './fields.js'
import { createKeys } from './keys.js'
import { ReadBatcher } from './batcher.js'
import { PLUGIN_KEY } from './types.js'

const OVERLAY = 'payloadKV:overlay'
const SNAPSHOTS = 'payloadKV:snapshots'
const READS = 'payloadKV:reads'

export { ReadBatcher }
export type FieldRegistry = Map<string, Map<string, KVFieldDef>>

export class KVService {
  readonly batcher: ReadBatcher
  readonly collections: Map<string, ResolvedKVCollection>
  readonly driver: KVDriver
  readonly fields: FieldRegistry
  readonly keys: Keys
  readonly options: ResolvedKVPluginOptions
  payload?: Payload
  private pendingByTx = new Map<number | string, KVCommand[]>()
  /** Documents known to exist (atomic API with overrideAccess), id → expiry (ms). */
  readonly existing = new Map<string, number>()
  /** Access checks of the atomic API, per request (see `KVApi.checkDocumentAccess`). */
  private accessChecks = new WeakMap<object, Map<string, Promise<void>>>()

  /**
   * One cache per incoming request, keyed by its dataloader: every Local API call made with the
   * request keeps it, while Payload hands each GraphQL mutation its own copy of `req` (and nested
   * Local API calls replace `req.context`).
   */
  accessChecksFor(req: Partial<PayloadRequest>): Map<string, Promise<void>> {
    const scope = (req.payloadDataLoader as object | undefined) ?? req
    let checks = this.accessChecks.get(scope)
    if (!checks) {
      checks = new Map()
      this.accessChecks.set(scope, checks)
    }
    return checks
  }

  /** A document write in this request may change what its user can access: check again. */
  forgetAccessChecks(req: Partial<PayloadRequest> | undefined): void {
    if (req) {
      this.accessChecks.delete((req.payloadDataLoader as object | undefined) ?? req)
    }
  }

  constructor(options: ResolvedKVPluginOptions, fields: FieldRegistry, collections: Map<string, ResolvedKVCollection>) {
    this.options = options
    this.driver = options.driver
    this.keys = createKeys(options.prefix ?? 'pkv')
    this.fields = fields
    this.collections = collections
    this.batcher = new ReadBatcher(this.driver)
  }

  // ---------------------------------------------------------------------------
  // Transactions: KV writes caused by document writes run after the SQL commit.
  // ---------------------------------------------------------------------------

  /** Runs `task` after the request's database transaction commits (or now, if there is none). */
  /**
   * Runs KV commands after the request's database transaction commits (or now, if there is none).
   * Everything queued by one transaction is sent as a single atomic batch at commit.
   */
  async afterCommit(req: Partial<PayloadRequest> | undefined, commands: KVCommand[]): Promise<void> {
    if (!commands.length) {
      return
    }
    const raw = req?.transactionID as unknown
    const tx = raw instanceof Promise ? await raw.catch(() => undefined) : raw
    if (typeof tx === 'string' || typeof tx === 'number') {
      const list = this.pendingByTx.get(tx) ?? []
      list.push(...commands)
      this.pendingByTx.set(tx, list)
      return
    }
    await this.writeNow(commands)
  }

  private async writeNow(commands: KVCommand[]): Promise<void> {
    await this.driver.exec(commands, { atomic: true })
    this.invalidateWritten(commands)
  }

  /** Drops cached reads (cacheTTL) of keys a batch wrote. */
  invalidateWritten(commands: KVCommand[]): void {
    if (!this.cache.size) {
      return
    }
    for (const cmd of commands) {
      if (cmd[0] === 'script') {
        cmd[2].forEach((k) => this.cache.delete(k))
      } else if (typeof cmd[1] === 'string') {
        cmd.slice(1).forEach((k) => typeof k === 'string' && this.cache.delete(k))
      }
    }
  }

  async onCommit(tx: unknown): Promise<void> {
    const id = (tx instanceof Promise ? await tx : tx) as number | string
    const commands = this.pendingByTx.get(id)
    this.pendingByTx.delete(id)
    if (!commands?.length) {
      return
    }
    try {
      await this.writeNow(commands)
    } catch (error) {
      this.payload?.logger.error({ err: error, msg: '[payload-kv] KV write after commit failed' })
    }
  }

  async onRollback(tx: unknown): Promise<void> {
    const id = (tx instanceof Promise ? await tx.catch(() => undefined) : tx) as number | string
    this.pendingByTx.delete(id)
  }

  /** Values written in the current (uncommitted) request, so reads in the same request see them. */
  overlay(req: Partial<PayloadRequest> | undefined): Map<string, unknown> | undefined {
    const ctx = req?.context as Record<string, unknown> | undefined
    return ctx?.[OVERLAY] as Map<string, unknown> | undefined
  }

  setOverlay(req: Partial<PayloadRequest> | undefined, key: string, value: unknown): void {
    if (!req) {
      return
    }
    req.context ??= {}
    const ctx = req.context as Record<string, unknown>
    const map = (ctx[OVERLAY] as Map<string, unknown>) ?? new Map<string, unknown>()
    map.set(key, value)
    ctx[OVERLAY] = map
  }

  /**
   * Remembers the encoded value a `kvValue` had when this request read it. Payload reads the original
   * document before every update, so document writes can skip values that did not change.
   */
  rememberRead(req: Partial<PayloadRequest> | undefined, key: string, value: unknown): void {
    if (!req) {
      return
    }
    req.context ??= {}
    const ctx = req.context as Record<string, unknown>
    const map = (ctx[READS] as Map<string, string>) ?? new Map<string, string>()
    map.set(key, value === null || value === undefined ? '' : encodeValue(value))
    ctx[READS] = map
  }

  /** True when `value` is what this request last read (or wrote) for `key`. */
  unchanged(req: Partial<PayloadRequest> | undefined, key: string, value: unknown): boolean {
    const ctx = req?.context as Record<string, unknown> | undefined
    const previous = (ctx?.[READS] as Map<string, string> | undefined)?.get(key)
    return previous !== undefined && previous === (value === null || value === undefined ? '' : encodeValue(value))
  }

  stashSnapshot(req: Partial<PayloadRequest> | undefined, key: string, value: unknown): void {
    if (!req) {
      return
    }
    req.context ??= {}
    const ctx = req.context as Record<string, unknown>
    const map = (ctx[SNAPSHOTS] as Map<string, unknown>) ?? new Map<string, unknown>()
    map.set(key, value)
    ctx[SNAPSHOTS] = map
  }

  snapshot(req: Partial<PayloadRequest> | undefined, key: string): unknown {
    const ctx = req?.context as Record<string, unknown> | undefined
    return (ctx?.[SNAPSHOTS] as Map<string, unknown> | undefined)?.get(key)
  }

  // ---------------------------------------------------------------------------
  // Field helpers
  // ---------------------------------------------------------------------------

  fieldDef(slug: string, name: string): KVFieldDef | undefined {
    return this.fields.get(slug)?.get(name)
  }

  /** Commands that keep the index / dirty set in step with a write that sets `score`. */
  sideEffects(slug: string, id: number | string, def: KVFieldDef, score: null | number | undefined): KVCommand[] {
    const cmds: KVCommand[] = []
    const member = String(id)
    if ('index' in def && def.index) {
      if (score === null || score === undefined) {
        cmds.push(['zrem', this.keys.fieldIndex(slug, def.name), member])
      } else {
        cmds.push(['zadd', this.keys.fieldIndex(slug, def.name), score, member])
      }
    }
    if (isSynced(def)) {
      cmds.push(['sadd', this.keys.dirty(slug, def.name), member])
    }
    return cmds
  }

  markDirty(slug: string, id: number | string, def: KVFieldDef): KVCommand[] {
    return isSynced(def) ? [['sadd', this.keys.dirty(slug, def.name), String(id)]] : []
  }

  /** The score an indexed `value` field contributes to its index. */
  scoreOf(def: KVFieldDef, value: unknown): null | number {
    if (value === null || value === undefined) {
      return null
    }
    if (def.kind === 'value' && def.type === 'date') {
      const ms = value instanceof Date ? value.getTime() : Date.parse(String(value))
      return Number.isNaN(ms) ? null : ms
    }
    return toNumber(value)
  }

  /** Reads the raw value of a KV field (batched). */
  async readField(
    slug: string,
    id: number | string,
    def: KVFieldDef,
    req?: Partial<PayloadRequest>,
  ): Promise<unknown> {
    const key = this.keys.field(slug, id, def.name)
    const overlay = this.overlay(req)
    if (overlay?.has(key)) {
      return overlay.get(key)
    }
    const ttl = 'cacheTTL' in def ? def.cacheTTL : undefined
    if (ttl) {
      const hit = this.cache.get(key)
      if (hit && hit.expires > Date.now()) {
        return hit.value
      }
    }
    const value = await this.readFieldFromKV(slug, id, def, key, req)
    if (def.kind === 'value') {
      this.rememberRead(req, key, value)
    }
    if (ttl) {
      this.cache.set(key, { expires: Date.now() + ttl * 1000, value })
      if (this.cache.size > 10_000) {
        // drop the oldest entries (Map keeps insertion order)
        for (const k of [...this.cache.keys()].slice(0, 1000)) {
          this.cache.delete(k)
        }
      }
    }
    return value
  }

  /** Per-process cache for fields with `cacheTTL` (invalidated by writes made through this process). */
  readonly cache = new Map<string, { expires: number; value: unknown }>()

  invalidate(key: string): void {
    this.cache.delete(key)
  }

  private async readFieldFromKV(
    slug: string,
    id: number | string,
    def: KVFieldDef,
    key: string,
    req?: Partial<PayloadRequest>,
  ): Promise<unknown> {
    let value: unknown
    switch (def.kind) {
      case 'counter': {
        const raw = toNumber(await this.batcher.load(['get', key]))
        value = raw
        break
      }
      case 'value': {
        const raw = await this.batcher.load(['get', key])
        value = raw === null || raw === undefined ? null : decodeValue(raw)
        break
      }
      case 'list': {
        const limit = def.readLimit ?? 10
        const raw = (await this.batcher.load(['lrange', key, 0, Math.max(0, limit - 1)])) as unknown[]
        value = raw?.length ? raw.map(decodeValue) : null
        break
      }
      case 'set': {
        if (def.expose === 'members') {
          const raw = (await this.batcher.load(['smembers', key])) as string[]
          value = raw?.length ? [...raw].sort() : null
        } else {
          // the index holds the member count (kept by the same atomic script as the set), so one
          // ZMSCORE answers the whole page; a missing entry means no members
          const n = def.index
            ? toNumber(await this.batcher.load(['zscore', this.keys.fieldIndex(slug, def.name), String(id)]))
            : toNumber(await this.batcher.load(['scard', key]))
          value = n ? n : null
        }
        break
      }
      default:
        return undefined
    }

    if (value === null && isSynced(def)) {
      const sync = 'sync' in def && typeof def.sync === 'object' ? def.sync : {}
      if (sync.hydrateOnMiss !== false) {
        const snap = this.snapshot(req, `${slug}:${id}:${snapshotName(def)}`)
        if (snap !== null && snap !== undefined) {
          // A pending (not yet synced) change means KV is authoritative and the value is empty on
          // purpose (cleared, last member removed): only a lost key is restored from the snapshot.
          const pending = await this.batcher.load(['sismember', this.keys.dirty(slug, def.name), String(id)])
          if (!Number(pending)) {
            await this.reseed(slug, id, def, snap)
            return this.readField(slug, id, def)
          }
        }
      }
    }

    if (value === null) {
      if (def.kind === 'counter') {
        return def.defaultValue ?? 0
      }
      if (def.kind === 'set') {
        return def.expose === 'members' ? [] : 0
      }
      if (def.kind === 'list') {
        return []
      }
      if (def.kind === 'value') {
        return def.defaultValue ?? null
      }
    }
    return value
  }

  /** Restores a missing KV value from its database snapshot (never overwrites a newer value). */
  async reseed(slug: string, id: number | string, def: KVFieldDef, snap: unknown): Promise<void> {
    const key = this.keys.field(slug, id, def.name)
    switch (def.kind) {
      case 'counter': {
        const n = toNumber(snap)
        if (n === null) {
          return
        }
        const [ok] = await this.driver.exec([['set', key, String(n), { nx: true }]])
        if (ok === 'OK' && def.index) {
          await this.driver.exec([['zadd', this.keys.fieldIndex(slug, def.name), n, String(id)]])
        }
        return
      }
      case 'value': {
        const [ok] = await this.driver.exec([['set', key, encodeValue(snap), { nx: true }]])
        const score = this.scoreOf(def, snap)
        if (ok === 'OK' && def.index && score !== null) {
          await this.driver.exec([['zadd', this.keys.fieldIndex(slug, def.name), score, String(id)]])
        }
        return
      }
      case 'list': {
        if (!Array.isArray(snap) || !snap.length) {
          return
        }
        const [exists] = await this.driver.exec([['exists', key]])
        if (!exists) {
          await this.driver.exec([['rpush', key, ...snap.map((item) => encodeValue(item))]])
        }
        return
      }
      case 'set': {
        if (!Array.isArray(snap) || !snap.length) {
          return
        }
        const [exists] = await this.driver.exec([['exists', key]])
        if (!exists) {
          const members = snap.map(String)
          const cmds: KVCommand[] = [['sadd', key, ...members]]
          if (def.index) {
            cmds.push(['zadd', this.keys.fieldIndex(slug, def.name), members.length, String(id)])
          }
          await this.driver.exec(cmds, { atomic: true })
        }
        return
      }
      default:
        return
    }
  }

  /** Full value used for write-behind snapshots (lists and sets are read completely). */
  snapshotCommand(slug: string, id: number | string, def: KVFieldDef): KVCommand | undefined {
    const key = this.keys.field(slug, id, def.name)
    switch (def.kind) {
      case 'counter':
      case 'value':
        return ['get', key]
      case 'list':
        return ['lrange', key, 0, -1]
      case 'set':
        return ['smembers', key]
      default:
        return undefined
    }
  }

  decodeSnapshot(def: KVFieldDef, raw: unknown): unknown {
    switch (def.kind) {
      case 'counter':
        return toNumber(raw)
      case 'value':
        return raw === null || raw === undefined ? null : decodeValue(raw)
      case 'list':
        return Array.isArray(raw) && raw.length ? raw.map(decodeValue) : null
      case 'set':
        return Array.isArray(raw) && raw.length ? [...raw].map(String).sort() : null
      default:
        return null
    }
  }

  /** Commands removing every KV key that belongs to a document. */
  cleanupCommands(slug: string, id: number | string): KVCommand[] {
    const defs = this.fields.get(slug)
    if (!defs) {
      return []
    }
    const cmds: KVCommand[] = []
    for (const def of defs.values()) {
      if (!['counter', 'list', 'set', 'value'].includes(def.kind)) {
        continue
      }
      cmds.push(['del', this.keys.field(slug, id, def.name)])
      if ('index' in def && def.index) {
        cmds.push(['zrem', this.keys.fieldIndex(slug, def.name), String(id)])
      }
      if (isSynced(def)) {
        cmds.push(['srem', this.keys.dirty(slug, def.name), String(id)])
      }
    }
    return cmds
  }

  /** Whether the collection uses numeric ids in the database. */
  numericIDs(slug: string): boolean {
    const collection = this.payload?.collections[slug as never] as
      | { customIDType?: string }
      | undefined
    if (collection?.customIDType) {
      return collection.customIDType === 'number'
    }
    return this.payload?.db.defaultIDType === 'number'
  }

  castID(slug: string, id: string): number | string {
    if (this.numericIDs(slug)) {
      const n = Number(id)
      return Number.isNaN(n) ? id : n
    }
    return id
  }
}

export const getService = (payloadOrConfig: { config?: { custom?: Record<string, unknown> }; custom?: Record<string, unknown> }): KVService => {
  const custom = payloadOrConfig.config?.custom ?? payloadOrConfig.custom
  const service = custom?.[PLUGIN_KEY] as KVService | undefined
  if (!service || typeof service !== 'object' || !('driver' in service)) {
    throw new Error('[payload-kv] the plugin is not installed on this Payload config')
  }
  return service
}
