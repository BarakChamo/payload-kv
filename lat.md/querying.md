# Querying

Indexed KV fields on database collections work in `where` and `sort`, mixed with database conditions, without ever sending huge `IN` lists to the database.

A `beforeOperation` hook ([[src/collection-hooks.ts#queryHook]]) hands queries that mention KV fields to [[src/query/attached.ts#AttachedQuery]], which rewrites the operation's arguments. An `afterOperation` hook restores page order and totals.

Documents without a stored value count as the field's default (`0` for counters and sets, `defaultValue` for values), per [[src/query/conditions.ts#defaultOf]], the same default reads return.

## Strategy per condition

Each KV condition is answered in the cheapest way that keeps results exact.

- **Small results.** [[src/query/index-lookup.ts#resolveConditions]] sizes each condition with `ZCOUNT` and fetches its ids in one round trip. The condition becomes an `id IN (…)` or `id NOT IN (…)` constraint on the database query.
- **Large results** (above `query.inListThreshold`, default 1000). The query runs [[querying#Database-first]].
- **Conditions inside `or`** always become id constraints, capped by `query.maxIndexIds`.

## Database-first

Matching ids come from one id-only database query with access applied, KV scores from one pipeline, and filtering, ordering and paging happen in memory.

[[src/query/rewrite.ts#databaseFirst]] runs it; [[src/query/database-first.ts#candidates]] scores and orders. Payload then loads only the requested page. `count` is answered the same way. The candidate count is bounded by `query.maxSortCandidates` (default 10,000).

## KV sort

A KV field must be the first sort key; the remaining keys break ties. `totalDocs` and page fields are exact on every path.

Equal scores without further keys keep Payload's default order (`defaultSort`, else newest first), the same on the id-list and database-first paths. As in Payload, `pagination: false` still honors a `limit`.

With other filters, sorting goes [[querying#Database-first]]. With no other filter and unrestricted read access, [[src/query/database-first.ts#leaderboard]] reads the page straight from the Redis index, confirms the ids with one database query, and counts once.

The leaderboard path falls back to the general path when equal scores straddle a page boundary, when the page reaches documents without a stored value, or when an indexed id is stale.

## Limits fail loudly

Queries over `query.maxIndexIds`, `query.maxSortCandidates` or similar bounds throw a clear error instead of slowing down.

Unindexed KV fields in `where` or `sort`, and KV fields inside access-control Where rules, are rejected with an error rather than returning wrong results.

## Reindexing

Adding `index: true` to a field that already has data needs a rebuild: `getKV(payload).reindex({ collection, field })`, implemented by [[src/api/maintenance.ts#reindexField]].

It rebuilds in batches without emptying the index, so queries keep working. Writers change a value and its index entry atomically, so after each batch's index write the values are read again and changed ones redone; entries whose value is gone are removed.
