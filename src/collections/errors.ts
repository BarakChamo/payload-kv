import { APIError } from 'payload'

/**
 * @description A query a KV collection cannot answer (unknown field, unsupported operator, scan
 * limit).
 */
export class KVQueryError extends APIError {
	public constructor(message: string) {
		super(`[payload-kv] ${message}`, 400, undefined, true)
		this.name = 'KVQueryError'
	}
}
