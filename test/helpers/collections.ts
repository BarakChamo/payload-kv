import type { CollectionConfig } from 'payload'

import { kvCounter, kvJoin, kvList, kvRef, kvSet, kvSetHas, kvValue } from '../../src/index.js'

const role = (req: { user?: unknown }) => String((req.user as { role?: string } | null)?.role)
export const isRole =
  (...roles: string[]) =>
  ({ req }: { req: { user?: unknown } }) =>
    roles.includes(role(req))

export const Users: CollectionConfig = {
  slug: 'users',
  access: { read: () => true },
  auth: true,
  fields: [
    { name: 'role', type: 'select', defaultValue: 'viewer', options: ['admin', 'editor', 'viewer'] },
    { name: 'favoritePost', type: 'relationship', relationTo: 'posts' },
    kvJoin({ name: 'reservations', collection: 'reservations', on: 'user', limit: 5 }),
  ],
}

export const Posts: CollectionConfig = {
  slug: 'posts',
  access: {
    create: isRole('admin', 'editor'),
    delete: isRole('admin'),
    // viewers only see published posts
    read: ({ req }) => (role(req) === 'admin' || role(req) === 'editor' ? true : { published: { equals: true } }),
    update: isRole('admin', 'editor'),
  },
  hooks: {
    afterChange: [
      ({ context }) => {
        if (context.failAfter) {
          throw new Error('failing after the database write (test)')
        }
      },
    ],
  },
  fields: [
    { name: 'title', type: 'text', required: true },
    { name: 'published', type: 'checkbox', defaultValue: true },
    { name: 'category', type: 'select', options: ['news', 'tech', 'life'] },
    {
      type: 'row',
      fields: [
        kvCounter({ name: 'views', index: true, sync: true }),
        kvSet({
          name: 'likes',
          index: true,
          // any logged-in user may like (but only as themselves, enforced by the API)
          writeAccess: ({ req }) => Boolean(req.user),
        }),
      ],
    },
    kvSetHas({ name: 'likedByMe', set: 'likes' }),
    kvCounter({ name: 'stock', index: true, max: 100, min: 0 }),
    kvCounter({ name: 'impressions', cacheTTL: 60 }),
    kvList({
      name: 'comments',
      fields: [
        { name: 'author', type: 'text' },
        { name: 'body', type: 'textarea' },
      ],
      max: 50,
      readLimit: 3,
      sync: true,
      writeAccess: ({ req }) => Boolean(req.user),
    }),
    kvValue({ name: 'score', type: 'number', index: true }),
    kvValue({ name: 'featuredUntil', type: 'date', index: true }),
    kvValue({ name: 'banner', type: 'text', ttl: 3600 }),
    kvValue({ name: 'secretNote', type: 'text', access: { read: isRole('admin') } }),
    kvRef({ name: 'pinnedReservation', relationTo: 'reservations' }),
    kvJoin({ name: 'reservations', collection: 'reservations', on: 'post', limit: 10 }),
  ],
}

/** Stored entirely in KV, expires 15 minutes after creation. */
export const Reservations: CollectionConfig = {
  slug: 'reservations',
  access: {
    create: ({ req }) => Boolean(req.user),
    delete: isRole('admin'),
    read: ({ req }) => (role(req) === 'admin' ? true : req.user ? { user: { equals: (req.user as { id: number }).id } } : false),
    update: isRole('admin'),
  },
  admin: { defaultColumns: ['code', 'status', 'seats', 'post', 'expiresAt'], useAsTitle: 'code' },
  custom: { kv: { indexes: ['status', 'seats', 'post'], ttl: 900 } },
  fields: [
    { name: 'code', type: 'text', required: true, unique: true },
    { name: 'status', type: 'select', defaultValue: 'held', options: ['held', 'confirmed', 'cancelled'] },
    { name: 'seats', type: 'number', defaultValue: 1 },
    { name: 'post', type: 'relationship', relationTo: 'posts' },
    { name: 'user', type: 'relationship', relationTo: 'users' },
    { name: 'tags', type: 'text', hasMany: true },
    {
      name: 'meta',
      type: 'group',
      fields: [
        { name: 'source', type: 'text' },
        { name: 'priority', type: 'number' },
      ],
    },
  ],
}

/** A KV collection without TTL (sessions-like). */
export const Presence: CollectionConfig = {
  slug: 'presence',
  custom: { kv: true },
  access: { create: () => true, delete: () => true, read: () => true, update: () => true },
  fields: [
    { name: 'room', type: 'text', index: true },
    { name: 'user', type: 'relationship', relationTo: 'users' },
    { name: 'lastSeen', type: 'date', index: true },
    { name: 'seq', type: 'number', unique: true },
  ],
}
