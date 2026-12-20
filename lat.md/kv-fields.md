# KV fields

KV fields are Payload `virtual` fields whose values live in KV. They keep a normal field type, so generated types, GraphQL and the admin UI need no changes.

The factories live in [[src/fields.ts]]. Each one returns a Payload field carrying a [[src/types.ts#KVFieldDef]] under [[src/types.ts#CUSTOM_FIELD_KEY]], which [[src/fields.ts#getKVFieldDef]] reads back. KV fields must be top level or inside rows, collapsibles or unnamed tabs. _Inferred:_ this is because keys are addressed by document id and field name only, with no path for nested data.

## Field kinds

Each factory maps to one Redis data structure and one set of allowed writes.

- [[src/fields.ts#kvCounter]]: a number in a string key, changed by `incr`, `set`, `clear`. Integer unless `float: true`; `min`, `max` and `defaultValue` must be integers too, checked at config time.
- [[src/fields.ts#kvValue]]: any field type, optionally with a TTL. The only KV field written through document saves.
- [[src/fields.ts#kvList]]: a capped list, newest first, trimmed to `max`. Reads return the newest `readLimit` items; `list` pages further.
- [[src/fields.ts#kvSet]]: a set that reads as its member count (or members). With `sync: { mode: 'count' }` its count may include a base restored from the snapshot ([[sync#Count-only set snapshots]]).
- [[src/fields.ts#kvSetHas]]: whether the current user is in another `kvSet` field. Read-only.

## Writes go through the atomic API

Counters, lists and sets change only through [[atomic-api]], never through document saves.

The admin form re-submits every field on save, so a stale count in the form would overwrite a live one. [[src/adapter.ts#applyDocumentWrites]] therefore only writes `kvValue` fields from document data.

## Unchanged values are not written

A document update writes a `kvValue` only when it differs from what the document showed when read in the same request.

Payload reads the original document before every update. [[src/field-hooks.ts#rememberHook]] records each `kvValue` as shown (after the field's own `afterRead` hooks), and [[src/request-context.ts#unchangedInRequest]] compares against it.

This keeps a value's TTL running and stops a concurrent `kv.set` from being overwritten by a stale form value.

## Transactions

`kvValue` writes from document saves are held until the database transaction commits, and dropped on rollback.

[[src/service.ts#KVService#afterCommit]] queues them; [[src/adapter.ts#patchTransactions]] runs [[src/service.ts#KVService#onCommit]] or [[src/service.ts#KVService#onRollback]] after the adapter's own handlers. Reads later in the same request see the pending values through [[src/request-context.ts#requestOverlay]]. On rollback, [[src/request-context.ts#forgetRequestWrites]] drops them from the overlay and from the remembered reads, so the request sees KV's real state and a retried save is written.

Atomic API writes are different: they apply immediately even inside a transaction. See [[atomic-api#Writes ignore transactions]].

## Delete cleanup

Deleting a document removes all its KV keys and index entries after the commit, using [[src/service.ts#KVService#cleanupCommands]], including a count-synced set's base count.

## Indexed fields

`index: true` on a counter, a `kvSet` count, or a number or date `kvValue` keeps a sorted-set index (member: document id, score: value).

The index is updated by the same atomic write as the value, so the two never drift. [[src/field-read.ts#scoreOfValue]] maps values to scores. Indexes make the field usable in [[querying]].

## Relationship fields

[[src/fields.ts#kvRef]] and [[src/fields.ts#kvJoin]] connect database documents to [[kv-collections]] without a foreign key.

- **kvRef** stores the referenced id in a hidden database column (named by [[src/fields.ts#refStorageName]]) with no foreign key, because the target table does not exist. [[src/adapter.ts#mapReadDocs]] copies it onto the virtual field.
- **kvJoin** is the reverse lookup: KV collection documents whose `on` field points at this document. [[src/read-join.ts#readJoin]] reads it from a per-target sorted index, so a page of `limit` ids is one `ZRANGE`.

When the KV collection's read access is a Where the indexes can answer, `kvJoin` intersects it with one `ZMSCORE` and loads no documents. Otherwise it loads candidates in batched windows and filters them, up to [[src/read-join.ts#SCAN_ROUNDS]] windows (63 × `limit` candidates), so a user who can see few of many documents may get fewer than `limit`. Both paths order ties by id as `ZRANGE` does, so every reader sees the same order.

## Field options

KV fields take the usual Payload options: `label`, `admin`, `access.read`, `hidden`, `custom` and `hooks`.

`kvValue` also takes `required`, `validate`, `access.create`, `access.update` and `hasMany` for selects, because it is written through documents. A `hidden` field is not read from KV unless `showHiddenFields` is set.
