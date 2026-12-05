import { APIError } from 'payload'

/**
 * @description A `[payload-kv]` API error with a public message (400 unless another status is
 * given).
 */
export class KVError extends APIError {
	public constructor(message: string, status = 400) {
		super(`[payload-kv] ${message}`, status, undefined, true)
		// Set explicitly, as Payload asks of APIError subclasses (minifiers rename classes)
		this.name = 'KVError'
	}
}
