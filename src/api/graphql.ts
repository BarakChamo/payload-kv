import type { ValueNode } from 'graphql'
import type { GraphQLExtension, PayloadRequest } from 'payload'

import type { Duration } from '../utils/duration.js'
import type { KVApi } from './ops.js'
import { getKV } from './ops.js'
import type { KVOpArgs } from './types.js'

/** @description The `graphql` module Payload passes to a GraphQL extension. */
type GQL = Parameters<GraphQLExtension>[0]

/** @description The arguments of the `kv` mutation, as GraphQL hands them to the resolver. */
type KVMutationArgs = {
	by?: null | number
	collection: string
	expected?: unknown
	field: string
	id: string
	item?: unknown
	limit?: null | number
	member?: null | string
	offset?: null | number
	op: string
	ttl?: unknown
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

type Base = Pick<KVOpArgs, 'collection' | 'field' | 'id' | 'overrideAccess' | 'req'>

const orUndefined = <T>(value: null | T | undefined): T | undefined => value ?? undefined

/** @description The `kv` mutation's operations, by `op`. */
const OPS: Record<string, (kv: KVApi, base: Base, args: KVMutationArgs) => Promise<unknown>> = {
	add: async (kv, base, args) => kv.add({ ...base, member: orUndefined(args.member) }),
	clear: async (kv, base) => kv.clear(base).then(() => true),
	clearIf: async (kv, base, args) => kv.clearIf({ ...base, expected: args.expected }),
	get: async (kv, base) => kv.get(base),
	has: async (kv, base, args) => kv.has({ ...base, member: orUndefined(args.member) }),
	incr: async (kv, base, args) => kv.incr({ ...base, by: args.by ?? 1 }),
	list: async (kv, base, args) =>
		kv.list({ ...base, limit: orUndefined(args.limit), offset: orUndefined(args.offset) }),
	push: async (kv, base, args) => kv.push({ ...base, item: args.item as Record<string, unknown> }),
	remove: async (kv, base, args) => kv.remove({ ...base, member: orUndefined(args.member) }),
	set: async (kv, base, args) => kv.set({ ...base, value: args.value }),
	setIf: async (kv, base, args) =>
		kv.setIf({ ...base, expected: args.expected, value: args.value }),
	toggle: async (kv, base, args) => kv.toggle({ ...base, member: orUndefined(args.member) }),
	touch: async (kv, base, args) => kv.touch({ ...base, ttl: orUndefined(args.ttl as Duration) }),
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
				expected: { type: JSONScalar },
				field: { type: new graphQL.GraphQLNonNull(graphQL.GraphQLString) },
				id: { type: new graphQL.GraphQLNonNull(graphQL.GraphQLString) },
				item: { type: JSONScalar },
				limit: { type: graphQL.GraphQLInt },
				member: { type: graphQL.GraphQLString },
				offset: { type: graphQL.GraphQLInt },
				op: { type: new graphQL.GraphQLNonNull(graphQL.GraphQLString) },
				ttl: { type: JSONScalar },
				value: { type: JSONScalar },
			},
			resolve: async (_root: unknown, args: KVMutationArgs, context: { req: PayloadRequest }) => {
				const req = context.req
				const base = {
					collection: args.collection,
					field: args.field,
					id: args.id,
					overrideAccess: false,
					req,
				}
				const run = Object.hasOwn(OPS, args.op) ? OPS[args.op] : undefined
				if (!run) {
					throw new Error(`[payload-kv] unknown op "${args.op}"`)
				}
				return run(getKV(req.payload), base, args)
			},
			type: JSONScalar,
		},
	}
}
