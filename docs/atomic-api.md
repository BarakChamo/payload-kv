# Atomic API, REST and GraphQL

Counters, lists and sets change through atomic operations, not document saves. Each write is a single atomic command on the KV store, so concurrent likes, views and comments never overwrite each other, and nothing touches your database.

## Local API

```ts
import { getKV } from 'payload-kv'

const kv = getKV(payload)

await kv.incr({ collection: 'posts', id, field: 'views', by: 1 })
await kv.toggle({ collection: 'posts', id, field: 'likes', req }) // the current user
await kv.push({ collection: 'posts', id, field: 'comments', item: { body: 'Nice!' }, req })
const page = await kv.list({ collection: 'posts', id, field: 'comments', offset: 10, limit: 10 })
await kv.set({ collection: 'posts', id, field: 'banner', value: 'Sale' })
await kv.get({ collection: 'posts', id, field: 'views' })
```

| Operation                           | Fields                 | What it does                                                                    |
| ----------------------------------- | ---------------------- | ------------------------------------------------------------------------------- |
| `get`                               | all                    | Reads the value (lists: the newest `readLimit` items)                           |
| `incr({ by })`                      | `kvCounter`            | Adds `by` (default 1), clamped to `min`/`max`; returns the new value            |
| `set({ value })`, `clear`           | `kvCounter`, `kvValue` | Overwrites or removes the value                                                 |
| `push({ item })`                    | `kvList`               | Adds an item at the front, trims to `max`; returns it with `id` and `createdAt` |
| `list({ offset, limit })`           | `kvList`               | Pages through the list: `{ items, total, offset, hasMore }`                     |
| `remove({ member })`                | `kvList`, `kvSet`      | Removes a list item by id, or a set member                                      |
| `add`, `toggle`, `has({ member? })` | `kvSet`                | Membership; `member` defaults to the current user                               |
| `members`                           | `kvSet`                | All members                                                                     |
| `ttl`                               | `kvValue`              | Seconds until the value expires                                                 |

Collection slugs autocomplete from your generated Payload types.

## Access control

`overrideAccess` defaults to the installed Payload's Local API default (v3: `true`, v4: `false`). REST and GraphQL always enforce access. With access enforced:

- The document must be readable by the user.
- Writes need the field's `writeAccess`, which defaults to the collection's `update` access.
- In sets, users can only add or remove **themselves**. Without a user, naming a `member` is refused.
- A field's `access.read` gets the document (`doc`, `data`), as it does in Payload. It's only loaded when the field has that rule.
- `user` passed alongside `req` applies to that call only; the request's own `req.user` is left alone. A partial `req` (such as `{ transactionID }` or `{ user }`) is kept.

The check is one id-only database count that applies the read access, and also the update access for writes. Both may be Where rules. A custom `writeAccess` runs after it, so it only ever sees documents the user can read.

- A missing document, or one hidden by a read rule, is a 404. A document that is readable but not writable is a 403.
- The result is cached for the request, so several GraphQL aliases on one document cost one count. Any document update or delete in the same request clears the cache.

When access is overridden, the plugin still checks that the document exists (one cheap id count), and remembers the answer for 30 seconds:

- `verifyDocuments: { cacheTTL: '1m' }` changes how long.
- `verifyDocuments: false` skips the check.
- Deleting the document clears its entry; other instances may keep it for up to the TTL.

## Every write is one command

- `incr` runs as a server-side script: increment, `min`/`max` clamp, index update and the dirty mark for [sync](sync.md), all at once. Large and float counters keep full precision.
- So do `add`, `remove` and `toggle` (with the member-count index), and removing a list item.
- Counters are integers unless the field has `float: true`: `set` and `incr` refuse fractions, and so do `min`, `max` and `defaultValue` when the config is built.
- Atomic operations write right away, even when they're called from a hook with a `req` that holds a database transaction: they aren't held until the commit and aren't undone by a rollback. (`kvValue` writes made through document saves are; see [Fields](fields.md#writes-and-transactions).)

## REST

Mounted on every collection with KV fields (turn off with `endpoints: false`). Access is always enforced. A `limit` or `offset` that isn't a non-negative integer is a 400; an id the collection could never hold (such as text for a numeric id) is a 404.

```text
GET  /api/posts/:id/kv/views
GET  /api/posts/:id/kv/comments?offset=0&limit=20
GET  /api/posts/:id/kv/likes?member=<userId>
POST /api/posts/:id/kv/views/incr        { "by": 1 }
POST /api/posts/:id/kv/banner/set        { "value": "Sale" }
POST /api/posts/:id/kv/comments/push     { "item": { "body": "Nice!" } }
POST /api/posts/:id/kv/{clear|remove|add|toggle}
```

## GraphQL

One `kv` mutation covers every operation (turn off with `graphQL: false`):

```graphql
mutation {
	kv(collection: "posts", id: "1", field: "views", op: "incr", by: 1)
}
```

Ops: `get`, `incr`, `set`, `clear`, `push`, `list`, `add`, `remove`, `toggle`, `has`. Arguments: `by`, `value`, `item`, `member`, `offset`, `limit`.
