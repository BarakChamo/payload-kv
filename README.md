<div align="center">
  <h1>payload-kv</h1>
  <p><strong>Redis-backed counters, feeds and expiring data for Payload CMS.</strong></p>
  <p>Keep fast-changing and short-lived data in Upstash, Vercel KV or Cloudflare KV,<br>and keep using it like any other Payload data.</p>

<a href="https://github.com/BarakChamo/payload-kv/actions/workflows/ci.yml"><img src="https://github.com/BarakChamo/payload-kv/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
<a href="https://www.npmjs.com/package/payload-kv"><img src="https://img.shields.io/npm/v/payload-kv.svg" alt="npm" /></a>
<img src="https://img.shields.io/badge/Payload-3%20%7C%204-black" alt="Payload 3 and 4" />
<a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license" /></a>

  <p>
    <a href="#quick-start">Quick start</a> •
    <a href="docs/README.md">Docs</a> •
    <a href="#examples">Examples</a> •
    <a href="docs/drivers.md">Drivers</a> •
    <a href="CHANGELOG.md">Changelog</a> •
    <a href="https://www.npmjs.com/package/payload-kv">npm</a>
  </p>
</div>

```ts
// a post lives in Postgres; its views, likes and comments live in Redis
const post = await payload.findByID({ collection: 'posts', id })
// → { title, views: 1203, likes: 87, likedByMe: true, comments: [...the latest 10] }

await getKV(payload).incr({ collection: 'posts', id, field: 'views' }) // no database write

const popular = await payload.find({
	collection: 'posts',
	sort: '-views',
	where: { likes: { greater_than: 10 } },
})
```

## Why payload-kv

Views, likes, comment feeds, presence, carts and reservations change constantly or expire. Writing every change to your database costs row locks, extra versions, `updatedAt` noise and slow writes. payload-kv keeps that data in Redis, and you keep using it through Payload:

- **It's still Payload data.** KV fields come back in the same `find`, through the Local API, REST and GraphQL, with access control, `depth`, `select`, `where` and `sort`.
- **Writes are atomic and cheap.** Counters, sets and lists change with one Redis command each, and never touch your database.
- **Whole collections can live in KV,** with TTLs, indexes and relationships, and they still get the admin UI, hooks and access control.
- **Reads are batched.** A page of 100 documents with every KV field costs one round trip.
- **No SDK to install.** The Upstash, Vercel KV and Cloudflare Workers KV drivers use `fetch`, so they run on Node, the edge and serverless.
- **One package for Payload 3 and 4,** on Postgres, SQLite and MongoDB.

## Quick start

### 1. Install

```bash
npm install payload-kv
```

### 2. Add KV fields and the plugin

```ts
import { kvCounter, kvList, kvPlugin, kvSet, kvSetHas } from 'payload-kv'

export default buildConfig({
	collections: [
		{
			slug: 'posts',
			fields: [
				{ name: 'title', type: 'text' },
				kvCounter({ name: 'views', index: true }),
				kvSet({ name: 'likes', index: true, writeAccess: ({ req }) => Boolean(req.user) }),
				kvSetHas({ name: 'likedByMe', set: 'likes' }),
				kvList({ name: 'comments', fields: [{ name: 'body', type: 'textarea' }] }),
			],
		},
	],
	plugins: [kvPlugin()],
})
```

### 3. Connect a KV store

