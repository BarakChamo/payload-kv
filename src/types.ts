import type { Field, FieldAccess, FieldHook, PayloadRequest, Validate } from 'payload'

import type { KVDriver } from './drivers/types.js'
import type { Duration } from './utils/duration.js'

export type { Duration } from './utils/duration.js'

export const PLUGIN_KEY = 'payload-kv'
export const CUSTOM_FIELD_KEY = 'payloadKV'
export const CONTEXT_SYNC = 'payloadKV:sync'

export type KVWriteOp = 'add' | 'clear' | 'incr' | 'push' | 'remove' | 'set' | 'toggle'

export type KVWriteAccessArgs = {
	/** @description The document id the KV field belongs to. */
	id: number | string
	/** @description Collection slug. */
	collection: string
	field: string
	op: KVWriteOp
	req: PayloadRequest
	value?: unknown
}

/**
 * @description Who may change a KV field through the atomic API (`incr`, `push`, `toggle`, ...).
 * Defaults to the collection's `update` access.
 */
export type KVWriteAccess = (args: KVWriteAccessArgs) => boolean | Promise<boolean>

export type KVSyncOptions = {
	/** @description Name of the stored snapshot field. Defaults to `{name}Snapshot`. */
	field?: string
	/** @description When the KV key is missing, serve (and re-seed) the snapshot. Default `true`. */
	hydrateOnMiss?: boolean
	/** @description For kvSet: snapshot the `'members'` (default) or only the `'count'` (see docs). */
	mode?: 'count' | 'members'
}

type KVFieldCommon = {
	/** @description Field-level read access (Payload semantics). */
	access?: { read?: FieldAccess }
	admin?: Record<string, unknown>
	/** @description Extra data for your own code, merged into the field's `custom`. */
	custom?: Record<string, unknown>
	/** @description Hide the field from the admin UI and API responses (Payload's `hidden`). */
	hidden?: boolean
	/** @description Field hooks. `afterRead` hooks receive the KV value. */
	hooks?: KVFieldHooks
	/** @description Maintain a sorted-set index so the field can be used in `where` and `sort`. */
	index?: boolean
	label?: false | Record<string, string> | string
	name: string
	/**
	 * @description Cache reads of this field in process memory (e.g. `1` or `'5s'` for hot pages).
	 * Writes made through this process invalidate the entry; writes from other instances are seen
	 * after the TTL. Off by default.
	 */
	cacheTTL?: Duration
	/** @description Keep a periodically-synced snapshot in a real database column (write-behind). */
	sync?: boolean | KVSyncOptions
	/**
	 * @description Who may use the atomic API on this field. Defaults to the collection's `update`
	 * access.
	 */
	writeAccess?: KVWriteAccess
}

export type KVFieldHooks = {
	afterChange?: FieldHook[]
	afterRead?: FieldHook[]
	beforeChange?: FieldHook[]
	beforeValidate?: FieldHook[]
}

export type KVCounterFieldOptions = KVFieldCommon & {
	/** @description Value reported when the key does not exist. Default `0`. */
	defaultValue?: number
	/** @description Allow fractional increments (INCRBYFLOAT). */
	float?: boolean
	/** @description Clamp results (applied after increment; requires an extra command). */
	max?: number
	min?: number
}

export type KVValueType =
	| 'checkbox'
	| 'date'
	| 'email'
	| 'json'
	| 'number'
	| 'select'
	| 'text'
	| 'textarea'

export type KVValueFieldOptions = Omit<KVFieldCommon, 'access'> & {
	/** @description Field access (Payload semantics). `create`/`update` apply to document writes. */
	access?: { create?: FieldAccess; read?: FieldAccess; update?: FieldAccess }
	defaultValue?: unknown
	/** @description `hasMany` for `select` values. */
	hasMany?: boolean
	/** @description Options for `type: 'select'`. */
	options?: ({ label: string; value: string } | string)[]
	/** @description Require a value when the document is created or updated. */
	required?: boolean
	/**
	 * @description Expire the value (seconds, or `'15m'`, `'1h'`, `'7d'`...). Not combinable with
	 * `index`.
	 */
	ttl?: Duration
	type: KVValueType
	/** @description Payload field validation, run on document create/update. */
	validate?: Validate
}

