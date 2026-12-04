import type {
  CollectionAfterDeleteHook,
  CollectionAfterOperationHook,
  CollectionBeforeChangeHook,
  CollectionBeforeOperationHook,
  CollectionConfig,
  Config,
  Field,
  FieldHook,
  PayloadRequest,
  TaskConfig,
  Where,
} from 'payload'

import { ValidationError } from 'payload'

import type { KVCollectionStore } from './collections/store.js'
import type { KVDriver } from './drivers/types.js'
import type { KVFieldDef, KVPluginOptions, ResolvedKVCollection, ResolvedKVPluginOptions } from './types.js'

import { wrapDatabaseAdapter } from './adapter.js'
import { collectionEndpoints, rootEndpoints } from './api/endpoints.js'
import { kvMutations } from './api/graphql.js'
import { getKV } from './api/ops.js'
import { payloadKVAdapter } from './builtin.js'
import { parseSort } from './collections/where.js'
import { memoryDriver } from './drivers/memory.js'
import { decodeValue } from './drivers/types.js'
import { upstashDriver } from './drivers/upstash.js'
import { getKVFieldDef, isSynced, refStorageName, snapshotName } from './fields.js'
import { applyQueryState, AttachedQuery, type CountState, SORT_STATE, type SortState } from './query/attached.js'
import { type FieldRegistry, KVService } from './service.js'
import { CONTEXT_SYNC, PLUGIN_KEY } from './types.js'
import { resolveCollectionAccess } from './utils/access.js'
import { toSeconds } from './utils/duration.js'
import { payloadMajorVersion } from './utils/version.js'
import { ulid } from './utils/ulid.js'

const fail = (message: string): never => {
  throw new Error(`[payload-kv] ${message}`)
}

type AnyField = Record<string, any>

const RANGE_TYPES = new Set(['date', 'number'])

/**
 * Applies `fn` to every field reachable without crossing a named data container (top-level,
 * rows, collapsibles, unnamed tabs). Calls `nested` for KV fields found inside named containers.
 */
const mapTopLevel = (fields: Field[], fn: (field: AnyField) => AnyField, nested: (field: AnyField, path: string) => void, path = ''): Field[] =>
  fields.map((field) => {
    const f = field as AnyField
    if (getKVFieldDef(f)) {
      return fn(f) as Field
    }
    if (f.type === 'row' || f.type === 'collapsible' || (f.type === 'group' && !f.name)) {
      return { ...f, fields: mapTopLevel(f.fields, fn, nested, path) } as Field
    }
    if (f.type === 'tabs') {
      return {
        ...f,
        tabs: f.tabs.map((tab: AnyField) =>
          tab.name
            ? (scanNested(tab.fields, nested, `${path}${tab.name}.`), tab)
            : { ...tab, fields: mapTopLevel(tab.fields, fn, nested, path) },
        ),
      } as Field
    }
    if (f.type === 'group' || f.type === 'array' || f.type === 'blocks') {
      scanNested(f.type === 'blocks' ? f.blocks.flatMap((b: AnyField) => b.fields ?? []) : f.fields, nested, `${path}${f.name}.`)
      return field
    }
    return fn(f) as Field
  })

const scanNested = (fields: Field[] | undefined, nested: (field: AnyField, path: string) => void, path: string) => {
  for (const field of fields ?? []) {
    const f = field as AnyField
    if (getKVFieldDef(f)) {
      nested(f, `${path}${f.name}`)
    }
    if (Array.isArray(f.fields)) {
      scanNested(f.fields, nested, f.name ? `${path}${f.name}.` : path)
    }
    if (Array.isArray(f.tabs)) {
      for (const tab of f.tabs) {
        scanNested(tab.fields, nested, tab.name ? `${path}${tab.name}.` : path)
      }
    }
    if (Array.isArray(f.blocks)) {
      for (const block of f.blocks) {
        scanNested(block.fields, nested, `${path}${f.name}.`)
      }
    }
  }
}

const collectTopLevel = (fields: Field[]): AnyField[] => {
  const out: AnyField[] = []
  mapTopLevel(
    fields,
    (f) => {
      out.push(f)
      return f
    },
    () => undefined,
  )
  return out
}

