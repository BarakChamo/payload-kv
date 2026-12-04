import type { Field, FieldAccess, FieldHook, PayloadRequest, Validate } from 'payload'

import type { KVDriver } from './drivers/types.js'
import type { Duration } from './utils/duration.js'

export type { Duration } from './utils/duration.js'

export const PLUGIN_KEY = 'payload-kv'
export const CUSTOM_FIELD_KEY = 'payloadKV'
export const CONTEXT_SYNC = 'payloadKV:sync'

export type KVWriteOp = 'add' | 'clear' | 'incr' | 'push' | 'remove' | 'set' | 'toggle'

export type KVWriteAccessArgs = {
  /** The document id the KV field belongs to. */
  id: number | string
  /** Collection slug. */
  collection: string
  field: string
  op: KVWriteOp
  req: PayloadRequest
  value?: unknown
}

/**
 * Who may change a KV field through the atomic API (`incr`, `push`, `toggle`, ...).
 * Defaults to the collection's `update` access.
 */
export type KVWriteAccess = (args: KVWriteAccessArgs) => boolean | Promise<boolean>

export type KVSyncOptions = {
  /** Name of the stored snapshot field. Defaults to `{name}Snapshot`. */
  field?: string
  /** When the KV key is missing, serve (and re-seed) the snapshot. Default `true`. */
  hydrateOnMiss?: boolean
}

type KVFieldCommon = {
  /** Field-level read access (Payload semantics). */
  access?: { read?: FieldAccess }
  admin?: Record<string, unknown>
  /** Extra data for your own code, merged into the field's `custom`. */
  custom?: Record<string, unknown>
  /** Hide the field from the admin UI and API responses (Payload's `hidden`). */
  hidden?: boolean
  /** Field hooks. `afterRead` hooks receive the KV value. */
  hooks?: KVFieldHooks
  /** Maintain a sorted-set index so the field can be used in `where` and `sort`. */
  index?: boolean
  label?: false | Record<string, string> | string
  name: string
  /**
   * Cache reads of this field in process memory (e.g. `1` or `'5s'` for hot pages).
   * Writes made through this process invalidate the entry; writes from other instances are seen
   * after the TTL. Off by default.
   */
  cacheTTL?: Duration
  /** Keep a periodically-synced snapshot in a real database column (write-behind). */
  sync?: boolean | KVSyncOptions
  /** Who may use the atomic API on this field. Defaults to the collection's `update` access. */
  writeAccess?: KVWriteAccess
}

export type KVFieldHooks = {
  afterChange?: FieldHook[]
  afterRead?: FieldHook[]
  beforeChange?: FieldHook[]
  beforeValidate?: FieldHook[]
}

export type KVCounterFieldOptions = KVFieldCommon & {
  /** Value reported when the key does not exist. Default `0`. */
  defaultValue?: number
  /** Allow fractional increments (INCRBYFLOAT). */
  float?: boolean
  /** Clamp results (applied after increment; requires an extra command). */
  max?: number
  min?: number
}

export type KVValueType = 'checkbox' | 'date' | 'email' | 'json' | 'number' | 'select' | 'text' | 'textarea'

export type KVValueFieldOptions = Omit<KVFieldCommon, 'access'> & {
  /** Field access (Payload semantics). `create`/`update` apply to document writes. */
  access?: { create?: FieldAccess; read?: FieldAccess; update?: FieldAccess }
  defaultValue?: unknown
  /** `hasMany` for `select` values. */
  hasMany?: boolean
  /** Options for `type: 'select'`. */
  options?: ({ label: string; value: string } | string)[]
  /** Require a value when the document is created or updated. */
  required?: boolean
  /** Expire the value (seconds, or `'15m'`, `'1h'`, `'7d'`...). Not combinable with `index`. */
  ttl?: Duration
  type: KVValueType
  /** Payload field validation, run on document create/update. */
  validate?: Validate
}

export type KVListFieldOptions = KVFieldCommon & {
  /** Fields of each list item. */
  fields: Field[]
  /** Cap the list length (oldest items are trimmed). Default 1000. */
  max?: number
  /** How many of the newest items are returned when a document is read. Default 10. */
  readLimit?: number
}

export type KVSetFieldOptions = KVFieldCommon & {
  /** What the field returns when a document is read: the member count (default) or the members. */
  expose?: 'count' | 'members'
}

export type KVSetHasFieldOptions = {
  access?: KVFieldCommon['access']
  admin?: Record<string, unknown>
  label?: KVFieldCommon['label']
  name: string
  /** Name of the `kvSet` field (same collection) to check the current user against. */
  set: string
}

export type KVRefFieldOptions = {
  admin?: Record<string, unknown>
  hasMany?: boolean
  label?: KVFieldCommon['label']
  name: string
  /** The KV collection slug. */
  relationTo: string
  required?: boolean
}

export type KVJoinFieldOptions = {
  admin?: Record<string, unknown>
  /** KV collection slug to look up. */
  collection: string
  label?: KVFieldCommon['label']
  /** Max related docs returned. Default 10. */
  limit?: number
  name: string
  /** Field on the KV collection that references this document (must be equality-indexed). */
  on: string
  /** Sort applied to related docs (any KV-collection sort). Default `-createdAt`. */
  sort?: string
}

