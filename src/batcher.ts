import type { KVCommand, KVDriver } from './drivers/types.js'
import { defined } from './utils/invariant.js'

type Waiter = {
	reject: (e: unknown) => void
	resolve: (v: unknown) => void
}

/** @description One command sent to the driver, answering one or more queued reads. */
type Unit = {
	cmd: KVCommand
	settle: (result: unknown) => void
	fail: (error: unknown) => void
}

export type BatcherStats = {
	batches: number
	commandsIn: number
	commandsOut: number
}

/** @description Max commands per request; larger batches are split and sent in parallel. */
export const MAX_COMMANDS_PER_REQUEST = 1000
/** @description Max keys per merged MGET / members per merged ZMSCORE or SMISMEMBER. */
const MAX_KEYS_PER_COMMAND = 1000

const schedule: (fn: () => void) => void =
	typeof setImmediate === 'function'
		? (fn) => {
				setImmediate(fn)
			}
		: (fn) => {
				setTimeout(fn, 0)
			}

const settleAll = (waiters: Waiter[], value: unknown) => {
	for (const w of waiters) {
		w.resolve(value)
	}
}
const failAll = (waiters: Waiter[], error: unknown) => {
	for (const w of waiters) {
		w.reject(error)
	}
}

/**
 * @description One waiter per part of a multi-member read; once every part resolves, `waiters`
 * receive the results in order.
 */
const splitWaiters = (waiters: Waiter[], count: number): Waiter[] => {
	const results = Array.from<unknown>({ length: count })
	let remaining = count
	if (count === 0) {
		settleAll(waiters, [])
	}
	return results.map((_, i) => ({
		reject: (e: unknown) => {
			failAll(waiters, e)
		},
		resolve: (v: unknown) => {
			results[i] = v
			remaining -= 1
			if (remaining === 0) {
				settleAll(waiters, results)
			}
		},
	}))
}

/** @description Merges compatible single-key reads into multi-key commands. */
export const coalesce = (entries: { cmd: KVCommand; waiters: Waiter[] }[]): Unit[] => {
	const units: Unit[] = []
	const gets: { key: string; waiters: Waiter[] }[] = []
	const zscores = new Map<string, Map<string, Waiter[]>>()
	const sismembers = new Map<string, Map<string, Waiter[]>>()

	const add = (
		map: Map<string, Map<string, Waiter[]>>,
		key: string,
		member: string,
		waiters: Waiter[],
	) => {
		const byMember = map.get(key) ?? new Map<string, Waiter[]>()
		byMember.set(member, [...(byMember.get(member) ?? []), ...waiters])
		map.set(key, byMember)
	}

	for (const { cmd, waiters } of entries) {
		if (cmd[0] === 'get') {
			gets.push({ key: cmd[1], waiters })
		} else if (cmd[0] === 'zscore') {
			add(zscores, cmd[1], cmd[2], waiters)
		} else if (cmd[0] === 'zmscore') {
			// Split into per-member waiters, then reassemble
			const [, key, ...members] = cmd
			for (const [i, part] of splitWaiters(waiters, members.length).entries()) {
				add(zscores, key, defined(members[i], 'ZMSCORE member'), [part])
			}
		} else if (cmd[0] === 'sismember') {
			add(sismembers, cmd[1], cmd[2], waiters)
		} else {
			units.push({
				cmd,
				fail: (e) => {
					failAll(waiters, e)
				},
				settle: (r) => {
					settleAll(waiters, r)
				},
			})
		}
	}

	if (gets.length === 1) {
		const [{ key, waiters }] = gets as [{ key: string; waiters: Waiter[] }]
		units.push({
			cmd: ['get', key],
			fail: (e) => {
				failAll(waiters, e)
			},
			settle: (r) => {
				settleAll(waiters, r)
			},
		})
	} else {
		for (let i = 0; i < gets.length; i += MAX_KEYS_PER_COMMAND) {
			const chunk = gets.slice(i, i + MAX_KEYS_PER_COMMAND)
			units.push({
				cmd: ['mget', ...chunk.map((g) => g.key)],
				fail: (e) => {
					for (const g of chunk) {
						failAll(g.waiters, e)
					}
				},
				settle: (r) => {
					for (const [j, g] of chunk.entries()) {
						settleAll(g.waiters, (r as unknown[] | null)?.[j] ?? null)
					}
				},
			})
		}
	}

	const multi = (
		map: Map<string, Map<string, Waiter[]>>,
		op: 'smismember' | 'zmscore',
		normalize: (v: unknown) => unknown,
	) => {
		for (const [key, byMember] of map) {
			const members = [...byMember.keys()]
			for (let i = 0; i < members.length; i += MAX_KEYS_PER_COMMAND) {
				const chunk = members.slice(i, i + MAX_KEYS_PER_COMMAND)
				units.push({
					cmd: [op, key, ...chunk] as KVCommand,
					fail: (e) => {
						for (const m of chunk) {
							failAll(defined(byMember.get(m), 'waiters for a batched member'), e)
						}
					},
					settle: (r) => {
						for (const [j, m] of chunk.entries()) {
							settleAll(
								defined(byMember.get(m), 'waiters for a batched member'),
								normalize((r as unknown[] | null)?.[j] ?? null),
							)
						}
					},
				})
			}
		}
	}
	multi(zscores, 'zmscore', (v) => (v === null || v === undefined ? null : Number(v)))
	multi(sismembers, 'smismember', (v) => Number(v ?? 0))
	return units
}

