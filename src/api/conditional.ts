import type { KVCommand, KVGuard } from '../drivers/types.js'
import { decodeValue, encodeValue } from '../drivers/types.js'
import type { Duration } from '../utils/duration.js'
import { toSeconds } from '../utils/duration.js'
import { KVError } from './errors.js'
import { assertAtomic, expectKind } from './guards.js'
import type { ResolveContext } from './resolve.js'
import { resolveTarget } from './resolve.js'
import type { KVOpArgs } from './types.js'

/** @description Whether a conditional write ran, and the field's stored value (`null`: none). */
export type KVConditionalResult = { current: unknown; updated: boolean }

/** @description `expected` / `value` of a conditional write: `null` (or omitted) means no value. */
export type KVConditionalArgs = KVOpArgs & { expected?: unknown }

const isEmpty = (value: unknown): value is null | undefined => value === null || value === undefined

/**
 * @description Writes a `kvValue` field (or removes it, `value` empty) only if its stored value equals
 * `expected`, in one guarded write: the check, the value, its TTL, index entry and sync dirty mark
 * apply together or not at all.
 */
export const conditionalWrite = async (
	ctx: ResolveContext,
	args: KVConditionalArgs & { value?: unknown },
	op: 'clear' | 'set',
): Promise<KVConditionalResult> => {
	const { service } = ctx
	const r = await resolveTarget(ctx, args, op, args.value)
	expectKind(r, 'value')
	assertAtomic(service, r.def, op === 'set' ? 'setIf' : 'clearIf')
	const value = isEmpty(args.value) ? null : args.value
	const commands: KVCommand[] = [
		value === null
			? ['del', r.key]
			: ['set', r.key, encodeValue(value), r.def.ttl ? { ex: r.def.ttl } : undefined],
		...service.sideEffects(r.slug, r.id, r.def, service.scoreOf(r.def, value)),
	]
	const guard: KVGuard = {
		key: r.key,
		type: 'equals',
		value: isEmpty(args.expected) ? null : encodeValue(args.expected),
	}
	const [failed] = (await service.driver.exec([['guarded', [guard], commands]], {
		atomic: true,
	})) as [number[] | undefined]
	service.invalidateWritten(commands)
	if (!failed?.length) {
		return { current: value, updated: true }
	}
	const [stored] = await service.driver.exec([['get', r.key]])
	return { current: isEmpty(stored) ? null : decodeValue(stored), updated: false }
}

/**
 * @description Restarts a `kvValue` field's expiry without rewriting it: one `EXPIRE` with `ttl`, or
 * the field's own `ttl`. False when the field has no value.
 */
export const touchValue = async (
	ctx: ResolveContext,
	args: KVOpArgs & { ttl?: Duration | undefined },
): Promise<boolean> => {
	const r = await resolveTarget(ctx, args, 'set')
	expectKind(r, 'value')
	let seconds: number | undefined
	try {
		seconds = toSeconds(args.ttl, '"ttl"') ?? r.def.ttl
	} catch (error) {
		throw new KVError((error as Error).message)
	}
	if (!seconds) {
		throw new KVError(`"${r.def.name}" has no ttl: pass one to touch`)
	}
	const commands: KVCommand[] = [['expire', r.key, Math.max(1, Math.ceil(seconds))]]
	const [changed] = await ctx.service.driver.exec(commands, { atomic: true })
	ctx.service.invalidateWritten(commands)
	return Boolean(changed)
}
