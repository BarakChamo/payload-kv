import { memoryDriver } from '../../src/drivers/memory.js'
import { sha1 } from '../../src/drivers/scripts.js'
import type { KVCommand } from '../../src/drivers/types.js'
import { defined } from '../../src/utils/invariant.js'

/**
 * @description A tiny in-memory Workers KV namespace (the real one is exercised with Miniflare in
 * the int suite).
 */
export const fakeNamespace = () => {
	const map = new Map<string, string>()
	return {
		delete: async (k: string) => {
			map.delete(k)
		},
		get: async (k: string) => map.get(k) ?? null,
		list: async ({ prefix = '' }: { prefix?: string }) => ({
			keys: [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
			list_complete: true,
		}),
		put: async (k: string, v: string) => {
			map.set(k, v)
		},
	}
}

/** @description The JSON body a driver sent with a fetch call. */
export const requestBody = (init?: RequestInit): unknown => {
	const body = init?.body
	if (typeof body !== 'string') {
		throw new TypeError('expected a JSON string request body')
	}
	return JSON.parse(body)
}

/** @description An Upstash REST reply where every command succeeded with these results. */
export const upstashOK = (results: unknown[]) =>
	Response.json(
		results.map((result) => ({ result })),
		{ status: 200 },
	)

/** @description A fetch that never answers, and rejects with the abort reason once aborted. */
export const hangingFetch = (async (_url: string, init?: RequestInit) =>
	new Promise((_resolve, reject) => {
		const signal = defined(init?.signal, 'request abort signal')
		signal.addEventListener('abort', () => {
			reject(signal.reason as DOMException)
		})
	})) as typeof fetch

const scriptReply = async (args: unknown[], known: Set<string>) => {
	if (args[0] === 'EVAL') {
		known.add(await sha1(String(args[1])))
		return { result: 'ok-eval' }
	}
	if (args[0] === 'EVALSHA') {
		return known.has(String(args[1]))
			? { result: 'ok-sha' }
			: { error: 'NOSCRIPT No matching script. Please use EVAL.' }
	}
	return { result: 'OK' }
}

/**
 * @description An Upstash REST server that caches scripts like Redis does (EVAL loads, EVALSHA
 * needs a loaded script) and hands out a new sync token per request. `applied` lists every command
 * that took effect: like Redis's EXEC, a `/multi-exec` applies its other commands even when an
 * EVALSHA in it fails with NOSCRIPT.
 */
export const upstashMockServer = () => {
	const calls: { body: unknown[][]; headers: Record<string, string>; path: string }[] = []
	const applied: unknown[][] = []
	const known = new Set<string>()
	let token = 0
	const fetchMock = (async (url: string, init: RequestInit) => {
		const body = requestBody(init) as unknown[][]
		calls.push({
			body,
			headers: init.headers as Record<string, string>,
			path: new URL(url).pathname,
		})
		const results = await Promise.all(body.map(async (args) => scriptReply(args, known)))
		applied.push(...body.filter((_, i) => !('error' in defined(results[i], 'a reply'))))
		token += 1
		return Response.json(results, { headers: { 'upstash-sync-token': `t${token}` } })
	}) as unknown as typeof fetch
	return {
		applied,
		calls,
		fetchMock,
		flushScripts: () => {
			known.clear()
		},
	}
}

/** @description A memory driver that records every batch it is sent. */
export const recordingDriver = () => {
	const d = memoryDriver()
	const sent: KVCommand[][] = []
	const exec = d.exec.bind(d)
	d.exec = async (cmds: KVCommand[], o?: { atomic?: boolean }) => {
		sent.push(cmds)
		return exec(cmds, o)
	}
	return { d, sent }
}
