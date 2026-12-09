# Atomic API

Counters, lists and sets change through atomic operations rather than document saves: one KV command per write, no database write, no lost concurrent updates.

[[src/api/ops.ts#KVApi]], returned by [[src/api/ops.ts#getKV]], implements every operation: `get`, `incr`, `set`, `clear`, `setIf`, `clearIf`, `touch`, `push`, `list`, `remove`, `add`, `toggle`, `has`, `members` and `ttl`. It also hosts maintenance: `sync`, `prune`, `reindex` and `reindexCollection`.

## One command per write

Each write is a single atomic command, so the value, its index and its sync dirty mark can never disagree.

`incr`, set membership changes and list item removal run as server-side scripts ([[src/drivers/scripts.ts#LUA_SCRIPTS]]). The `incr` script increments, clamps to `min`/`max`, updates the index and marks the document dirty for [[sync]] in one step. Large and float counters keep full precision.

[[src/api/guards.ts#assertAtomic]] refuses counter, list and set writes on drivers without atomic support unless `allowNonAtomic` is set. See [[drivers#Cloudflare Workers KV]].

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

With access overridden, the plugin still checks that the document exists with one id count, and caches the answer for 30 seconds (`verifyDocuments`). Deleting the document clears the local cache entry; other instances may keep theirs until it expires.

## REST and GraphQL

The same operations are exposed over REST and as one GraphQL mutation, both with access always enforced.

[[src/api/endpoints.ts#collectionEndpoints]] mounts `/api/{collection}/:id/kv/:field[/op]` on each collection with KV fields (off with `endpoints: false`). [[src/api/endpoints.ts#rootEndpoints]] mounts `/api/_kv/sync` and `/api/_kv/prune`.

[[src/api/graphql.ts#kvMutations]] adds the `kv(collection, id, field, op, …)` mutation (off with `graphQL: false`). Errors are [[src/api/errors.ts#KVError]], an `APIError` subclass.