const resolveKVCollection = (collection: CollectionConfig, raw: KVPluginOptions['collections'] extends infer T ? T extends Record<string, infer V> ? V : never : never): ResolvedKVCollection => {
  const opts = raw === true ? {} : (raw ?? {})
  const top = collectTopLevel(collection.fields)
  const byName = new Map(top.filter((f) => f.name).map((f) => [f.name as string, f]))
  const indexes = new Map<string, 'eq' | 'range'>()
  const typeOf = (path: string): string | undefined => {
    if (path === 'createdAt' || path === 'updatedAt') {
      return 'date'
    }
    const [head] = path.split('.')
    return byName.get(head!)?.type
  }
  for (const field of top) {
    if (field.name && field.name !== 'id' && (field.index || field.unique)) {
      indexes.set(field.name, RANGE_TYPES.has(field.type) ? 'range' : 'eq')
    }
  }
  for (const path of opts.indexes ?? []) {
    const type = typeOf(path)
    if (!type) {
      fail(`KV collection "${collection.slug}" indexes unknown field "${path}"`)
    }
    indexes.set(path, RANGE_TYPES.has(type!) ? 'range' : 'eq')
  }
  let ttl: ResolvedKVCollection['ttl']
  if (typeof opts.ttl === 'number' || typeof opts.ttl === 'string') {
    const seconds = toSeconds(opts.ttl, `KV collection "${collection.slug}": ttl`)
    if (!(seconds > 0)) {
      fail(`KV collection "${collection.slug}": ttl must be a positive duration`)
    }
    ttl = { field: 'expiresAt', seconds }
  } else if (opts.ttl && typeof opts.ttl === 'object') {
    const f = byName.get(opts.ttl.field)
    if (!f || f.type !== 'date') {
      fail(`KV collection "${collection.slug}": ttl.field "${opts.ttl.field}" must be a top-level date field`)
    }
    ttl = { field: opts.ttl.field }
  }
  return {
    indexes: [...indexes.entries()].map(([field, type]) => ({ type, field })),
    joins: [],
    maxScan: opts.maxScan ?? 10_000,
    refreshTTLOnUpdate: Boolean(opts.refreshTTLOnUpdate),
    slug: collection.slug,
    ttl,
  }
}

const env = (name: string): string | undefined => (typeof process !== 'undefined' ? process.env?.[name] : undefined)

const NO_DRIVER =
  '[payload-kv] No KV driver: pass `driver` (upstashDriver(), vercelKVDriver(), cloudflareKVDriver(...)) or set UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL + KV_REST_API_TOKEN).'

/** Stands in when no driver is configured outside development: config loads, every KV operation fails. */
const unconfiguredDriver = (): KVDriver => ({
  capabilities: { atomic: true, consistency: 'strong', minTTLSeconds: 1 },
  exec: () => Promise.reject(new Error(NO_DRIVER)),
  keys: () => Promise.reject(new Error(NO_DRIVER)),
  name: 'unconfigured',
})

/**
 * The configured driver, or one picked from the environment: Upstash / Vercel KV when their REST
 * credentials are set; the in-memory driver in development and tests; otherwise a driver that fails
 * on use (so builds and type generation still work, but nothing silently keeps data in memory).
 */
const resolveDriver = (options: KVPluginOptions): KVDriver | undefined => {
  if (options.driver || options.disabled) {
    return options.driver
  }
  const complete = (prefix: string) => Boolean(env(`${prefix}_URL`) && env(`${prefix}_TOKEN`))
  if (complete('UPSTASH_REDIS_REST') || complete('KV_REST_API')) {
    return upstashDriver()
  }
  if (env('NODE_ENV') === 'development' || env('NODE_ENV') === 'test') {
    if (!warnedMemory) {
      warnedMemory = true
      console.warn(
        '[payload-kv] No `driver` and no UPSTASH_REDIS_REST_URL / KV_REST_API_URL set: using the in-memory driver. KV data is lost on restart and not shared between processes.',
      )
    }
    return memoryDriver()
  }
  return unconfiguredDriver()
}
let warnedMemory = false

const hasField = (fields: Field[], name: string) => collectTopLevel(fields).some((f) => f.name === name)

