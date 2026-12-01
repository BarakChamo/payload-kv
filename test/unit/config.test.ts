import type { CollectionConfig, Config } from 'payload'

import { describe, expect, test } from 'vitest'

import { cloudflareKVDriver } from '../../src/drivers/cloudflare.js'
import { memoryDriver } from '../../src/drivers/memory.js'
import { kvCounter, kvJoin, kvList, kvPlugin, kvRef, kvSet, kvSetHas, kvValue } from '../../src/index.js'

const db = { defaultIDType: 'number', init: () => ({}) as never, name: 'fake' } as unknown as Config['db']
const apply = (collections: CollectionConfig[], options: Partial<Parameters<typeof kvPlugin>[0]> = {}) =>
  kvPlugin({ driver: memoryDriver(), ...options })({ collections, db, secret: 'x' } as Config)

const Res: CollectionConfig = { slug: 'res', custom: { kv: true }, fields: [{ name: 'post', type: 'relationship', relationTo: 'posts' }] }

describe('plugin configuration', () => {
  test('requires a driver', () => {
    expect(() => kvPlugin({} as never)({ collections: [] } as never)).toThrow(/driver/)
  })

  test('KV fields are virtual and keep their Payload type', () => {
    expect(kvCounter({ name: 'n' })).toMatchObject({ type: 'number', virtual: true, admin: { readOnly: true } })
    expect(kvValue({ name: 'v', type: 'select', options: ['a'] })).toMatchObject({ type: 'select', options: ['a'], admin: { readOnly: false } })
    expect(kvList({ name: 'l', fields: [{ name: 'body', type: 'text' }] })).toMatchObject({ type: 'array' })
    expect((kvList({ name: 'l', fields: [] }) as { fields: { name: string }[] }).fields.map((f) => f.name)).toEqual(['createdAt'])
    expect(kvSet({ name: 's' })).toMatchObject({ type: 'number' })
    expect(kvSet({ name: 's', expose: 'members' })).toMatchObject({ type: 'text', hasMany: true })
    expect(kvSetHas({ name: 'h', set: 's' })).toMatchObject({ type: 'checkbox' })
    expect(kvRef({ name: 'r', relationTo: 'res' })).toMatchObject({ type: 'relationship', relationTo: 'res', hasMany: false })
  })

  test('KV collections: hidden from the db schema concerns, id/expiresAt added, versions off', () => {
    const config = apply([{ slug: 'posts', fields: [kvRef({ name: 'r', relationTo: 'res' })] }, { ...Res, custom: { kv: { ttl: 60 } } }])
    const res = config.collections!.find((c) => c.slug === 'res')!
    expect(res).toMatchObject({ lockDocuments: false, versions: false })
    expect(res.fields.map((f) => (f as { name?: string }).name)).toEqual(['id', 'post', 'expiresAt'])
    const posts = config.collections!.find((c) => c.slug === 'posts')!
    expect(posts.fields.map((f) => (f as { name?: string }).name)).toContain('rKvRef')
  })

  test('rejects unsupported KV collection features', () => {
    expect(() => apply([{ ...Res, versions: { drafts: true } }])).toThrow(/versions/)
    expect(() => apply([{ ...Res, auth: true }])).toThrow(/auth/)
    expect(() => apply([{ ...Res, fields: [{ name: 't', type: 'text', localized: true }] }])).toThrow(/localized/)
    expect(() => apply([{ ...Res, fields: [kvCounter({ name: 'c' })] }])).toThrow(/kv\* fields/)
    expect(() => apply([{ ...Res, custom: { kv: { ttl: { field: 'nope' } } } }])).toThrow(/ttl.field/)
    expect(() => kvPlugin({ collections: { missing: true }, driver: memoryDriver() })({ collections: [], db } as never)).toThrow(/not in config/)
  })

  test('rejects database relationships into KV collections', () => {
    expect(() => apply([{ slug: 'posts', fields: [{ name: 'r', type: 'relationship', relationTo: 'res' as never }] }, Res])).toThrow(/kvRef/)
  })

  test('validates KV field usage', () => {
    expect(() => apply([{ slug: 'p', fields: [kvValue({ name: 'v', type: 'text', index: true })] }])).toThrow(/indexed/)
    expect(() => apply([{ slug: 'p', fields: [kvValue({ name: 'v', type: 'number', index: true, ttl: 5 })] }])).toThrow(/ttl/)
    expect(() => apply([{ slug: 'p', fields: [{ name: 'g', type: 'group', fields: [kvCounter({ name: 'c' })] }] }])).toThrow(/top-level/)
    expect(() => apply([{ slug: 'p', fields: [kvRef({ name: 'r', relationTo: 'p' })] }])).toThrow(/KV collection/)
    expect(() => apply([{ slug: 'p', fields: [kvSetHas({ name: 'h', set: 'nope' })] }])).toThrow(/kvSet/)
    expect(() => apply([{ slug: 'p', fields: [kvJoin({ name: 'j', collection: 'res', on: 'post', sort: '-post' })] }, Res])).toThrow(/range-indexed/)
    // allowed inside rows / collapsibles / unnamed tabs
    expect(() =>
      apply([
        {
          slug: 'p',
          fields: [
            { type: 'row', fields: [kvCounter({ name: 'a' })] },
            { type: 'tabs', tabs: [{ label: 'T', fields: [kvCounter({ name: 'b' })] }] },
          ],
        },
      ]),
    ).not.toThrow()
  })

  test('non-atomic drivers need allowNonAtomic for counters, lists, sets and indexes', () => {
    const binding = { delete: async () => {}, get: async () => null, list: async () => ({ keys: [], list_complete: true }), put: async () => {} }
    const driver = cloudflareKVDriver({ binding })
    const posts: CollectionConfig = { slug: 'p', fields: [kvCounter({ name: 'c' })] }
    expect(() => kvPlugin({ driver })({ collections: [posts], db } as Config)).toThrow(/allowNonAtomic/)
    expect(() => kvPlugin({ allowNonAtomic: true, driver })({ collections: [posts], db } as Config)).not.toThrow()
    expect(() => kvPlugin({ driver })({ collections: [{ slug: 'p', fields: [kvValue({ name: 'v', type: 'text', ttl: 60 })] }], db } as Config)).not.toThrow()
  })

  test('disabled keeps the schema but adds no adapter wrapping or endpoints', () => {
    const config = kvPlugin({ disabled: true, driver: memoryDriver() })({
      collections: [{ slug: 'p', fields: [kvCounter({ name: 'c', sync: true })] }],
      db,
    } as Config)
    expect(config.db).toBe(db)
    expect(config.collections![0]!.fields.map((f) => (f as { name?: string }).name)).toEqual(['c', 'cSnapshot'])
    expect(config.endpoints ?? []).toEqual([])
  })
})
