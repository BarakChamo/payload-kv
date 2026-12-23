# Performance

Most payload-kv operations cost one round trip, and fields a request doesn't need aren't read. The table counts commands too, because Upstash bills per command.

## Numbers

Measured with `npm run test:bench` on the in-memory driver, release 0.6.1. "Was" figures are from earlier versions of the plugin.

| Operation                                                   | Round trips | KV commands               | Notes                                                                                                                                                          |
| ----------------------------------------------------------- | ----------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `find` 100 posts, every KV field (Local, REST or GraphQL)   | 1           | 203 (was 800)             | 1 `MGET` for all scalar fields, 1 `ZMSCORE` for indexed set counts, 1 `LRANGE` per list, 1 `ZRANGE` per `kvJoin` and 1 `ZCOUNT` to check for expired documents |
| `find` 100 posts, `select: { views }`                       | 1           | 1                         |                                                                                                                                                                |
| `where: { views: { greater_than: 90 } }`                    | 1           | 2                         |                                                                                                                                                                |
| `sort: '-views'`, page of 10                                | 2           | 3                         | leaderboard path, no candidate scan                                                                                                                            |
| Users list with `kvJoin` under a Where access rule          | 2           | 6 (was 8 trips)           | no documents loaded                                                                                                                                            |
| KV collection `count`, 2,000 docs                           | 1           | 2 (was 2,000 docs loaded) |                                                                                                                                                                |
| KV collection `status = held`, page of 10                   | 4           | 9                         | loads 10 documents (was ~1,500); includes populating their users                                                                                               |
| KV collection update by id                                  | 2 + 1 write | 4 (was 15)                | reuses Payload's read, writes only changed index entries, guarded against concurrent changes; includes populating the user                                     |
| KV collection create                                        | 1           | 1 guarded write           | the id and `unique` checks run inside the write (was 2–3 round trips)                                                                                          |
| `incr`, `toggle`, list `remove`                             | 1           | 1                         | atomic script (was 2–3 round trips)                                                                                                                            |
| `incr` with access enforced, Where rules on read and update | 1           | 1                         | plus one database count (was a `find` and a `count`)                                                                                                           |
| GraphQL mutation with 10 `kv` aliases on one document       | 10          | 10                        | one database count in total (was 10 `find`s)                                                                                                                   |
| Document update that doesn't change KV values               | 0           | 0 (was 6)                 | unchanged values aren't rewritten                                                                                                                              |
| Sync 100 dirty documents                                    | 4           | 112                       | 1 `MGET`, 100 `LRANGE` for the synced list and 11 to track dirty ids; one database update per document, run in parallel                                        |
| `getMany`, one field on 100 documents                       | 1           | 1 `MGET`                  | no database query with `overrideAccess`; one `find` with access enforced                                                                                       |
| `hasMany` on 100 documents, or 100 concurrent `has` calls   | 1           | 100                       | one membership check per document, in one pipeline (was 100 requests for `has`)                                                                                |
| `pipeline` of 3 writes on 2 documents                       | 1           | 3                         | one atomic batch (was 3 round trips)                                                                                                                           |
| `add` on a count-synced set (`sync: { mode: 'count' }`)     | 1           | 1                         | the first write after a KV loss adds one database read and one command                                                                                         |

## How reads stay cheap

- **One request per batch.** KV reads issued while Payload resolves an operation are collected until the current event-loop turn ends, then sent in one pipeline.
- **Shared and merged.** Identical reads, even across concurrent requests, are sent once. `GET`s merge into `MGET`, `ZSCORE`s on one key into `ZMSCORE`, and `SISMEMBER`s into `SMISMEMBER`. Batches over 1,000 commands are split into parallel requests.
- **Skipped when not needed.** Payload loads `req.user` on every authenticated request; KV fields of auth collections are skipped during that lookup (`skipKVOnAuth`). Fields the current user isn't allowed to read aren't read.
- **Expiry checks without an extra round trip.** A `kvJoin` to a collection with a TTL checks, in the same round trip, whether any expired document is still waiting to be pruned. Only then does it filter the page by expiry, which costs one more round trip.
- **Read-your-writes on Upstash.** Upstash's `upstash-sync-token` is passed along, so global databases with read replicas never serve state older than this process's last write.
- **Scripts.** In pipelines, write scripts are sent as `EVALSHA` once Redis knows them, falling back to `EVAL` if its script cache was flushed. Atomic batches send `EVAL`.
- **Cloudflare KV.** Each batch reads every key it touches once, in parallel, and writes back only the keys that changed.

## Select only what you show

KV fields that aren't selected cost nothing:

- **Local API:** `payload.find({ collection: 'posts', select: { title: true, views: true } })`
- **REST:** `GET /api/posts?select[title]=true&select[views]=true`
- **GraphQL:** pass Payload's `select: true` argument, and only the fields in your query are read:

  ```graphql
  {
  	Posts(select: true) {
  		docs {
  			title
  			views
  		}
  	}
  }
  ```

  Without it, Payload resolves every field of every document, so every KV field is read.

## Hot paths

- **Hot fields.** `cacheTTL: '1s'` on a field serves repeated reads from process memory; see [Fields](fields.md#reads).
- **KV-collection writes.** Payload opens a (needless) database transaction around them. Pass `disableTransaction: true` in hot Local API paths.
- **Many documents.** `getMany` / `hasMany` read one field on N documents in one round trip, with no database query under `overrideAccess` and one with access enforced; concurrent `has` / `get` calls batch the same way. `pipeline` sends M writes in one round trip. See [Atomic API](atomic-api.md#many-documents-at-once).
- **Atomic ops with `overrideAccess`.** The existence check is cached for 30 seconds by default (`verifyDocuments.cacheTTL`), so high-volume `incr`s don't touch your database.
