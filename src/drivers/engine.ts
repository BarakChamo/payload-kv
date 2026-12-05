import type { KVCommand, KVGuard, ScoreBound, SetOptions, ZRangeByScoreOptions } from './types.js'

/**
 * A Redis command interpreter over a plain "string value store" (get/put/delete).
 *
 * Used by the in-memory driver (atomic, guarded by a mutex) and the Cloudflare KV driver
 * (non-atomic read-modify-write emulation). Structured values (lists, sets, sorted sets) are
 * stored as a typed JSON envelope.
 */

export type StoredEntry =
  | { e?: number; t: 'list'; v: string[] }
  | { e?: number; t: 'set'; v: string[] }
  | { e?: number; t: 'str'; v: string }
  | { e?: number; t: 'zset'; v: Record<string, number> }

export type ValueStore = {
  delete(key: string): Promise<void>
  get(key: string): Promise<StoredEntry | undefined>
  /** Optional bulk read (one entry per key, in order), used for a batch's up-front reads. */
  getMany?(keys: string[]): Promise<(StoredEntry | undefined)[]>
  list(prefix: string): Promise<string[]>
  put(key: string, entry: StoredEntry): Promise<void>
  /** Optional bulk write-back of a batch's changed keys: values to store and keys to delete. */
  writeMany?(puts: [string, StoredEntry][], deletes: string[]): Promise<void>
}

class WrongTypeError extends Error {
  constructor(key: string) {
    super(`WRONGTYPE Operation against a key holding the wrong kind of value: ${key}`)
  }
}

const parseBound = (bound: ScoreBound, isMin: boolean): { exclusive: boolean; value: number } => {
  if (bound === '-inf') {
    return { exclusive: false, value: -Infinity }
  }
  if (bound === '+inf') {
    return { exclusive: false, value: Infinity }
  }
  if (typeof bound === 'string' && bound.startsWith('(')) {
    return { exclusive: true, value: Number(bound.slice(1)) }
  }
  const value = Number(bound)
  return { exclusive: false, value: Number.isNaN(value) ? (isMin ? -Infinity : Infinity) : value }
}

const sortedZ = (z: Record<string, number>): [string, number][] =>
  Object.entries(z).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))

const normRange = (len: number, start: number, stop: number): [number, number] => {
  let s = start < 0 ? len + start : start
  let e = stop < 0 ? len + stop : stop
  s = Math.max(0, s)
  e = Math.min(len - 1, e)
  return [s, e]
}

/** Keys a command touches (for prefetching a batch's working set). */
const keysOf = (cmd: KVCommand): string[] => {
  switch (cmd[0]) {
    case 'script':
      return cmd[2].filter(Boolean)
    case 'guarded':
      return [...cmd[1].map((g) => g.key), ...cmd[2].flatMap(keysOf)]
    case 'del':
    case 'mget':
    case 'sinter':
    case 'sunion':
      return cmd.slice(1) as string[]
    default:
      return typeof cmd[1] === 'string' ? [cmd[1]] : []
  }
}

