import type { KVService } from '../service.js'
import type { KVFieldDef } from '../types.js'

/** @description The collection a query runs on, and the service holding its KV fields. */
export type QueryContext = {
	service: KVService
	slug: string
}

export const indexKeyOf = ({ service, slug }: QueryContext, def: KVFieldDef): string =>
	service.keys.fieldIndex(slug, def.name)

export const scorerOf =
	({ service }: QueryContext, def: KVFieldDef) =>
	(v: unknown): null | number =>
		service.scoreOf(def, v)

export const castIDsOf = ({ service, slug }: QueryContext, ids: string[]): (number | string)[] =>
	ids.map((id) => service.castID(slug, id))

export const maxIdsOf = ({ service }: QueryContext): number =>
	service.options.query?.maxIndexIds ?? 10_000

export const maxCandidatesOf = ({ service }: QueryContext): number =>
	service.options.query?.maxSortCandidates ?? 10_000

export const inListThresholdOf = ({ service }: QueryContext): number =>
	service.options.query?.inListThreshold ?? 1000
