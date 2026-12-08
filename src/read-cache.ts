/**
 * @description Per-process cache for fields with `cacheTTL`, invalidated by writes made through this
 * process. A read only stores its result when no write invalidated the key while it was in flight.
 */
export class ReadCache {
	private readonly entries = new Map<string, { expires: number; value: unknown }>()
	/**
	 * @description The latest read in flight per key; an invalidation removes it. (A read that fails
	 * leaves its entry until the key is read or written again.)
	 */
	private readonly reading = new Map<string, object>()

	/** @description Whether there is nothing to invalidate. */
	public get empty(): boolean {
		return this.entries.size === 0 && this.reading.size === 0
	}

	/** @description The cached value of `key`, unless missing or expired. */
	public get(key: string): undefined | { value: unknown } {
		const hit = this.entries.get(key)
		return hit && hit.expires > Date.now() ? hit : undefined
	}

	/** @description Marks a read of `key` as started; pass the token to `set` when it is done. */
	public start(key: string): object {
		const token = {}
		this.reading.set(key, token)
		return token
	}

	/**
	 * @description Caches a read's result, unless the key was written (or read again) since it
	 * started.
	 */
	public set(key: string, token: object, value: unknown, ttlSeconds: number): void {
		if (this.reading.get(key) !== token) {
			return
		}
		this.reading.delete(key)
		this.entries.set(key, { expires: Date.now() + ttlSeconds * 1000, value })
		if (this.entries.size > 10_000) {
			// Drop the oldest entries (Map keeps insertion order)
			for (const k of [...this.entries.keys()].slice(0, 1000)) {
				this.entries.delete(k)
			}
		}
	}

	/** @description Drops the cached value of `key` and keeps reads in flight from caching theirs. */
	public invalidate(key: string): void {
		this.entries.delete(key)
		this.reading.delete(key)
	}
}
