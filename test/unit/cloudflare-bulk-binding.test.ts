import { describe, expect, test } from 'vitest'

import {
	bindingWithBulkGet,
	cloudflareKVDriver,
	withKVRetries,
} from '../../src/drivers/cloudflare.js'
import { workersKVNamespace } from '../helpers/workers-kv.js'
import { bindingWithGet, singleKeyBinding, stringKeyBinding } from './cloudflare-binding-fakes.js'
import { scripted } from './cloudflare-fakes.js'

// @lat: [[tests#Unit tests#Workers binding bulk reads]]
describe('Workers binding', () => {
	test("a batch's reads go out as one multi-key get, chunked at 100 keys", async () => {
		const ns = workersKVNamespace()
		const d = cloudflareKVDriver({ binding: ns, readYourWrites: false })
		const keys = Array.from({ length: 150 }, (_, i) => `k${i}`)
		await d.exec(keys.map((k) => ['get', k] as const) as never)
		expect(ns.operations.reads).toBe(150)
		expect(ns.requests).toBe(2)
	})

	test('runtimes without multi-key get fall back to a read per key, and remember that', async () => {
		const old = singleKeyBinding(new Map([['a', '1']]))
		const ns = bindingWithBulkGet(old.binding)
		await expect(ns.getMany(['a', 'b'])).resolves.toStrictEqual(['1', null])
		await expect(ns.getMany(['a'])).resolves.toStrictEqual(['1'])
		expect(old.seen).toStrictEqual([['a', 'b'], 'a', 'b', 'a'])
	})

	test('a binding that throws a TypeError for arrays falls back too', async () => {
		const ns = bindingWithBulkGet(stringKeyBinding())
		await expect(ns.getMany(['a', 'b'])).resolves.toStrictEqual(['v', 'v'])
	})

	test('a rate-limited multi-key get is retried', async () => {
		const get = scripted([
			async (_keys: string[]): Promise<Map<string, string>> => {
				throw new Error('KV GET_BULK failed: 429 Too Many Requests')
			},
			async (keys: string[]) => new Map(keys.map((k) => [k, 'v'])),
		])
		const ns = withKVRetries(bindingWithBulkGet(bindingWithGet(get.fn as never)), {
			retryDelayMs: 1,
		})
		await expect(ns.getMany(['a', 'b'])).resolves.toStrictEqual(['v', 'v'])
		expect(get.calls()).toBe(2)
	})
})
