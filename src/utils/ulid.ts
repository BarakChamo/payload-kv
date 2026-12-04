const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

let lastTime = -1
let lastRandom: number[] = []

const freshRandom = (): number[] => {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b % 32)
}

/** Increments a base-32 digit array; returns undefined when it overflows. */
const increment = (digits: number[]): number[] | undefined => {
  const next = [...digits]
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i]! < 31) {
      next[i]!++
      return next
    }
    next[i] = 0
  }
  return undefined
}

/**
 * Monotonic ULID: lexicographically sortable by creation time, strictly increasing within this
 * process (same millisecond → random part + 1; on overflow or a clock going backwards, the
 * timestamp moves forward instead).
 */
export const ulid = (nowArg: number = Date.now()): string => {
  let now = Math.max(nowArg, lastTime)
  let random: number[] | undefined
  if (now === lastTime) {
    random = increment(lastRandom)
    if (!random) {
      now = lastTime + 1
    }
  }
  random ??= freshRandom()
  lastTime = now
  lastRandom = random
  let time = ''
  let t = now
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time
    t = Math.floor(t / 32)
  }
  return time + random.map((r) => ALPHABET[r]).join('')
}

/** Test hook: sets the generator state. */
export const __setULIDState = (time: number, random: number[]): void => {
  lastTime = time
  lastRandom = random
}

/** Ids the plugin generated for new KV documents: unique by construction, so creates skip the "taken?" check. */
const generated = new Set<string>()

export const generateID = (): string => {
  if (generated.size > 10_000) {
    generated.clear() // ids of creates that failed validation and never reached the store
  }
  const id = ulid()
  generated.add(id)
  return id
}

/** True (once) when `id` came from `generateID`. */
export const wasGenerated = (id: string): boolean => generated.delete(id)
