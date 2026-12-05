/**
 * @description `npm run dev` – starts the Next.js dev app (admin at /admin). KV defaults to an
 * in-memory store; set UPSTASH_REDIS_REST_URL/TOKEN in .env for Upstash, or KV_DRIVER=local after
 * `npm run redis:up`.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const portFlag = process.argv.indexOf('--port')
const port =
	(portFlag === -1 ? undefined : process.argv[portFlag + 1]) ?? process.env.PORT ?? '3000'
const main = async (): Promise<void> => {
	const child = spawn(
		path.join(root, 'node_modules', '.bin', 'next'),
		['dev', 'dev', '--port', port],
		{ cwd: root, env: process.env, stdio: 'inherit' },
	)
	const stop = (): void => {
		child.kill('SIGTERM')
	}
	process.on('SIGINT', stop)
	process.on('SIGTERM', stop)
	process.exitCode = await new Promise<number>((resolve) => {
		child.on('exit', (code) => {
			resolve(code ?? 0)
		})
	})
}

void main()