const containsJoinOrLocalized = (fields: Field[] | undefined): string | undefined => {
  for (const field of fields ?? []) {
    const f = field as AnyField
    if (f.type === 'join') {
      return `join field "${f.name}"`
    }
    if (f.localized) {
      return `localized field "${f.name}"`
    }
    const nested =
      containsJoinOrLocalized(f.fields) ??
      (f.tabs as AnyField[] | undefined)?.map((t) => containsJoinOrLocalized(t.fields)).find(Boolean) ??
      (f.blocks as AnyField[] | undefined)?.map((b) => containsJoinOrLocalized(b.fields)).find(Boolean)
    if (nested) {
      return nested
    }
  }
  return undefined
}

/** Fields (outside KV collections) that would make the database reference a KV collection. */
const findReferences = (fields: Field[] | undefined, kvSlugs: Set<string>, path: string, out: string[]) => {
  for (const field of fields ?? []) {
    const f = field as AnyField
    const targets = f.type === 'join' ? [f.collection].flat() : [f.relationTo].flat()
    if (
      (f.type === 'relationship' || f.type === 'upload' || f.type === 'join') &&
      !f.virtual &&
      targets.some((t: string) => kvSlugs.has(t))
    ) {
      out.push(`${path}${f.name}`)
    }
    findReferences(f.fields, kvSlugs, f.name ? `${path}${f.name}.` : path, out)
    for (const tab of (f.tabs as AnyField[]) ?? []) {
      findReferences(tab.fields, kvSlugs, tab.name ? `${path}${tab.name}.` : path, out)
    }
    for (const block of (f.blocks as AnyField[]) ?? []) {
      findReferences(block.fields, kvSlugs, `${path}${f.name}.`, out)
    }
  }
}

const forceSelect = (collection: AnyField, forced: Record<string, true>) => {
  if (!Object.keys(forced).length) {
    return
  }
  if (payloadMajorVersion() === 3) {
    collection.forceSelect = { ...(collection.forceSelect ?? {}), ...forced }
  } else {
    const previous = collection.select as ((args: AnyField) => unknown) | undefined
    collection.select = (args: { select?: Record<string, unknown> }) => {
      const base = (previous ? previous(args) : args.select) as Record<string, unknown> | undefined
      if (!base || Object.values(base).some((v) => v === false)) {
        return base ?? undefined
      }
      return { ...base, ...forced }
    }
  }
}

/**
 * payload-kv: KV-backed fields (counters, feeds, sets, TTL values) on database documents, and
 * whole collections stored in KV — all through Payload's normal APIs.
 */
