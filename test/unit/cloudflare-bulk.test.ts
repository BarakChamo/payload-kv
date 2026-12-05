import { describe, expect, test } from 'vitest'

import type { KVNamespaceLike } from '../../src/drivers/cloudflare.js'

import { bindingWithBulkGet, cloudflareKVDriver, CloudflareKVError, cloudflareKVRestNamespace, withKVRetries } from '../../src/drivers/cloudflare.js'
import { workersKVNamespace } from '../helpers/workersKV.js'

type Stored = { expirationTtl?: number; value: string }
type Call = { body?: unknown; route: string }

/**
 * A fake Cloudflare KV REST API over a Map, with the documented bulk endpoints and limits
 * (100 keys per bulk read, 10,000 per bulk write or delete). `reject(key)` makes a bulk write or
 * delete report that key as unsuccessful (Cloudflare answers 200 and lists it).
 */
const restAPI = (options: { reject?: (key: string, attempt: number) => boolean } = {}) => {
  const data = new Map<string, Stored>()
  const calls: Call[] = []
  const attempts = new Map<string, number>()
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
  const rejected = (key: string) => {
    const n = (attempts.get(key) ?? 0) + 1
    attempts.set(key, n)
    return options.reject?.(key, n) ?? false
  }
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const path = String(url).replace(/^.*\/namespaces\/ns/, '')
    const method = init.method ?? 'GET'
    const body = init.body ? (JSON.parse(String(init.body)) as unknown) : undefined
    if (path === '/bulk/get' && method === 'POST') {
      const { keys } = body as { keys: string[] }
      calls.push({ body, route: 'bulk get' })
      if (keys.length > 100) {
        return json({ errors: [{ code: 10029, message: 'You can request a maximum of 100 keys' }], result: null, success: false }, 400)
      }
      return json({ result: { values: Object.fromEntries(keys.map((k) => [k, data.get(k)?.value ?? null])) }, success: true })
    }
    if (path === '/bulk' && method === 'PUT') {
      const entries = body as { expiration_ttl?: number; key: string; value: string }[]
      calls.push({ body, route: 'bulk put' })
      if (entries.length > 10_000 || entries.some((e) => e.expiration_ttl !== undefined && e.expiration_ttl < 60)) {
        return json({ errors: [{ code: 10034, message: 'invalid bulk write' }], success: false }, 400)
      }
      const failed = entries.filter((e) => rejected(e.key)).map((e) => e.key)
      for (const e of entries.filter((x) => !failed.includes(x.key))) {
        data.set(e.key, { expirationTtl: e.expiration_ttl, value: e.value })
      }
      return json({ result: { successful_key_count: entries.length - failed.length, unsuccessful_keys: failed }, success: true })
    }
    if (path === '/bulk/delete' && method === 'POST') {
      const keys = body as string[]
      calls.push({ body, route: 'bulk delete' })
      const failed = keys.filter((k) => rejected(k))
      keys.filter((k) => !failed.includes(k)).forEach((k) => data.delete(k))
      return json({ result: { successful_key_count: keys.length - failed.length, unsuccessful_keys: failed }, success: true })
    }
    if (path.startsWith('/keys')) {
      const prefix = new URL(String(url)).searchParams.get('prefix') ?? ''
      calls.push({ route: 'list' })
      return json({ result: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), result_info: {}, success: true })
    }
    const key = decodeURIComponent(path.replace(/^\/values\//, '').split('?')[0]!)
    calls.push({ route: `${method} ${key}` })
    if (method === 'GET') {
      const hit = data.get(key)
      return hit ? new Response(hit.value) : new Response('not found', { status: 404 })
    }
    if (method === 'PUT') {
      data.set(key, { value: String(init.body) })
      return json({ success: true })
    }
    data.delete(key)
    return json({ success: true })
  }) as typeof globalThis.fetch
  const routes = () => calls.map((c) => c.route)
  return { calls, data, fetch, routes }
}

const opts = { accountId: 'acc', apiToken: 'token', namespaceId: 'ns', readYourWrites: false as const, retryDelayMs: 1 }

