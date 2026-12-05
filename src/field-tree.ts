import type { Field, FieldHook } from 'payload'

import { getKVFieldDef } from './fields.js'

/**
 * @description A field config seen through the properties the plugin inspects (Payload's `Field` is a
 * union that only exposes them per field type).
 */
export type FieldNode = {
	[key: string]: unknown
	access?: { [key: string]: unknown; read?: unknown }
	blocks?: FieldNode[]
	collection?: string | string[]
	fields?: Field[]
	hidden?: boolean
	hooks?: { [key: string]: unknown; afterRead?: FieldHook[] }
	index?: boolean
	localized?: boolean
	name?: string
	relationTo?: string | string[]
	tabs?: FieldNode[]
	type?: string
	unique?: boolean
	virtual?: unknown
}

/** @description Any field config (a `Field`, or the `field` a hook receives) as a FieldNode. */
export const asNode = (field: object): FieldNode => field as FieldNode
export const asField = (node: FieldNode): Field => node as unknown as Field

/** @description A copy of `node` with other child fields. */
const withFields = (node: FieldNode, fields: Field[]): FieldNode => ({ ...node, fields })

/** @description A `nested` callback for walks that don't care about KV fields in named containers. */
export const ignoreNested = (): undefined => undefined

const scanNested = (
	fields: Field[] | undefined,
	nested: (field: FieldNode, path: string) => void,
	path: string,
) => {
	for (const field of fields ?? []) {
		const f = asNode(field)
		if (getKVFieldDef(f)) {
			nested(f, `${path}${f.name}`)
		}
		if (Array.isArray(f.fields)) {
			scanNested(f.fields, nested, f.name ? `${path}${f.name}.` : path)
		}
		if (Array.isArray(f.tabs)) {
			for (const tab of f.tabs) {
				scanNested(tab.fields, nested, tab.name ? `${path}${tab.name}.` : path)
			}
		}
		if (Array.isArray(f.blocks)) {
			for (const block of f.blocks) {
				scanNested(block.fields, nested, `${path}${f.name}.`)
			}
		}
	}
}

/**
 * @description Applies `fn` to every field reachable without crossing a named data container (top-level,
 * rows, collapsibles, unnamed tabs). Calls `nested` for KV fields found inside named containers.
 */
export const mapTopLevel = (
	fields: Field[],
	fn: (field: FieldNode) => FieldNode,
	nested: (field: FieldNode, path: string) => void,
	path = '',
): Field[] =>
	fields.map((field) => {
		const f = asNode(field)
		if (getKVFieldDef(f)) {
			return asField(fn(f))
		}
		if (f.type === 'row' || f.type === 'collapsible' || (f.type === 'group' && !f.name)) {
			return asField({ ...f, fields: mapTopLevel(f.fields ?? [], fn, nested, path) })
		}
		if (f.type === 'tabs') {
			return asField({
				...f,
				tabs: (f.tabs ?? []).map((tab) => {
					if (tab.name) {
						scanNested(tab.fields, nested, `${path}${tab.name}.`)
						return tab
					}
					return withFields(tab, mapTopLevel(tab.fields ?? [], fn, nested, path))
				}),
			})
		}
		if (f.type === 'group' || f.type === 'array' || f.type === 'blocks') {
			scanNested(
				f.type === 'blocks' ? (f.blocks ?? []).flatMap((b) => b.fields ?? []) : f.fields,
				nested,
				`${path}${f.name}.`,
			)
			return field
		}
		return asField(fn(f))
	})

export const collectTopLevel = (fields: Field[]): FieldNode[] => {
	const out: FieldNode[] = []
	mapTopLevel(
		fields,
		(f) => {
			out.push(f)
			return f
		},
		ignoreNested,
	)
	return out
}

export const hasField = (fields: Field[], name: string): boolean =>
	collectTopLevel(fields).some((f) => f.name === name)

export const containsJoinOrLocalized = (fields: Field[] | undefined): string | undefined => {
	for (const field of fields ?? []) {
		const f = asNode(field)
		if (f.type === 'join') {
			return `join field "${f.name}"`
		}
		if (f.localized) {
			return `localized field "${f.name}"`
		}
		const nested =
			containsJoinOrLocalized(f.fields) ??
			f.tabs?.map((t) => containsJoinOrLocalized(t.fields)).find(Boolean) ??
			f.blocks?.map((b) => containsJoinOrLocalized(b.fields)).find(Boolean)
		if (nested) {
			return nested
		}
	}
	return undefined
}

/**
 * @description Fields (outside KV collections) that would make the database reference a KV
 * collection.
 */
export const findReferences = (
	fields: Field[] | undefined,
	kvSlugs: Set<string>,
	path: string,
	out: string[],
): void => {
	for (const field of fields ?? []) {
		const f = asNode(field)
		const targets = f.type === 'join' ? [f.collection].flat() : [f.relationTo].flat()
		if (
			(f.type === 'relationship' || f.type === 'upload' || f.type === 'join') &&
			!f.virtual &&
			targets.some((t) => t !== undefined && kvSlugs.has(t))
		) {
			out.push(`${path}${f.name}`)
		}
		findReferences(f.fields, kvSlugs, f.name ? `${path}${f.name}.` : path, out)
		for (const tab of f.tabs ?? []) {
			findReferences(tab.fields, kvSlugs, tab.name ? `${path}${tab.name}.` : path, out)
		}
		for (const block of f.blocks ?? []) {
			findReferences(block.fields, kvSlugs, `${path}${f.name}.`, out)
		}
	}
}
