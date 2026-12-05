import { describe, expect, test } from 'vitest'

import type { KVNamespaceLike } from '../../src/drivers/cloudflare.js'

import {
  cloudflareKVDriver,
  CloudflareKVError,
  cloudflareKVRestNamespace,
  isRetryableKVError,
  withKVRetries,
} from '../../src/drivers/cloudflare.js'

type Op = 'delete' | 'get' | 'list' | 'put'

/**
 * A Workers KV binding over a Map whose calls can be made to fail: `failures(op, key, attempt)`
 * returns the error for that attempt (attempts count per op and key), or nothing to let it through.
 */
const flakyBinding = (failures: (op: Op, key: string, attempt: number) => Error | undefined) => {
  const data = new Map<string, string>()
  const attempts = new Map<string, number>()
  const calls: { key: string; ok: boolean; op: Op }[] = []
  const attempt = (op: Op, key: string) => {
    const n = (attempts.get(`${op} ${key}`) ?? 0) + 1
    attempts.set(`${op} ${key}`, n)
    const error = failures(op, key, n)
    calls.push({ key, ok: !error, op })
    if (error) {
      throw error
    }
  }
  const binding: KVNamespaceLike = {
    delete: async (key) => {
      attempt('delete', key)
      data.delete(key)
    },
    get: async (key) => {
      attempt('get', key)
      return data.get(key) ?? null
    },
    list: async ({ prefix = '' }) => {
      attempt('list', prefix)
      return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }
    },
    put: async (key, value) => {
      attempt('put', key)
      data.set(key, value)
    },
  }
  const count = (op: Op, key?: string) => calls.filter((c) => c.op === op && (key === undefined || c.key === key)).length
  return { binding, calls, count, data }
}

const rateLimited = () => new Error('KV PUT failed: 429 Too Many Requests')
const quota = () => new Error('KV PUT failed: 429 {"errors":[{"code":10048,"message":"your account has reached the free usage limit for this operation for today"}]}')

// tiny delays keep the suite fast; the backoff itself is tested separately
const fast = { readYourWrites: false as const, retryDelayMs: 1 }

describe('which errors are retried', () => {
  test('rate limits, server errors and network failures are; the daily quota and client errors are not', () => {
    expect(isRetryableKVError(rateLimited())).toBe(true)
    expect(isRetryableKVError(new Error('Too Many Requests'))).toBe(true)
    expect(isRetryableKVError(new CloudflareKVError('x', 429))).toBe(true)
    expect(isRetryableKVError(new CloudflareKVError('x', 503))).toBe(true)
    expect(isRetryableKVError(new CloudflareKVError('network', 0))).toBe(true)

    expect(isRetryableKVError(quota())).toBe(false)
    expect(isRetryableKVError(new CloudflareKVError('… free usage limit …', 429))).toBe(false)
    expect(isRetryableKVError(new CloudflareKVError('bad key', 400))).toBe(false)
    expect(isRetryableKVError(new CloudflareKVError('forbidden', 403))).toBe(false)
    expect(isRetryableKVError(new Error('KV PUT failed: 400 Invalid key'))).toBe(false)
  })
})

