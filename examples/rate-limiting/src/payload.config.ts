import { postgresAdapter } from '@payloadcms/db-postgres'
import { upstashDriver } from 'payload-kv/upstash'

import { rateLimitingConfig } from './config.js'

// Postgres keeps users and comments; Upstash Redis (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)
// keeps the rate-limit counters, blocks and per-user tallies.
export default rateLimitingConfig({
  db: postgresAdapter({ pool: { connectionString: process.env.DATABASE_URL } }),
  driver: upstashDriver(),
})