export const kvPlugin =
  (pluginOptions: KVPluginOptions = {}) =>
  (incoming: Config): Config => {
    const verify = pluginOptions.verifyDocuments
    const options = {
      ...pluginOptions,
      driver: resolveDriver(pluginOptions),
      ...(typeof verify === 'object' ? { verifyDocuments: { cacheTTL: toSeconds(verify.cacheTTL, 'verifyDocuments.cacheTTL') } } : {}),
    } as ResolvedKVPluginOptions
    const config: Config = { ...incoming }
    let collections = [...(config.collections ?? [])]

    // ------------------------------------------------------------------
    // 1. KV collections
    // ------------------------------------------------------------------
    const kvCollections = new Map<string, ResolvedKVCollection>()
    const requested = new Map<string, unknown>(Object.entries(options.collections ?? {}))
    for (const c of collections) {
      const custom = (c.custom as Record<string, unknown> | undefined)?.kv
      if (custom && !requested.has(c.slug)) {
        requested.set(c.slug, custom)
      }
    }
    for (const slug of requested.keys()) {
      if (!collections.some((c) => c.slug === slug)) {
        fail(`KV collection "${slug}" is not in config.collections`)
      }
    }
    const kvSlugs = new Set(requested.keys())

    if (!options.disabled) {
      collections = collections.map((original) => {
        if (!kvSlugs.has(original.slug)) {
          return original
        }
        const c: CollectionConfig = { ...original, fields: [...original.fields] }
        if (c.versions) {
          fail(`KV collection "${c.slug}" cannot use versions/drafts`)
        }
        if (c.auth) {
          fail(`KV collection "${c.slug}" cannot be an auth collection`)
        }
        if (c.upload) {
          fail(`KV collection "${c.slug}" cannot be an upload collection`)
        }
        const unsupported = containsJoinOrLocalized(c.fields)
        if (unsupported) {
          fail(`KV collection "${c.slug}" cannot contain a ${unsupported}`)
        }
        if (collectTopLevel(c.fields).some((f) => getKVFieldDef(f))) {
          fail(`KV collection "${c.slug}" cannot contain kv* fields (its documents already live in KV)`)
        }
        const raw = requested.get(c.slug) as KVPluginOptions['collections'] extends Record<string, infer V> | undefined ? V : never
        const rawTTL = (raw as { ttl?: unknown })?.ttl
        if ((typeof rawTTL === 'number' || typeof rawTTL === 'string') && !hasField(c.fields, 'expiresAt')) {
          c.fields.push({
            name: 'expiresAt',
            type: 'date',
            admin: { date: { pickerAppearance: 'dayAndTime' }, description: 'Removed automatically after this time.', position: 'sidebar' },
            index: true,
          })
        }
        if (!hasField(c.fields, 'id')) {
          c.fields.unshift({
            name: 'id',
            type: 'text',
            admin: { hidden: true },
            hooks: {
              beforeValidate: [({ operation, value }) => (operation === 'create' && !value ? ulid() : value)],
            },
          })
        }
        c.lockDocuments = false
        // Payload 4 enables versions by default; KV collections have no version storage
        c.versions = false
        const resolved = resolveKVCollection(c, raw)
        kvCollections.set(c.slug, resolved)
        c.custom = { ...c.custom, [PLUGIN_KEY]: { kvCollection: true } }
        return c
      })
    }

    // ------------------------------------------------------------------
    // 2. KV fields on database collections
    // ------------------------------------------------------------------
    const registry: FieldRegistry = new Map()
    const atomic = options.driver?.capabilities.atomic ?? true
    const requireAtomic = (what: string) => {
      if (!atomic && !options.allowNonAtomic) {
        fail(`${what} needs atomic operations, which the ${options.driver.name} driver lacks; set allowNonAtomic: true to accept lost updates`)
      }
    }

    // pass 1: collect defs, validate
    for (const c of collections) {
      const defs = new Map<string, KVFieldDef>()
      mapTopLevel(
        c.fields,
        (f) => {
          const def = getKVFieldDef(f)
          if (def) {
            if (defs.has(def.name)) {
              fail(`duplicate KV field "${def.name}" on "${c.slug}"`)
            }
            defs.set(def.name, def)
          }
          return f
        },
        (_f, path) => fail(`KV field "${path}" on "${c.slug}" must be top-level (or inside rows/collapsibles/unnamed tabs)`),
      )
      if (!defs.size) {
        continue
      }
      if (kvSlugs.has(c.slug)) {
        continue
      }
      for (const def of defs.values()) {
        const where = `${c.slug}.${def.name}`
        if (def.kind === 'counter' || def.kind === 'list' || def.kind === 'set') {
          requireAtomic(`${def.kind} field "${where}"`)
        }
        if ('index' in def && def.index) {
          requireAtomic(`indexed field "${where}"`)
          const indexable =
            def.kind === 'counter' ||
            (def.kind === 'set' && def.expose !== 'members') ||
            (def.kind === 'value' && (def.type === 'number' || def.type === 'date'))
          if (!indexable) {
            fail(`"${where}": only counters, kvSet counts and number/date values can be indexed`)
          }
          if (def.kind === 'value' && def.ttl) {
            fail(`"${where}": a value with a ttl cannot be indexed`)
          }
        }
        if (def.kind === 'value' && def.ttl && isSynced(def)) {
          fail(`"${where}": a value with a ttl cannot be synced (the snapshot would bring expired values back)`)
        }
        if (def.kind === 'ref' && !kvSlugs.has(def.relationTo)) {
          fail(`kvRef "${where}" must point to a KV collection ("${def.relationTo}" is not one)`)
        }
        if (def.kind === 'join') {
          const target = kvCollections.get(def.collection)
          if (!target) {
            fail(`kvJoin "${where}" must point to a KV collection ("${def.collection}" is not one)`)
          }
          if (!target!.indexes.some((i) => i.field === def.on)) {
            target!.indexes.push({ type: 'eq', field: def.on })
          }
          const sort = parseSort(def.sort ?? '-createdAt')[0] ?? { desc: true, path: 'createdAt' }
          if (sort.path !== 'createdAt' && !target!.indexes.some((i) => i.field === sort.path && i.type === 'range')) {
            fail(`kvJoin "${where}": sort field "${sort.path}" must be a range-indexed (number/date) field of "${def.collection}"`)
          }
          if (!target!.joins.some((j) => j.on === def.on && j.sort === sort.path && j.desc === sort.desc)) {
            target!.joins.push({ desc: sort.desc, on: def.on, sort: sort.path })
          }
        }
        if (def.kind === 'setHas') {
          const set = defs.get(def.set)
          if (!set || set.kind !== 'set') {
            fail(`kvSetHas "${where}" must reference a kvSet field of "${c.slug}" ("${def.set}")`)
          }
        }
      }
      registry.set(c.slug, defs)
    }

    if (kvSlugs.size && !options.disabled) {
      const refs: string[] = []
      for (const c of collections) {
        if (!kvSlugs.has(c.slug)) {
          findReferences(c.fields, kvSlugs, `${c.slug}.`, refs)
        }
      }
      for (const g of config.globals ?? []) {
        findReferences(g.fields, kvSlugs, `${g.slug}.`, refs)
      }
      if (refs.length) {
        fail(
          `database fields cannot reference KV collections with relationship/upload/join fields: ${refs.join(', ')}. Use kvRef() / kvJoin() instead.`,
        )
      }
    }

    const service = new KVService(options, registry, kvCollections)

    // pass 2: wire hooks
    collections = collections.map((original) => {
      const defs = registry.get(original.slug)
      if (!defs) {
        return original
      }
      const slug = original.slug
      const c: AnyField = { ...original, hooks: { ...(original.hooks ?? {}) } }
      const extraFields: Field[] = []
      const forced: Record<string, true> = {}

      c.fields = mapTopLevel(
        original.fields,
        (f) => {
          const def = getKVFieldDef(f)
          if (!def) {
            return f
          }
          if (def.kind === 'ref') {
            const storage = refStorageName(def.name)
            extraFields.push({
              name: storage,
              type: 'text',
              admin: { disabled: true },
              hasMany: def.hasMany ?? false,
              hidden: true,
              index: true,
            } as Field)
            forced[storage] = true
            if (options.disabled) {
              return f
            }
            const refHook = readHook(service, slug, def)
            return { ...f, hooks: { ...(f.hooks ?? {}), afterRead: [refHook, ...(f.hooks?.afterRead ?? [])] } }
          }
          if (isSynced(def)) {
            const snap = snapshotName(def)
            extraFields.push({
              name: snap,
              type: def.kind === 'counter' ? 'number' : 'json',
              admin: { disabled: true },
              hidden: true,
            } as Field)
            forced[snap] = true
          }
          if (options.disabled) {
            return f
          }
          // first, so the field's own afterRead hooks see the KV value
          const hook = readHook(service, slug, def)
          const afterRead = [hook, ...(f.hooks?.afterRead ?? [])]
          if (def.kind === 'value') {
            // last: what the document shows (after the field's own hooks) is what an unchanged save
            // submits back, so that is the value to compare writes against
            afterRead.push(rememberHook(service, slug, def.name))
          }
          return { ...f, hooks: { ...(f.hooks ?? {}), afterRead } }
        },
        () => undefined,
      )
      c.fields.push(...extraFields)
      forceSelect(c, forced)

      if (options.disabled) {
        return c as CollectionConfig
      }

      const refs = [...defs.values()].filter((d): d is Extract<KVFieldDef, { kind: 'ref' }> => d.kind === 'ref')
      const hasData = [...defs.values()].some((d) => ['counter', 'list', 'set', 'value'].includes(d.kind))

      if (refs.length) {
        const beforeChange: CollectionBeforeChangeHook = ({ data, operation, req }) => {
          for (const def of refs) {
            const value = data[def.name]
            if (value !== undefined) {
              data[refStorageName(def.name)] = normalizeRef(value, def.hasMany ?? false)
            }
            if (def.required && operation === 'create') {
              const stored = data[refStorageName(def.name)]
              if (stored === undefined || stored === null || (Array.isArray(stored) && !stored.length)) {
                throw new ValidationError({ collection: slug, errors: [{ message: 'This field is required.', path: def.name }] } as never, req.t)
              }
            }
          }
          return data
        }
        c.hooks.beforeChange = [beforeChange, ...(c.hooks.beforeChange ?? [])]
      }

      if (hasData) {
        const afterDelete: CollectionAfterDeleteHook = async ({ doc, id, req }) => {
          const docID = id ?? doc?.id
          if (docID === undefined || docID === null) {
            return
          }
          service.existing.delete(`${slug}:${String(docID)}`)
          await service.afterCommit(req, service.cleanupCommands(slug, docID))
        }
        c.hooks.afterDelete = [...(c.hooks.afterDelete ?? []), afterDelete]
      }

      const query = new AttachedQuery(service, slug)
      const beforeOperation = (async ({ args, operation, req }: Parameters<CollectionBeforeOperationHook>[0]) => {
        const a = args as AnyField
        if ((req?.context as AnyField | undefined)?.[CONTEXT_SYNC]) {
          return args
        }
        if (!['count', 'delete', 'read', 'readDistinct', 'update'].includes(operation)) {
          return args
        }
        if (operation === 'read' && a.id !== undefined) {
          return args
        }
        return query.run(a, operation, req as PayloadRequest)
      }) as unknown as CollectionBeforeOperationHook
      const afterOperation: CollectionAfterOperationHook = ({ args, operation, result }) => {
        const state = (args as AnyField)?.[SORT_STATE] as CountState | SortState | undefined
        if (state && result && typeof result === 'object') {
          return applyQueryState(operation, result as unknown as Record<string, unknown>, state) as never
        }
        return result
      }
      c.hooks.beforeOperation = [...(c.hooks.beforeOperation ?? []), beforeOperation]
      c.hooks.afterOperation = [afterOperation, ...(c.hooks.afterOperation ?? [])]

      // `endpoints: false` turns the collection's REST API off: leave it off
      if (options.endpoints !== false && hasData && c.endpoints !== false) {
        c.endpoints = [...(c.endpoints ?? []), ...collectionEndpoints(slug)]
      }
      return c as CollectionConfig
    })

    config.collections = collections
    config.custom = { ...(config.custom ?? {}), [PLUGIN_KEY]: service }
    if (options.driver?.name === 'unconfigured') {
      const previousOnInit = config.onInit
      config.onInit = async (payload) => {
        await previousOnInit?.(payload)
        payload.logger.error(NO_DRIVER)
      }
    }

    if (options.disabled) {
      return config
    }

    // ------------------------------------------------------------------
    // 3. Database adapter, jobs, endpoints, GraphQL, built-in KV
    // ------------------------------------------------------------------
    if (!config.db) {
      fail('config.db is required')
    }
    config.db = wrapDatabaseAdapter(config.db, service)

    const anySynced = [...registry.values()].some((defs) => [...defs.values()].some(isSynced))
    const anyTTL = [...kvCollections.values()].some((c) => c.ttl)
    if (anySynced || anyTTL) {
      const tasks: TaskConfig[] = []
      if (anySynced) {
        tasks.push({
          slug: 'payload-kv-sync',
          handler: async ({ req }) => ({ output: await getKV(req.payload).sync({ req }) }),
          label: 'payload-kv: sync KV values to the database',
          outputSchema: [
            { name: 'fields', type: 'number' },
            { name: 'synced', type: 'number' },
          ],
          ...(options.sync?.schedule ? { schedule: [{ cron: options.sync.schedule, queue: options.sync.queue ?? 'default' }] } : {}),
        } as TaskConfig)
      }
      if (anyTTL) {
        tasks.push({
          slug: 'payload-kv-prune',
          handler: async ({ req }) => ({ output: await getKV(req.payload).prune() }),
          label: 'payload-kv: prune expired KV documents',
          outputSchema: [{ name: 'removed', type: 'number' }],
        } as TaskConfig)
      }
      config.jobs = { ...(config.jobs ?? {}), tasks: [...(config.jobs?.tasks ?? []), ...tasks] }
    }

    config.endpoints = [...(config.endpoints ?? []), ...rootEndpoints(options.sync?.secret ?? process.env.CRON_SECRET)]

    if (options.graphQL !== false && registry.size) {
      const previous = config.graphQL?.mutations
      config.graphQL = {
        ...(config.graphQL ?? {}),
        mutations: (graphQL, ctx) => ({
          ...(typeof previous === 'function' ? previous(graphQL, ctx) : {}),
          ...kvMutations(graphQL as never),
        }),
      }
    }

    if (options.builtinKV) {
      config.kv = payloadKVAdapter(options.driver, { prefix: options.prefix })
    }

    return config
  }

