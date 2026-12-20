# Read path

KV field reads happen in `afterRead` hooks and are batched, so a page of documents with every KV field costs one round trip to the KV store.

[[src/field-hooks.ts#readHook]] is the `afterRead` hook on every KV field. It reads through [[src/service.ts#KVService#readField]], which queues the command on the read batcher instead of sending it.

## Read batcher

[[src/batcher.ts#ReadBatcher]] collects reads until the current event-loop turn ends, then sends them in one pipeline.

The flush runs on the next macrotask (`setImmediate` on Node), after every document's `afterRead` hooks in the operation have queued their reads.

- Identical reads are deduplicated, including across concurrent requests in the same tick.
- [[src/batcher.ts#coalesce]] merges single-key reads: `GET` into `MGET`, `ZSCORE` on one key into `ZMSCORE`, `SISMEMBER` into `SMISMEMBER`. Fewer commands means a lower Upstash bill.
- Batches over [[src/batcher.ts#MAX_COMMANDS_PER_REQUEST]] commands are split and sent in parallel.
- When a multi-command request fails, each command is re-sent alone, so one failing read rejects only its own callers.

The atomic API's reads (`get`, `has`, `members`, `list`, `ttl`, `getMany`, `hasMany`) use the same batcher, so concurrent calls share one round trip. See [[atomic-api#Multi-document reads]].

## Skipped reads

Reads that cannot affect the response are never sent.

- Fields left out by `select` are not read. The hidden kvRef and snapshot columns those fields need are still selected, through `forceSelect` on Payload 3 or a `select` function on Payload 4 ([[src/collection-hooks.ts#forceSelect]]).
- `hidden` fields are not read unless `showHiddenFields` is set, so state only the atomic API uses costs document reads nothing.
- Fields the user may not read are not read. A field's `access.read` receives the document.
- **Auth lookups.** Payload runs a full `findByID` of the user on every authenticated request. With `skipKVOnAuth` (the default), [[src/field-hooks.ts#skipForAuth]] detects that lookup (an auth collection, `overrideAccess`, no user, a non-Local API) and skips KV fields, so `req.user` never carries KV values. `'local'` drops the API condition, for auth libraries such as Better Auth that load users through the Local API. `context.skipKV` overrides the decision either way, per call.
- **No driver.** With the unconfigured driver (see [[drivers#Driver selection]]) KV fields of database documents read as empty, so pages keep rendering.

## Per-request state

Request-scoped maps live in the request context, managed by [[src/request-context.ts]].

They hold the pending-write overlay (so a request reads its own uncommitted `kvValue` writes), the values as read (for [[kv-fields#Unchanged values are not written]]), and sync snapshots for hydrate-on-miss.

## Hot-field cache

`cacheTTL` on a field keeps its values in process memory for that long.

[[src/read-cache.ts#ReadCache]] holds them. Writes through the same process invalidate entries via [[src/service.ts#KVService#invalidateWritten]], and a read that a write overtook is not cached. Writes from other instances show up only after the TTL expires, so this trades freshness for fewer reads.

## Missing keys

When a synced field's key is missing in KV, the read serves the database snapshot and re-seeds the key with `SET NX`. See [[sync#Hydrate on miss]].
