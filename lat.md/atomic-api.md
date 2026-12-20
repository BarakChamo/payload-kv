# Atomic API

Counters, lists and sets change through atomic operations rather than document saves: one KV command per write, no database write, no lost concurrent updates.

[[src/api/ops.ts#KVApi]], returned by [[src/api/ops.ts#getKV]], implements every operation: `get`, `incr`, `set`, `clear`, `setIf`, `clearIf`, `touch`, `push`, `list`, `remove`, `add`, `toggle`, `has`, `members` and `ttl`, plus the Local-API-only `getMany`, `hasMany` and `pipeline`. It also hosts maintenance: `sync`, `prune`, `reindex` and `reindexCollection`.

## One command per write

Each write is a single atomic command, so the value, its index and its sync dirty mark can never disagree.

`incr`, set membership changes and list item removal run as server-side scripts ([[src/drivers/scripts.ts#LUA_SCRIPTS]]); `set_base` initialises a count-synced set's base ([[sync#Count-only set snapshots]]). The `incr` script increments, clamps to `min`/`max`, updates the index and marks the document dirty for [[sync]] in one step. Large and float counters keep full precision.

[[src/api/guards.ts#assertAtomic]] refuses counter, list and set writes on drivers without atomic support unless `allowNonAtomic` is set. See [[drivers#Cloudflare Workers KV]].

## Prepared writes and pipelines

Every write is split into a prepare step (resolve, check access, validate, build commands and a result decoder) and a send, so single methods and `pipeline` share one code path.

[[src/api/writes.ts]] holds the prepare functions ([[src/api/writes.ts#prepareIncr]], [[src/api/writes.ts#prepareSet]], [[src/api/writes.ts#prepareClear]], [[src/api/writes.ts#preparePush]], [[src/api/writes.ts#prepareRemove]]) and [[src/api/members.ts#prepareMembership]] the set ones. Each returns a [[src/api/types.ts#PreparedWrite]].

[[src/api/ops.ts#KVApi#pipeline]] prepares every op through [[src/api/writes.ts#preparePipelineOp]], which applies the pipeline's `overrideAccess`, `req` and `user` and drops any an op carries. If any op is rejected, the first in order is thrown and nothing is sent. Otherwise all commands go out in one atomic `exec` and each op's decoder reads its slice of the replies.

The batch is `MULTI`/`EXEC` on Upstash: isolated, but a command that fails at run time does not undo the others, and the first error is thrown after all ran (the command engine behaves the same). Written keys are invalidated even when the batch throws. Ops cannot depend on each other's results.

## Multi-document reads

`getMany` and `hasMany` read one field on many documents with one KV round trip and at most one database query.

[[src/api/many.ts#getMany]] and [[src/api/many.ts#hasMany]] dedupe the ids and drop ones the collection could never hold. With `overrideAccess` nothing is queried, so missing documents read as the field's default. With access enforced, one Local API `payload.find` (`overrideAccess` with the read Where, `context.skipKV`, on an isolated request context) applies the collection's read access through the same trash filter and query hook as `get`'s count (loading documents only when the field has its own `access.read`); unreadable, trashed or missing ids are left out, and no read access at all is a 403. Map keys are the ids as given.

Values come from [[src/service.ts#KVService#readField]] and membership from one batched `SISMEMBER` per id, so all reads share one batcher flush.

## Conditional writes

`setIf` and `clearIf` write a `kvValue` only if its stored value equals `expected`, for leases and single-owner state.

[[src/api/conditional.ts#conditionalWrite]] sends one `guarded` command: an `equals` guard on the field's key (the encoded `expected`, or `null` for no value) and the write with its TTL, index entry and dirty mark. That is the same guarded write KV collections use, so the check and the write are atomic on Redis and the memory driver. When the guard fails, a follow-up `GET` reports the current value. [[src/api/guards.ts#assertAtomic]] refuses them on non-atomic drivers unless `allowNonAtomic` is set.

[[src/api/conditional.ts#touchValue]] restarts a value's expiry with one `EXPIRE`, using the field's `ttl` unless one is passed. Access checks use the `set` operation (`clear` for `clearIf`), so `writeAccess` sees no new operation names.

## Writes ignore transactions

Atomic operations write immediately, even when called with a `req` that holds a database transaction. A rollback does not undo them.

This differs from `kvValue` writes through document saves, which wait for the commit. See [[kv-fields#Transactions]].

## Access control

With access enforced, the document must be readable, writes need update access, and set members can only add or remove themselves.

[[src/api/resolve.ts#resolveTarget]] resolves the collection, field and document and runs the checks:

- One id-only database count applies the read access, plus update access for writes. Both may be Where rules.
- A field's `writeAccess` (default: the collection's update access) runs after that count, so it only sees readable documents.
- A missing or unreadable document is 404; a readable but not writable one is 403.
- [[src/api/guards.ts#memberOf]] defaults a set member to the current user. Whenever access is enforced (as [[src/api/resolve.ts#resolveTarget]] decided it), a member other than the user is a 403, and so is any explicit member without a user.

The result is cached per request ([[src/service.ts#KVService#accessChecksFor]]), so several GraphQL aliases on one document cost one count. Any document update or delete in the request clears that cache.

`user` passed with a `req` applies to that call only; the request's own `req.user` is not changed.

## Override access and document checks

`overrideAccess` defaults to the installed Payload's Local API default: `true` on v3, `false` on v4. REST and GraphQL always enforce access.

With access overridden, the plugin still checks that the document exists with one id count, and caches the answer for 30 seconds (`verifyDocuments`). `getMany` and `hasMany` skip this check. Deleting the document clears the local cache entry; other instances may keep theirs until it expires.

## REST and GraphQL

The same operations are exposed over REST and as one GraphQL mutation, both with access always enforced.

[[src/api/endpoints.ts#collectionEndpoints]] mounts `/api/{collection}/:id/kv/:field[/op]` on each collection with KV fields (off with `endpoints: false`). [[src/api/endpoints.ts#rootEndpoints]] mounts `/api/_kv/sync` and `/api/_kv/prune`.

[[src/api/graphql.ts#kvMutations]] adds the `kv(collection, id, field, op, …)` mutation (off with `graphQL: false`). Errors are [[src/api/errors.ts#KVError]], an `APIError` subclass.
