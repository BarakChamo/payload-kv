# Querying and sorting KV fields

Add `index: true` to a counter, a `kvSet` count, or a number/date `kvValue`, and the field works in `where` and `sort`. Conditions mix with database conditions, inside `and`/`or`, over REST, GraphQL and the Local API, with access control applied.

```ts
kvCounter({ name: 'views', index: true })
kvSet({ name: 'likes', index: true })

await payload.find({
	collection: 'posts',
	where: { category: { equals: 'news' }, likes: { greater_than: 10 } },
	sort: '-views',
})
```

An index is a sorted set kept in step with the value by the same atomic write, so it never drifts.

## Filters

Operators: `equals`, `not_equals`, `in`, `not_in`, `exists`, `greater_than(_equal)`, `less_than(_equal)`. Documents without a stored value count as the field's default (`0` for counters and sets).

The plugin picks a strategy for each condition:

- **Small results.** One round trip sizes each condition (`ZCOUNT`) and fetches its ids (capped). The condition becomes an `id IN (…)` / `id NOT IN (…)` constraint on the database query.
- **Large results** (more than `query.inListThreshold`, default 1000). The query runs database-first instead of sending a huge `IN` list:
  - matching ids come from one id-only database query with access applied,
  - KV scores for all of them come from one pipeline,
  - filtering and paging happen in memory.

  `count` is answered the same way, without any id list. Bounded by `query.maxSortCandidates` (default 10,000).

- **Conditions inside `or`** always become id constraints, guarded by `query.maxIndexIds` (default 10,000).

## Sort

A KV field must be the first sort key; the remaining keys break ties. Without them, equal scores keep Payload's default order: the collection's `defaultSort`, else newest first.

- **With other filters (database-first).** Candidates come from the database, are ordered by KV score, and only the page is loaded.
- **With no other filter and unrestricted read access (the leaderboard path).** The page is read straight from the Redis index, with one small database query to confirm the ids and one count. It falls back to the general path when equal scores straddle a page boundary, the page reaches documents without a stored value, or an indexed id no longer exists.

`totalDocs` and the page fields are exact in every path. As in Payload, `pagination: false` still honors a `limit`.

## Limits and maintenance

| Option                    | Default |                                                                           |
| ------------------------- | ------- | ------------------------------------------------------------------------- |
| `query.inListThreshold`   | 1000    | Above this many matches, answer database-first instead of with an id list |
| `query.maxSortCandidates` | 10,000  | Most candidates a database-first filter or sort will rank                 |
| `query.maxIndexIds`       | 10,000  | Most ids an index condition may resolve to                                |

Queries over the limits fail with a clear error rather than slowing down.

Added `index: true` to a field that already has data? Rebuild its index with `getKV(payload).reindex({ collection: 'posts', field: 'views' })`. The rebuild is safe while the app is running: the index stays usable, and values that change meanwhile are indexed at their latest value.

## Not supported

- Unindexed KV fields in `where` or `sort`.
- KV fields inside access-control Where rules.

Both fail with a clear error instead of returning wrong results.