describe('Workers binding', () => {
  test('a write rate-limited twice succeeds on the third attempt', async () => {
    const kv = flakyBinding((op, _key, n) => (op === 'put' && n <= 2 ? rateLimited() : undefined))
    const d = cloudflareKVDriver({ binding: kv.binding, ...fast })
    expect(await d.exec([['set', 'k', 'v']])).toEqual(['OK'])
    expect(kv.count('put', 'k')).toBe(3)
    expect(await d.exec([['get', 'k']])).toEqual(['v'])
  })

  test('reads, deletes and key listing are retried too', async () => {
    const kv = flakyBinding((op, _key, n) => (op !== 'put' && n === 1 ? rateLimited() : undefined))
    const d = cloudflareKVDriver({ binding: kv.binding, ...fast })
    await d.exec([['set', 'p:a', 'x'], ['set', 'p:b', 'y']])
    expect(await d.exec([['get', 'p:a']])).toEqual(['x'])
    expect(await d.keys('p:')).toEqual(['p:a', 'p:b'])
    await d.exec([['del', 'p:a']])
    expect(kv.count('delete', 'p:a')).toBe(2)
    expect(kv.count('list')).toBe(2)
    expect(kv.data.has('p:a')).toBe(false)
  })

  test('the daily free-plan quota fails right away (no point retrying until it resets)', async () => {
    const kv = flakyBinding((op) => (op === 'put' ? quota() : undefined))
    const d = cloudflareKVDriver({ binding: kv.binding, ...fast })
    await expect(d.exec([['set', 'k', 'v']])).rejects.toThrow(/free usage limit/)
    expect(kv.count('put', 'k')).toBe(1)
  })

  test('other errors fail right away', async () => {
    const kv = flakyBinding((op) => (op === 'put' ? new Error('KV PUT failed: 400 Invalid key') : undefined))
    const d = cloudflareKVDriver({ binding: kv.binding, ...fast })
    await expect(d.exec([['set', 'k', 'v']])).rejects.toThrow(/Invalid key/)
    expect(kv.count('put', 'k')).toBe(1)
  })

  test('gives up after `retries` and reports the error', async () => {
    const kv = flakyBinding((op) => (op === 'put' ? rateLimited() : undefined))
    await expect(cloudflareKVDriver({ binding: kv.binding, ...fast }).exec([['set', 'a', 'v']])).rejects.toThrow(/429/)
    expect(kv.count('put', 'a')).toBe(4) // default: 3 retries
    await expect(cloudflareKVDriver({ binding: kv.binding, ...fast, retries: 1 }).exec([['set', 'b', 'v']])).rejects.toThrow(/429/)
    expect(kv.count('put', 'b')).toBe(2)
    await expect(cloudflareKVDriver({ binding: kv.binding, ...fast, retries: 0 }).exec([['set', 'c', 'v']])).rejects.toThrow(/429/)
    expect(kv.count('put', 'c')).toBe(1)
  })

  test('a burst of increments under per-key rate limits keeps the counter, its index and the sync mark together', async () => {
    // Cloudflare allows ~1 write/s per key: here the first write of each key in every batch is refused
    let batch = 0
    const seen = new Set<string>()
    const kv = flakyBinding((op, key) => {
      if (op !== 'put' || seen.has(`${batch} ${key}`)) {
        return undefined
      }
      seen.add(`${batch} ${key}`)
      return rateLimited()
    })
    const d = cloudflareKVDriver({ binding: kv.binding, ...fast })
    for (let i = 1; i <= 5; i++) {
      batch = i
      const id = String(i % 2) // two documents sharing the collection-wide index and dirty keys
      // documents 1, 0, 1, 0, 1: each increment returns that document's new count
      expect(await d.exec([['script', 'incr', [`f:posts:${id}:views`, 'i:posts:views', 'd:posts:views'], [id, 1, 0, '', '']]])).toEqual([
        String(Math.ceil(i / 2)),
      ])
    }
    expect(await d.exec([['get', 'f:posts:1:views'], ['get', 'f:posts:0:views'], ['zmscore', 'i:posts:views', '1', '0'], ['smembers', 'd:posts:views']])).toEqual([
      '3',
      '2',
      [3, 2],
      ['1', '0'],
    ])
    expect(kv.calls.some((c) => !c.ok)).toBe(true) // the limit really was hit
  })
})

