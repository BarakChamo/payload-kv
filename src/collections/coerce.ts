/**
 * @description Value normalization shared by the in-memory `where` / `sort` implementation and the
 * index planner.
 */

type Doc = Record<string, unknown>

export type FieldInfo = {
	hasMany: boolean
	type: string
}

/** @description `String(value)`: documents hold JSON values, so this is the value's text form. */
export const toText = (value: unknown): string =>
	typeof value === 'string' ? value : String(value)

export const isList = (value: unknown): value is unknown[] => Array.isArray(value)

export const isNullish = (v: unknown): v is null | undefined => v === null || v === undefined

/** @description Normalizes stored relationship values to a comparable scalar. */
export const normalizeStored = (value: unknown): unknown => {
	if (value && typeof value === 'object' && !(value instanceof Date)) {
		const v = value as Doc
		if ('relationTo' in v && 'value' in v) {
			return `${toText(v.relationTo)}|${toText(normalizeStored(v.value))}`
		}
		if ('id' in v) {
			return v.id
		}
	}
	return value
}

const coerceCheckbox = (value: unknown): boolean => {
	if (value === true || value === 'true') {
		return true
	}
	if (value === false || value === 'false') {
		return false
	}
	return Boolean(value)
}

const coerceDate = (value: unknown): null | number => {
	let ms: number
	if (value instanceof Date) {
		ms = value.getTime()
	} else if (typeof value === 'number') {
		ms = value
	} else {
		ms = Date.parse(toText(value))
	}
	return Number.isNaN(ms) ? null : ms
}

const coerceNumber = (value: unknown): null | number => {
	const n = Number(value)
	return Number.isNaN(n) ? null : n
}

/** @description Coercion per field type; every other type (relationships included) compares as text. */
const COERCERS = new Map<string, (value: unknown) => unknown>([
	['checkbox', coerceCheckbox],
	['date', coerceDate],
	['number', coerceNumber],
])

export const coerce = (value: unknown, type: string): unknown => {
	if (value === null || value === undefined) {
		return null
	}
	if (typeof value === 'object' && !(value instanceof Date)) {
		const normalized = normalizeStored(value)
		return normalized && typeof normalized === 'object' ? normalized : coerce(normalized, type)
	}
	const coercer = COERCERS.get(type)
	return coercer ? coercer(value) : toText(value)
}

export const compare = (a: unknown, b: unknown): number => {
	if (a === b) {
		return 0
	}
	if (typeof a === 'number' && typeof b === 'number') {
		return a - b
	}
	if (typeof a === 'boolean' && typeof b === 'boolean') {
		return Number(a) - Number(b)
	}
	return toText(a).localeCompare(toText(b))
}
