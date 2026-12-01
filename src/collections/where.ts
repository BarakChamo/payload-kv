import type { FlattenedField, Where } from 'payload'

import { APIError } from 'payload'

/**
 * In-memory implementation of Payload's `where` and `sort` semantics for documents stored in KV.
 */

type Doc = Record<string, unknown>

export class KVQueryError extends APIError {
  constructor(message: string) {
    super(`[payload-kv] ${message}`, 400, undefined, true)
  }
}

const OPERATORS = new Set([
  'all',
  'contains',
  'equals',
  'exists',
  'greater_than',
  'greater_than_equal',
  'in',
  'less_than',
  'less_than_equal',
  'like',
  'not_equals',
  'not_in',
  'not_like',
])

export type FieldInfo = { hasMany: boolean; type: string }

const BUILTIN: Record<string, FieldInfo> = {
  createdAt: { type: 'date', hasMany: false },
  id: { type: 'text', hasMany: false },
  updatedAt: { type: 'date', hasMany: false },
}

/** Resolves a dotted path to field info, validating that it does not cross relationships. */
export const resolveFieldInfo = (fields: FlattenedField[], path: string): FieldInfo => {
  const segments = path.split('.')
  let current: FlattenedField[] | undefined = fields
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    if (i === 0 && BUILTIN[seg] && !current?.some((f) => f.name === seg)) {
      if (segments.length > 1) {
        throw new KVQueryError(`cannot query nested path "${path}"`)
      }
      return BUILTIN[seg]
    }
    const field: FlattenedField | undefined = current?.find((f) => f.name === seg)
    if (!field) {
      throw new KVQueryError(`unknown field path "${path}"`)
    }
    const last = i === segments.length - 1
    if (last) {
      return { type: field.type, hasMany: Boolean((field as { hasMany?: boolean }).hasMany) }
    }
    if (field.type === 'relationship' || field.type === 'upload') {
      const next = segments[i + 1]
      if (Array.isArray(field.relationTo) && (next === 'value' || next === 'relationTo') && i + 2 === segments.length) {
        return { type: next === 'value' ? 'relationship' : 'text', hasMany: Boolean(field.hasMany) }
      }
      throw new KVQueryError(
        `querying through relationship "${segments.slice(0, i + 1).join('.')}" is not supported on KV collections`,
      )
    }
    if ('flattenedFields' in field && Array.isArray(field.flattenedFields)) {
      current = field.flattenedFields
      continue
    }
    if (field.type === 'blocks') {
      current = (field.blocks ?? []).flatMap((b) => (b as { flattenedFields?: FlattenedField[] }).flattenedFields ?? [])
      continue
    }
    throw new KVQueryError(`cannot query nested path "${path}"`)
  }
  throw new KVQueryError(`unknown field path "${path}"`)
}

/** Collects every value found at a dotted path (arrays are flattened). */
export const valuesAt = (doc: unknown, path: string): unknown[] => {
  let current: unknown[] = [doc]
  for (const seg of path.split('.')) {
    const next: unknown[] = []
    for (const item of current) {
      const items = Array.isArray(item) ? item : [item]
      for (const it of items) {
        if (it && typeof it === 'object' && seg in (it as Doc)) {
          next.push((it as Doc)[seg])
        }
      }
    }
    current = next
  }
  return current.flatMap((v) => (Array.isArray(v) ? (v.length ? v : [undefined]) : [v]))
}

/** Normalizes stored relationship values to a comparable scalar. */
const normalizeStored = (value: unknown): unknown => {
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const v = value as Doc
    if ('relationTo' in v && 'value' in v) {
      return `${String(v.relationTo)}|${String(normalizeStored(v.value))}`
    }
    if ('id' in v) {
      return v.id
    }
  }
  return value
}

export const coerce = (value: unknown, type: string): unknown => {
  if (value === null || value === undefined) {
    return null
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const normalized = normalizeStored(value)
    return normalized && typeof normalized === 'object' ? normalized : coerce(normalized, type)
  }
  switch (type) {
    case 'checkbox':
      return value === true || value === 'true' ? true : value === false || value === 'false' ? false : Boolean(value)
    case 'date': {
      const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(String(value))
      return Number.isNaN(ms) ? null : ms
    }
    case 'number': {
      const n = Number(value)
      return Number.isNaN(n) ? null : n
    }
    case 'relationship':
    case 'upload':
      return String(value)
    default:
      return typeof value === 'string' ? value : String(value)
  }
}

const compare = (a: unknown, b: unknown): number => {
  if (a === b) {
    return 0
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return a - b
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return Number(a) - Number(b)
  }
  return String(a).localeCompare(String(b))
}

const isNullish = (v: unknown) => v === null || v === undefined

