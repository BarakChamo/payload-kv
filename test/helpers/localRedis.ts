import { execFileSync } from 'node:child_process'

export const LOCAL_REDIS_TOKEN = 'payload-kv-local-token'
const PORTLESS_ROUTE = 'srh.payload-kv.localhost'

/**
 * URL of the local Upstash-protocol proxy started by `npm run redis:up`:
 * 1. LOCAL_REDIS_URL, if set
 * 2. the portless route (http://srh.payload-kv.localhost), when portless has registered it
 * 3. http://127.0.0.1:8079 (plain `docker compose up`, CI service containers)
 */
export const localRedisURL = (): string => {
  if (process.env.LOCAL_REDIS_URL) {
    return process.env.LOCAL_REDIS_URL
  }
  if (process.env.PORTLESS !== '0') {
    try {
      const out = execFileSync('portless', ['list', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
      const route = (JSON.parse(out) as { routes?: { hostname: string; url: string }[] }).routes?.find(
        (r) => r.hostname === PORTLESS_ROUTE,
      )
      if (route) {
        return route.url
      }
    } catch {
      // portless not installed or proxy not running
    }
  }
  return 'http://127.0.0.1:8079'
}
