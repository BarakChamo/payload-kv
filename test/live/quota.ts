/**
 * @description Cloudflare's free plan allows ~1,000 KV writes per day per account. When that quota
 * is used up the API answers 429 "reached the free usage limit"; that says nothing about this code,
 * so live tests report it as skipped (with the reason) instead of failing. Any other error still
 * fails.
 */
const QUOTA = /free usage limit|\b10048\b/u

/**
 * @description Whether the error, or any error it wraps (`cause`), is the quota answer. Assertions
 * such as `expect(promise).resolves` wrap the driver's error and shorten its message.
 */
const isQuotaExhausted = (error: unknown): boolean => {
	for (let current: unknown = error, depth = 0; current !== undefined && depth < 10; depth += 1) {
		let message = typeof current === 'string' ? current : ''
		if (current instanceof Error) {
			;({ message } = current)
		}
		if (QUOTA.test(message)) {
			return true
		}
		current = current instanceof Error ? current.cause : undefined
	}
	return false
}

export const skipOnQuota = async (
	ctx: { skip: (note?: string) => void },
	fn: () => Promise<void>,
): Promise<void> => {
	try {
		await fn()
	} catch (error) {
		if (isQuotaExhausted(error)) {
			ctx.skip('Cloudflare KV daily free-plan quota exhausted; rerun after it resets (00:00 UTC)')
			return
		}
		throw error
	}
}
