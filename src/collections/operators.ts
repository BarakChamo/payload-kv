import type { FieldInfo } from './coerce.js'
import { coerce, compare, isList, isNullish, normalizeStored, toText } from './coerce.js'
import { KVQueryError } from './errors.js'

/** @description Tests the present (non-null) values at a path against one operator's operand. */
type Matcher = (present: unknown[], operand: unknown, info: FieldInfo) => boolean

const listOperand = (operand: unknown, info: FieldInfo): unknown[] => {
	let list: unknown[]
	if (isList(operand)) {
		list = operand
	} else if (typeof operand === 'string') {
		list = operand.split(',')
	} else {
		list = [operand]
	}
	return list.map((v) => coerce(v, info.type))
}

const rangeMatcher =
	(test: (c: number) => boolean): Matcher =>
	(present, operand, info) => {
		const target = coerce(operand, info.type)
		if (target === null) {
			return false
		}
		return present.some((v) => test(compare(v, target)))
	}

const likeHit = (present: unknown[], operand: unknown): boolean => {
	const words = toText(operand ?? '')
		.toLowerCase()
		.split(/\s+/u)
		.filter(Boolean)
	return present.some((v) => {
		const hay = toText(v).toLowerCase()
		return words.every((w) => hay.includes(w))
	})
}

const equalsMatcher: Matcher = (present, operand, info) => {
	const target = coerce(operand, info.type)
	if (target === null) {
		return present.length === 0
	}
	return present.some((v) => v === target)
}

const notEqualsMatcher: Matcher = (present, operand, info) => {
	const target = coerce(operand, info.type)
	if (target === null) {
		return present.length > 0
	}
	return !present.some((v) => v === target)
}

const inMatcher: Matcher = (present, operand, info) => {
	const targets = listOperand(operand, info)
	return (
		present.some((v) => targets.includes(v)) || (targets.includes(null) && present.length === 0)
	)
}

const containsMatcher: Matcher = (present, operand, info) => {
	if (info.hasMany) {
		const target = coerce(operand, info.type)
		return present.some((v) => v === target)
	}
	const needle = toText(operand ?? '').toLowerCase()
	return present.some((v) => toText(v).toLowerCase().includes(needle))
}

const MATCHERS = new Map<string, Matcher>([
	['all', (present, operand, info) => listOperand(operand, info).every((t) => present.includes(t))],
	['contains', containsMatcher],
	['equals', equalsMatcher],
	[
		'exists',
		(present, operand) => {
			const want = operand === true || operand === 'true'
			return want ? present.length > 0 : present.length === 0
		},
	],
	['greater_than', rangeMatcher((c) => c > 0)],
	['greater_than_equal', rangeMatcher((c) => c >= 0)],
	['in', inMatcher],
	['less_than', rangeMatcher((c) => c < 0)],
	['less_than_equal', rangeMatcher((c) => c <= 0)],
	['like', (present, operand) => likeHit(present, operand)],
	['not_equals', notEqualsMatcher],
	[
		'not_in',
		(present, operand, info) => {
			const targets = listOperand(operand, info)
			return !present.some((v) => targets.includes(v))
		},
	],
	['not_like', (present, operand) => !likeHit(present, operand)],
])

/** @description Whether `op` is a `where` operator KV collections support. */
export const isOperator = (op: string): boolean => MATCHERS.has(op)

export const matchOperator = (
	raw: unknown[],
	op: string,
	operand: unknown,
	info: FieldInfo,
): boolean => {
	const values = raw.map((v) => coerce(normalizeStored(v), info.type))
	const present: unknown[] = values.filter((v) => !isNullish(v))
	const matcher = MATCHERS.get(op)
	if (!matcher) {
		throw new KVQueryError(`operator "${op}" is not supported on KV collections`)
	}
	return matcher(present, operand, info)
}
