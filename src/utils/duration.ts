/**
 * @description A length of time: seconds as a number, or a string with a unit (`'90s'`, `'15m'`,
 * `'2h'`, `'7d'`, `'1w'`).
 */
export type Duration = `${number}${'d' | 'h' | 'm' | 's' | 'w'}` | number

const UNITS: Record<string, number> = { d: 86_400, h: 3_600, m: 60, s: 1, w: 604_800 }

/**
 * @description Converts a `Duration` to seconds; throws a `[payload-kv]` error naming `what` when
 * it is invalid.
 */
export function toSeconds(value: Duration, what: string): number
export function toSeconds(value: Duration | undefined, what: string): number | undefined
export function toSeconds(value: Duration | undefined, what: string): number | undefined {
	if (value === undefined) {
		return undefined
	}
	let seconds = Number.NaN
	if (typeof value === 'number') {
		seconds = value
	} else if (typeof value === 'string') {
		const match = /^\s*(\d+(?:\.\d+)?)\s*([dhmsw])\s*$/.exec(value)
		if (match) {
			seconds = Number(match[1]) * UNITS[match[2]!]!
		}
	}
	if (!Number.isFinite(seconds) || seconds < 0) {
		throw new Error(
			`[payload-kv] ${what} must be a number of seconds or a duration like '30s', '15m', '2h', '7d' (got ${JSON.stringify(value)})`,
		)
	}
	return seconds
}
