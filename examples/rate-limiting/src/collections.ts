import type { CollectionConfig } from 'payload'

import { kvCounter } from 'payload-kv'

import type { RateLimiter } from './limiter.js'

import { BLOCKS, ipOf, isExternal, type Limits, RULES } from './limits.js'

const isAdmin = ({ req }: { req: { user?: unknown } }): boolean => (req.user as null | { role?: string })?.role === 'admin'

export const createCollections = ({ limiter, limits }: { limiter: RateLimiter; limits: Limits }): CollectionConfig[] => {
  const Users: CollectionConfig = {
    slug: 'users',
    access: { admin: isAdmin, read: ({ req }) => (isAdmin({ req }) ? true : req.user ? { id: { equals: req.user.id } } : false) },
    admin: { defaultColumns: ['email', 'role', 'rateLimited'], useAsTitle: 'email' },
    auth: true,
    hooks: {
      beforeOperation: [
        // Brute-force protection per IP, across all accounts. Runs before the password check,
        // so a correct password does not get through once the IP is over the limit.
        async ({ args, operation, req }) => {
          if (operation === 'login' && isExternal(req)) {
            await limits.enforce(req, RULES.login, `ip:${ipOf(req)}`)
          }
          return args
        },
      ],
    },
    fields: [
      { name: 'role', type: 'select', defaultValue: 'member', options: ['admin', 'member'], saveToJWT: true },
      // How often this account was rate limited. In KV, so counting costs no database write;
      // indexed, so admins can sort users by it.
      kvCounter({ name: 'rateLimited', admin: { readOnly: true }, index: true, writeAccess: () => false }),
    ],
  }

  const Comments: CollectionConfig = {
    slug: 'comments',
    access: { create: ({ req }) => Boolean(req.user), read: () => true },
    hooks: {
      beforeOperation: [
        async ({ args, operation, req }) => {
          if (operation === 'create' && isExternal(req)) {
            await limits.enforce(req, RULES.comment)
          }
          return args
        },
      ],
    },
    fields: [
      { name: 'body', type: 'textarea', required: true },
      { name: 'author', type: 'relationship', relationTo: 'users' },
    ],
  }

  /**
   * Temporary blocks, stored only in KV and gone when `until` passes. Clients get here by
   * piling up rejected requests; admins can also block a client by hand, or delete a block to
   * lift it. The hooks mirror each block into the limiter's marker key, which every rate-limit
   * check reads in the same round trip.
   */
  const Blocks: CollectionConfig = {
    slug: BLOCKS,
    access: { create: isAdmin, delete: isAdmin, read: isAdmin, update: isAdmin },
    admin: { defaultColumns: ['client', 'reason', 'until'], useAsTitle: 'client' },
    custom: { kv: { indexes: ['client'], ttl: { field: 'until' } } },
    hooks: {
      afterChange: [
        async ({ doc }) => {
          await limiter.block(doc.client, Date.parse(doc.until))
        },
      ],
      afterDelete: [
        async ({ doc }) => {
          await limiter.unblock(doc.client)
        },
      ],
    },
    fields: [
      { name: 'client', type: 'text', admin: { description: 'user:<id> or ip:<address>' }, required: true },
      { name: 'reason', type: 'text' },
      { name: 'until', type: 'date', admin: { date: { pickerAppearance: 'dayAndTime' } }, required: true },
    ],
  }

  return [Users, Comments, Blocks]
}
