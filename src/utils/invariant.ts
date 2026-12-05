/**
 * @description Returns `value` when it is neither `null` nor `undefined`, and throws otherwise. Use
 * it where the code knows a value exists (a key just written, an index within bounds) instead of a
 * `!` assertion: if that belief is ever wrong, the error says what was missing instead of failing
 * later.
 */
export const defined = <T>(value: null | T | undefined, what: string): T => {
	if (value === null || value === undefined) {
		throw new Error(`[payload-kv] expected ${what} to be defined`)
	}
	return value
}