const normalizeRef = (value: unknown, hasMany: boolean): unknown => {
  const one = (v: unknown): null | string => {
    if (v === null || v === undefined || v === '') {
      return null
    }
    if (typeof v === 'object') {
      const o = v as AnyField
      return one('value' in o && 'relationTo' in o ? o.value : o.id)
    }
    return String(v)
  }
  if (hasMany) {
    return (Array.isArray(value) ? value : value === null ? [] : [value]).map(one).filter((v): v is string => v !== null)
  }
  return one(Array.isArray(value) ? value[0] : value)
}

/** Collection read access, resolved once per request and KV collection. */
const accessCache = new WeakMap<object, Map<string, Promise<boolean | Where>>>()
const readAccessFor = (req: PayloadRequest, slug: string): Promise<boolean | Where> => {
  let byCollection = accessCache.get(req)
  if (!byCollection) {
    byCollection = new Map()
    accessCache.set(req, byCollection)
  }
  let result = byCollection.get(slug)
  if (!result) {
    result = resolveCollectionAccess({ collectionSlug: slug, operation: 'read', req })
    byCollection.set(slug, result)
  }
  return result
}

/** Ids allowed by an index-answerable access Where (cached per request); undefined when not exact or too many. */
const accessPlans = new WeakMap<object, Map<string, Promise<string[] | undefined>>>()
const MAX_ACCESS_IDS = 1000
const accessPlanFor = (req: PayloadRequest, store: KVCollectionStore, access: Where): Promise<string[] | undefined> => {
  let byKey = accessPlans.get(req)
  if (!byKey) {
    byKey = new Map()
    accessPlans.set(req, byKey)
  }
  const cacheKey = `${store.slug}:${JSON.stringify(access)}`
  let result = byKey.get(cacheKey)
  if (!result) {
    result = store.plan(access).then((plan) => (plan.exact && plan.ids && plan.ids.length <= MAX_ACCESS_IDS ? plan.ids : undefined))
    byKey.set(cacheKey, result)
  }
  return result
}

