import { CloudflareKVError } from './cloudflare-types.js'
import type { KVBulkOps, KVNamespaceLike } from './cloudflare-types.js'

/**
 * @description Adds multi-key reads to a Workers KV binding (`get(keys[])`, up to 100 keys, one subrequest).
 * Runtimes without it (they'd treat the array as one key) fall back to a read per key.
 */
export const bindingWithBulkGet = (
	binding: KVNamespaceLike,
): KVNamespaceLike & Pick<KVBulkOps, 'getMany'> => {
	let native = true
	const multiGet = binding.get as unknown as (keys: string[], type: 'text') => Promise<unknown>
	return {
		delete: async (key) => binding.delete(key),
		get: async (key, type) => binding.get(key, type),
		async getMany(keys) {
			if (native) {
				try {
					const found = await multiGet.call(binding, keys, 'text')
					if (
						found instanceof Map ||
						(found &&
							typeof (found as Map<string, unknown>).get === 'function' &&
							typeof (found as Map<string, unknown>).has === 'function')
					) {
						const map = found as Map<string, null | string>
						return keys.map((key) => map.get(key) ?? null)
					}
				} catch (error) {
					if (!(error instanceof TypeError)) {
						throw error
					}
				}
				native = false
			}
			return Promise.all(keys.map(async (key) => binding.get(key, 'text')))
		},
		list: async (listOptions) => binding.list(listOptions),
		put: async (key, value, putOptions) => binding.put(key, value, putOptions),
	}
}

/** @description A response as the REST client reads it; test doubles may omit headers. */
type LooseHeaders = { headers?: { get?: (name: string) => null | string } }

const fail = async (what: string, res: Response): Promise<never> => {
	// Retry-After in seconds, when Cloudflare sends one (capped: a request shouldn't hang for long)
	const header = (res as LooseHeaders).headers?.get?.('retry-after')
	const seconds =
		header === null || header === undefined || header === '' ? Number.NaN : Number(header)
	const retryAfterMs =
		Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds, 10) * 1000 : undefined
	throw new CloudflareKVError(
		`[payload-kv] Cloudflare KV ${what} failed (${res.status}): ${await res.text()}`,
		res.status,
		retryAfterMs,
	)
}

/** @description Keys a bulk write or delete reports as not done (Cloudflare asks to retry those). */
const unsuccessful = async (res: Response): Promise<string[]> => {
	const body = (await res.json()) as { result?: { unsuccessful_keys?: string[] } | null }
	return body.result?.unsuccessful_keys ?? []
}

/** @description A bulk-read value as text: missing keys come back as null. */
const textOf = (value: unknown): null | string => {
	if (value === null || value === undefined) {
		return null
	}
	return typeof value === 'string' ? value : JSON.stringify(value)
}

const enc = encodeURIComponent

/** @description Builds a namespace-like client on top of the Cloudflare REST API. */
export const cloudflareKVRestNamespace = (options: {
	accountId: string
	apiBaseUrl?: string
	apiToken: string
	fetch?: typeof fetch
	namespaceId: string
}): KVBulkOps & KVNamespaceLike => {
	const base = `${options.apiBaseUrl ?? 'https://api.cloudflare.com/client/v4'}/accounts/${options.accountId}/storage/kv/namespaces/${options.namespaceId}`
	const rawFetch = options.fetch ?? fetch
	const doFetch = async (url: string, init: RequestInit): Promise<Response> => {
		try {
			return await rawFetch(url, init)
		} catch (error) {
			const reason = (error as null | undefined | { message?: unknown })?.message ?? error
			throw new CloudflareKVError(`[payload-kv] Cloudflare KV request failed: ${String(reason)}`, 0)
		}
	}
	const headers = { authorization: `Bearer ${options.apiToken}` }
	const json = { ...headers, 'content-type': 'application/json' }
	return {
		async delete(key) {
			const res = await doFetch(`${base}/values/${enc(key)}`, { headers, method: 'DELETE' })
			if (!res.ok && res.status !== 404) {
				await fail('delete', res)
			}
		},
		async deleteMany(keys) {
			const res = await doFetch(`${base}/bulk/delete`, {
				body: JSON.stringify(keys),
				headers: json,
				method: 'POST',
			})
			if (!res.ok) {
				await fail('bulk delete', res)
			}
			return unsuccessful(res)
		},
		async get(key) {
			const res = await doFetch(`${base}/values/${enc(key)}`, { headers })
			if (res.status === 404) {
				return null
			}
			if (!res.ok) {
				await fail('get', res)
			}
			return res.text()
		},
		async getMany(keys) {
			const res = await doFetch(`${base}/bulk/get`, {
				body: JSON.stringify({ keys, type: 'text' }),
				headers: json,
				method: 'POST',
			})
			if (!res.ok) {
				await fail('bulk get', res)
			}
			const body = (await res.json()) as { result?: { values?: Record<string, unknown> } | null }
			const values = body.result?.values ?? {}
			return keys.map((key) => textOf(values[key]))
		},
		async list({ cursor, limit = 1000, prefix }) {
			const params = new URLSearchParams({ limit: String(limit) })
			if (prefix) {
				params.set('prefix', prefix)
			}
			if (cursor) {
				params.set('cursor', cursor)
			}
			const res = await doFetch(`${base}/keys?${params}`, { headers })
			if (!res.ok) {
				await fail('list', res)
			}
			const body = (await res.json()) as {
				result: { name: string }[]
				result_info?: { cursor?: string }
			}
			const next = body.result_info?.cursor
			return { cursor: next === '' ? undefined : next, keys: body.result, list_complete: !next }
		},
		async put(key, value, putOptions = {}) {
			const params = new URLSearchParams()
			if (putOptions.expiration) {
				params.set('expiration', String(putOptions.expiration))
			}
			if (putOptions.expirationTtl) {
				params.set('expiration_ttl', String(putOptions.expirationTtl))
			}
			const qs = params.size > 0 ? `?${params}` : ''
			const res = await doFetch(`${base}/values/${enc(key)}${qs}`, {
				body: value,
				headers,
				method: 'PUT',
			})
			if (!res.ok) {
				await fail('put', res)
			}
		},
		async putMany(entries) {
			const body = entries.map((e) =>
				e.expirationTtl
					? { expiration_ttl: e.expirationTtl, key: e.key, value: e.value }
					: { key: e.key, value: e.value },
			)
			const res = await doFetch(`${base}/bulk`, {
				body: JSON.stringify(body),
				headers: json,
				method: 'PUT',
			})
			if (!res.ok) {
				await fail('bulk put', res)
			}
			return unsuccessful(res)
		},
	}
}