/**
 * @description Collects the reads issued while Payload resolves an operation and sends them
 * together:
 *
 * - Identical reads are deduplicated (also across concurrent requests in the same tick)
 * - Single-key reads are merged into multi-key commands: GET → MGET, ZSCORE/ZMSCORE on the same key →
 *   one ZMSCORE, SISMEMBER on the same key → SMISMEMBER (fewer commands = fewer billed commands on
 *   Upstash, less work for Redis)
 * - Everything goes out in one pipeline, split into chunks of MAX_COMMANDS_PER_REQUEST sent in
 *   parallel
 *
 * The flush runs on the next macrotask (setImmediate on Node), after every document's afterRead
 * hooks in the current operation have queued their reads.
 */
export class ReadBatcher {
	private readonly driver: KVDriver
	private pending = new Map<string, { cmd: KVCommand; waiters: Waiter[] }>()
	private scheduled = false
	public readonly stats: BatcherStats = { batches: 0, commandsIn: 0, commandsOut: 0 }

	public constructor(driver: KVDriver) {
		this.driver = driver
	}

	public async load(cmd: KVCommand): Promise<unknown> {
		return new Promise((resolve, reject) => {
			const key = JSON.stringify(cmd)
			const entry = this.pending.get(key)
			if (entry) {
				entry.waiters.push({ reject, resolve })
			} else {
				this.pending.set(key, { cmd, waiters: [{ reject, resolve }] })
			}
			if (!this.scheduled) {
				this.scheduled = true
				schedule(() => {
					void this.flush()
				})
			}
		})
	}

	private readonly flush = async () => {
		this.scheduled = false
		const entries = [...this.pending.values()]
		this.pending = new Map()
		if (entries.length === 0) {
			return
		}
		const units = coalesce(entries)
		this.stats.batches += 1
		this.stats.commandsIn += entries.length
		this.stats.commandsOut += units.length
		const chunks: Unit[][] = []
		for (let i = 0; i < units.length; i += MAX_COMMANDS_PER_REQUEST) {
			chunks.push(units.slice(i, i + MAX_COMMANDS_PER_REQUEST))
		}
		await Promise.all(chunks.map(async (chunk) => this.send(chunk)))
	}

	/**
	 * @description Sends a chunk. A driver throws for the whole batch when any one command fails (e.g.
	 * a key holding the wrong type), so a failed multi-command chunk is re-sent one command per
	 * request (reads are safe to repeat) and only the failing command's waiters reject.
	 */
	private async send(chunk: Unit[]): Promise<void> {
		try {
			const results = await this.driver.exec(chunk.map((u) => u.cmd))
			for (const [i, u] of chunk.entries()) {
				u.settle(results[i])
			}
		} catch (error) {
			if (chunk.length > 1) {
				await Promise.all(chunk.map(async (u) => this.send([u])))
				return
			}
			for (const u of chunk) {
				u.fail(error)
			}
		}
	}
}