const matchOperator = (raw: unknown[], op: string, operand: unknown, info: FieldInfo): boolean => {
  const values = raw.map((v) => coerce(normalizeStored(v), info.type))
  const present: unknown[] = values.filter((v) => !isNullish(v))
  const listOperand = (): unknown[] =>
    (Array.isArray(operand) ? operand : typeof operand === 'string' ? operand.split(',') : [operand]).map((v) =>
      coerce(v, info.type),
    )

  switch (op) {
    case 'equals': {
      const target = coerce(operand, info.type)
      if (target === null) {
        return present.length === 0
      }
      return present.some((v) => v === target)
    }
    case 'not_equals': {
      const target = coerce(operand, info.type)
      if (target === null) {
        return present.length > 0
      }
      return !present.some((v) => v === target)
    }
    case 'in': {
      const targets = listOperand()
      return present.some((v) => targets.includes(v)) || (targets.includes(null) && present.length === 0)
    }
    case 'not_in': {
      const targets = listOperand()
      return !present.some((v) => targets.includes(v))
    }
    case 'all': {
      const targets = listOperand()
      return targets.every((t) => present.includes(t))
    }
    case 'exists': {
      const want = operand === true || operand === 'true'
      return want ? present.length > 0 : present.length === 0
    }
    case 'greater_than':
    case 'greater_than_equal':
    case 'less_than':
    case 'less_than_equal': {
      const target = coerce(operand, info.type)
      if (target === null) {
        return false
      }
      return present.some((v) => {
        const c = compare(v, target)
        return op === 'greater_than' ? c > 0 : op === 'greater_than_equal' ? c >= 0 : op === 'less_than' ? c < 0 : c <= 0
      })
    }
    case 'contains': {
      if (info.hasMany) {
        const target = coerce(operand, info.type)
        return present.some((v) => v === target)
      }
      const needle = String(operand ?? '').toLowerCase()
      return present.some((v) => String(v).toLowerCase().includes(needle))
    }
    case 'like':
    case 'not_like': {
      const words = String(operand ?? '')
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
      const hit = present.some((v) => {
        const hay = String(v).toLowerCase()
        return words.every((w) => hay.includes(w))
      })
      return op === 'like' ? hit : !hit
    }
    default:
      throw new KVQueryError(`operator "${op}" is not supported on KV collections`)
  }
}

export const matchesWhere = (doc: Doc, where: undefined | Where, fields: FlattenedField[]): boolean => {
  if (!where) {
    return true
  }
  for (const [key, condition] of Object.entries(where)) {
    if (condition === undefined) {
      continue
    }
    if (key === 'and') {
      if (!(condition as Where[]).every((w) => matchesWhere(doc, w, fields))) {
        return false
      }
      continue
    }
    if (key === 'or') {
      const list = condition as Where[]
      if (list.length && !list.some((w) => matchesWhere(doc, w, fields))) {
        return false
      }
      continue
    }
    const info = resolveFieldInfo(fields, key)
    const raw = valuesAt(doc, key)
    for (const [op, operand] of Object.entries(condition as Record<string, unknown>)) {
      if (!OPERATORS.has(op)) {
        throw new KVQueryError(`operator "${op}" is not supported on KV collections`)
      }
      if (!matchOperator(raw, op, operand, info)) {
        return false
      }
    }
  }
  return true
}

/** Parses Payload's `sort` argument into `[path, direction]` pairs. */
export const parseSort = (sort: unknown): { desc: boolean; path: string }[] => {
  const list = Array.isArray(sort) ? sort : typeof sort === 'string' ? sort.split(',') : []
  return list
    .map((s) => String(s).trim())
    .filter(Boolean)
    .map((s) => (s.startsWith('-') ? { desc: true, path: s.slice(1) } : { desc: false, path: s }))
}

export const sortDocs = (docs: Doc[], sort: unknown, fields: FlattenedField[]): Doc[] => {
  const keys = parseSort(sort)
  if (!keys.length) {
    keys.push({ desc: true, path: 'createdAt' })
  }
  const infos = keys.map((k) => resolveFieldInfo(fields, k.path))
  const valueOf = (doc: Doc, i: number) => {
    const v = valuesAt(doc, keys[i]!.path)[0]
    return coerce(normalizeStored(v), infos[i]!.type)
  }
  return [...docs].sort((a, b) => {
    for (let i = 0; i < keys.length; i++) {
      const va = valueOf(a, i)
      const vb = valueOf(b, i)
      if (isNullish(va) && isNullish(vb)) {
        continue
      }
      if (isNullish(va)) {
        return 1
      }
      if (isNullish(vb)) {
        return -1
      }
      const c = compare(va, vb)
      if (c !== 0) {
        return keys[i]!.desc ? -c : c
      }
    }
    return compare(String(b.id), String(a.id))
  })
}
