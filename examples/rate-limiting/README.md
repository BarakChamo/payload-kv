# Example: rate limiting

Rate limiting for a Payload app on the same Redis that `payload-kv` already uses, with no extra service or library:

- **Sign-in:** at most 10 attempts per IP address per 15 minutes, across all accounts. This stops one IP from trying passwords against many accounts. Payload's own `maxLoginAttempts` only locks individual accounts.
- **Writes:** at most 5 new comments per user per minute, or per IP when signed out.
- **Custom endpoints:** `GET /api/search` allows 30 requests per minute. Responses carry standard `RateLimit-*` headers, and a 429 carries `Retry-After`.
- **Escalation:** a client with 20 rejected requests in 10 minutes is blocked from everything for 15 minutes. Blocks are documents in a collection stored only in KV, so admins can see them, lift them, or block a client by hand. They expire on their own.
- **Reporting:** a `rateLimited` counter on each user counts how often the account was throttled. It's sortable, so admins can see who hits the limits most.

| File                                                                                 | What it shows                                                                                                     |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| [`src/limiter.ts`](src/limiter.ts)                                                   | The sliding-window limiter on the payload-kv driver: one atomic round trip per check                              |
| [`src/limits.ts`](src/limits.ts)                                                     | The rules, `enforce(req, rule)`, the `withRateLimit` endpoint wrapper, and how clients are identified             |
| [`src/collections.ts`](src/collections.ts)                                           | Where limits apply (login and create hooks), the `rateLimited` KV counter, and the `rate-limit-blocks` collection |
| [`src/config.ts`](src/config.ts)                                                     | The Payload config, sharing the plugin's driver with the limiter                                                  |
| [`src/payload.config.ts`](src/payload.config.ts)                                     | A production setup: Postgres plus Upstash Redis                                                                   |
| [`limiter.test.ts`](limiter.test.ts)                                                 | The limiter's window maths                                                                                        |
| [`rate-limiting.test.ts`](rate-limiting.test.ts), [`blocks.test.ts`](blocks.test.ts) | Every rule, and blocks, end to end with a fake clock                                                              |

## How it works

### The limiter

```ts
const limiter = createRateLimiter(driver) // the same driver you pass to kvPlugin
const result = await limiter.hit({ name: 'search', limit: 30, windowSeconds: 60 }, 'user:42')
// { allowed, remaining, retryAfter, resetAt, limit, blockedUntil? }
```

The limiter keeps one counter per client and fixed window. It estimates a **sliding window** by adding the current window's count to the previous window's count, weighted by how much of the previous window still falls inside the sliding window. This is the approach Cloudflare uses. It avoids the burst at window edges that plain fixed windows allow, and needs only two counters per client.

Each check is **one atomic round trip** (`MULTI`):

- `INCRBY` and `PEXPIREAT` on the current counter,
- `GET` of the previous counter,
- `GET` of the client's block marker.

Rejected requests count too, so a client that ignores `Retry-After` stays limited, and eventually gets blocked.

The limiter only uses the plugin's driver interface, so it works on **Upstash, Vercel KV and the memory driver** (for tests). It refuses Cloudflare Workers KV, which can't count concurrent requests reliably.

### Where limits apply

| Rule      | Where                                                                                                                                                      | Client        |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `login`   | `beforeOperation` on `users`, `operation === 'login'`: runs before the password check, so even a correct password is refused once the IP is over the limit | IP            |
| `comment` | `beforeOperation` on `comments`, `operation === 'create'`: covers REST and GraphQL                                                                         | user, else IP |
| `search`  | `withRateLimit(RULES.search, handler)` on a custom endpoint                                                                                                | user, else IP |

Only external traffic is limited, meaning `req.payloadAPI` is `REST` or `GraphQL`. Your own Local API calls, such as seed scripts, imports and jobs, are not.

A limit that's exceeded becomes a `429` with `data: { rule, retryAfter, blockedUntil? }`, which looks like this from hooks (Payload's error format):

```json
{
	"errors": [
		{
			"message": "Too many requests. Please slow down.",
			"data": { "rule": "comment", "retryAfter": 42 }
		}
	]
}
```

### Blocks

`rate-limit-blocks` is a collection stored only in KV:

```ts
custom: { kv: { ttl: { field: 'until' }, indexes: ['client'] } }
```

- `ttl: { field: 'until' }` makes each document expire when its `until` date passes.
- Its `afterChange` and `afterDelete` hooks mirror each block into a marker key. Every limiter check already reads that key in its single round trip, so checking for a block costs nothing extra.
- Admins can create a block by hand, with `client` set to `user:<id>` or `ip:<address>`, or delete one to lift it.

## Run the tests

```bash
npx vitest run --project int examples/rate-limiting   # TEST_DB=postgres|mongodb for other databases
```

## Things to adapt

- **The client's IP.** `ipOf` reads `X-Forwarded-For`. Only trust it behind a proxy that sets it, such as Vercel, Cloudflare or your load balancer; otherwise clients can choose their own value. Use your platform's client-IP header if it has one.
- **Rules.** Edit `RULES` in `src/limits.ts`. For per-plan limits, pick the rule from `req.user` inside `enforce`. For expensive operations, use `limiter.hit(rule, client, cost)` with a cost above 1.
- **Other operations.** The same `beforeOperation` hook works for `update`, `delete`, `forgotPassword` and `read`. Mind the cost: every limited request is one extra round trip to Redis.
- **GraphQL.** Hooks cover GraphQL mutations as well. To limit whole GraphQL requests, wrap the GraphQL route handler instead.
