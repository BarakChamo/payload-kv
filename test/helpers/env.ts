import path from 'node:path'

/** @description Loads the repo-root .env (if present) without overriding variables already set. */
const envFile = path.resolve(import.meta.dirname, '../../.env')
try {
	process.loadEnvFile(envFile)
} catch {
	// No .env: the environment alone configures the run
}
process.env.PAYLOAD_SECRET ??= 'payload-kv-test-secret'
