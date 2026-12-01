import type { KVAdapter, KVAdapterResult } from 'payload'

import type { KVDriver } from './drivers/types.js'

import { decodeValue, encodeValue } from './drivers/types.js'
import { createKeys } from './keys.js'

/**
 * Backs Payload's built-in `payload.kv` store with a payload-kv driver (instead of a database
 * collection). Use via `kvPlugin({ builtinKV: true })` or `config.kv = payloadKVAdapter(driver)`.
 */
export const payloadKVAdapter = (driver: KVDriver, options: { prefix?: string } = {}): KVAdapterResult => {
  const keys = createKeys(options.prefix ?? 'pkv')
  const adapter: KVAdapter = {
    async clear() {
      const all = await driver.keys(keys.builtinPrefix())
      if (all.length) {
        await driver.exec([['del', ...all]])
      }
    },
    async delete(key) {
      await driver.exec([['del', keys.builtin(key)]])
    },
    async get(key) {
      const [raw] = await driver.exec([['get', keys.builtin(key)]])
      return (raw === null || raw === undefined ? null : decodeValue(raw)) as never
    },
    async has(key) {
      const [n] = await driver.exec([['exists', keys.builtin(key)]])
      return Boolean(n)
    },
    async keys() {
      const prefix = keys.builtinPrefix()
      return (await driver.keys(prefix)).map((k) => k.slice(prefix.length))
    },
    async set(key, value) {
      await driver.exec([['set', keys.builtin(key), encodeValue(value)]])
    },
  }
  return { init: () => adapter } as KVAdapterResult
}
