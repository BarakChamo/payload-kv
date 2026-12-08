import { cloudflareKVDriver } from 'payload-kv/cloudflare'
import { memoryDriver } from 'payload-kv/memory'
import { describe, expect, test, vi } from 'vitest'

import { createRateLimiter } from './src/limiter.js'
import { MINUTE } from './test-app.js'

// @lat: [[tests#Examples#Sliding-window limiter]]
describe('the sliding-window limiter', () => {
	test('allows the limit, then estimates the sliding window across window boundaries', async () => {
		vi.useFakeTimers({ now: Date.parse('2026-01-01T12:00:00Z'), toFake: ['Date'] })
		try {
			const limiter = createRateLimiter(memoryDriver())
			const rule = { limit: 10, name: 'unit', windowSeconds: 60 }
			for (let i = 0; i < 10; i += 1) {
				await expect(limiter.hit(rule, 'c')).resolves.toMatchObject({
					allowed: true,
					remaining: 9 - i,
				})
			}
			// 11th: over the limit. In the next window this window's 11 count at a shrinking weight:
			// 11 × (1 − e/60) + 1 ≤ 10 once e ≥ 10.9 s, so retry after 60 + 10.9 s
			await expect(limiter.hit(rule, 'c')).resolves.toMatchObject({
				allowed: false,
				remaining: 0,
				retryAfter: 71,
			})

			// 11 × 55/60 + 1 = 11.08
			vi.setSystemTime(Date.parse('2026-01-01T12:01:05Z'))
			const stillOver = await limiter.hit(rule, 'c')
			expect(stillOver.allowed).toBe(false)
			// 11 × 40/60 + 2 = 9.33
			vi.setSystemTime(Date.parse('2026-01-01T12:01:20Z'))
			await expect(limiter.hit(rule, 'c')).resolves.toMatchObject({ allowed: true, remaining: 0 })

			// Other clients and rules have their own counters
			const otherClient = await limiter.hit(rule, 'other')
			expect(otherClient.remaining).toBe(9)
			const otherRule = await limiter.hit({ ...rule, name: 'unit-2' }, 'c')
			expect(otherRule.remaining).toBe(9)

			// Blocks apply to every rule until they end
			const until = Date.now() + 5 * MINUTE
			await limiter.block('c', until)
			await expect(limiter.hit({ ...rule, name: 'unit-3' }, 'c')).resolves.toMatchObject({
				allowed: false,
				blockedUntil: until,
				retryAfter: 300,
			})
			await limiter.unblock('c')
			const unblocked = await limiter.hit({ ...rule, name: 'unit-3' }, 'c')
			expect(unblocked.allowed).toBe(true)
		} finally {
			vi.useRealTimers()
		}
	})

	test('refuses drivers that cannot count atomically', () => {
		const namespace = {
			delete: async () => {},
			get: async () => null,
			list: async () => ({ keys: [], list_complete: true }),
			put: async () => {},
		}
		expect(() => createRateLimiter(cloudflareKVDriver({ binding: namespace }))).toThrow(
			/Rate limiting needs an atomic KV driver/u,
		)
	})

	test('one atomic round trip per check', async () => {
		const driver = memoryDriver()
		const limiter = createRateLimiter(driver)
		const before = driver.roundTrips
		await limiter.hit({ limit: 5, name: 'trip', windowSeconds: 60 }, 'c')
		expect(driver.roundTrips - before).toBe(1)
	})
})
