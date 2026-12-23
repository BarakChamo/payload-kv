# Collections stored in KV

Some collections don't belong in your database at all: reservations that hold a seat for 15 minutes, sessions, presence, carts, rate-limit blocks. payload-kv stores a whole collection in KV, and it stays a normal Payload collection.

```ts
{
  slug: 'reservations',
  custom: { kv: { ttl: '15m', indexes: ['status', 'post'] } },
  fields: [
    { name: 'code', type: 'text', unique: true },
    { name: 'status', type: 'select', options: ['held', 'confirmed'] },
    { name: 'post', type: 'relationship', relationTo: 'posts' },
  ],
}
```

Mark a collection with `custom: { kv: true }` or `custom: { kv: { ...options } }`, or list it in `kvPlugin({ collections: { reservations: options } })`. `custom.kv` is typed (Payload's `CollectionCustom` is augmented), so your editor checks and autocompletes the options.

What works as usual: the admin UI, hooks, access control (including Where results), validation, `unique` (on top-level fields without `hasMany`; anything else is refused when the config is built), the Local API, REST, GraphQL, `depth`, `select`, `findDistinct`, and bulk update/delete.

## Options

| Option               | Default                         |                                                                                                                                                                                        |
| -------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ttl`                | —                               | A [duration](fields.md#durations) (`900`, `'15m'`, `'7d'`) counted from creation, which adds an editable `expiresAt` field. Or `{ field: 'someDate' }` to expire at a date of your own |
| `refreshTTLOnUpdate` | `false`                         | Restart a duration TTL on every update (sessions, presence)                                                                                                                            |
| `indexes`            | fields with `index` or `unique` | Equality index for text/select/checkbox/relationship fields, range index for number/date fields                                                                                        |
| `maxScan`            | 10,000                          | Refuse queries that would scan more unindexed documents than this, including lists with `pagination: false`                                                                            |

Expired documents disappear immediately. Their index entries are cleaned up lazily, or by `getKV(payload).prune()`, the `payload-kv-prune` job task (not registered with `jobs: false`), or `/api/_kv/prune`. Cleanup works 500 documents at a time, and a page load that runs into expired documents only cleans up one such chunk. A backlog of expired documents doesn't count against `maxScan`. Cleanup only removes a document's index entries if the document is still gone, so it never touches one created again under the same id.

## Relationships

- **KV → database:** normal `relationship` fields.
- **Database → KV:** use [`kvRef`](fields.md) (a stored id with no foreign key) and [`kvJoin`](fields.md) (the reverse lookup). Plain `relationship`, `upload` and `join` fields pointing at a KV collection are rejected: the database would need a foreign key to a table that doesn't exist.
- Chains resolve across stores. `users → reservations (KV) → post (Postgres) → views (KV)` is one `depth: 2` query.

`kvJoin` keeps its own sorted index per referenced document, so a join reads exactly `limit` ids in one command. When the KV collection's read access is a Where that the indexes can answer, the join intersects with it through one `ZMSCORE`, without loading any documents. Otherwise it filters candidates in growing windows, up to 63 × `limit` of them: a user who can see only a few of many documents may get fewer than `limit`.

## How it works

The plugin wraps your database adapter. KV collections are left out of the SQL/Mongo schema, and their operations go to the KV store:

- one JSON value per document, written atomically with its index updates;
- sorted-set and set indexes, and an expiry index.

Queries are planned against the indexes:

- Equality conditions are intersected in Redis (`SINTER`), and `in` lists are unioned (`SUNION`).
- Ranges use `ZRANGEBYSCORE`. `or` branches made only of indexed conditions are unioned.
- All lookups of a query go out in one pipeline.

Then the plan picks the cheapest way to answer:

- **Index-only plans.** When the indexes answer the whole filter (including access rules like `user = me`) and the sort key is indexed (`createdAt`, `id`, or a range-indexed field), ids are ordered by their index scores and **only the requested page is loaded**. `count` loads no documents at all.
- **Small candidate sets** are loaded in one `MGET`.
- **Anything else** loads the candidates and evaluates Payload's full `where` semantics in memory, guarded by `maxScan`.
- **No filter:** the default sort (`-createdAt`) pages straight from Redis. Totals exclude expired documents that haven't been cleaned up yet.

As in Payload, `pagination: false` still honors a `limit`. Numeric custom ids sort as numbers on every path.

Within one request, an update or delete reuses the document Payload just read instead of reading it again. Unchanged `unique` values aren't re-checked, and only changed index entries are written.

**Concurrent writes.** Every write is checked and applied in one atomic step:

- A create only lands if the id is free and no other live document holds its `unique` values, so two concurrent creates can't both claim one (the loser gets a validation error, as with a database constraint).
- An update or delete only lands if the document is still stored as it was read, so its index entries stay right. If another request changed it in between, the write is re-applied to the latest version (last writer wins, as in a database).

On Cloudflare KV these checks are only atomic within one process. Two instances can still both create a document with the same `unique` value, and an update can overwrite a concurrent one from another instance. Use Upstash for KV collections that rely on `unique` or take concurrent writes from several instances.

After adding an index or a `kvJoin` to existing data, rebuild with `getKV(payload).reindexCollection('reservations')`. Updates made during the rebuild are indexed at their latest version.

## Not supported

Versions/drafts, auth, uploads, document locking, localized fields, `join` fields, `kv*` fields (the documents already live in KV), and querying through relationships (`post.title`). Payload 4 turns versions on by default; the plugin turns them off for KV collections.

Payload still opens an (empty) database transaction around KV-collection writes. Pass `disableTransaction: true` in hot Local API paths.
