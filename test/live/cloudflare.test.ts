import { describe, expect, test } from 'vitest'

import { cloudflareKVDriver } from '../../src/drivers/cloudflare.js'
import { skipOnQuota } from './quota.js'

/** Cloudflare driver against a real account (REST API). Needs CLOUDFLARE_ACCOUNT_ID / _API_TOKEN / _KV_NAMESPACE_ID. */
const { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: apiToken, CLOUDFLARE_KV_NAMESPACE_ID: namespaceId } = process.env

describe.skipIf(!accountId || !apiToken || !namespaceId)('cloudflare driver (live REST API)', () => {
  const d = cloudflareKVDriver({ accountId: accountId!, apiToken: apiToken!, namespaceId: namespaceId! })
  const p = `live${Date.now().toString(36)}`

  test('commands, scripts, TTL and key listing', (ctx) => skipOnQuota(ctx, async () => {
    try {
      expect(await d.exec([['set', `${p}:a`, 'x'], ['incrby', `${p}:n`, 4], ['sadd', `${p}:s`, 'u1', 'u2'], ['zadd', `${p}:z`, 3, 'm']])).toEqual(['OK', 4, 2, 1])
      expect(await d.exec([['get', `${p}:a`], ['scard', `${p}:s`], ['zscore', `${p}:z`, 'm']])).toEqual(['x', 2, 3])
      expect(await d.exec([['script', 'incr', [`${p}:c`, `${p}:idx`, ''], ['doc', 7, 0, 0, 5]]])).toEqual(['5'])
      expect(await d.exec([['script', 'set_member', [`${p}:s`, '', ''], ['doc', 'u1', 'toggle']]])).toEqual([[1, 0]])
      await d.exec([['set', `${p}:ttl`, 'v', { ex: 3600 }]])
      const [pttl] = (await d.exec([['pttl', `${p}:ttl`]])) as [number]
      expect(pttl).toBeGreaterThan(3_500_000)
      // Cloudflare KV lists are eventually consistent: wait for keys to show up
      let keys: string[] = []
      for (let i = 0; i < 20 && keys.length < 6; i++) {
        keys = await d.keys(`${p}:`)
        if (keys.length < 6) {
          await new Promise((r) => setTimeout(r, 1500))
        }
      }
      expect(keys.length).toBeGreaterThanOrEqual(6)
    } finally {
      const keys = await d.keys(`${p}:`).catch(() => [])
      if (keys.length) {
        await d.exec([['del', ...keys]]).catch(() => undefined)
      }
    }
  }))
})