/** True while Payload resolves `req.user` (JWT / API key strategies run a full findByID of the user). */
const isAuthLookup = (args: AnyField): boolean => {
  const req = args.req as AnyField | undefined
  return Boolean(
    args.collection?.auth && args.overrideAccess && req && !req.user && req.payloadAPI && req.payloadAPI !== 'local',
  )
}

/** Remembers a `kvValue` as the document shows it, so saving it back unchanged writes nothing. */
const rememberHook =
  (service: KVService, slug: string, name: string): FieldHook =>
  ({ data, req, siblingData, value }) => {
    const id = ((data ?? siblingData) as AnyField | undefined)?.id
    if (id !== undefined && id !== null && value !== undefined) {
      service.rememberRead(req, service.keys.field(slug, id, name), value)
    }
    return value
  }

/** afterRead hook for KV fields: batched read of the document's KV value. */
const readHook =
  (service: KVService, slug: string, def: KVFieldDef): FieldHook =>
  async (args) => {
    const { data, field, overrideAccess, req, showHiddenFields, siblingData, value } = args
    // Payload strips hidden fields before hooks run, while a KV field is still empty: hide it here
    if ((field as AnyField | undefined)?.hidden && !showHiddenFields) {
      return undefined
    }
    const doc = (data ?? siblingData) as AnyField | undefined
    const id = doc?.id as number | string | undefined
    if (id === undefined || id === null) {
      return value
    }
    if (def.kind !== 'ref' && service.options.skipKVOnAuth !== false && isAuthLookup(args as AnyField)) {
      return undefined
    }
    // Payload checks field read access after hooks run: check first so denied fields cost no KV read
    const readAccess = (field as AnyField | undefined)?.access?.read as ((a: AnyField) => unknown) | undefined
    if (readAccess && !overrideAccess && req) {
      if (!(await readAccess({ id, collection: args.collection, data: doc, doc, req, siblingData }))) {
        return undefined
      }
    }
    switch (def.kind) {
      case 'setHas': {
        const user = req?.user
        if (!user) {
          return false
        }
        const key = service.keys.field(slug, id, def.set)
        return Boolean(await service.batcher.load(['sismember', key, String(user.id)]))
      }
      case 'join':
        return readJoin(service, def, id, overrideAccess ? undefined : (req as PayloadRequest | undefined))
      case 'ref': {
        if (value !== undefined) {
          return value
        }
        const stored = (siblingData as AnyField | undefined)?.[refStorageName(def.name)]
        if (stored !== undefined) {
          return def.hasMany ? (Array.isArray(stored) ? stored : []) : stored
        }
        return def.hasMany ? [] : null
      }
      default:
        return service.readField(slug, id, def, req)
    }
  }

