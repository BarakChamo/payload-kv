import type { KVCommand } from '../drivers/types.js'
import { encodeValue, toNumber } from '../drivers/types.js'
import { ulid } from '../utils/ulid.js'
import { KVError } from './errors.js'
import { assertAtomic, baseKeyOf, dirtyKeyOf, expectKind, indexKeyOf } from './guards.js'
import { prepareMembership } from './members.js'
import type { ResolveContext } from './resolve.js'
import { resolveTarget } from './resolve.js'
import type { KVOpArgs, KVPipelineOp, KVPipelineOptions, PreparedWrite } from './types.js'

/*
 * Each write is resolved, access-checked and validated into its commands before anything is sent,
 * so a single method and a pipeline share one code path.
 */

export const prepareIncr = async (
	ctx: ResolveContext,
	args: KVOpArgs & { by?: number | undefined },
): Promise<PreparedWrite<number>> => {
	const { service } = ctx
	const by = args.by ?? 1
	if (typeof by !== 'number' || !Number.isFinite(by)) {
		throw new KVError('"by" must be a finite number')
	}
	const r = await resolveTarget(ctx, args, 'incr', by)
	expectKind(r, 'counter')
	assertAtomic(service, r.def)
	if (!r.def.float && !Number.isInteger(by)) {
		throw new KVError(`"${r.def.name}" only accepts integer increments (set float: true)`)
	}
	return {
		// One atomic script: increment, clamp, index (absolute score, so it can't drift), dirty mark
		commands: [
			[
				'script',
				'incr',
				[r.key, r.def.index ? indexKeyOf(service, r) : '', dirtyKeyOf(service, r)],
				[String(r.id), by, r.def.float ? 1 : 0, r.def.min ?? '', r.def.max ?? ''],
			],
		],
		result: ([result]) => toNumber(result) ?? 0,
	}
}

export const prepareClear = async (
	ctx: ResolveContext,
	args: KVOpArgs,
): Promise<PreparedWrite<void>> => {
	const r = await resolveTarget(ctx, args, 'clear')
	const base = baseKeyOf(ctx.service, r)
	return {
		commands: [
			['del', r.key],
			// A count-synced set's base becomes a real 0, so no later write restores the snapshot
			...(base ? [['set', base, '0'] satisfies KVCommand] : []),
			...ctx.service.sideEffects(r.slug, r.id, r.def, r.def.kind === 'set' ? 0 : null),
		],
		// oxlint-disable-next-line eslint/no-empty-function -- clear returns nothing, like its method
		result: () => {},
	}
}

export const prepareSet = async (
	ctx: ResolveContext,
	args: KVOpArgs & { value: unknown },
): Promise<PreparedWrite<unknown>> => {
	const { service } = ctx
	const r = await resolveTarget(ctx, args, 'set', args.value)
	expectKind(r, 'counter', 'value')
	if (args.value === null || args.value === undefined) {
		const { commands } = await prepareClear(ctx, args)
		return { commands, result: () => null }
	}
	let stored: string
	let value = args.value
	if (r.def.kind === 'counter') {
		const n = toNumber(value)
		if (n === null) {
			throw new KVError(`"${r.def.name}" must be a number`)
		}
		if (!r.def.float && !Number.isInteger(n)) {
			// INCRBY fails on a key holding a non-integer, so one bad set would break every later incr
			throw new KVError(`"${r.def.name}" only accepts integers (set float: true)`)
		}
		value = n
		stored = String(n)
	} else {
		stored = encodeValue(value)
	}
	const ttl = r.def.kind === 'value' ? r.def.ttl : undefined
	return {
		commands: [
			['set', r.key, stored, ttl ? { ex: ttl } : undefined],
			...service.sideEffects(r.slug, r.id, r.def, service.scoreOf(r.def, value)),
		],
		result: () => value,
	}
}

export const preparePush = async <T extends Record<string, unknown>>(
	ctx: ResolveContext,
	args: KVOpArgs & { item: T },
): Promise<PreparedWrite<T & { createdAt: string; id: string }>> => {
	// Callers outside TypeScript (REST, GraphQL) can send anything
	const candidate: unknown = args.item
	if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
		throw new KVError('"item" must be an object')
	}
	const r = await resolveTarget(ctx, args, 'push', args.item)
	expectKind(r, 'list')
	assertAtomic(ctx.service, r.def)
	const item = { ...args.item, id: ulid(), createdAt: new Date().toISOString() }
	const max = r.def.max ?? 1000
	return {
		commands: [
			['lpush', r.key, encodeValue(item)],
			['ltrim', r.key, 0, max - 1],
			...ctx.service.markDirty(r.slug, r.id, r.def),
		],
		result: () => item,
	}
}

export const prepareRemove = async (
	ctx: ResolveContext,
	args: KVOpArgs & { member?: number | string | undefined },
): Promise<PreparedWrite<boolean>> => {
	const { service } = ctx
	const def = service.fieldDef(args.collection, args.field)
	if (def?.kind === 'list') {
		const r = await resolveTarget(ctx, args, 'remove', args.member)
		assertAtomic(service, r.def)
		if (args.member === undefined) {
			throw new KVError('"member" (the item id) is required to remove a list item')
		}
		return {
			// Found and removed server-side: the list never travels to the application
			commands: [
				[
					'script',
					'list_remove',
					[r.key, dirtyKeyOf(service, r)],
					[String(r.id), String(args.member)],
				],
			],
			result: ([removed]) => Number(removed) > 0,
		}
	}
	const p = await prepareMembership(ctx, args, 'remove')
	return { ...p, result: (replies) => p.result(replies).changed }
}

/**
 * @description One pipeline op, prepared as its method would be, with the pipeline's access
 * options.
 */
export const preparePipelineOp = async (
	ctx: ResolveContext,
	op: KVPipelineOp,
	{ overrideAccess, req, user }: KVPipelineOptions,
): Promise<PreparedWrite<unknown>> => {
	// Per-op access options are dropped, even from untyped callers
	const args = { ...op, overrideAccess, req, user }
	switch (args.op) {
		case 'incr': {
			return prepareIncr(ctx, args)
		}
		case 'set': {
			return prepareSet(ctx, args)
		}
		case 'clear': {
			return prepareClear(ctx, args)
		}
		case 'push': {
			return preparePush(ctx, args)
		}
		case 'remove': {
			return prepareRemove(ctx, args)
		}
		case 'add':
		case 'toggle': {
			const { op: name } = args
			const p = await prepareMembership(ctx, args, name)
			return {
				...p,
				result: (replies) => {
					const { changed, isMember } = p.result(replies)
					return name === 'add' ? changed : isMember
				},
			}
		}
		default: {
			throw new KVError(`unknown pipeline op "${String((op as { op?: unknown }).op)}"`)
		}
	}
}