export type KVListFieldOptions = KVFieldCommon & {
	/** @description Fields of each list item. */
	fields: Field[]
	/** @description Cap the list length (oldest items are trimmed). Default 1000. */
	max?: number
	/** @description How many of the newest items are returned when a document is read. Default 10. */
	readLimit?: number
}

export type KVSetFieldOptions = KVFieldCommon & {
	/**
	 * @description What the field returns when a document is read: the member count (default) or the
	 * members.
	 */
	expose?: 'count' | 'members'
}

export type KVSetHasFieldOptions = {
	access?: KVFieldCommon['access']
	admin?: Record<string, unknown>
	label?: KVFieldCommon['label']
	name: string
	/** @description Name of the `kvSet` field (same collection) to check the current user against. */
	set: string
}

export type KVRefFieldOptions = {
	admin?: Record<string, unknown>
	hasMany?: boolean
	label?: KVFieldCommon['label']
	name: string
	/** @description The KV collection slug. */
	relationTo: string
	required?: boolean
}

export type KVJoinFieldOptions = {
	admin?: Record<string, unknown>
	/** @description KV collection slug to look up. */
	collection: string
	label?: KVFieldCommon['label']
	/** @description Max related docs returned. Default 10. */
	limit?: number
	name: string
	/**
	 * @description Field on the KV collection that references this document (must be
	 * equality-indexed).
	 */
	on: string
	/** @description Sort applied to related docs (any KV-collection sort). Default `-createdAt`. */
	sort?: string
}

/** @description Durations resolved to seconds, as stored on the field. */
type Resolved<T> = Omit<T, 'cacheTTL' | 'custom' | 'hooks' | 'ttl' | 'validate'> & {
	cacheTTL?: number
	ttl?: number
}

export type KVFieldDef =
	| ({ kind: 'counter' } & Resolved<KVCounterFieldOptions>)
	| ({ kind: 'join' } & KVJoinFieldOptions)
	| ({ kind: 'list' } & Resolved<Omit<KVListFieldOptions, 'fields'>>)
	| ({ kind: 'ref' } & KVRefFieldOptions)
	| ({ kind: 'set' } & Resolved<KVSetFieldOptions>)
	| ({ kind: 'setHas' } & KVSetHasFieldOptions)
	| ({ kind: 'value' } & Resolved<Omit<KVValueFieldOptions, 'hasMany' | 'options' | 'required'>>)

export type KVCollectionOptions = {
	/**
	 * @description Fields to index (equality index for text/select/checkbox/relationship, range index
	 * for number/date).
	 */
	indexes?: string[]
	/**
	 * @description Refuse queries that would scan more than this many documents without an index.
	 * Default 10000.
	 */
	maxScan?: number
	/**
	 * @description Restart a duration `ttl` from "now" whenever the document is updated (sessions,
	 * presence).
	 */
	refreshTTLOnUpdate?: boolean
	/**
	 * @description Expire documents. A duration (`900`, `'15m'`, `'7d'`) counts from creation and adds an editable
	 * `expiresAt` field; `{ field }` uses one of your date fields as the absolute expiry.
	 */
	ttl?: { field: string } | Duration
}

