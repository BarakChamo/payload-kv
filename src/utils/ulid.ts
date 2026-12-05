import { defined } from './invariant.js'

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

const state: { lastRandom: number[]; lastTime: number } = { lastRandom: [], lastTime: -1 }

const freshRandom = (): number[] => {
	const bytes = new Uint8Array(16)
	crypto.getRandomValues(bytes)
	return [...bytes].map((b) => b % 32)
}

/** @description Increments a base-32 digit array; returns undefined when it overflows. */
const increment = (digits: number[]): number[] | undefined => {
	const next = [...digits]
	for (let i = next.length - 1; i >= 0; i -= 1) {
		const digit = defined(next[i], 'ULID digit')
		if (digit < 31) {
			next[i] = digit + 1
			return next
		}
		next[i] = 0
	}
	return undefined
}

/**
 * @description Monotonic ULID: lexicographically sortable by creation time, strictly increasing within this
 * process (same millisecond → random part + 1; on overflow or a clock going backwards, the
 * timestamp moves forward instead).
 */
export const ulid = (nowArg: number = Date.now()): string => {
	let now = Math.max(nowArg, state.lastTime)
	let random: number[] | undefined
	if (now === state.lastTime) {
		random = increment(state.lastRandom)
		if (!random) {
			now = state.lastTime + 1
		}
	}
	random ??= freshRandom()
	state.lastTime = now
	state.lastRandom = random
	let time = ''
	let t = now
	for (let i = 0; i < 10; i += 1) {
		time = ALPHABET[t % 32] + time
		t = Math.floor(t / 32)
	}
	return time + random.map((r) => ALPHABET[r]).join('')
}

/** @description Test hook: sets the generator state. */
export const __setULIDState = (time: number, random: number[]): void => {
	state.lastTime = time
	state.lastRandom = random
}
