import type { FlattenedField, Where } from 'payload'

import type { FieldInfo } from './coerce.js'
import { coerce, compare, isList, isNullish, normalizeStored, toText } from './coerce.js'
import { KVQueryError } from './errors.js'
import { isOperator, matchOperator } from './operators.js'

export type { FieldInfo } from './coerce.js'
export { coerce } from './coerce.js'
export { KVQueryError } from './errors.js'

/**
 * @description In-memory implementation of Payload's `where` and `sort` semantics for documents
 * stored in KV.
 */

type Doc = Record<string, unknown>

const BUILTIN: Record<string, FieldInfo> = {
	createdAt: { type: 'date', hasMany: false },
	id: { type: 'text', hasMany: false },
	updatedAt: { type: 'date', hasMany: false },
}

/** @description Field info for `<relationship>.value` / `.relationTo` of a polymorphic relationship. */
const relationshipInfo = (
	field: FlattenedField & { type: 'relationship' | 'upload' },
	segments: string[],
	i: number,
): FieldInfo => {
	const next = segments[i + 1]
	if (
		Array.isArray(field.relationTo) &&
		(next === 'value' || next === 'relationTo') &&
		i + 2 === segments.length
	) {
		return { type: next === 'value' ? 'relationship' : 'text', hasMany: Boolean(field.hasMany) }
	}
	throw new KVQueryError(
		`querying through relationship "${segments.slice(0, i + 1).join('.')}" is not supported on KV collections`,
	)
}

/** @description The fields nested inside a group / array / tab (or every block), if any. */
const nestedFields = (field: FlattenedField): FlattenedField[] | undefined => {
	if ('flattenedFields' in field && Array.isArray(field.flattenedFields)) {
		return field.flattenedFields
	}
	if (field.type === 'blocks') {
		return field.blocks.flatMap(
			(b) => (b as { flattenedFields?: FlattenedField[] }).flattenedFields ?? [],
		)
	}
	return undefined
}

/**
 * @description Resolves a dotted path to field info, validating that it does not cross
 * relationships.
 */
export const resolveFieldInfo = (fields: FlattenedField[], path: string): FieldInfo => {
	const segments = path.split('.')
	let current: FlattenedField[] = fields
	for (const [i, seg] of segments.entries()) {
		const builtin = i === 0 ? BUILTIN[seg] : undefined
		if (builtin && !current.some((f) => f.name === seg)) {
			if (segments.length > 1) {
				throw new KVQueryError(`cannot query nested path "${path}"`)
			}
			return builtin
		}
		const field: FlattenedField | undefined = current.find((f) => f.name === seg)
		if (!field) {
			throw new KVQueryError(`unknown field path "${path}"`)
		}
		const last = i === segments.length - 1
		if (last) {
			return { type: field.type, hasMany: Boolean((field as { hasMany?: boolean }).hasMany) }
		}
		if (field.type === 'relationship' || field.type === 'upload') {
			return relationshipInfo(field, segments, i)
		}
		const nested = nestedFields(field)
		if (!nested) {
			throw new KVQueryError(`cannot query nested path "${path}"`)
		}
		current = nested
	}
	throw new KVQueryError(`unknown field path "${path}"`)
}

/** @description Collects every value found at a dotted path (arrays are flattened). */
export const valuesAt = (doc: unknown, path: string): unknown[] => {
	let current: unknown[] = [doc]
	for (const seg of path.split('.')) {
		const next: unknown[] = []
		for (const item of current) {
			const items = isList(item) ? item : [item]
			for (const it of items) {
				if (it && typeof it === 'object' && seg in it) {
					next.push((it as Doc)[seg])
				}
			}
		}
		current = next
	}
	return current.flatMap((v): unknown[] => {
		if (!isList(v)) {
			return [v]
		}
		return v.length > 0 ? v : [undefined]
	})
}

/** @description Whether `doc` satisfies every operator of one field condition. */
const matchesField = (
	doc: Doc,
	key: string,
	condition: unknown,
	fields: FlattenedField[],
): boolean => {
	const info = resolveFieldInfo(fields, key)
	const raw = valuesAt(doc, key)
	for (const [op, operand] of Object.entries(condition as Record<string, unknown>)) {
		if (!isOperator(op)) {
			throw new KVQueryError(`operator "${op}" is not supported on KV collections`)
		}
		if (!matchOperator(raw, op, operand, info)) {
			return false
		}
	}
	return true
}

export const matchesWhere = (
	doc: Doc,
	where: undefined | Where,
	fields: FlattenedField[],
): boolean => {
	if (!where) {
		return true
	}
	return Object.entries(where as Record<string, unknown>).every(([key, condition]) => {
		if (condition === undefined) {
			return true
		}
		if (key === 'and') {
			return (condition as Where[]).every((w) => matchesWhere(doc, w, fields))
		}
		if (key === 'or') {
			const list = condition as Where[]
			return list.length === 0 || list.some((w) => matchesWhere(doc, w, fields))
		}
		return matchesField(doc, key, condition, fields)
	})
}

const sortList = (sort: unknown): unknown[] => {
	if (isList(sort)) {
		return sort
	}
	return typeof sort === 'string' ? sort.split(',') : []
}

/** @description Parses Payload's `sort` argument into `[path, direction]` pairs. */
export const parseSort = (sort: unknown): { desc: boolean; path: string }[] =>
	sortList(sort)
		.map((s) => toText(s).trim())
		.filter(Boolean)
		.map((s) => (s.startsWith('-') ? { desc: true, path: s.slice(1) } : { desc: false, path: s }))

type SortSpec = { desc: boolean; info: FieldInfo; path: string }

/** @description Compares two documents on one sort key (nulls last). */
const compareOn = (a: Doc, b: Doc, spec: SortSpec): number => {
	const va = coerce(normalizeStored(valuesAt(a, spec.path)[0]), spec.info.type)
	const vb = coerce(normalizeStored(valuesAt(b, spec.path)[0]), spec.info.type)
	if (isNullish(va) && isNullish(vb)) {
		return 0
	}
	if (isNullish(va)) {
		return 1
	}
	if (isNullish(vb)) {
		return -1
	}
	const c = compare(va, vb)
	return spec.desc ? -c : c
}

export const sortDocs = (docs: Doc[], sort: unknown, fields: FlattenedField[]): Doc[] => {
	const keys = parseSort(sort)
	if (keys.length === 0) {
		keys.push({ desc: true, path: 'createdAt' })
	}
	const specs: SortSpec[] = keys.map((k) => ({
		desc: k.desc,
		info: resolveFieldInfo(fields, k.path),
		path: k.path,
	}))
	return [...docs].toSorted((a, b) => {
		for (const spec of specs) {
			const c = compareOn(a, b, spec)
			if (c !== 0) {
				return c
			}
		}
		return compare(toText(b.id), toText(a.id))
	})
}
