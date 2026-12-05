import type { PayloadRequest } from 'payload'

import { encodeValue } from './drivers/types.js'

const OVERLAY = 'payloadKV:overlay'
const SNAPSHOTS = 'payloadKV:snapshots'
const READS = 'payloadKV:reads'

type Req = Partial<PayloadRequest> | undefined

/** @description The map stored under `name` in the request context, created on first use. */
const contextMap = <V>(req: Partial<PayloadRequest>, name: string): Map<string, V> => {
	req.context ??= {}
	const ctx = req.context as Record<string, unknown>
	const map = (ctx[name] as Map<string, V> | undefined) ?? new Map<string, V>()
	ctx[name] = map
	return map
}

/**
 * @description Values written in the current (uncommitted) request, so reads in the same request
 * see them.
 */
export const requestOverlay = (req: Req): Map<string, unknown> | undefined => {
	const ctx = req?.context
	return ctx?.[OVERLAY] as Map<string, unknown> | undefined
}

export const setRequestOverlay = (req: Req, key: string, value: unknown): void => {
	if (!req) {
		return
	}
	contextMap<unknown>(req, OVERLAY).set(key, value)
}

/**
 * @description Remembers the encoded value a `kvValue` had when this request read it. Payload
 * reads the original document before every update, so document writes can skip values that did
 * not change.
 */
export const rememberRequestRead = (req: Req, key: string, value: unknown): void => {
	if (!req) {
		return
	}
	contextMap<string>(req, READS).set(
		key,
		value === null || value === undefined ? '' : encodeValue(value),
	)
}

/** @description True when `value` is what this request last read (or wrote) for `key`. */
export const unchangedInRequest = (req: Req, key: string, value: unknown): boolean => {
	const ctx = req?.context
	const previous = (ctx?.[READS] as Map<string, string> | undefined)?.get(key)
	return (
		previous !== undefined &&
		previous === (value === null || value === undefined ? '' : encodeValue(value))
	)
}

export const stashRequestSnapshot = (req: Req, key: string, value: unknown): void => {
	if (!req) {
		return
	}
	contextMap<unknown>(req, SNAPSHOTS).set(key, value)
}

export const requestSnapshot = (req: Req, key: string): unknown => {
	const ctx = req?.context
	return (ctx?.[SNAPSHOTS] as Map<string, unknown> | undefined)?.get(key)
}
