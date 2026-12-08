import { execFile } from 'node:child_process'
import { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { afterEach, describe, expect, test } from 'vitest'

import { SAVE_DELAY_MS } from '../../src/drivers/memory-file.js'
import { memoryDriver } from '../../src/drivers/memory.js'

const dirs: string[] = []
/** @description Runs a Node child process; rejects when it fails. */
const runNode = async (args: string[]) =>
	new Promise<void>((resolve, reject) => {
		execFile(process.execPath, args, (error) => {
			if (error) {
				reject(new Error(`child process failed: ${error.message}`, { cause: error }))
			} else {
				resolve()
			}
		})
	})

/** @description A path for a store file in a fresh temporary folder (removed after the test). */
const tempFile = async (name = 'kv.json') => {
	const dir = await mkdtemp(path.join(tmpdir(), 'pkv-mem-'))
	dirs.push(dir)
	return path.join(dir, name)
}

afterEach(async () => {
	await Promise.all(dirs.splice(0).map(async (dir) => rm(dir, { force: true, recursive: true })))
})

/** @description The entries saved in a store file. */
const savedEntries = async (file: string) =>
	(JSON.parse(await readFile(file, 'utf8')) as { entries: Record<string, unknown> }).entries

// @lat: [[tests#Unit tests#Persistent memory driver]]
describe('memory driver with a file', () => {
	test('every structure and its TTL survive a restart', async () => {
		const file = await tempFile()
		let clock = 1_000_000
		const now = () => clock
		const first = memoryDriver({ file, now })
		await first.exec([
			['set', 'str', 'v', { ex: 60 }],
			['incrby', 'counter', 7],
			['lpush', 'list', 'a', 'b'],
			['sadd', 'set', 'x', 'y'],
			['zadd', 'zset', 2, 'two'],
			['zadd', 'zset', 1, 'one'],
			['set', 'json', JSON.stringify({ nested: ['ü', 1] })],
		])
		await first.save()

		clock += 30_000
		const second = memoryDriver({ file, now })
		await expect(
			second.exec([
				['get', 'str'],
				['pttl', 'str'],
				['get', 'counter'],
				['lrange', 'list', 0, -1],
				['smembers', 'set'],
				['zrange', 'zset', 0, -1],
				['zscore', 'zset', 'two'],
				['get', 'json'],
			]),
		).resolves.toStrictEqual([
			'v',
			30_000,
			'7',
			['b', 'a'],
			['x', 'y'],
			['one', 'two'],
			2,
			JSON.stringify({ nested: ['ü', 1] }),
		])
		clock += 31_000
		await expect(second.exec([['get', 'str']])).resolves.toStrictEqual([null])
	})

	test('expired entries are not saved', async () => {
		const file = await tempFile()
		let clock = 1_000_000
		const d = memoryDriver({ file, now: () => clock })
		await d.exec([
			['set', 'short', 'v', { ex: 1 }],
			['set', 'kept', 'v'],
		])
		clock += 2000
		await d.save()
		await expect(savedEntries(file)).resolves.toStrictEqual({ kept: { t: 'str', v: 'v' } })
	})

	test('writes are saved shortly after, without calling save', async () => {
		const file = await tempFile()
		const d = memoryDriver({ file })
		await d.exec([['set', 'k', 'v']])
		await expect(access(file)).rejects.toThrow(/ENOENT/u)
		await sleep(SAVE_DELAY_MS * 3)
		await expect(memoryDriver({ file }).exec([['get', 'k']])).resolves.toStrictEqual(['v'])
	})

	test('a missing file starts empty; saving creates its folder and leaves no temporary file', async () => {
		const file = path.join(path.dirname(await tempFile()), 'nested', 'deeper', 'kv.json')
		const d = memoryDriver({ file })
		await expect(d.keys('')).resolves.toStrictEqual([])
		await d.exec([['set', 'k', 'v']])
		await d.save()
		await expect(readdir(path.dirname(file))).resolves.toStrictEqual(['kv.json'])
	})

	test.each([
		['not JSON', '{oops', /not valid JSON/u],
		['another format', JSON.stringify({ entries: {}, version: 2 }), /not written by this version/u],
	])(
		'an unreadable file (%s) fails every operation and is never overwritten',
		async (_, text, error) => {
			const file = await tempFile()
			await writeFile(file, text)
			const d = memoryDriver({ file })
			await expect(d.exec([['set', 'k', 'v']])).rejects.toThrow(error)
			await expect(d.keys('')).rejects.toThrow(error)
			d.flush()
			await expect(d.save()).rejects.toThrow(error)
			await sleep(SAVE_DELAY_MS * 3)
			await expect(readFile(file, 'utf8')).resolves.toBe(text)
		},
	)

	test('flush empties the file too', async () => {
		const file = await tempFile()
		const d = memoryDriver({ file })
		await d.exec([['set', 'k', 'v']])
		d.flush()
		await d.save()
		await expect(memoryDriver({ file }).keys('')).resolves.toStrictEqual([])
	})

	test('unsaved writes are saved when the process exits', async () => {
		const file = await tempFile()
		const driverPath = path.resolve(import.meta.dirname, '../../src/drivers/memory.ts')
		// Exits right after the write, before the delayed save would run
		const script = `
			const { memoryDriver } = await import(${JSON.stringify(driverPath)})
			const d = memoryDriver({ file: ${JSON.stringify(file)} })
			await d.exec([['set', 'k', 'from-child']])
			process.exit(0)
		`
		await runNode(['--import', 'tsx', '--input-type=module', '-e', script])
		await expect(savedEntries(file)).resolves.toStrictEqual({ k: { t: 'str', v: 'from-child' } })
	})

	test('without a file, nothing touches the disk', async () => {
		const d = memoryDriver()
		await d.exec([['set', 'k', 'v']])
		await expect(d.save()).resolves.toBeUndefined()
		d.flush()
		await expect(d.exec([['get', 'k']])).resolves.toStrictEqual([null])
	})
})
