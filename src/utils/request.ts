import type { PayloadRequest } from 'payload'

/** @description Small helpers that work identically on Payload 3 and Payload 4 endpoint requests. */

export const jsonResponse = (body: unknown, init: ResponseInit = {}): Response =>
	Response.json(body, init)

export const errorResponse = (
	status: number,
	message: string,
	extra: Record<string, unknown> = {},
): Response => Response.json({ errors: [{ message }], ...extra }, { status })

/** @description Reads the raw request body as text (needed for webhook signature verification). */
export const readRawBody = async (req: PayloadRequest): Promise<string> => {
	const r = req as unknown as { text?: () => Promise<string> }
	if (typeof r.text === 'function') {
		return r.text()
	}
	return ''
}

/**
 * @description Reads and parses a JSON body, returning `{}` for empty bodies. Throws on invalid
 * JSON.
 */
export const readJsonBody = async <T extends Record<string, unknown>>(
	req: PayloadRequest,
): Promise<Partial<T>> => {
	const preParsed = (req as unknown as { data?: unknown }).data
	if (preParsed && typeof preParsed === 'object') {
		return preParsed as Partial<T>
	}
	const text = await readRawBody(req)
	if (!text.trim()) {
		return {}
	}
	const parsed: unknown = JSON.parse(text)
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new SyntaxError('Expected a JSON object')
	}
	return parsed as Partial<T>
}

export const routeParam = (req: PayloadRequest, name: string): string | undefined => {
	const value = req.routeParams?.[name]
	if (typeof value !== 'string' || !value) {
		return undefined
	}
	try {
		return decodeURIComponent(value)
	} catch {
		return value // already decoded (e.g. contains a literal '%')
	}
}

export const searchParam = (req: PayloadRequest, name: string): string | undefined => {
	const fromSearchParams = (req as unknown as { searchParams?: URLSearchParams }).searchParams?.get(
		name,
	)
	if (fromSearchParams) {
		return fromSearchParams
	}
	if (req.url) {
		try {
			return new URL(req.url, 'http://localhost').searchParams.get(name) ?? undefined
		} catch {
			return undefined
		}
	}
	return undefined
}
