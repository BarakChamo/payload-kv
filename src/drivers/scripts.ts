import type { ScriptName } from './types.js'

/**
 * Lua sources for the atomic operations (Redis / Upstash). Keys that a call does not need are
 * passed as '' so every script has a fixed key layout.
 *
 * incr        KEYS[value, index, dirty]  ARGV[docId, by, float(1|0), min|'', max|'']  → new value (string)
 * set_member  KEYS[set, index, dirty]    ARGV[docId, member, add|remove|toggle]        → { changed, isMember }
 * list_remove KEYS[list, dirty]          ARGV[docId, itemId]                           → removed (0|1)
 */
export const LUA_SCRIPTS: Record<ScriptName, string> = {
  incr: `
local v
if ARGV[3] == '1' then
  v = tonumber(redis.call('INCRBYFLOAT', KEYS[1], ARGV[2]))
else
  v = redis.call('INCRBY', KEYS[1], ARGV[2])
end
local mn = tonumber(ARGV[4])
local mx = tonumber(ARGV[5])
local c = v
if mn and c < mn then c = mn end
if mx and c > mx then c = mx end
if c ~= v then
  redis.call('SET', KEYS[1], tostring(c))
  v = c
end
if KEYS[2] ~= '' then redis.call('ZADD', KEYS[2], v, ARGV[1]) end
if KEYS[3] ~= '' then redis.call('SADD', KEYS[3], ARGV[1]) end
return tostring(v)
`,
  list_remove: `
local items = redis.call('LRANGE', KEYS[1], 0, -1)
for _, raw in ipairs(items) do
  local ok, obj = pcall(cjson.decode, raw)
  if ok and type(obj) == 'table' and tostring(obj.id) == ARGV[2] then
    redis.call('LREM', KEYS[1], 1, raw)
    if KEYS[2] ~= '' then redis.call('SADD', KEYS[2], ARGV[1]) end
    return 1
  end
end
return 0
`,
  set_member: `
local mode = ARGV[3]
if mode == 'toggle' then
  if redis.call('SISMEMBER', KEYS[1], ARGV[2]) == 1 then mode = 'remove' else mode = 'add' end
end
local changed
if mode == 'add' then
  changed = redis.call('SADD', KEYS[1], ARGV[2])
else
  changed = redis.call('SREM', KEYS[1], ARGV[2])
end
if changed == 1 then
  if KEYS[2] ~= '' then redis.call('ZADD', KEYS[2], redis.call('SCARD', KEYS[1]), ARGV[1]) end
  if KEYS[3] ~= '' then redis.call('SADD', KEYS[3], ARGV[1]) end
end
local isMember = 0
if mode == 'add' then isMember = 1 end
return { changed, isMember }
`,
}

/** SHA1 of a script (for EVALSHA), via Web Crypto so it also works on edge runtimes. */
export const sha1 = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