/**
 * kvJoin: one ZRANGE on the join index (already sorted and limited in Redis), plus — only when the
 * KV collection's read access returns a Where — one batched MGET to filter the candidates. Both are
 * coalesced across every parent document of the page.
 */
const readJoin = async (
  service: KVService,
  def: Extract<KVFieldDef, { kind: 'join' }>,
  id: number | string,
  req: PayloadRequest | undefined,
): Promise<string[]> => {
  const store = (service as unknown as { stores?: Map<string, KVCollectionStore> }).stores?.get(def.collection)
  if (!store) {
    return []
  }
  let access: boolean | Where = true
  if (req) {
    access = await readAccessFor(req, def.collection)
    if (access === false) {
      return []
    }
  }
  const { desc, path } = parseSort(def.sort ?? '-createdAt')[0] ?? { desc: true, path: 'createdAt' }
  const key = store.joinKey(def.on, path, desc, id)
  const limit = def.limit ?? 10
  // Goes out with the first batch: does the collection hold any expired document that is still
  // indexed? Usually not (prune / lazy cleanup), and then the join needs no expiry check. The bound is
  // rounded up to the second so every document of a page shares the same (merged) command.
  // (a failed probe counts as "maybe": the expiry check then runs, and reports the error)
  const expiredProbe = store.options.ttl
    ? service.batcher.load(['zcount', service.keys.expiry(def.collection), '-inf', Math.ceil(Date.now() / 1000) * 1000]).catch(() => 1)
    : undefined
  /** Drops ids whose documents expired but are still indexed (until prune runs). */
  const unexpired = async (ids: string[]): Promise<string[]> => {
    if (!expiredProbe || !ids.length || !Number(await expiredProbe)) {
      return ids
    }
    const expiries = (await service.batcher.load(['zmscore', service.keys.expiry(def.collection), ...ids])) as unknown[]
    const now = Date.now()
    return ids.filter((_, i) => expiries[i] === null || expiries[i] === undefined || Number(expiries[i]) > now)
  }

  // Access answered by indexes (e.g. `{ user: { equals: me } }`): intersect with the join index via
  // one ZMSCORE — no document loads, no scanning past documents the user can't see.
  if (access !== true && req) {
    const allowed = await accessPlanFor(req, store, access as Where)
    if (allowed) {
      if (!allowed.length) {
        return []
      }
      const scores = (await service.batcher.load(['zmscore', key, ...allowed])) as unknown[]
      const ranked = allowed
        .map((rid, i) => ({ rid, score: scores[i] === null || scores[i] === undefined ? null : Number(scores[i]) }))
        .filter((x): x is { rid: string; score: number } => x.score !== null)
        .sort((a, b) => (a.score === b.score ? b.rid.localeCompare(a.rid) : desc ? b.score - a.score : a.score - b.score))
        .map((x) => x.rid)
      return (await unexpired(ranked)).slice(0, limit)
    }
  }

  const out: string[] = []
  let offset = 0
  let window = limit
  for (let round = 0; round < 6 && out.length < limit; round++) {
    const ids = (await service.batcher.load(['zrange', key, offset, offset + window - 1, { rev: desc }])) as string[]
    if (!ids?.length) {
      break
    }
    if (access === true) {
      out.push(...(await unexpired(ids)))
    } else {
      const raws = await Promise.all(ids.map((rid) => service.batcher.load(['get', service.keys.doc(def.collection, rid)])))
      ids.forEach((rid, i) => {
        const docValue = raws[i] === null || raws[i] === undefined ? null : (decodeValue(raws[i]) as AnyField)
        if (docValue && store.matches(docValue, access as Where)) {
          out.push(rid)
        }
      })
    }
    if (ids.length < window) {
      break
    }
    offset += window
    window *= 2
  }
  return out.slice(0, limit)
}
