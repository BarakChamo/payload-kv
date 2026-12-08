import { describe, expect, test } from 'vitest'

import {
	cloudflareKVDriver,
	cloudflareKVRestNamespace,
	withKVRetries,
} from '../../src/drivers/cloudflare.js'
import { skipOnQuota } from './quota.js'

/**
 * @description Cloudflare driver against a real account (REST API). Needs CLOUDFLARE_ACCOUNT_ID /
 * _API_TOKEN / _KV_NAMESPACE_ID.
 */
const {
	CLOUDFLARE_ACCOUNT_ID: accountId,
	CLOUDFLARE_API_TOKEN: apiToken,
	CLOUDFLARE_KV_NAMESPACE_ID: namespaceId,
} = process.env
/** @description Empty strings only while the suite is skipped for want of credentials. */
const account = {
	accountId: accountId ?? '',
	apiToken: apiToken ?? '',
	namespaceId: namespaceId ?? '',
}

const sleep = async (ms: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms)
	})

// @lat: [[tests#Live services#Live Cloudflare driver]]
describe.skipIf(!accountId || !apiToken || !namespaceId)(
	'cloudflare driver (live REST API)',
	() => {
		const d = cloudflareKVDriver(account)
		const p = `live${Date.now().toString(36)}`
		const k = (s: string) => `${p}:batch:${s}`

		test('commands, scripts, TTL and key listing', async (ctx) =>
			skipOnQuota(ctx, async () => {
				try {
					await expect(
						d.exec([
							['set', `${p}:a`, 'x'],
							['incrby', `${p}:n`, 4],
							['sadd', `${p}:s`, 'u1', 'u2'],
							['zadd', `${p}:z`, 3, 'm'],
						]),
					).resolves.toStrictEqual(['OK', 4, 2, 1])
					await expect(
						d.exec([
							['get', `${p}:a`],
							['scard', `${p}:s`],
							['zscore', `${p}:z`, 'm'],
						]),
					).resolves.toStrictEqual(['x', 2, 3])
					await expect(
						d.exec([['script', 'incr', [`${p}:c`, `${p}:idx`, ''], ['doc', 7, 0, 0, 5]]]),
					).resolves.toStrictEqual(['5'])
					await expect(
						d.exec([['script', 'set_member', [`${p}:s`, '', ''], ['doc', 'u1', 'toggle']]]),
					).resolves.toStrictEqual([[1, 0]])
					await d.exec([['set', `${p}:ttl`, 'v', { ex: 3600 }]])
					const [pttl] = (await d.exec([['pttl', `${p}:ttl`]])) as [number]
					expect(pttl).toBeGreaterThan(3_500_000)
					// Cloudflare KV lists are eventually consistent: wait for keys to show up
					let keys: string[] = []
					for (let i = 0; i < 20 && keys.length < 6; i += 1) {
						keys = await d.keys(`${p}:`)
						if (keys.length < 6) {
							await sleep(1500)
						}
					}
					expect(keys.length).toBeGreaterThanOrEqual(6)
				} finally {
					const keys = await d.keys(`${p}:`).catch(() => [])
					if (keys.length > 0) {
						await d.exec([['del', ...keys]]).catch(() => {})
					}
				}
			}))

		test('bulk reads, writes and deletes (past the 100-key read limit)', async (ctx) =>
			skipOnQuota(ctx, async () => {
				const ns = withKVRetries(cloudflareKVRestNamespace(account))
				const keys = Array.from({ length: 120 }, (_, i) => `${p}:bulk:${i}`)
				try {
					await ns.putMany(
						keys.map((key, i) => ({ expirationTtl: i % 2 ? 300 : undefined, key, value: `v${i}` })),
					)
					// A new key is usually readable within about a second; allow for edge caching
					let values: (null | string)[] = []
					for (let i = 0; i < 20; i += 1) {
						values = await ns.getMany([...keys, `${p}:bulk:missing`])
						if (values.slice(0, -1).every((v) => v !== null)) {
							break
						}
						await sleep(1500)
					}
					expect(values).toStrictEqual([...keys.map((_, i) => `v${i}`), null])
				} finally {
					await ns.deleteMany(keys)
				}
			}))

		test('a batch through the driver: one bulk read, one bulk write', async (ctx) =>
			skipOnQuota(ctx, async () => {
				const requests: string[] = []
				const counting = (async (url: string, init?: RequestInit) => {
					requests.push(
						`${init?.method ?? 'GET'} ${url.replace(/^.*\/namespaces\/[^/]+/u, '').split('?')[0]}`,
					)
					return fetch(url, init)
				}) as typeof fetch
				const driver = cloudflareKVDriver({ ...account, fetch: counting })
				try {
					await expect(
						driver.exec([
							['sadd', k('s'), 'a', 'b'],
							['zadd', k('z'), 2, 'm'],
							['incrby', k('n'), 3],
							['set', k('t'), 'v', { ex: 120 }],
							['get', k('none')],
						]),
					).resolves.toStrictEqual([2, 1, 3, 'OK', null])
					expect(requests).toStrictEqual(['POST /bulk/get', 'PUT /bulk'])
					// Read-your-writes serves these locally; the result proves the bulk write's values round-trip
					await expect(
						driver.exec([
							['smembers', k('s')],
							['zscore', k('z'), 'm'],
							['get', k('n')],
							['get', k('t')],
						]),
					).resolves.toStrictEqual([['a', 'b'], 2, '3', 'v'])
					requests.length = 0
					await driver.exec([['del', k('s'), k('z'), k('n'), k('t')]])
					expect(requests).toStrictEqual(['POST /bulk/delete'])
				} finally {
					await driver.exec([['del', k('s'), k('z'), k('n'), k('t')]]).catch(() => {})
				}
			}))
	},
)