describe('REST bulk calls', () => {
  test('a batch reads its keys in one request and writes its changes in one or two', async () => {
    const api = restAPI()
    const d = cloudflareKVDriver({ ...opts, fetch: api.fetch })
    await d.exec([['set', 'old', 'x'], ['set', 'keep', 'y']])
    api.calls.length = 0
    const out = await d.exec([
      ['sadd', 'idx', '1', '2'],
      ['zadd', 'z', 1, '1'],
      ['incrby', 'n', 5],
      ['set', 'doc', '{}', { ex: 3600 }],
      ['set', 'tiny', 'v', { ex: 5 }],
      ['del', 'old'],
      ['get', 'keep'],
      ['get', 'missing'],
    ])
    expect(out).toEqual([2, 1, 5, 'OK', 'OK', 1, 'y', null])
    expect(api.routes().sort()).toEqual(['bulk delete', 'bulk get', 'bulk put'])
    const read = api.calls.find((c) => c.route === 'bulk get')!.body as { keys: string[]; type: string }
    expect(read.type).toBe('text')
    expect(read.keys.sort()).toEqual(['doc', 'idx', 'keep', 'missing', 'n', 'old', 'tiny', 'z'])
    const written = api.calls.find((c) => c.route === 'bulk put')!.body as { expiration_ttl?: number; key: string }[]
    expect(written.map((e) => e.key).sort()).toEqual(['doc', 'idx', 'n', 'tiny', 'z'])
    expect(written.find((e) => e.key === 'doc')!.expiration_ttl).toBeGreaterThanOrEqual(3599)
    expect(written.find((e) => e.key === 'tiny')!.expiration_ttl).toBe(60) // Cloudflare's minimum
    expect(written.find((e) => e.key === 'idx')!.expiration_ttl).toBeUndefined()
    expect(api.calls.find((c) => c.route === 'bulk delete')!.body).toEqual(['old'])
    expect(api.data.has('old')).toBe(false)
  })

  test('a batch that changes nothing sends no write at all', async () => {
    const api = restAPI()
    const d = cloudflareKVDriver({ ...opts, fetch: api.fetch })
    await d.exec([['sadd', 's', 'a']])
    api.calls.length = 0
    await d.exec([['sadd', 's', 'a'], ['srem', 's', 'nope'], ['del', 'missing']])
    expect(api.routes()).toEqual(['bulk get'])
  })

  test('reads, writes and deletes are split to Cloudflare\'s per-request limits', async () => {
    const api = restAPI()
    const ns = withKVRetries(cloudflareKVRestNamespace({ ...opts, fetch: api.fetch }), opts)
    const keys = Array.from({ length: 250 }, (_, i) => `k${i}`)
    await ns.putMany(keys.map((key) => ({ key, value: key })))
    expect(await ns.getMany(keys)).toEqual(keys)
    expect(api.calls.filter((c) => c.route === 'bulk get').map((c) => (c.body as { keys: string[] }).keys.length)).toEqual([100, 100, 50])

    const many = Array.from({ length: 25_000 }, (_, i) => ({ key: `m${i}`, value: '1' }))
    api.calls.length = 0
    await ns.putMany(many)
    expect(api.calls.map((c) => (c.body as unknown[]).length)).toEqual([10_000, 10_000, 5000])
    api.calls.length = 0
    await ns.deleteMany(many.map((e) => e.key))
    expect(api.calls.map((c) => (c.body as unknown[]).length)).toEqual([10_000, 10_000, 5000])
    expect(api.data.size).toBe(250)
  })

  test('large values are split so no write request comes near the 100 MB limit', async () => {
    const api = restAPI()
    const ns = withKVRetries(cloudflareKVRestNamespace({ ...opts, fetch: api.fetch }), opts)
    const big = 'x'.repeat(8 * 1024 * 1024) // 8 MB each, counted at 3 bytes per character to be safe
    await ns.putMany(Array.from({ length: 6 }, (_, i) => ({ key: `big${i}`, value: big })))
    const sizes = api.calls.map((c) => JSON.stringify(c.body).length)
    expect(sizes.length).toBeGreaterThan(1)
    sizes.forEach((size) => expect(size).toBeLessThan(100 * 1024 * 1024))
    expect(api.data.size).toBe(6)
  })

  test('keys a bulk write reports as unsuccessful are retried, and only those', async () => {
    const api = restAPI({ reject: (key, attempt) => key === 'b' && attempt < 3 })
    const ns = withKVRetries(cloudflareKVRestNamespace({ ...opts, fetch: api.fetch }), opts)
    await ns.putMany([{ key: 'a', value: '1' }, { key: 'b', value: '2' }, { key: 'c', value: '3' }])
    expect(api.calls.map((c) => (c.body as { key: string }[]).map((e) => e.key))).toEqual([['a', 'b', 'c'], ['b'], ['b']])
    expect([...api.data.keys()].sort()).toEqual(['a', 'b', 'c'])
  })

  test('keys that keep failing end in an error naming them', async () => {
    const api = restAPI({ reject: (key) => key === 'stuck' })
    const ns = withKVRetries(cloudflareKVRestNamespace({ ...opts, fetch: api.fetch }), { retries: 2, retryDelayMs: 1 })
    const error = await ns.deleteMany(['fine', 'stuck']).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CloudflareKVError)
    expect((error as CloudflareKVError).message).toMatch(/bulk delete failed for 1 key\(s\): stuck/)
    expect(api.calls).toHaveLength(3) // first try + 2 retries
  })

  test('a rate-limited bulk request is retried as a whole', async () => {
    let calls = 0
    const ns = withKVRetries(
      cloudflareKVRestNamespace({
        ...opts,
        fetch: (async () =>
          ++calls === 1
            ? new Response('slow down', { status: 429 })
            : new Response(JSON.stringify({ result: { values: { a: '1', b: null } }, success: true }))) as typeof fetch,
      }),
      opts,
    )
    expect(await ns.getMany(['a', 'b'])).toEqual(['1', null])
    expect(calls).toBe(2)
  })

  test('a bulk write Cloudflare rejects outright (400) is not retried', async () => {
    let calls = 0
    const ns = withKVRetries(
      cloudflareKVRestNamespace({
        ...opts,
        fetch: (async () => {
          calls++
          return new Response('{"errors":[{"code":10034,"message":"Expiration TTL must be at least 60."}]}', { status: 400 })
        }) as typeof fetch,
      }),
      opts,
    )
    await expect(ns.putMany([{ expirationTtl: 5, key: 'k', value: 'v' }])).rejects.toThrow(/at least 60/)
    expect(calls).toBe(1)
  })

  test('read-your-writes skips the bulk read for keys this process just wrote', async () => {
    const api = restAPI()
    const d = cloudflareKVDriver({ ...opts, fetch: api.fetch, readYourWrites: {} })
    await d.exec([['set', 'a', '1'], ['set', 'gone', 'x']])
    await d.exec([['del', 'gone']])
    api.data.set('a', { value: JSON.stringify({ t: 'str', v: 'stale edge copy' }) })
    api.calls.length = 0
    expect(await d.exec([['get', 'a'], ['get', 'gone'], ['get', 'other']])).toEqual(['1', null, null])
    expect(api.calls).toEqual([{ body: { keys: ['other'], type: 'text' }, route: 'bulk get' }])
  })

  test('when the bulk delete fails, the bulk write that succeeded is still remembered', async () => {
    const api = restAPI({ reject: (key) => key === 'old' })
    const d = cloudflareKVDriver({ ...opts, fetch: api.fetch, readYourWrites: {}, retries: 0 })
    api.data.set('old', { value: JSON.stringify({ t: 'str', v: 'x' }) })
    await expect(d.exec([['set', 'new', 'v'], ['del', 'old']])).rejects.toThrow(/bulk delete failed/)
    api.data.set('new', { value: JSON.stringify({ t: 'str', v: 'stale edge copy' }) })
    expect(await d.exec([['get', 'new']])).toEqual(['v'])
  })

  test('key listing reads the listed keys in bulk and drops expired ones', async () => {
    let t = 1_000_000
    const ns = workersKVNamespace()
    const d = cloudflareKVDriver({ binding: ns, now: () => t, readYourWrites: false })
    await d.exec([['set', 'p:live', 'v'], ['set', 'p:short', 'v', { ex: 5 }], ['set', 'p:other', 'v']])
    t += 10_000
    const before = ns.requests
    expect((await d.keys('p:')).sort()).toEqual(['p:live', 'p:other'])
    expect(ns.requests - before).toBe(3) // list, one multi-key get, delete of the expired key
  })
})

