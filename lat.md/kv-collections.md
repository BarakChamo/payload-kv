# KV collections

A whole Payload collection can live in KV instead of the database, for data like reservations, sessions, presence, carts and rate-limit blocks. It remains a normal collection.

The admin UI, hooks, access control (including Where results), validation, `unique`, every API, `depth`, `select`, `findDistinct` and bulk operations work as usual.

A collection opts in with `custom: { kv: true | options }` or the plugin's `collections` option, typed by [[src/types.ts#KVCollectionOptions]]. [[src/kv-collections.ts#setupKVCollections]] resolves and validates them.

## Adapter routing

The plugin wraps the database adapter, so Payload's own operations reach KV through the usual adapter methods.

[[src/adapter.ts#wrapDatabaseAdapter]] patches the adapter at `init`. [[src/adapter.ts#hideKVCollections]] removes KV collections from schema building (Drizzle tables, Mongoose models), and CRUD calls for them are routed to a [[src/collections/store.ts#KVCollectionStore]].

The store class only binds one collection; reading, planning, writing and pruning live in separate modules under [[src/collections]].

## Storage layout

Each document is one JSON value, plus index structures written atomically with it.

Per collection there are an `all` sorted set (score: `createdAt`), equality sets per indexed value, range sorted sets for number and date fields, `kvJoin` indexes, an expiry sorted set, and a per-document manifest of the index keys it belongs to. The manifest lets cleanup remove index entries after the document itself has expired. See [[drivers#Key layout]].

`unique` must be on a top-level field without `hasMany`; anything else is rejected at config time, because only those values can be guarded. Fields with `index` or `unique` are indexed by default: equality for text, select, checkbox and relationship; range for number and date.

## Query planning

[[src/collections/plan.ts#plan]] turns a `where` into index lookups sent in one pipeline, then picks the cheapest way to answer.

Equality conditions are intersected (`SINTER`), `in` lists unioned (`SUNION`), ranges use `ZRANGEBYSCORE`, and `or` branches made only of indexed conditions are unioned.

- **Index-only.** When indexes answer the whole filter (including access rules like `user = me`) and the sort key is indexed, ids are ordered by score and only the requested page is loaded. `count` loads nothing.
- **Small candidate sets** load in one `MGET`.
- **Otherwise** candidates are loaded and Payload's full `where` semantics run in memory ([[src/collections/where.ts#matchesWhere]]), guarded by `maxScan` (default 10,000).
- **No filter** with the default `-createdAt` sort pages straight from the `all` index.

On every path, `pagination: false` still honors a `limit` ([[src/collections/paginate.ts#paginate]]), and numeric custom ids sort as numbers.

## Guarded writes

Every write is checked and applied in one atomic step through the driver's `guarded` command ([[src/collections/guard.ts#guarded]]), so concurrent writers cannot corrupt indexes or `unique`.

- **Create** lands only if the id is free and no other live document holds its `unique` values. The loser gets a `ValidationError`, as with a database constraint.
- **Create over an expired id.** A create also guards that the id has no manifest ([[src/collections/guard.ts#manifestGuard]]). If an expired, unpruned document left one, the create removes that document's index entries in the same atomic write, so they can't match the new document.
- **Cleanup and prune** are guarded too ([[src/collections/guard.ts#guardedCleanup]]): an index entry is only removed if its document is still missing, or still stored as read. An id created or updated meanwhile is skipped.
- **Update and delete** land only if the document is still stored exactly as read ([[src/collections/guard.ts#unchangedGuard]]). Otherwise the write is re-applied to the latest version, up to [[src/collections/commands.ts#WRITE_ATTEMPTS]] times. This is last-writer-wins, as in a database.

On Cloudflare KV these guards are atomic only within one process, so `unique` is not guaranteed across instances and concurrent updates from different instances can be lost.

With `refreshTTLOnUpdate`, an expiry equal to the one the caller read is not explicit, so a retried update restarts the TTL instead of restoring the old expiry.

Within one request, an update or delete reuses the document Payload just read, skips re-checking unchanged `unique` values, and writes only changed index entries.

## TTL and pruning

`ttl` expires documents a duration after creation (adding an editable `expiresAt` field), or at a date field of the document.

`refreshTTLOnUpdate` restarts a duration TTL on every update, for sessions and presence. Expired documents disappear from reads immediately. Their index entries are cleaned up lazily, or in chunks of [[src/collections/commands.ts#PRUNE_CHUNK]] by [[src/collections/prune.ts#prune]], which runs from `getKV(payload).prune()`, the `payload-kv-prune` job task, or `/api/_kv/prune`.

A page load that runs into expired documents cleans up at most one chunk, to keep reads bounded. `maxScan` checks on the whole collection count live documents only, so a backlog of expired ones doesn't make lists fail.

## Relationships

KV collections point at database documents with normal `relationship` fields. Database documents point back with [[kv-fields#Relationship fields|kvRef and kvJoin]].

Plain `relationship`, `upload` and `join` fields that target a KV collection are rejected at config time, because the database would need a foreign key to a table that does not exist. Chains resolve across stores at any `depth`.

## Unsupported features

Versions and drafts, auth, uploads, localized fields, `join` fields and querying through relationships (`post.title`) are not supported in KV collections.

Payload 4 turns versions on by default; the plugin turns them off. Payload still opens an empty database transaction around KV-collection writes, which callers can skip with `disableTransaction: true` in hot paths.

## Reindexing

After adding an index or a `kvJoin` to existing data, rebuild with `getKV(payload).reindexCollection(slug)`.

[[src/collections/prune.ts#reindex]] deletes the index keys, then rewrites each batch's entries guarded on every document being stored as loaded, reloading the ones that changed, so a concurrent update can't leave stale entries.
