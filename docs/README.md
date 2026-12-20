# payload-kv docs

New here? Start with the [quick start](../README.md#quick-start).

| Page                                          | What's in it                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [KV fields](fields.md)                        | Counters, values, lists, sets and relationships on your database documents: field types, options, reads and writes |
| [Atomic API, REST and GraphQL](atomic-api.md) | `getKV(payload)`, the REST endpoints and the `kv` mutation, and how access control applies                         |
| [Querying and sorting](querying.md)           | `where` and `sort` on indexed KV fields, and how queries are planned                                               |
| [Collections stored in KV](kv-collections.md) | Whole collections in KV: TTLs, indexes, relationships, limits                                                      |
| [Write-behind sync](sync.md)                  | Durable snapshots of KV fields in your database                                                                    |
| [Drivers](drivers.md)                         | Upstash, Vercel KV, Cloudflare Workers KV, memory, and writing your own                                            |
| [Configuration](configuration.md)             | Every plugin option, and Payload 3 vs 4                                                                            |
| [Performance](performance.md)                 | Measured costs, and how to keep reads cheap                                                                        |
| [Recipes](recipes.md)                         | Claim a key once with a TTL (dedupe, idempotency), and cached documents with live KV values                        |

## Examples

Complete, tested apps you can copy from:

- [Last login and device limits](../examples/device-limits): when each user last signed in, and at most 3 connected devices per account in a rolling hour, as streaming services do.
- [Rate limiting](../examples/rate-limiting): sliding-window limits on sign-in, writes and custom endpoints, with `RateLimit-*` headers and temporary blocks that admins can see and lift.
