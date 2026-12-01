import type { PayloadRequest } from 'payload'

import { getKV } from './ops.js'

type GQL = Record<string, any>

const parseLiteral = (gql: GQL, ast: Record<string, any>): unknown => {
  switch (ast.kind) {
    case gql.Kind.STRING:
    case gql.Kind.BOOLEAN:
      return ast.value
    case gql.Kind.INT:
    case gql.Kind.FLOAT:
      return Number(ast.value)
    case gql.Kind.OBJECT:
      return Object.fromEntries(ast.fields.map((f: Record<string, any>) => [f.name.value, parseLiteral(gql, f.value)]))
    case gql.Kind.LIST:
      return ast.values.map((v: Record<string, any>) => parseLiteral(gql, v))
    default:
      return null
  }
}

/**
 * Adds one `kv` mutation for the atomic API:
 *   mutation { kv(collection: "posts", id: "1", field: "likes", op: "incr", by: 1) }
 * Returns JSON (the operation's result). Uses the graphql module Payload passes in, so there is
 * never a second copy of `graphql`.
 */
export const kvMutations = (graphQL: GQL) => {
  const JSONScalar = new graphQL.GraphQLScalarType({
    name: 'PayloadKVJSON',
    parseLiteral: (ast: Record<string, any>) => parseLiteral(graphQL, ast),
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
      resolve: async (_root: unknown, args: Record<string, any>, context: { req: PayloadRequest }) => {
        const req = context.req
        const kv = getKV(req.payload)
        const base = { collection: args.collection, field: args.field, id: args.id, overrideAccess: false, req }
        switch (args.op) {
          case 'get':
            return kv.get(base)
          case 'incr':
            return kv.incr({ ...base, by: args.by ?? 1 })
          case 'set':
            return kv.set({ ...base, value: args.value })
          case 'clear':
            await kv.clear(base)
            return true
          case 'push':
            return kv.push({ ...base, item: args.item })
          case 'list':
            return kv.list({ ...base, limit: args.limit, offset: args.offset })
          case 'add':
            return kv.add({ ...base, member: args.member ?? undefined })
          case 'remove':
            return kv.remove({ ...base, member: args.member ?? undefined })
          case 'toggle':
            return kv.toggle({ ...base, member: args.member ?? undefined })
          case 'has':
            return kv.has({ ...base, member: args.member ?? undefined })
          default:
            throw new Error(`[payload-kv] unknown op "${String(args.op)}"`)
        }
      },
      type: JSONScalar,
    },
  }
}
