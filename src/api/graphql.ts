import type { ValueNode } from 'graphql'
import type { GraphQLExtension, PayloadRequest } from 'payload'

import { getKV } from './ops.js'

/** @description The `graphql` module Payload passes to a GraphQL extension. */
type GQL = Parameters<GraphQLExtension>[0]

/** @description The arguments of the `kv` mutation, as GraphQL hands them to the resolver. */
type KVMutationArgs = {
	by?: null | number
	collection: string
	field: string
	id: string
	item?: unknown
	limit?: null | number
	member?: null | string
	offset?: null | number
	op: string
	value?: unknown
}

const parseLiteral = (gql: GQL, ast: ValueNode): unknown => {
	if (ast.kind === gql.Kind.STRING || ast.kind === gql.Kind.BOOLEAN) {
		return ast.value
	}
	if (ast.kind === gql.Kind.INT || ast.kind === gql.Kind.FLOAT) {
		return Number(ast.value)
	}
	if (ast.kind === gql.Kind.OBJECT) {
		return Object.fromEntries(ast.fields.map((f) => [f.name.value, parseLiteral(gql, f.value)]))
	}
	if (ast.kind === gql.Kind.LIST) {
		return ast.values.map((v) => parseLiteral(gql, v))
	}
	return null
}

/**
 * @description Adds one `kv` mutation for the atomic API:
 * mutation { kv(collection: "posts", id: "1", field: "likes", op: "incr", by: 1) }
 * Returns JSON (the operation's result). Uses the graphql module Payload passes in, so there is
 * never a second copy of `graphql`.
 */
export const kvMutations = (graphQL: GQL) => {
	const JSONScalar = new graphQL.GraphQLScalarType({
		name: 'PayloadKVJSON',
		parseLiteral: (ast: ValueNode) => parseLiteral(graphQL, ast),
		parseValue: (v: unknown) => v,
		serialize: (v: unknown) => v,
	})
	return {
		kv: {
			args: {
				by: { type: graphQL.GraphQLFloat },
				collection: { type: new graphQL.GraphQLNonNull(graphQL.GraphQLString) },
				field: { type: new graphQL.GraphQLNonNull(graphQL.GraphQLString) },
				id: { type: new graphQL.GraphQLNonNull(graphQL.GraphQLString) },
				item: { type: JSONScalar },
				limit: { type: graphQL.GraphQLInt },
				member: { type: graphQL.GraphQLString },
				offset: { type: graphQL.GraphQLInt },
				op: { type: new graphQL.GraphQLNonNull(graphQL.GraphQLString) },
				value: { type: JSONScalar },
			},
			resolve: async (_root: unknown, args: KVMutationArgs, context: { req: PayloadRequest }) => {
				const req = context.req
				const kv = getKV(req.payload)
				const base = {
					collection: args.collection,
					field: args.field,
					id: args.id,
					overrideAccess: false,
					req,
				}
				switch (args.op) {
					case 'get': {
						return kv.get(base)
					}
					case 'incr': {
						return kv.incr({ ...base, by: args.by ?? 1 })
					}
					case 'set': {
						return kv.set({ ...base, value: args.value })
					}
					case 'clear': {
						await kv.clear(base)
						return true
					}
					case 'push': {
						return kv.push({ ...base, item: args.item as Record<string, unknown> })
					}
					case 'list': {
						return kv.list({
							...base,
							limit: args.limit ?? undefined,
							offset: args.offset ?? undefined,
						})
					}
					case 'add': {
						return kv.add({ ...base, member: args.member ?? undefined })
					}
					case 'remove': {
						return kv.remove({ ...base, member: args.member ?? undefined })
					}
					case 'toggle': {
						return kv.toggle({ ...base, member: args.member ?? undefined })
					}
					case 'has': {
						return kv.has({ ...base, member: args.member ?? undefined })
					}
					default: {
						throw new Error(`[payload-kv] unknown op "${args.op}"`)
					}
				}
			},
			type: JSONScalar,
		},
	}
}