export const createEngine = (store: ValueStore, now: () => number) => {
  /** The store commands operate on: the backing store, or a batch's working set during exec. */
  let current: ValueStore = store

  const read = async (key: string): Promise<StoredEntry | undefined> => {
    const entry = await current.get(key)
    if (!entry) {
      return undefined
    }
    if (entry.e !== undefined && entry.e <= now()) {
      await current.delete(key)
      return undefined
    }
    return entry
  }

  const typed = async <T extends StoredEntry['t']>(key: string, type: T) => {
    const entry = await read(key)
    if (entry && entry.t !== type) {
      throw new WrongTypeError(key)
    }
    return entry as Extract<StoredEntry, { t: T }> | undefined
  }

  const write = async (key: string, entry: StoredEntry): Promise<void> => {
    const empty =
      (entry.t === 'list' || entry.t === 'set') ? entry.v.length === 0 : entry.t === 'zset' ? Object.keys(entry.v).length === 0 : false
    if (empty) {
      await current.delete(key)
      return
    }
    await current.put(key, entry)
  }

  const incr = async (key: string, by: number): Promise<number> => {
    const entry = await typed(key, 'str')
    const current = entry ? Number(entry.v) : 0
    if (Number.isNaN(current)) {
      throw new Error('ERR value is not a number')
    }
    const next = current + by
    await write(key, { e: entry?.e, t: 'str', v: String(next) })
    return next
  }

  const run = async (cmd: KVCommand): Promise<unknown> => {
    switch (cmd[0]) {
      case 'get': {
        return (await typed(cmd[1], 'str'))?.v ?? null
      }
      case 'mget': {
        const [, ...keys] = cmd
        const out: (null | string)[] = []
        for (const key of keys) {
          const entry = await read(key)
          out.push(entry?.t === 'str' ? entry.v : null)
        }
        return out
      }
      case 'set': {
        const [, key, value, options = {} as SetOptions] = cmd
        if (options.nx && (await read(key))) {
          return null
        }
        const e = options.pxat ?? (options.ex !== undefined ? now() + options.ex * 1000 : undefined)
        await write(key, { e, t: 'str', v: value })
        return 'OK'
      }
      case 'del': {
        const [, ...keys] = cmd
        let n = 0
        for (const key of keys) {
          if (await read(key)) {
            n++
            await current.delete(key)
          }
        }
        return n
      }
      case 'exists': {
        return (await read(cmd[1])) ? 1 : 0
      }
      case 'expire':
      case 'pexpireat': {
        const entry = await read(cmd[1])
        if (!entry) {
          return 0
        }
        entry.e = cmd[0] === 'expire' ? now() + cmd[2] * 1000 : cmd[2]
        await write(cmd[1], entry)
        return 1
      }
      case 'persist': {
        const entry = await read(cmd[1])
        if (!entry || entry.e === undefined) {
          return 0
        }
        delete entry.e
        await write(cmd[1], entry)
        return 1
      }
      case 'pttl': {
        const entry = await read(cmd[1])
        if (!entry) {
          return -2
        }
        return entry.e === undefined ? -1 : Math.max(0, entry.e - now())
      }
      case 'incrby':
        return incr(cmd[1], cmd[2])
      case 'incrbyfloat':
        return incr(cmd[1], cmd[2])
      case 'lpush':
      case 'rpush': {
        const [op, key, ...values] = cmd
        const entry = (await typed(key, 'list')) ?? { t: 'list' as const, v: [] }
        for (const value of values) {
          if (op === 'lpush') {
            entry.v.unshift(value)
          } else {
            entry.v.push(value)
          }
        }
        await write(key, entry)
        return entry.v.length
      }
      case 'lrange': {
        const entry = await typed(cmd[1], 'list')
        if (!entry) {
          return []
        }
        const [s, e] = normRange(entry.v.length, cmd[2], cmd[3])
        return s > e ? [] : entry.v.slice(s, e + 1)
      }
      case 'ltrim': {
        const entry = await typed(cmd[1], 'list')
        if (!entry) {
          return 'OK'
        }
        const [s, e] = normRange(entry.v.length, cmd[2], cmd[3])
        entry.v = s > e ? [] : entry.v.slice(s, e + 1)
        await write(cmd[1], entry)
        return 'OK'
      }
      case 'llen': {
        return (await typed(cmd[1], 'list'))?.v.length ?? 0
      }
      case 'lrem': {
        const [, key, count, value] = cmd
        const entry = await typed(key, 'list')
        if (!entry) {
          return 0
        }
        let removed = 0
        const limit = count === 0 ? Infinity : Math.abs(count)
        const indexes = entry.v.map((_, i) => i)
        if (count < 0) {
          indexes.reverse()
        }
        const drop = new Set<number>()
        for (const i of indexes) {
          if (removed >= limit) {
            break
          }
          if (entry.v[i] === value) {
            drop.add(i)
            removed++
          }
        }
        entry.v = entry.v.filter((_, i) => !drop.has(i))
        await write(key, entry)
        return removed
      }
      case 'sadd': {
        const [, key, ...members] = cmd
        const entry = (await typed(key, 'set')) ?? { t: 'set' as const, v: [] }
        const set = new Set(entry.v)
        let added = 0
        for (const m of members) {
          if (!set.has(m)) {
            set.add(m)
            added++
          }
        }
        entry.v = [...set]
        await write(key, entry)
        return added
      }
      case 'srem': {
        const [, key, ...members] = cmd
        const entry = await typed(key, 'set')
        if (!entry) {
          return 0
        }
        const set = new Set(entry.v)
        let removed = 0
        for (const m of members) {
          if (set.delete(m)) {
            removed++
          }
        }
        entry.v = [...set]
        await write(key, entry)
        return removed
      }
      case 'sismember': {
        return (await typed(cmd[1], 'set'))?.v.includes(cmd[2]) ? 1 : 0
      }
      case 'smismember': {
        const [, key, ...members] = cmd
        const set = new Set((await typed(key, 'set'))?.v ?? [])
        return members.map((m) => (set.has(m) ? 1 : 0))
      }
      case 'scard': {
        return (await typed(cmd[1], 'set'))?.v.length ?? 0
      }
      case 'smembers':
      case 'sscan': {
        return [...((await typed(cmd[1], 'set'))?.v ?? [])]
      }
      case 'sinter':
      case 'sunion': {
        const [op, ...keys] = cmd
        const sets = await Promise.all(keys.map(async (k) => new Set((await typed(k, 'set'))?.v ?? [])))
        if (op === 'sunion') {
          return [...new Set(sets.flatMap((s) => [...s]))]
        }
        const [first, ...rest] = sets
        return [...(first ?? [])].filter((m) => rest.every((s) => s.has(m)))
      }
      case 'spop': {
        const [, key, count] = cmd
        const entry = await typed(key, 'set')
        if (!entry) {
          return []
        }
        const popped = entry.v.slice(0, count)
        entry.v = entry.v.slice(count)
        await write(key, entry)
        return popped
      }
      case 'script':
        return runScript(cmd[1], cmd[2], cmd[3].map(String))
      case 'guarded': {
        const failed: number[] = []
        for (const [i, guard] of cmd[1].entries()) {
          if (!(await guardHolds(guard))) {
            failed.push(i)
          }
        }
        if (!failed.length) {
          for (const inner of cmd[2]) {
            await run(inner)
          }
        }
        return failed
      }
      case 'zadd': {
        const [, key, score, member] = cmd
        const entry = (await typed(key, 'zset')) ?? { t: 'zset' as const, v: {} }
        const isNew = !(member in entry.v)
        entry.v[member] = score
        await write(key, entry)
        return isNew ? 1 : 0
      }
      case 'zincrby': {
        const [, key, by, member] = cmd
        const entry = (await typed(key, 'zset')) ?? { t: 'zset' as const, v: {} }
        entry.v[member] = (entry.v[member] ?? 0) + by
        await write(key, entry)
        return entry.v[member]
      }
      case 'zrem': {
        const [, key, ...members] = cmd
        const entry = await typed(key, 'zset')
        if (!entry) {
          return 0
        }
        let removed = 0
        for (const m of members) {
          if (m in entry.v) {
            delete entry.v[m]
            removed++
          }
        }
        await write(key, entry)
        return removed
      }
      case 'zscore': {
        const score = (await typed(cmd[1], 'zset'))?.v[cmd[2]]
        return score === undefined ? null : score
      }
      case 'zmscore': {
        const [, key, ...members] = cmd
        const z = (await typed(key, 'zset'))?.v ?? {}
        return members.map((m) => (m in z ? z[m]! : null))
      }
      case 'zcard': {
        const z = (await typed(cmd[1], 'zset'))?.v
        return z ? Object.keys(z).length : 0
      }
      case 'zcount': {
        const z = (await typed(cmd[1], 'zset'))?.v ?? {}
        const min = parseBound(cmd[2], true)
        const max = parseBound(cmd[3], false)
        return Object.values(z).filter(
          (s) => (min.exclusive ? s > min.value : s >= min.value) && (max.exclusive ? s < max.value : s <= max.value),
        ).length
      }
      case 'zrange': {
        const [, key, start, stop, options = {}] = cmd
        let items = sortedZ((await typed(key, 'zset'))?.v ?? {})
        if (options.rev) {
          items = items.reverse()
        }
        const [s, e] = normRange(items.length, start, stop)
        return s > e ? [] : items.slice(s, e + 1).map(([m]) => m)
      }
      case 'zrangebyscore': {
        const [, key, minB, maxB, options = {} as ZRangeByScoreOptions] = cmd
        const min = parseBound(minB, true)
        const max = parseBound(maxB, false)
        let items = sortedZ((await typed(key, 'zset'))?.v ?? {}).filter(
          ([, s]) => (min.exclusive ? s > min.value : s >= min.value) && (max.exclusive ? s < max.value : s <= max.value),
        )
        if (options.rev) {
          items = items.reverse()
        }
        const offset = options.offset ?? 0
        const sliced = options.count !== undefined ? items.slice(offset, offset + options.count) : items.slice(offset)
        return sliced.map(([m]) => m)
      }
      default: {
        const never: never = cmd
        throw new Error(`[payload-kv] unsupported command ${(never as KVCommand)[0]}`)
      }
    }
  }

  /** Same checks as the `guarded_write` Lua script. */
  async function guardHolds(guard: KVGuard): Promise<boolean> {
    if (guard.type === 'equals') {
      const value = (await typed(guard.key, 'str'))?.v ?? null
      return value === guard.value
    }
    const members = (
      guard.score !== undefined ? await run(['zrangebyscore', guard.key, guard.score, guard.score]) : await run(['smembers', guard.key])
    ) as string[]
    for (const member of members) {
      if (member !== guard.id && (await read(`${guard.docPrefix}${member}`))) {
        return false
      }
    }
    return true
  }

  /** JavaScript equivalents of the Lua scripts in scripts.ts (same keys/args/results). */
  async function runScript(name: string, keys: string[], args: string[]): Promise<unknown> {
    switch (name) {
      case 'incr': {
        const [value = '', index = '', dirty = ''] = keys
        const [docId = '', by = '0', float, min, max] = args
        let v = (await run([float === '1' ? 'incrbyfloat' : 'incrby', value, Number(by)])) as number
        const mn = min === '' || min === undefined ? undefined : Number(min)
        const mx = max === '' || max === undefined ? undefined : Number(max)
        let c = v
        if (mn !== undefined && c < mn) {
          c = mn
        }
        if (mx !== undefined && c > mx) {
          c = mx
        }
        if (c !== v) {
          await run(['set', value, String(c)])
          v = c
        }
        if (index) {
          await run(['zadd', index, v, docId])
        }
        if (dirty) {
          await run(['sadd', dirty, docId])
        }
        return String(v)
      }
      case 'set_member': {
        const [set = '', index = '', dirty = ''] = keys
        const [docId = '', member = '', modeArg = 'add'] = args
        let mode = modeArg
        if (mode === 'toggle') {
          mode = (await run(['sismember', set, member])) ? 'remove' : 'add'
        }
        const changed = (await run([mode === 'add' ? 'sadd' : 'srem', set, member])) as number
        if (changed === 1) {
          if (index) {
            await run(['zadd', index, (await run(['scard', set])) as number, docId])
          }
          if (dirty) {
            await run(['sadd', dirty, docId])
          }
        }
        return [changed, mode === 'add' ? 1 : 0]
      }
      case 'list_remove': {
        const [list = '', dirty = ''] = keys
        const [docId = '', itemId = ''] = args
        const items = (await run(['lrange', list, 0, -1])) as string[]
        for (const raw of items) {
          try {
            const obj = JSON.parse(raw) as { id?: unknown }
            if (obj && typeof obj === 'object' && String(obj.id) === itemId) {
              await run(['lrem', list, 1, raw])
              if (dirty) {
                await run(['sadd', dirty, docId])
              }
              return 1
            }
          } catch {
            // not JSON: skip
          }
        }
        return 0
      }
      default:
        throw new Error(`[payload-kv] unknown script ${name}`)
    }
  }

  return {
    /**
     * Runs a batch against a working set: every key the batch touches is read once (in parallel)
     * up front, commands run in memory, and only changed keys are written back at the end. For
     * Cloudflare KV that turns N sequential operations into one parallel read + one parallel write
     * wave, and billed operations drop to one read / one write per distinct key.
     */
    async exec(commands: KVCommand[]): Promise<unknown[]> {
      const cache = new Map<string, StoredEntry | undefined>()
      /** Each key's value as read at the start of the batch, to skip writes that change nothing. */
      const original = new Map<string, string | undefined>()
      const dirty = new Set<string>()
      const keys = [...new Set(commands.flatMap(keysOf))]
      const fetched = store.getMany ? await store.getMany(keys) : await Promise.all(keys.map((k) => store.get(k)))
      keys.forEach((k, i) => {
        cache.set(k, fetched[i])
        original.set(k, JSON.stringify(fetched[i]))
      })
      current = {
        delete: async (k) => {
          cache.set(k, undefined)
          dirty.add(k)
        },
        get: async (k) => {
          if (!cache.has(k)) {
            const entry = await store.get(k)
            cache.set(k, entry)
            original.set(k, JSON.stringify(entry))
          }
          const entry = cache.get(k)
          return entry ? structuredClone(entry) : undefined
        },
        list: (prefix) => store.list(prefix),
        put: async (k, entry) => {
          cache.set(k, structuredClone(entry))
          dirty.add(k)
        },
      }
      const out: unknown[] = []
      try {
        for (const cmd of commands) {
          out.push(await run(cmd))
        }
      } finally {
        current = store
        const changed = [...dirty].filter((k) => !original.has(k) || JSON.stringify(cache.get(k)) !== original.get(k))
        if (store.writeMany) {
          const puts: [string, StoredEntry][] = []
          const deletes: string[] = []
          for (const k of changed) {
            const entry = cache.get(k)
            if (entry) {
              puts.push([k, entry])
            } else {
              deletes.push(k)
            }
          }
          if (puts.length || deletes.length) {
            await store.writeMany(puts, deletes)
          }
        } else {
          await Promise.all(
            changed.map((k) => {
              const entry = cache.get(k)
              return entry ? store.put(k, entry) : store.delete(k)
            }),
          )
        }
      }
      return out
    },
    async keys(prefix: string): Promise<string[]> {
      const keys = await store.list(prefix)
      if (!store.getMany) {
        const live: string[] = []
        for (const key of keys) {
          if (await read(key)) {
            live.push(key)
          }
        }
        return live
      }
      // listed keys can be expired (or already gone): read them in bulk and drop the dead ones
      const entries = keys.length ? await store.getMany(keys) : []
      const t = now()
      const expired = keys.filter((_, i) => entries[i] && entries[i].e !== undefined && entries[i].e <= t)
      if (expired.length) {
        await (store.writeMany ? store.writeMany([], expired) : Promise.all(expired.map((k) => store.delete(k))))
      }
      return keys.filter((_, i) => entries[i] && !(entries[i].e !== undefined && entries[i].e <= t))
    },
  }
}
