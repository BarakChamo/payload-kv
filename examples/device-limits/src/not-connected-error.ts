import { APIError } from 'payload'

/**
 * @description 401: this device is not (or no longer) connected; the client should send the user to
 * sign in.
 */
export class DeviceNotConnectedError extends APIError {
	public constructor() {
		super('This device is not signed in. Please sign in again.', 401, undefined, true)
		this.name = 'DeviceNotConnectedError'
	}
}
