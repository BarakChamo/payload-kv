import type { Payload, PayloadRequest } from 'payload'
import * as payloadExports from 'payload'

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
	const exportsRecord = payloadExports as unknown as Record<string, AnyFn | undefined>
	const v3 = exportsRecord.createLocalReq
	if (typeof v3 === 'function') {
		return v3(options, payload)
	}
	const v4 = exportsRecord.createPayloadRequest
	if (typeof v4 === 'function') {
		return v4({ ...options, payload })
	}
	throw new Error('[payload-kv] unsupported Payload version: cannot create a local request')
}
