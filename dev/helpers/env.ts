import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Loads the repo-root .env (without overriding existing variables). */
export const loadDevEnv = () => {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env')
  if (!existsSync(file)) {
    return
  }
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
    if (match?.[1] && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2]!.replace(/^['"]|['"]$/g, '')
    }
  }
}
