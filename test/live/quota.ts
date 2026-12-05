/**
 * @description Cloudflare's free plan allows ~1,000 KV writes per day per account. When that quota
 * is used up the API answers 429 "reached the free usage limit"; that says nothing about this code,
 * so live tests report it as skipped (with the reason) instead of failing. Any other error still
 * fails.
 */
export const isQuotaExhausted = (error: unknown): boolean =>
	/free usage limit|\b10048\b/u.test(error instanceof Error ? error.message : String(error))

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
