import type { ScriptName } from './types.js'

/**
 * @description Lua sources for the atomic operations (Redis / Upstash). Keys that a call does not need are
 * passed as '' so every script has a fixed key layout.
 *
 * Incr KEYS[value, index, dirty] ARGV[docId, by, float(1|0), min|'', max|''] → new value (string)
 * set_member KEYS[set, index, dirty, base] ARGV[docId, member, add|remove|toggle] → { changed,
 * isMember } (index score = SCARD + the base count, when a base key is given)
 * list_remove KEYS[list, dirty] ARGV[docId, itemId] → removed (0|1) guarded_write ARGV[guards JSON,
 * commands JSON] → failed guard indexes.
 */
export const LUA_SCRIPTS: Record<ScriptName, string> = {
	// Redis Lua formats numbers with 14 significant digits (tostring): replies are passed through as
	// strings, and numbers the script computes are formatted explicitly, so large or float counters
	// keep full precision.
	incr: `
local raw
if ARGV[3] == '1' then
  raw = redis.call('INCRBYFLOAT', KEYS[1], ARGV[2])
else
  raw = string.format('%d', redis.call('INCRBY', KEYS[1], ARGV[2]))
end
local v = tonumber(raw)
local mn = tonumber(ARGV[4])
local mx = tonumber(ARGV[5])
local c = v
if mn and c < mn then c = mn end
if mx and c > mx then c = mx end
if c ~= v then
  if ARGV[3] == '1' then raw = string.format('%.17g', c) else raw = string.format('%d', c) end
  redis.call('SET', KEYS[1], raw)
end
if KEYS[2] ~= '' then redis.call('ZADD', KEYS[2], raw, ARGV[1]) end
if KEYS[3] ~= '' then redis.call('SADD', KEYS[3], ARGV[1]) end
return raw
`,
	// Checks every guard, then runs the commands only if all passed. Returns the (0-based) indexes
	// of failed guards; an empty array means the writes ran.
	guarded_write: `
local guards = cjson.decode(ARGV[1])
local failed = {}
for i, g in ipairs(guards) do
  if g.type == 'equals' then
    local v = redis.call('GET', g.key)
    if g.value == cjson.null then
      if v then table.insert(failed, i - 1) end
    elseif v ~= g.value then
      table.insert(failed, i - 1)
    end
  else
    local members
    if g.score ~= nil and g.score ~= cjson.null then
      members = redis.call('ZRANGEBYSCORE', g.key, g.score, g.score)
    else
      members = redis.call('SMEMBERS', g.key)
    end
    for _, m in ipairs(members) do
      if m ~= g.id and redis.call('EXISTS', g.docPrefix .. m) == 1 then
        table.insert(failed, i - 1)
        break
      end
    end
  end
end
if #failed > 0 then return failed end
for _, c in ipairs(cjson.decode(ARGV[2])) do
  redis.call(unpack(c))
end
return {}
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
  if KEYS[2] ~= '' then
    local size = redis.call('SCARD', KEYS[1])
    if KEYS[4] and KEYS[4] ~= '' then size = size + (tonumber(redis.call('GET', KEYS[4])) or 0) end
    redis.call('ZADD', KEYS[2], size, ARGV[1])
  end
  if KEYS[3] ~= '' then redis.call('SADD', KEYS[3], ARGV[1]) end
end
local isMember = 0
if mode == 'add' then isMember = 1 end
return { changed, isMember }
`,
}

/** @description SHA1 of a script (for EVALSHA), via Web Crypto so it also works on edge runtimes. */
export const sha1 = async (text: string): Promise<string> => {
	const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text))
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
