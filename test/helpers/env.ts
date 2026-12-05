import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** @description Loads the repo-root .env (if present) without overriding variables already set. */
const envFile = path.resolve(import.meta.dirname, '../../.env')
if (existsSync(envFile)) {
	for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
		const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
		if (match && match[1] && process.env[match[1]] === undefined) {
			process.env[match[1]] = match[2]!.replaceAll(/^['"]|['"]$/g, '')
		}
	}
}
process.env.PAYLOAD_SECRET ||= 'payload-kv-test-secret'
