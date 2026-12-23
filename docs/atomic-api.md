# Atomic API, REST and GraphQL

Counters, lists and sets change through atomic operations, not document saves. Each write is a single atomic command on the KV store, so concurrent likes, views and comments never overwrite each other, and nothing is written to your database.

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

| Operation                           | Fields                                | What it does                                                                                                                  |
| ----------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `get`                               | all                                   | Reads the value (lists: the newest `readLimit` items)                                                                         |
| `incr({ by })`                      | `kvCounter`                           | Adds `by` (default 1), clamped to `min`/`max`; returns the new value                                                          |
| `set({ value })`                    | `kvCounter`, `kvValue`                | Overwrites the value (`null` clears it)                                                                                       |
| `clear`                             | all but `kvSetHas`, `kvRef`, `kvJoin` | Removes the value, all items or all members                                                                                   |
| `push({ item })`                    | `kvList`                              | Adds an item at the front, trims to `max`; returns it with `id` and `createdAt`                                               |
| `list({ offset, limit })`           | `kvList`                              | Pages through the list: `{ items, total, offset, hasMore }`; `limit` defaults to 10, up to 1000                               |
| `remove({ member })`                | `kvList`, `kvSet`                     | Removes a list item by id, or a set member                                                                                    |
| `add`, `toggle`, `has({ member? })` | `kvSet`                               | Membership; `member` defaults to the current user                                                                             |
| `members`                           | `kvSet`                               | All members                                                                                                                   |
| `ttl`                               | `kvValue`                             | Seconds until the value expires, or `null` if it has no expiry or no value                                                    |
| `setIf({ expected, value })`        | `kvValue`                             | Sets the value only if the stored one equals `expected`; returns `{ updated, current }`                                       |
| `clearIf({ expected })`             | `kvValue`                             | Removes the value only if the stored one equals `expected`                                                                    |
| `touch({ ttl? })`                   | `kvValue`                             | Restarts the expiry (the field's `ttl`, or `ttl`) without rewriting; `false` when empty, an error if there is no `ttl` to use |
| `getMany({ ids })`                  | all                                   | `get` for several documents: a `Map` keyed by the ids you passed                                                              |
| `hasMany({ ids, member? })`         | `kvSet`                               | `has` for several documents: a `Map` of booleans                                                                              |
| `pipeline(ops, options?)`           | see below                             | Several writes, any documents, in one atomic round trip                                                                       |

Collection slugs autocomplete from your generated Payload types.

Reads (`get`, `has`, `members`, `list`, `ttl`) go through the same read batcher as document reads, so calls made together, such as a `Promise.all` of `has` over a page of episodes, share one round trip, and `SISMEMBER`s on one set merge into one `SMISMEMBER`.

## Many documents at once

`getMany` and `hasMany` read one field on a list of documents you already have the ids of, without a `payload.find`. Every value comes from one KV round trip. They're Local API only.

```ts
const liked = await kv.hasMany({
	collection: 'episodes',
	field: 'likes',
	ids: episodeIds,
	overrideAccess: false, // enforce the user's access (Payload 3 defaults to true)
	req,
})
liked.get(episodeIds[0]) // true / false: keys are the ids exactly as you passed them

const views = await kv.getMany({
	collection: 'episodes',
	field: 'views',
	ids,
	overrideAccess: true,
})
```

- Values are what `get` returns, defaults included (`0` for a counter with no value). `hasMany` works on `kvSet` fields; `member` defaults to the current user, as in `has`. Duplicate ids are read once.
- **With `overrideAccess`**, there are no database queries at all: the ids aren't checked to exist, so a deleted or made-up id reads as the field's default (`false` for `hasMany`). Single operations check existence; these don't, because that check is what they save.
- **With access enforced** (`overrideAccess: false`; on Payload 3 passing `req` or `user` alone doesn't enforce it), one database query applies the collection's read access to all the ids. Ids the user can't read, or that don't exist, are left out of the `Map`. A field's own `access.read` is applied per document (the documents are only loaded when the field has that rule). No read access at all is a 403, as for `get`.
- Ids the collection could never hold (text for a numeric id) are left out in both modes.

## Several writes in one round trip

`pipeline` runs writes on any documents and fields in one round trip, for example a view counted on an episode and on its series:

```ts
const [episodeViews, seriesViews] = await kv.pipeline(
	[
		{ op: 'incr', collection: 'episodes', field: 'views', id: episodeId },
		{ op: 'incr', collection: 'series', field: 'views', id: seriesId },
		{ op: 'add', collection: 'users', field: 'watched', id: userId, member: episodeId },
	],
	{ overrideAccess: true },
)
```

- `op` is `incr`, `set`, `clear`, `add`, `remove`, `toggle` or `push`, with the same arguments as the method (`by`, `value`, `member`, `item`). The results come back in order, each what the method returns: a number for `incr`, the changed flag for `add` and `remove`, membership for `toggle`, the value for `set`, `undefined` for `clear` and the stored item for `push`.
- `overrideAccess`, `req` and `user` go in the second argument and apply to every op; ops can't carry their own.
- Every op is resolved, access-checked and validated before anything is sent. If any op is refused (no access, a missing document, a wrong field, a fractional `by`), nothing is written and that op's error is thrown.
- Then all of the ops' commands go out as one atomic batch (`MULTI`/`EXEC` on Upstash): they run in order and no other client's command runs in between (except on a non-atomic driver, Cloudflare KV with `allowNonAtomic`). Redis doesn't roll back, though: if a command fails while running (say, a key holding the wrong type), the others still apply and the call throws that error.
- Ops can't use each other's results. "Count the like on the series only if the user hadn't liked it yet" still takes two calls: `add`, then the `incr` if it returned `true`.
- `setIf`, `clearIf` and `touch` aren't pipeline ops. Like the other methods, `pipeline` is Local API only.

## Leases and conditional writes

`setIf` and `clearIf` check and write in one atomic step, so two devices can't both claim a value and a device that lost it can't remove the new owner's. `expected` is compared with the stored value as JSON; `null` (or leaving it out) means "no value". The result says whether the write ran, and `current` is the stored value after it, so a caller that lost learns who holds it.

```ts
const kv = getKV(payload)
const at = { collection: 'users', id: userId, field: 'playbackLease' }
const mine = { device: deviceId, playbackId }

await kv.setIf({ ...at, expected: null, value: mine }) // claim: only if nobody holds it
await kv.setIf({ ...at, expected: mine, value: mine }) // heartbeat: still mine? restart its TTL
await kv.clearIf({ ...at, expected: mine }) // release: only my own lease
await kv.touch(at) // restart the TTL, whoever holds it (one EXPIRE)
```

They work on `kvValue` fields, keep the field's TTL, index and [sync](sync.md) mark in step, and need an atomic driver: on Cloudflare KV they're refused unless `allowNonAtomic` is set, and then two writers can still both win. Writes need the same access as `set` (`clearIf` as `clear`), and `touch` as `set`.

A lease the documents never need to show can be a `hidden` KV field: document reads then skip it entirely (no KV read), while `getKV(payload)` and the REST and GraphQL operations still read and write it under their own access rules.

```ts
kvValue({ name: 'playbackLease', type: 'json', ttl: '90s', hidden: true })
```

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

Mounted on every collection with KV fields (turn off with `endpoints: false`). Access is always enforced. A `limit` or `offset` that isn't an integer is a 400 (out-of-range ones are clamped); an id the collection could never hold (such as text for a numeric id) is a 404.

```text
GET  /api/posts/:id/kv/views
GET  /api/posts/:id/kv/comments?offset=0&limit=20
GET  /api/posts/:id/kv/likes?member=<userId>
POST /api/posts/:id/kv/views/incr        { "by": 1 }
POST /api/posts/:id/kv/banner/set        { "value": "Sale" }
POST /api/posts/:id/kv/comments/push     { "item": { "body": "Nice!" } }
POST /api/posts/:id/kv/banner/setIf      { "expected": null, "value": "Sale" }   → { updated, current }
POST /api/posts/:id/kv/banner/clearIf    { "expected": "Sale" }
POST /api/posts/:id/kv/banner/touch      { "ttl": "10m" }   → { touched }
POST /api/posts/:id/kv/{clear|remove|add|toggle}
```

## GraphQL

One `kv` mutation covers every operation (turn off with `graphQL: false`):

```graphql
mutation {
	kv(collection: "posts", id: "1", field: "views", op: "incr", by: 1)
}
```

Ops: `get`, `incr`, `set`, `clear`, `setIf`, `clearIf`, `touch`, `push`, `list`, `add`, `remove`, `toggle`, `has`. Arguments: `by`, `value`, `expected`, `ttl`, `item`, `member`, `offset`, `limit`.