/** Durations resolved to seconds, as stored on the field. */
type Resolved<T> = Omit<T, 'cacheTTL' | 'custom' | 'hooks' | 'ttl' | 'validate'> & { cacheTTL?: number; ttl?: number }

export type KVFieldDef =
  | ({ kind: 'counter' } & Resolved<KVCounterFieldOptions>)
  | ({ kind: 'join' } & KVJoinFieldOptions)
  | ({ kind: 'list' } & Resolved<Omit<KVListFieldOptions, 'fields'>>)
  | ({ kind: 'ref' } & KVRefFieldOptions)
  | ({ kind: 'set' } & Resolved<KVSetFieldOptions>)
  | ({ kind: 'setHas' } & KVSetHasFieldOptions)
  | ({ kind: 'value' } & Resolved<Omit<KVValueFieldOptions, 'hasMany' | 'options' | 'required'>>)

export type KVCollectionOptions = {
  /** Fields to index (equality index for text/select/checkbox/relationship, range index for number/date). */
  indexes?: string[]
  /** Refuse queries that would scan more than this many documents without an index. Default 10000. */
  maxScan?: number
  /** Restart a duration `ttl` from "now" whenever the document is updated (sessions, presence). */
  refreshTTLOnUpdate?: boolean
  /**
   * Expire documents. A duration (`900`, `'15m'`, `'7d'`) counts from creation and adds an editable
   * `expiresAt` field; `{ field }` uses one of your date fields as the absolute expiry.
   */
  ttl?: { field: string } | Duration
}

export type KVPluginOptions = {
  /** Also back Payload's built-in `payload.kv` store with this driver. Default `false`. */
  builtinKV?: boolean
  /** Root KV collections, by slug. Collections can also opt in with `custom: { kv: true | {...} }`. */
  collections?: Record<string, KVCollectionOptions | true>
  /** Disable the plugin while keeping the schema stable (KV fields resolve to defaults). */
  disabled?: boolean
  /**
   * Where KV data lives. Defaults to Upstash / Vercel KV when `UPSTASH_REDIS_REST_URL` +
   * `UPSTASH_REDIS_REST_TOKEN` (or `KV_REST_API_URL` + `KV_REST_API_TOKEN`) are set; otherwise to
   * the in-memory driver outside production (with a warning). Required in production.
   */
  driver?: KVDriver
  /** Expose REST endpoints for the atomic API. Default `true`. */
  endpoints?: boolean
  /** Add GraphQL mutations for the atomic API. Default `true`. */
  graphQL?: boolean
  /**
   * Allow counters, lists, sets and indexes on drivers without atomic operations (Cloudflare KV).
   * Concurrent writes may be lost.
   */
  allowNonAtomic?: boolean
  /** Key prefix. Default `pkv`. */
  prefix?: string
  query?: {
    /** Max ids an index condition may resolve to before the query is refused. Default 10000. */
    maxIndexIds?: number
    /** Max candidate documents when sorting by a KV field. Default 10000. */
    maxSortCandidates?: number
    /**
     * When a KV condition matches more documents than this, the query is answered "database first"
     * (fetch matching ids from the database, filter by KV scores) instead of sending a huge
     * `id IN (...)` list. Default 1000.
     */
    inListThreshold?: number
  }
  /**
   * Check that the document exists before atomic operations (one database read). Default `true`.
   * Always on when access is enforced (REST / `overrideAccess: false`).
   */
  verifyDocuments?: boolean | { cacheTTL?: Duration }
  /**
   * Skip KV fields while Payload loads the authenticated user (it runs a full `findByID` on every
   * authenticated request). `req.user`, login and `/me` responses then omit KV fields of auth
   * collections. Default `true`.
   */
  skipKVOnAuth?: boolean
  sync?: {
    /** Documents per sync batch. Default 500. */
    batchSize?: number
    /**
     * Job queue the scheduled sync runs on. Default `'default'`, the queue Payload's `jobs.autoRun`
     * and `/api/payload-jobs/run` process unless told otherwise.
     */
    queue?: string
    /** Cron expression to run the sync job via Payload's job scheduler (e.g. every 5 minutes). */
    schedule?: string
    /** Parallel database updates while syncing. Default 10. */
    concurrency?: number
    /** Secret accepted by `POST /api/_kv/sync` as `Authorization: Bearer <secret>`. Defaults to `CRON_SECRET`. */
    secret?: string
  }
}

/** Plugin options with the driver resolved (from `driver` or the environment). */
export type ResolvedKVPluginOptions = KVPluginOptions & { driver: KVDriver }

export type ResolvedKVCollection = {
  indexes: { field: string; type: 'eq' | 'range' }[]
  /** Reverse-lookup indexes for kvJoin fields: one sorted set per referenced value. */
  joins: { desc: boolean; on: string; sort: string }[]
  maxScan: number
  refreshTTLOnUpdate: boolean
  slug: string
  ttl?: { field: string; seconds?: number }
}

declare module 'payload' {
  interface CollectionCustom {
    /** Store this collection in KV instead of the database (payload-kv). */
    kv?: KVCollectionOptions | true
  }
}
