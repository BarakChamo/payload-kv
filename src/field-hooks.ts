import type { FieldHook, FieldHookArgs, TypeWithID } from 'payload'

import { asNode } from './field-tree.js'
import { refStorageName } from './fields.js'
import { readJoin } from './read-join.js'
import type { KVService } from './service.js'
import type { KVFieldDef } from './types.js'

type Doc = Record<string, unknown>
type HookArgs = FieldHookArgs<TypeWithID, unknown, Doc>
type KVFieldHook = FieldHook<TypeWithID, unknown, Doc>

/** @description Document ids are strings (text, ULID, ObjectId) or numbers (serial). */
export const isID = (value: unknown): value is number | string =>
	typeof value === 'string' || typeof value === 'number'

/** @description The document a field hook runs on (its data, or the sibling data inside rows). */
const docOf = ({ data, siblingData }: HookArgs): Doc | undefined => data ?? siblingData

/**
 * @description Whether a read skips KV for the auth setting: Payload resolving `req.user` (JWT / API
 * key strategies run a full findByID of the user), and with `'local'` any read of an auth
 * collection with overrideAccess and no user (Better Auth loads sessions that way).
 * `context.skipKV` overrides both ways.
 */
const skipForAuth = (mode: KVService['options']['skipKVOnAuth'], args: HookArgs): boolean => {
	const { req } = args
	const forced = req.context.skipKV
	if (typeof forced === 'boolean') {
		return forced
	}
	if (mode === false || !args.collection?.auth || !args.overrideAccess || req.user) {
		return false
	}
	const api: string | undefined = req.payloadAPI
	return mode === 'local' || Boolean(api && api !== 'local')
}

/**
 * @description Remembers a `kvValue` as the document shows it, so saving it back unchanged writes
 * nothing.
 */
export const rememberHook =
	(service: KVService, slug: string, name: string): KVFieldHook =>
	(args) => {
		const { req, value } = args
		const id = docOf(args)?.id
		if (isID(id) && value !== undefined) {
			service.rememberRead(req, service.keys.field(slug, id, name), value)
		}
		return value
	}

/**
 * @description Whether the hook should leave the field empty: no driver, auth lookups and fields
 * the user can't read.
 */
const skipRead = async (
	service: KVService,
	def: KVFieldDef,
	id: number | string,
	args: HookArgs,
): Promise<boolean> => {
	const { collection, field, overrideAccess, req, siblingData } = args
	// With no driver configured, reads of database documents come back empty instead of failing the page
	if (
		def.kind !== 'ref' &&
		(service.driver.name === 'unconfigured' || skipForAuth(service.options.skipKVOnAuth, args))
	) {
		return true
	}
	// Payload checks field read access after hooks run: check first so denied fields cost no KV read
	const readAccess = asNode(field).access?.read as ((a: Doc) => unknown) | undefined
	if (!readAccess || overrideAccess) {
		return false
	}
	const doc = docOf(args)
	return !(await readAccess({ id, collection, data: doc, doc, req, siblingData }))
}

/** @description A kvRef's ids: the hook value, else its storage column. */
const readRef = (def: Extract<KVFieldDef, { kind: 'ref' }>, args: HookArgs): unknown => {
	if (args.value !== undefined) {
		return args.value
	}
	const stored = (args.siblingData as Doc | undefined)?.[refStorageName(def.name)]
	if (stored !== undefined) {
		if (!def.hasMany) {
			return stored
		}
		return Array.isArray(stored) ? stored : []
	}
	return def.hasMany ? [] : null
}

const readByKind = async (
	service: KVService,
	slug: string,
	def: KVFieldDef,
	id: number | string,
	args: HookArgs,
): Promise<unknown> => {
	const { overrideAccess, req } = args
	if (def.kind === 'setHas') {
		const { user } = req
		if (!user) {
			return false
		}
		const key = service.keys.field(slug, id, def.set)
		return Boolean(await service.batcher.load(['sismember', key, String(user.id)]))
	}
	if (def.kind === 'join') {
		return readJoin(service, def, id, overrideAccess ? undefined : req)
	}
	if (def.kind === 'ref') {
		return readRef(def, args)
	}
	return service.readField(slug, id, def, req)
}

/** @description AfterRead hook for KV fields: batched read of the document's KV value. */
export const readHook =
	(service: KVService, slug: string, def: KVFieldDef): KVFieldHook =>
	async (args) => {
		// Payload strips hidden fields before hooks run, while a KV field is still empty: hide it here
		const hidden = Boolean(asNode(args.field).hidden) && !args.showHiddenFields
		const id = docOf(args)?.id
		if (hidden || !isID(id)) {
			return hidden ? undefined : args.value
		}
		const skip = await skipRead(service, def, id, args)
		return skip ? undefined : readByKind(service, slug, def, id, args)
	}
