import * as payloadExports from 'payload'

/**
 * @description Detects the installed Payload major version from its exports (no package.json read needed).
 * `createLocalReq` exists in Payload 3 and was renamed to `createPayloadRequest` in Payload 4.
 */
export const payloadMajorVersion = (): 3 | 4 =>
	typeof (payloadExports as Record<string, unknown>).createLocalReq === 'function' ? 3 : 4
