import type { Config, TaskConfig } from 'payload'

import { wrapDatabaseAdapter } from './adapter.js'
import { rootEndpoints } from './api/endpoints.js'
import { kvMutations } from './api/graphql.js'
import { getKV } from './api/ops.js'
import { payloadKVAdapter } from './builtin.js'
import { wireCollection } from './collection-hooks.js'
import type { KVDriver } from './drivers/types.js'
import { env } from './env.js'
import { assertNoReferences, collectFieldDefs } from './field-defs.js'
import { isSynced } from './fields.js'
import { fail, setupKVCollections } from './kv-collections.js'
import { MEMORY_FALLBACK, NO_DRIVER, resolveDriver } from './resolve-driver.js'
import { KVService } from './service.js'
import type { FieldRegistry } from './service.js'
import type { KVPluginOptions, ResolvedKVCollection, ResolvedKVPluginOptions } from './types.js'
import { PLUGIN_KEY } from './types.js'
import { toSeconds } from './utils/duration.js'

/** @description The sync and prune jobs, when any field is synced or any KV collection expires. */
const addJobs = (
	config: Config,
	options: ResolvedKVPluginOptions,
	registry: FieldRegistry,
	kvCollections: Map<string, ResolvedKVCollection>,
) => {
	const anySynced = [...registry.values()].some((defs) =>
		[...defs.values()].some((def) => isSynced(def)),
	)
	const anyTTL = [...kvCollections.values()].some((c) => c.ttl)
	if (options.jobs === false) {
		if (options.sync?.schedule) {
			fail('`sync.schedule` runs through Payload jobs: remove it, or `jobs: false`')
		}
		return
	}
	if (!anySynced && !anyTTL) {
		return
	}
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
			...(options.sync?.schedule
				? {
						schedule: [{ cron: options.sync.schedule, queue: options.sync.queue ?? 'default' }],
					}
				: {}),
		})
	}
	if (anyTTL) {
		tasks.push({
			slug: 'payload-kv-prune',
			handler: async ({ req }) => ({ output: await getKV(req.payload).prune() }),
			label: 'payload-kv: prune expired KV documents',
			outputSchema: [{ name: 'removed', type: 'number' }],
		})
	}
	config.jobs = { ...config.jobs, tasks: [...(config.jobs?.tasks ?? []), ...tasks] }
}

const addGraphQL = (config: Config) => {
	const previous = config.graphQL?.mutations
	config.graphQL = {
		...config.graphQL,
		mutations: (graphQL, ctx) => ({
			...(typeof previous === 'function' ? previous(graphQL, ctx) : {}),
			...kvMutations(graphQL),
		}),
	}
}

/** @description Step 3: database adapter, jobs, endpoints, GraphQL, built-in KV. */
const wireRuntime = (
	config: Config,
	options: ResolvedKVPluginOptions,
	service: KVService,
	registry: FieldRegistry,
	kvCollections: Map<string, ResolvedKVCollection>,
) => {
	const db = (config.db as Config['db'] | undefined) ?? fail('config.db is required')
	config.db = wrapDatabaseAdapter(db, service)

	addJobs(config, options, registry, kvCollections)

	config.endpoints = [
		...(config.endpoints ?? []),
		...rootEndpoints(options.sync?.secret ?? env('CRON_SECRET')),
	]

	if (options.graphQL !== false && registry.size > 0) {
		addGraphQL(config)
	}

	if (options.builtinKV) {
		config.kv = payloadKVAdapter(options.driver, { prefix: options.prefix })
	}
}

/** @description Logs a message through Payload's logger once Payload starts. */
const logOnInit = (config: Config, level: 'error' | 'warn', message: string) => {
	const previousOnInit = config.onInit
	config.onInit = async (payload) => {
		await previousOnInit?.(payload)
		payload.logger[level](message)
	}
}

/**
 * @description Payload-kv: KV-backed fields (counters, feeds, sets, TTL values) on database documents, and
 * whole collections stored in KV — all through Payload's normal APIs.
 */
export const kvPlugin =
	(pluginOptions: KVPluginOptions = {}) =>
	(incoming: Config): Config => {
		const verify = pluginOptions.verifyDocuments
		// Undefined only when the plugin is disabled without a driver
		const driver: KVDriver | undefined = resolveDriver(pluginOptions)
		const options = {
			...pluginOptions,
			driver,
			...(typeof verify === 'object'
				? { verifyDocuments: { cacheTTL: toSeconds(verify.cacheTTL, 'verifyDocuments.cacheTTL') } }
				: {}),
		} as ResolvedKVPluginOptions
		const config: Config = { ...incoming }

		// ------------------------------------------------------------------
		// 1. KV collections
		// ------------------------------------------------------------------
		const { collections, kvCollections, kvSlugs } = setupKVCollections(
			[...(config.collections ?? [])],
			options,
		)

		// ------------------------------------------------------------------
		// 2. KV fields on database collections
		// ------------------------------------------------------------------
		// pass 1: collect defs, validate
		const registry = collectFieldDefs(collections, options, driver, kvSlugs, kvCollections)
		if (kvSlugs.size > 0 && !options.disabled) {
			assertNoReferences(collections, config.globals, kvSlugs)
		}

		const service = new KVService(options, registry, kvCollections)

		// Pass 2: wire hooks
		config.collections = collections.map((original) => {
			const defs = registry.get(original.slug)
			return defs ? wireCollection(original, defs, service, options) : original
		})
		config.custom = { ...config.custom, [PLUGIN_KEY]: service }
		if (driver?.name === 'unconfigured') {
			logOnInit(config, 'error', NO_DRIVER)
		} else if (!pluginOptions.driver && driver?.name === 'memory') {
			logOnInit(config, 'warn', MEMORY_FALLBACK)
		}

		if (options.disabled) {
			return config
		}

		// ------------------------------------------------------------------
		// 3. Database adapter, jobs, endpoints, GraphQL, built-in KV
		// ------------------------------------------------------------------
		wireRuntime(config, options, service, registry, kvCollections)
		return config
	}
