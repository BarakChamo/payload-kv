/**
 * @description The plugin's one read of the process environment: driver credentials
 * (`UPSTASH_REDIS_REST_*`, `KV_REST_API_*`), `NODE_ENV` and the cron secret. Returns undefined on
 * runtimes without `process`.
 */
export const env = (name: string): string | undefined =>
	typeof process === 'undefined' ? undefined : process.env[name]

/**
 * @description Whether both `{prefix}_URL` and `{prefix}_TOKEN` are set (a usable REST credential
 * pair).
 */
export const hasCredentials = (prefix: string): boolean =>
	Boolean(env(`${prefix}_URL`) && env(`${prefix}_TOKEN`))
