import { cloudflareKVRestNamespace } from '../../src/drivers/cloudflare.js'
import { defined } from '../../src/utils/invariant.js'

type Stored = {
	expirationTtl?: number | undefined
	value: string
}
type Call = {
	body?: unknown
	route: string
}

const json = (body: unknown, status = 200) => Response.json(body, { status })

/**
 * @description A function that answers its calls from `steps` in order (the last step repeats),
 * counting how often it was called.
 */
export const scripted = <A extends unknown[], R>(steps: readonly ((...args: A) => R)[]) => {
	let calls = 0
	const fn = (...args: A): R => {
		const step = defined(steps[Math.min(calls, steps.length - 1)], 'a scripted step')
		calls += 1
		return step(...args)
	}
	return { calls: () => calls, fn }
}

/**
 * @description A bulk write or delete `reject` option that refuses `key` on its first `attempts`
 * tries.
 */
export const rejectKey =
	(key: string, attempts = Number.POSITIVE_INFINITY) =>
	(candidate: string, attempt: number): boolean =>
		candidate === key && attempt <= attempts

/**
 * @description A fake Cloudflare KV REST API over a Map, with the documented bulk endpoints and limits
 * (100 keys per bulk read, 10,000 per bulk write or delete). `reject(key)` makes a bulk write or
 * delete report that key as unsuccessful (Cloudflare answers 200 and lists it); the first
 * `throttleWrites` bulk writes are answered with a 429.
 */
export const restAPI = (
	options: { reject?: (key: string, attempt: number) => boolean; throttleWrites?: number } = {},
) => {
	const data = new Map<string, Stored>()
	const calls: Call[] = []
	const attempts = new Map<string, number>()
	let throttled = 0
	const rejected = (key: string) => {
		const n = (attempts.get(key) ?? 0) + 1
		attempts.set(key, n)
		return options.reject?.(key, n) ?? false
	}
	const bulkGet = (body: unknown) => {
		const { keys } = body as { keys: string[] }
		calls.push({ body, route: 'bulk get' })
		if (keys.length > 100) {
			return json(
				{
					errors: [{ code: 10_029, message: 'You can request a maximum of 100 keys' }],
					result: null,
					success: false,
				},
				400,
			)
		}
		return json({
			result: { values: Object.fromEntries(keys.map((k) => [k, data.get(k)?.value ?? null])) },
			success: true,
		})
	}
	const bulkPut = (body: unknown) => {
		const entries = body as { expiration_ttl?: number; key: string; value: string }[]
		calls.push({ body, route: 'bulk put' })
		if (throttled < (options.throttleWrites ?? 0)) {
			throttled += 1
			return new Response('slow down', { status: 429 })
		}
		if (
			entries.length > 10_000 ||
			entries.some((e) => e.expiration_ttl !== undefined && e.expiration_ttl < 60)
		) {
			return json(
				{ errors: [{ code: 10_034, message: 'invalid bulk write' }], success: false },
				400,
			)
		}
		const failed = entries.filter((e) => rejected(e.key)).map((e) => e.key)
		for (const e of entries.filter((x) => !failed.includes(x.key))) {
			data.set(e.key, { expirationTtl: e.expiration_ttl, value: e.value })
		}
		return json({
			result: { successful_key_count: entries.length - failed.length, unsuccessful_keys: failed },
			success: true,
		})
	}
	const bulkDelete = (body: unknown) => {
		const keys = body as string[]
		calls.push({ body, route: 'bulk delete' })
		const failed = keys.filter((k) => rejected(k))
		for (const k of keys.filter((x) => !failed.includes(x))) {
			data.delete(k)
		}
		return json({
			result: { successful_key_count: keys.length - failed.length, unsuccessful_keys: failed },
			success: true,
		})
	}
	const listKeys = (url: string) => {
		const prefix = new URL(url).searchParams.get('prefix') ?? ''
		calls.push({ route: 'list' })
		return json({
			result: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
			result_info: {},
			success: true,
		})
	}
	const singleKey = (path: string, method: string, text: string | undefined) => {
		const [encoded = ''] = path.replace(/^\/values\//u, '').split('?')
		const key = decodeURIComponent(encoded)
		calls.push({ route: `${method} ${key}` })
		if (method === 'GET') {
			const hit = data.get(key)
			return hit ? new Response(hit.value) : new Response('not found', { status: 404 })
		}
		if (method === 'PUT') {
			data.set(key, { value: text ?? '' })
			return json({ success: true })
		}
		data.delete(key)
		return json({ success: true })
	}
	const fetch = (async (url: string, init: RequestInit = {}) => {
		const path = url.replace(/^.*\/namespaces\/ns/u, '')
		const method = init.method ?? 'GET'
		const text = typeof init.body === 'string' ? init.body : undefined
		const body = text === undefined ? undefined : (JSON.parse(text) as unknown)
		const route = `${method} ${path}`
		if (route === 'POST /bulk/get') {
			return bulkGet(body)
		}
		if (route === 'PUT /bulk') {
			return bulkPut(body)
		}
		if (route === 'POST /bulk/delete') {
			return bulkDelete(body)
		}
		if (path.startsWith('/keys')) {
			return listKeys(url)
		}
		return singleKey(path, method, text)
	}) as typeof globalThis.fetch
	const routes = () => calls.map((c) => c.route)
	/** @description The request body of the first call to `route`. */
	const bodyOf = (route: string): unknown =>
		defined(
			calls.find((c) => c.route === route),
			`a ${route} call`,
		).body
	return { bodyOf, calls, data, fetch, routes }
}

/** @description REST driver options for the fake API above. */
export const restOptions = {
	accountId: 'acc',
	apiToken: 'token',
	namespaceId: 'ns',
	readYourWrites: false as const,
	retryDelayMs: 1,
}

/** @description A successful REST answer. */
export const ok = (body = '') => new Response(body, { status: 200 })
/** @description A failed REST answer. */
export const httpError = (status: number, body = 'error', headers: Record<string, string> = {}) =>
	new Response(body, { headers, status })

/**
 * @description A REST namespace whose fetch answers from `responses` (one per call, the last one
 * repeating), recording each call.
 */
export const scriptedRest = (responses: readonly (() => Promise<Response> | Response)[]) => {
	const calls: string[] = []
	const reply = scripted(responses)
	const ns = cloudflareKVRestNamespace({
		accountId: 'acc',
		apiToken: 'token',
		fetch: (async (url: string, init?: RequestInit) => {
			calls.push(`${init?.method ?? 'GET'} ${url.split('/values/')[1] ?? url}`)
			return reply.fn()
		}) as typeof fetch,
		namespaceId: 'ns',
	})
	return { calls, ns }
}