export type KVPluginOptions = {
	/** @description Also back Payload's built-in `payload.kv` store with this driver. Default `false`. */
	builtinKV?: boolean
	/** @description Root KV collections, by slug (or `custom: { kv }` on the collection). */
	collections?: Record<string, KVCollectionOptions | true>
	/** @description Disable the plugin, keeping the schema stable (KV fields resolve to defaults). */
	disabled?: boolean
	/**
	 * @description Where KV data lives. Defaults to Upstash / Vercel KV when `UPSTASH_REDIS_REST_URL` +
	 * `UPSTASH_REDIS_REST_TOKEN` (or `KV_REST_API_URL` + `KV_REST_API_TOKEN`) are set; otherwise to
	 * the in-memory driver outside production (with a warning). Required in production.
	 */
	driver?: KVDriver
	/** @description Expose REST endpoints for the atomic API. Default `true`. */
	endpoints?: boolean
	/** @description Add GraphQL mutations for the atomic API. Default `true`. */
	graphQL?: boolean
	/**
	 * @description Register the sync / prune job tasks (adds Payload's jobs collection). `false`: run
	 * `getKV(payload).sync()` / `.prune()` or `/api/_kv/*` yourself; not with `sync.schedule`.
	 * Default `true`.
	 */
	jobs?: boolean
	/**
	 * @description Allow counters, lists, sets and indexes on drivers without atomic operations (Cloudflare KV).
	 * Concurrent writes may be lost.
	 */
	allowNonAtomic?: boolean
	/** @description Key prefix. Default `pkv`. */
	prefix?: string | undefined
	query?: {
		/** @description Max ids an index condition may resolve to before the query is refused. Default 10000. */
		maxIndexIds?: number
		/** @description Max candidate documents when sorting by a KV field. Default 10000. */
		maxSortCandidates?: number
		/**
		 * @description When a KV condition matches more documents than this, the query is answered "database first"
		 * (fetch matching ids from the database, filter by KV scores) instead of sending a huge
		 * `id IN (...)` list. Default 1000.
		 */
		inListThreshold?: number
	}
	/**
	 * @description Check that the document exists before atomic operations (one database read). Default `true`.
	 * Always on when access is enforced (REST / `overrideAccess: false`).
	 */
	verifyDocuments?: boolean | { cacheTTL?: Duration }
	/**
	 * @description Skip KV fields while Payload loads the authenticated user (it runs a full
	 * `findByID` on every authenticated request). `req.user`, login and `/me` responses then omit KV
	 * fields of auth collections. `'local'` also skips Local API reads of auth collections with
	 * `overrideAccess` and no user (Better Auth sessions). Per call, `context: { skipKV }` forces
	 * either way. Default `true`.
	 */
	skipKVOnAuth?: boolean | 'local'
	sync?: {
		/** @description Documents per sync batch. Default 500. */
		batchSize?: number
		/**
		 * @description Job queue the scheduled sync runs on. Default `'default'`, the queue Payload's `jobs.autoRun`
		 * and `/api/payload-jobs/run` process unless told otherwise.
		 */
		queue?: string
		/** @description Cron expression to run the sync job via Payload's job scheduler. */
		schedule?: string
		/** @description Parallel database updates while syncing. Default 10. */
		concurrency?: number
		/** @description Bearer secret for `/api/_kv/sync`. Defaults to `CRON_SECRET`. */
		secret?: string
	}
}

/** @description Plugin options with the driver resolved (from `driver` or the environment). */
export type ResolvedKVPluginOptions = KVPluginOptions & { driver: KVDriver }

export type ResolvedKVCollection = {
	indexes: { field: string; type: 'eq' | 'range' }[]
	/** @description Reverse-lookup indexes for kvJoin fields: one sorted set per referenced value. */
	joins: { desc: boolean; on: string; sort: string }[]
	maxScan: number
	refreshTTLOnUpdate: boolean
	slug: string
	ttl?: { field: string; seconds?: number | undefined } | undefined
}

declare module 'payload' {
	// oxlint-disable-next-line typescript/consistent-type-definitions -- merges into Payload's interface; a type alias can't
	interface CollectionCustom {
		/** @description Store this collection in KV instead of the database (payload-kv). */
		kv?: KVCollectionOptions | true
	}
}