Create a Redis database on [Upstash](https://upstash.com) (or add Upstash for Redis from the Vercel Marketplace) and set its REST credentials:

```bash
UPSTASH_REDIS_REST_URL=https://...upstash.io
UPSTASH_REDIS_REST_TOKEN=...
```

`kvPlugin()` picks them up, as well as Vercel's `KV_REST_API_URL` / `KV_REST_API_TOKEN`. In development and tests it runs in memory without them. For Cloudflare Workers KV or a custom setup, pass a [driver](docs/drivers.md).

### 4. Use it

```ts
import { getKV } from 'payload-kv'

const kv = getKV(payload)
await kv.incr({ collection: 'posts', id, field: 'views' })
await kv.toggle({ collection: 'posts', id, field: 'likes', req }) // like / unlike as the current user
await kv.push({ collection: 'posts', id, field: 'comments', item: { body: 'Nice!' }, req })
```

Or from the browser, with access control applied: `POST /api/posts/:id/kv/views/incr`.

## KV fields

KV fields are Payload fields whose values live in KV. They have normal types, so generated types, GraphQL and the admin UI work as usual.

| Field             | Reads as                                                              | Changes with                                                |
| ----------------- | --------------------------------------------------------------------- | ----------------------------------------------------------- |
| `kvCounter`       | a number                                                              | `incr`, `set`, `clear`                                      |
| `kvValue`         | any field type (`text`, `date`, `json`…), optionally with a TTL       | document saves, `set`, `clear`, `setIf`, `clearIf`, `touch` |
| `kvList`          | the newest items of a capped feed                                     | `push`, `remove`, paged with `list`                         |
| `kvSet`           | a member count, or the members                                        | `add`, `remove`, `toggle`                                   |
| `kvSetHas`        | whether the current user is in a set ("liked by me")                  | —                                                           |
| `kvRef`, `kvJoin` | relationships to and from [KV collections](#collections-stored-in-kv) | document saves / —                                          |

Fields take the usual Payload options (`access`, `hooks`, `admin`, and `required`/`validate` for values), and TTLs take durations like `'15m'`.

→ [KV fields](docs/fields.md)

## Atomic API, REST and GraphQL

`getKV(payload)` changes KV fields without a document save, with one atomic Redis command per write. The same operations are available as REST endpoints (`/api/{collection}/:id/kv/:field/...`) and as a GraphQL `kv` mutation. Access follows your collection rules: users must be able to read the document, writes need update access (or the field's `writeAccess`), and users can only add or remove themselves in sets.

`getMany` and `hasMany` read one field on a list of documents in one round trip, and `pipeline` sends several writes in one. `setIf` and `clearIf` write only if the stored value is the one you expect, which is enough to build a lease.

→ [Atomic API, REST and GraphQL](docs/atomic-api.md)

## Querying and sorting

Add `index: true`, and KV fields work in `where` and `sort`, mixed with database conditions:

```ts
payload.find({
	collection: 'posts',
	where: { category: { equals: 'news' }, likes: { greater_than: 10 } },
	sort: '-views',
})
```

Leaderboards are paged straight from the Redis index. When a condition matches a lot of documents, the plugin filters the database's ids by KV score instead of sending a huge `IN` list.

→ [Querying and sorting](docs/querying.md)

## Collections stored in KV

Collections that don't belong in your database, such as reservations, sessions, presence or carts, can live entirely in KV:

```ts
{
  slug: 'reservations',
  custom: { kv: { ttl: '15m', indexes: ['status'] } },
  fields: [
    { name: 'status', type: 'select', options: ['held', 'confirmed'] },
    { name: 'post', type: 'relationship', relationTo: 'posts' },
  ],
}
```

It's a normal Payload collection: the admin UI, hooks, access control, validation, `unique`, and every API. Documents expire on their own, queries are planned against Redis indexes, and relationships work in both directions.

→ [Collections stored in KV](docs/kv-collections.md)

## Durability

Turn on `sync: true` for a field, and the plugin keeps a copy in a hidden database column, written in batches by a Payload job or a cron endpoint. If Redis loses a key, reads fall back to the copy and restore it. For a big `kvSet`, `sync: { mode: 'count' }` copies only the member count.

→ [Write-behind sync](docs/sync.md)

## Drivers

| Driver                | Import                  | Best for                                                    |
| --------------------- | ----------------------- | ----------------------------------------------------------- |
| Upstash Redis         | `payload-kv/upstash`    | Everything; the recommended default                         |
| Vercel KV             | `payload-kv/vercel`     | The same, through Vercel's Marketplace                      |
| Cloudflare Workers KV | `payload-kv/cloudflare` | TTL values, cached data, lookups by id (no atomic counters) |
| Memory                | `payload-kv/memory`     | Tests and local development                                 |

→ [Drivers](docs/drivers.md)

## Configuration

Every option has a default. You can change the key prefix, endpoints, query limits, sync schedule and more.

→ [Configuration](docs/configuration.md) · [Performance](docs/performance.md) · [Recipes](docs/recipes.md)

## Examples

- [**Last login and device limits**](examples/device-limits): when each user last signed in, and at most 3 connected devices per account in a rolling hour, as streaming services do.
- [**Rate limiting**](examples/rate-limiting): sliding-window limits on sign-in, writes and custom endpoints, with `RateLimit-*` headers and temporary blocks that admins can see and lift.

Each example has its own README and end-to-end tests.

## Compatibility

|           |                                                                        |
| --------- | ---------------------------------------------------------------------- |
| Payload   | 3 (≥ 3.94) and 4 (beta)                                                |
| Databases | Postgres, SQLite, MongoDB                                              |
| KV stores | Upstash Redis, Vercel KV, Cloudflare Workers KV, in-memory             |
| Node      | 24 (≥ 24.22.3) and 26 (≥ 26.13.1); with Payload 3, also 22 (≥ 22.23.5) |

CI tests both Payload versions on every database, and every KV store, on every change ([TESTING.md](TESTING.md#what-ci-runs) lists which combinations). payload-kv is pre-1.0, so minor versions may still change the API; the [changelog](CHANGELOG.md) lists every change.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, and [TESTING.md](TESTING.md) for the test matrix.

## License

[MIT](LICENSE)