describe('Workers binding', () => {
  test('a batch\'s reads go out as one multi-key get, chunked at 100 keys', async () => {
    const ns = workersKVNamespace()
    const d = cloudflareKVDriver({ binding: ns, readYourWrites: false })
    const keys = Array.from({ length: 150 }, (_, i) => `k${i}`)
    await d.exec(keys.map((k) => ['get', k] as const) as never)
    expect(ns.operations.reads).toBe(150)
    expect(ns.requests).toBe(2)
  })

  test('runtimes without multi-key get fall back to a read per key, and remember that', async () => {
    const data = new Map([['a', '1']])
    const seen: unknown[] = []
    const old: KVNamespaceLike = {
      delete: async () => undefined,
      // an older runtime: the array is taken as one (missing) key
      get: async (key) => {
        seen.push(key)
        return typeof key === 'string' ? (data.get(key) ?? null) : null
      },
      list: async () => ({ keys: [], list_complete: true }),
      put: async () => undefined,
    }
    const ns = bindingWithBulkGet(old)
    expect(await ns.getMany(['a', 'b'])).toEqual(['1', null])
    expect(await ns.getMany(['a'])).toEqual(['1'])
    expect(seen).toEqual([['a', 'b'], 'a', 'b', 'a'])
  })

  test('a binding that throws a TypeError for arrays falls back too', async () => {
    const ns = bindingWithBulkGet({
      delete: async () => undefined,
      get: async (key) => {
        if (typeof key !== 'string') {
          throw new TypeError('key must be a string')
        }
        return 'v'
      },
      list: async () => ({ keys: [], list_complete: true }),
      put: async () => undefined,
    })
    expect(await ns.getMany(['a', 'b'])).toEqual(['v', 'v'])
  })

  test('a rate-limited multi-key get is retried', async () => {
    let calls = 0
    const ns = withKVRetries(
      bindingWithBulkGet({
        delete: async () => undefined,
        get: (async (key: string | string[]) => {
          if (++calls === 1) {
            throw new Error('KV GET_BULK failed: 429 Too Many Requests')
          }
          return new Map((key as string[]).map((k) => [k, 'v']))
        }) as never,
        list: async () => ({ keys: [], list_complete: true }),
        put: async () => undefined,
      }),
      { retryDelayMs: 1 },
    )
    expect(await ns.getMany(['a', 'b'])).toEqual(['v', 'v'])
    expect(calls).toBe(2)
  })
})
