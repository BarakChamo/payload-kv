import { postgresAdapter } from '@payloadcms/db-postgres'
import { upstashDriver } from 'payload-kv/upstash'

import { deviceLimitsConfig } from './config.js'

// Postgres keeps the users; Upstash Redis (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)
// keeps last-login times, login counts and the connected-device sessions.
export default deviceLimitsConfig({
  db: postgresAdapter({ pool: { connectionString: process.env.DATABASE_URL } }),
  driver: upstashDriver(),
})
