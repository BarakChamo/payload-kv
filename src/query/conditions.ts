import type { Where } from 'payload'

import { KVQueryError } from '../collections/where.js'
import type { ScoreBound } from '../drivers/types.js'
import { scoreOfValue } from '../field-read.js'
import { refStorageName } from '../fields.js'
import type { KVFieldDef } from '../types.js'
import { defined } from '../utils/invariant.js'

export type Range = [ScoreBound, ScoreBound]
export type Condition = {
	def: KVFieldDef
	op: string
	operand: unknown
}

export const ID_NONE: Where = { id: { exists: false } }
export const ALL: Range = ['-inf', '+inf']

/** @description The first segment of a dotted field path. */
export const headOf = (path: string): string => defined(path.split('.')[0], 'path segment')

/** @description The value a document without a stored KV value reads as. */
export const defaultOf = (def: KVFieldDef): null | number => {
	if (def.kind === 'counter') {
		return def.defaultValue ?? 0
	}
	if (def.kind === 'set') {
		return 0
	}
	// What a missing value reads as (its defaultValue), scored like a stored one
	return def.kind === 'value' ? scoreOfValue(def, def.defaultValue) : null
}

const list = (operand: unknown): unknown[] => {
	if (Array.isArray(operand)) {
		return operand
	}
	if (typeof operand === 'string') {
		return operand.split(',')
	}
	return [operand]
}

const unsupported = (op: string) =>
	new KVQueryError(
		`operator "${op}" is not supported on KV fields (use equals, not_equals, in, not_in, exists, greater_than(_equal), less_than(_equal))`,
	)

const COMPARISONS = new Map<string, (value: number, target: number) => boolean>([
	['greater_than', (value, target) => value > target],
	['greater_than_equal', (value, target) => value >= target],
	['less_than', (value, target) => value < target],
	['less_than_equal', (value, target) => value <= target],
])

/**
 * @description Whether a document with this stored score (null = nothing stored) matches the
 * condition.
 */
export const testScore = (
	op: string,
	operand: unknown,
	stored: null | number,
	dflt: null | number,
	score: (v: unknown) => null | number,
): boolean => {
	if (op === 'exists') {
		const want = operand === true || operand === 'true'
		return want ? stored !== null : stored === null
	}
	const value = stored ?? dflt
	if (op === 'in') {
		return list(operand)
			.map((v) => score(v))
			.includes(value)
	}
	if (op === 'not_in') {
		return !list(operand)
			.map((v) => score(v))
			.includes(value)
	}
	const target = score(operand)
	if (op === 'equals') {
		return operand === null ? value === null : value !== null && value === target
	}
	if (op === 'not_equals') {
		return operand === null ? value !== null : value !== target
	}
	const compare = COMPARISONS.get(op)
	if (!compare) {
		throw unsupported(op)
	}
	return value !== null && target !== null && compare(value, target)
}

/**
 * @description Score ranges of stored values matching (`pass`) and not matching (`fail`) a
 * condition.
 */
export const ranges = (
	op: string,
	operand: unknown,
	score: (v: unknown) => null | number,
): { fail: 'all' | Range[]; pass: 'all' | Range[] } => {
	if (op === 'exists') {
		return operand === true || operand === 'true'
			? { fail: [], pass: 'all' }
			: { fail: 'all', pass: [] }
	}
	if (op === 'in' || op === 'not_in') {
		const values = [
			...new Set(
				list(operand)
					.map((v) => score(v))
					.filter((v): v is number => v !== null),
			),
		]
		const exact: Range[] = values.map((v) => [v, v])
		return op === 'in'
			? { fail: [['-inf', '+inf']], pass: exact }
			: { fail: exact, pass: [['-inf', '+inf']] }
	}
	const v = score(operand)
	if (v === null) {
		if (op === 'equals') {
			return { fail: 'all', pass: [] }
		}
		if (op === 'not_equals') {
			return { fail: [], pass: 'all' }
		}
		throw new KVQueryError(`invalid value for "${op}"`)
	}
	switch (op) {
		case 'equals': {
			return {
				fail: [
					['-inf', `(${v}`],
					[`(${v}`, '+inf'],
				],
				pass: [[v, v]],
			}
		}
		case 'not_equals': {
			return {
				fail: [[v, v]],
				pass: [
					['-inf', `(${v}`],
					[`(${v}`, '+inf'],
				],
			}
		}
		case 'greater_than': {
			return { fail: [['-inf', v]], pass: [[`(${v}`, '+inf']] }
		}
		case 'greater_than_equal': {
			return { fail: [['-inf', `(${v}`]], pass: [[v, '+inf']] }
		}
		case 'less_than': {
			return { fail: [[v, '+inf']], pass: [['-inf', `(${v}`]] }
		}
		case 'less_than_equal': {
			return { fail: [[`(${v}`, '+inf']], pass: [['-inf', v]] }
		}
		default: {
			throw unsupported(op)
		}
	}
}

/** @description ANDs the non-empty constraints together. */
export const and = (...parts: (undefined | Where)[]): Where => {
	const kept = parts.filter((w): w is Where => Boolean(w && Object.keys(w).length > 0))
	const [only] = kept
	if (kept.length === 0) {
		return {}
	}
	if (kept.length === 1 && only) {
		return only
	}
	return { and: kept }
}

const normalizeRefOperand = (operand: unknown): unknown => {
	if (Array.isArray(operand)) {
		return operand.map((item: unknown) => normalizeRefOperand(item))
	}
	if (operand && typeof operand === 'object' && 'id' in operand) {
		return String(operand.id)
	}
	if (typeof operand === 'number') {
		return String(operand)
	}
	return operand
}

/** @description A condition on a kvRef path, mapped to its storage column. */
export const refCondition = (
	def: Extract<KVFieldDef, { kind: 'ref' }>,
	key: string,
	value: unknown,
): Where => {
	const [, ...rest] = key.split('.')
	if (rest.length > 0 && rest[0] !== 'id') {
		throw new KVQueryError(`cannot query through kvRef "${key}" (only its id)`)
	}
	const conditions: Record<string, unknown> = {}
	for (const [op, operand] of Object.entries(value as Record<string, unknown>)) {
		conditions[op] = normalizeRefOperand(operand)
	}
	return { [refStorageName(def.name)]: conditions }
}