describe('REST API', () => {
  const ok = (body = '') => new Response(body, { status: 200 })
  const error = (status: number, body = 'error', headers: Record<string, string> = {}) => new Response(body, { headers, status })

  /** A REST namespace whose fetch answers from `responses` (one per call), recording each call. */
  const rest = (responses: (() => Response | Promise<Response>)[]) => {
    const calls: string[] = []
    let i = 0
    const ns = cloudflareKVRestNamespace({
      accountId: 'acc',
      apiToken: 'token',
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${String(url).split('/values/')[1] ?? url}`)
        const next = responses[Math.min(i++, responses.length - 1)]!
        return next()
      }) as typeof fetch,
      namespaceId: 'ns',
    })
    return { calls, ns }
  }

  test('429 and 5xx answers are retried, and succeed when the API recovers', async () => {
    const { calls, ns } = rest([() => error(429), () => error(503), () => ok()])
    await withKVRetries(ns, { retryDelayMs: 1 }).put('k', 'v')
    expect(calls).toEqual(['PUT k', 'PUT k', 'PUT k'])
  })

  test('network failures are retried', async () => {
    const { calls, ns } = rest([
      () => {
        throw new TypeError('fetch failed')
      },
      () => ok('v'),
    ])
    expect(await withKVRetries(ns, { retryDelayMs: 1 }).get('k', 'text')).toBe('v')
    expect(calls).toHaveLength(2)
  })

  test('the daily quota and client errors are not retried', async () => {
    const quotaBody = '{"result":null,"errors":[{"code":10048,"message":"your account has reached the free usage limit for this operation for today"}]}'
    const a = rest([() => error(429, quotaBody)])
    await expect(withKVRetries(a.ns, { retryDelayMs: 1 }).put('k', 'v')).rejects.toThrow(/free usage limit/)
    expect(a.calls).toHaveLength(1)
    const b = rest([() => error(400, 'invalid key')])
    await expect(withKVRetries(b.ns, { retryDelayMs: 1 }).put('k', 'v')).rejects.toBeInstanceOf(CloudflareKVError)
    expect(b.calls).toHaveLength(1)
  })

  test('Retry-After is honoured (and capped)', async () => {
    const waits: number[] = []
    const sleep = async (ms: number) => {
      waits.push(ms)
    }
    const { ns } = rest([() => error(429, 'slow down', { 'retry-after': '2' }), () => error(429, 'slow down', { 'retry-after': '120' }), () => ok()])
    await withKVRetries(ns, { sleep }).put('k', 'v')
    expect(waits).toEqual([2000, 10_000])
  })

  test('a missing key is still a plain miss, not an error', async () => {
    const { calls, ns } = rest([() => error(404, 'not found')])
    expect(await withKVRetries(ns, { retryDelayMs: 1 }).get('k', 'text')).toBeNull()
    expect(calls).toHaveLength(1)
  })

  test('the driver retries over REST end to end', async () => {
    let puts = 0
    const d = cloudflareKVDriver({
      accountId: 'acc',
      apiToken: 'token',
      fetch: (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/bulk/get')) {
          return ok(JSON.stringify({ result: { values: { k: null } }, success: true }))
        }
        if (init?.method === 'PUT') {
          return ++puts === 1 ? error(429) : ok(JSON.stringify({ result: { successful_key_count: 1, unsuccessful_keys: [] }, success: true }))
        }
        return error(404)
      }) as typeof fetch,
      namespaceId: 'ns',
      ...fast,
    })
    expect(await d.exec([['set', 'k', 'v']])).toEqual(['OK'])
    expect(puts).toBe(2)
  })
})

describe('backoff', () => {
  test('delays double from `retryDelayMs`, with jitter, capped at 2s', async () => {
    const waits: number[] = []
    const failing: KVNamespaceLike = {
      delete: async () => undefined,
      get: async () => {
        throw rateLimited()
      },
      list: async () => ({ keys: [], list_complete: true }),
      put: async () => undefined,
    }
    const ns = withKVRetries(failing, {
      retries: 5,
      retryDelayMs: 400,
      sleep: async (ms) => {
        waits.push(ms)
      },
    })
    await expect(ns.get('k', 'text')).rejects.toThrow(/429/)
    expect(waits).toHaveLength(5)
    const bases = [400, 800, 1600, 2000, 2000]
    waits.forEach((ms, i) => {
      expect(ms).toBeGreaterThanOrEqual(bases[i]! * 0.5)
      expect(ms).toBeLessThanOrEqual(bases[i]! * 1.5)
    })
  })
})
