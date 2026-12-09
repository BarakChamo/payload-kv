import type { Payload, PayloadRequest } from 'payload'

import { payloadExport } from './version.js'

type AnyFn = (...args: unknown[]) => Promise<PayloadRequest>

/**
 * @description Creates a server-side (Local API) request on both Payload 3 and Payload 4.
 *
 * - Payload 3: `createLocalReq(options, payload)`
 * - Payload 4: `createPayloadRequest({ payload, ...options })` (in v3 that name builds a request from
 *   a web Request, so we must check for `createLocalReq` first).
 */
export const createLocalRequest = async (
	payload: Payload,
	options: {
		context?: Record<string, unknown>
		req?: Partial<PayloadRequest>
		user?: PayloadRequest['user']
	} = {},
): Promise<PayloadRequest> => {
	const v3 = payloadExport('createLocalReq') as AnyFn | undefined
	if (typeof v3 === 'function') {
		return v3(options, payload)
	}
	const v4 = payloadExport('createPayloadRequest') as AnyFn | undefined
	if (typeof v4 === 'function') {
		return v4({ ...options, payload })
	}
	throw new Error('[payload-kv] unsupported Payload version: cannot create a local request')
}
