// oxlint-disable-next-line import/no-namespace -- probes for exports that only one Payload major has; a named import of one fails to load on the other
import * as payloadExports from 'payload'

/**
 * @description An export of `payload` that may not exist in the installed major. Read with
 * `Reflect.get`: bundlers that know a module's exports statically (Turbopack) reject the build on
 * a plain `payloadExports.name` access to an export it doesn't have.
 */
export const payloadExport = (name: string): unknown => Reflect.get(payloadExports, name)

/**
 * @description Detects the installed Payload major version from its exports (no package.json read needed).
 * `createLocalReq` exists in Payload 3 and was renamed to `createPayloadRequest` in Payload 4.
 */
export const payloadMajorVersion = (): 3 | 4 =>
	typeof payloadExport('createLocalReq') === 'function' ? 3 : 4
