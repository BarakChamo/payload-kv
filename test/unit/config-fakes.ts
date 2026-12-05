import type { CollectionConfig, Config } from 'payload'

import { memoryDriver } from '../../src/drivers/memory.js'
import { kvPlugin } from '../../src/index.js'
import { defined } from '../../src/utils/invariant.js'

/** @description A database adapter stand-in: the plugin only reads its shape while building config. */
export const db = {
	defaultIDType: 'number',
	init: () => ({}) as never,
	name: 'fake',
} as unknown as Config['db']

/** @description Runs the plugin (memory driver unless overridden) over these collections. */
export const apply = (
	collections: CollectionConfig[],
	options: Partial<Parameters<typeof kvPlugin>[0]> = {},
) => kvPlugin({ driver: memoryDriver(), ...options })({ collections, db, secret: 'x' })

/** @description A minimal KV collection with one relationship into the database. */
export const Res: CollectionConfig = {
	slug: 'res',
	custom: { kv: true },
	fields: [{ name: 'post', type: 'relationship', relationTo: 'posts' }],
}

/** @description The plugin's service, as the built config carries it. */
export const serviceOf = (config: Config) =>
	defined(config.custom, 'config.custom')['payload-kv'] as {
		collections: Map<string, { ttl?: unknown }>
		driver: { name: string }
	}

/** @description The collection with this slug in a built config. */
export const collectionOf = (config: Config, slug: string) =>
	defined(
		defined(config.collections, 'config.collections').find((c) => c.slug === slug),
		`collection ${slug}`,
	)

/** @description The names of a collection's top-level fields. */
export const fieldNames = (collection: CollectionConfig) =>
	collection.fields.map((f) => (f as { name?: string }).name)

/** @description The KV definition a kv* field helper attached to the field. */
export const kvDefinition = (field: unknown) =>
	(field as { custom: { payloadKV: Record<string, unknown> } }).custom.payloadKV
