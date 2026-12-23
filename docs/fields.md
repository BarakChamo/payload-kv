# KV fields

KV fields add Redis-backed data to your database documents. A post stays in Postgres (or SQLite, or MongoDB); its views, likes and comment feed live in KV and come back in the same `find`.

```ts
import { kvCounter, kvJoin, kvList, kvRef, kvSet, kvSetHas, kvValue } from 'payload-kv'

fields: [
	{ name: 'title', type: 'text' },
	kvCounter({ name: 'views', index: true }),
	kvSet({ name: 'likes', index: true, writeAccess: ({ req }) => Boolean(req.user) }),
	kvSetHas({ name: 'likedByMe', set: 'likes' }),
	kvList({ name: 'comments', fields: [{ name: 'body', type: 'textarea' }], max: 500 }),
	kvValue({ name: 'banner', type: 'text', ttl: '1h' }),
]
```

Every KV field is a Payload `virtual` field: no database column, a normal field type, so generated TypeScript types, GraphQL and the admin UI work as usual. KV fields must be top level, or inside rows, collapsibles or unnamed tabs.

## Field types

| Factory                                                                            | Reads as                                                                                                      | Change it with                                                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `kvCounter({ name, index?, sync?, float?, min?, max?, defaultValue?, cacheTTL? })` | `number`                                                                                                      | `incr`, `set`, `clear`                                                                       |
| `kvValue({ name, type, ttl?, index?, options? })`                                  | the field type (`text`, `number`, `date`, `checkbox`, `select`, `json`, …)                                    | document create/update (`data.banner = '…'`), or `set`, `clear`, `setIf`, `clearIf`, `touch` |
| `kvList({ name, fields, max?, readLimit? })`                                       | the newest `readLimit` items (default 10), each with `id` and `createdAt`; `max` caps the list (default 1000) | `push`, `remove`; page through it with `list`                                                |
| `kvSet({ name, expose?: 'count' \| 'members', index?, sync? })`                    | the member count (or the members)                                                                             | `add`, `remove`, `toggle`, `has`, `members`                                                  |
| `kvSetHas({ name, set })`                                                          | `true` when the current user is in the set                                                                    | —                                                                                            |
| `kvRef({ name, relationTo, hasMany? })`                                            | a relationship to a [KV collection](kv-collections.md) document (populates with `depth`)                      | document create/update                                                                       |
| `kvJoin({ name, collection, on, limit?, sort? })`                                  | KV collection documents whose `on` field points here (populates with `depth`, read access applied)            | —                                                                                            |

Counters, lists and sets change through the [atomic API](atomic-api.md), never through document saves: the admin form re-submits every field, and a stale count would overwrite a live one. `kvValue` is the one KV field you write through documents.

`index: true` on counters, set counts and number/date values makes the field usable in `where` and `sort`; see [Querying](querying.md). A `kvValue` with a `ttl` can't be indexed or synced.

## Payload field options

KV fields take the Payload options you'd expect:

- **Every KV field:** `label`, `admin`, `access.read`, `hidden`, `custom` and `hooks`. The field's own `afterRead` hooks receive the KV value. A `hidden` field is left out of responses (unless `showHiddenFields`) and not read from KV, which suits state only the [atomic API](atomic-api.md#leases-and-conditional-writes) uses, such as leases.
- **`kvValue`** is written through documents, so it also takes:
  - `required` and `validate`. The field type's built-in validation (email format, select options) applies by default. As on any Payload field, a custom `validate` replaces the built-in one, including the `required` check.
  - `access.create` and `access.update`.
  - `hasMany` for selects.

## Durations

Anywhere you set a TTL or a cache time, use seconds (`900`) or a string with a unit: `'30s'`, `'15m'`, `'2h'`, `'7d'`, `'1w'`. Invalid values fail when the config is built.

## Reads

**Batched.** Every KV read issued while Payload resolves a `find` (all documents, all fields) goes out in one round trip. See [Performance](performance.md).

**Skipped when not needed.** Fields left out by `select`, and fields the current user may not read, aren't read at all.

**Hot fields.** `cacheTTL: '1s'` on a field keeps its values in process memory. Writes made through the same process invalidate them; writes from other instances show up once the TTL runs out.

## Writes and transactions

- `kvValue` writes made through document create/update are held until the database transaction commits, and dropped if it rolls back. Reads in the same request see them right away. [Atomic operations](atomic-api.md) are different: they write immediately.
- Payload submits the whole document on every update, and the admin form re-submits every field. Values that didn't change (as the document showed them, after the field's own `afterRead` hooks) aren't written. An update that only touches `title` sends nothing to KV, a value's TTL keeps running, and a concurrent `kv.set` isn't overwritten with a stale value.
- Deleting a document removes its KV keys and index entries after the commit.

## Durability

KV fields live in KV. If you want a copy in your database, for backups, reporting or recovery after a Redis flush, turn on [write-behind sync](sync.md) per field with `sync: true`. For a big set that only shows its count, `sync: { mode: 'count' }` stores just the count ([what that gives up](sync.md#count-only-sets)).
