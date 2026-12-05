/** @description Shapes shared by the Cloudflare KV driver, its REST client and its retry layer. */

/** @description The subset of a Workers KV namespace binding that payload-kv uses. */
export type KVNamespaceLike = {
	delete: (key: string) => Promise<void>
	get: (key: string, type: 'text') => Promise<null | string>
	list: (options: { cursor?: string; limit?: number; prefix?: string }) => Promise<{
		cursor?: string | undefined
		keys: { name: string }[]
		list_complete: boolean
	}>
	put: (
		key: string,
		value: string,
		options?: { expiration?: number; expirationTtl?: number },
	) => Promise<void>
}

/** @description One write in a bulk put. */
export type KVBulkPut = {
	expirationTtl?: number | undefined
	key: string
	value: string
}

/**
 * @description Bulk calls, where the backend has them. The REST API has all three; a Workers binding has
 * multi-key `get` only. Each call stays within Cloudflare's per-request limits (see `BULK`).
 */
export type KVBulkOps = {
	/** @description Deletes keys; returns the keys Cloudflare reported as not deleted. */
	deleteMany: (keys: string[]) => Promise<string[]>
	/** @description Reads keys; `null` for missing ones, in the order asked. */
	getMany: (keys: string[]) => Promise<(null | string)[]>
	/** @description Writes values; returns the keys Cloudflare reported as not written. */
	putMany: (entries: KVBulkPut[]) => Promise<string[]>
}

/**
 * @description A namespace whose bulk calls are chunked to Cloudflare's limits and retried; they
 * throw on failure.
 */
export type RetryingKVNamespace = KVNamespaceLike & {
	deleteMany: (keys: string[]) => Promise<void>
	getMany: (keys: string[]) => Promise<(null | string)[]>
	putMany: (entries: KVBulkPut[]) => Promise<void>
}

/**
 * @description A failed Cloudflare REST API call, with its HTTP status (0: the request never got a
 * response).
 */
export class CloudflareKVError extends Error {
	public readonly retryAfterMs?: number | undefined
	public readonly status: number

	public constructor(message: string, status: number, retryAfterMs?: number) {
		super(message)
		this.name = 'CloudflareKVError'
		this.status = status
		this.retryAfterMs = retryAfterMs
	}
}
