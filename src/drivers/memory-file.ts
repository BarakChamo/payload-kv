import type NodeFS from 'node:fs'
import type NodePath from 'node:path'

import type { StoredEntry } from './engine.js'

/** @description On-disk format of a persisted memory driver; bump `version` when it changes. */
type FileContents = { entries: Record<string, StoredEntry>; version: 1 }

/** @description Delay between a write and saving it: a burst of writes is saved once. */
export const SAVE_DELAY_MS = 100

/** @description Files with unsaved writes, saved synchronously when the process exits. */
const unsaved = new Map<string, () => void>()

const onExit = () => {
	for (const save of unsaved.values()) {
		save()
	}
}

const parse = (file: string, text: string): Map<string, StoredEntry> => {
	const fail = (reason: string) =>
		new Error(
			`[payload-kv] memory driver file ${file} ${reason}. Delete it to start empty (its data is lost).`,
		)
	let contents: unknown
	try {
		contents = JSON.parse(text)
	} catch {
		throw fail('is not valid JSON')
	}
	const { entries, version } = (contents ?? {}) as { entries?: unknown; version?: unknown }
	if (version !== 1 || typeof entries !== 'object' || entries === null) {
		throw fail('was not written by this version of payload-kv')
	}
	return new Map(Object.entries(entries as FileContents['entries']))
}

/**
 * @description Persistence of the memory driver to one JSON file (Node only; one process per
 * file). `load` reads it once; `changed` schedules a save shortly after; `save` writes now. Files
 * are replaced atomically (write a temporary file, then rename), so a crash never leaves half a
 * file. Expired entries are not saved.
 */
export const fileStore = (file: string, data: Map<string, StoredEntry>, now: () => number) => {
	let fs: typeof NodeFS | undefined
	let nodePath: typeof NodePath | undefined
	// Set once the file loaded: an unreadable file is never overwritten
	let loaded = false
	let timer: ReturnType<typeof setTimeout> | undefined

	const contents = (): string => {
		const t = now()
		const entries: Record<string, StoredEntry> = {}
		for (const [key, entry] of data) {
			if (entry.e === undefined || entry.e > t) {
				entries[key] = entry
			}
		}
		return JSON.stringify({ entries, version: 1 } satisfies FileContents)
	}

	const saveSync = () => {
		clearTimeout(timer)
		timer = undefined
		unsaved.delete(file)
		if (!fs || !nodePath || !loaded) {
			return
		}
		// Synchronous: the exit hook can't wait for promises
		fs.mkdirSync(nodePath.dirname(file), { recursive: true })
		fs.writeFileSync(`${file}.tmp`, contents())
		fs.renameSync(`${file}.tmp`, file)
	}

	return {
		/** @description Fills `data` from the file; a missing file is an empty store. */
		async load(): Promise<void> {
			// Imported here, so the driver still loads where `node:fs` doesn't exist (when not persisted)
			;[fs, nodePath] = await Promise.all([import('node:fs'), import('node:path')])
			let text: string
			try {
				text = await fs.promises.readFile(file, 'utf8')
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
					throw error
				}
				loaded = true
				return
			}
			for (const [key, entry] of parse(file, text)) {
				data.set(key, entry)
			}
			loaded = true
		},
		/** @description Schedules a save; unsaved writes are also saved when the process exits. */
		changed(): void {
			if (!loaded) {
				return
			}
			if (!process.listeners('exit').includes(onExit)) {
				process.on('exit', onExit)
			}
			unsaved.set(file, saveSync)
			timer ??= setTimeout(saveSync, SAVE_DELAY_MS)
			// Never keeps the process alive: the exit hook saves what is left
			timer.unref()
		},
		save: saveSync,
	}
}
