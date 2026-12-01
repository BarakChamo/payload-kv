const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

let lastTime = -1
let lastRandom: number[] = []

/** Monotonic ULID (lexicographically sortable by creation time). */
export const ulid = (now: number = Date.now()): string => {
  let random: number[]
  if (now === lastTime) {
    random = [...lastRandom]
    for (let i = random.length - 1; i >= 0; i--) {
      if (random[i]! < 31) {
        random[i]!++
        break
      }
      random[i] = 0
    }
  } else {
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    random = [...bytes].map((b) => b % 32)
  }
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
