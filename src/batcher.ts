import type { KVCommand, KVDriver } from './drivers/types.js'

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
export const MAX_KEYS_PER_COMMAND = 1000

const schedule: (fn: () => void) => void =
	typeof setImmediate === 'function'
		? (fn) => void setImmediate(fn)
		: (fn) => void setTimeout(fn, 0)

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
	private pending = new Map<string, { cmd: KVCommand; waiters: Waiter[] }>()
	private scheduled = false
	public readonly stats: BatcherStats = { batches: 0, commandsIn: 0, commandsOut: 0 }

	public constructor(private readonly driver: KVDriver) {}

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
				schedule(() => void this.flush())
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
		this.stats.batches++
		this.stats.commandsIn += entries.length
		this.stats.commandsOut += units.length
		const chunks: Unit[][] = []
		for (let i = 0; i < units.length; i += MAX_COMMANDS_PER_REQUEST) {
			chunks.push(units.slice(i, i + MAX_COMMANDS_PER_REQUEST))
		}
		await Promise.all(
			chunks.map(async (chunk) => {
				try {
					const results = await this.driver.exec(chunk.map((u) => u.cmd))
					chunk.forEach((u, i) => {
						u.settle(results[i])
					})
				} catch (error) {
					chunk.forEach((u) => {
						u.fail(error)
					})
				}
			}),
		)
	}
}

const settleAll = (waiters: Waiter[], value: unknown) => {
	waiters.forEach((w) => {
		w.resolve(value)
	})
}
const failAll = (waiters: Waiter[], error: unknown) => {
	waiters.forEach((w) => {
		w.reject(error)
	})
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
		switch (cmd[0]) {
			case 'get': {
				gets.push({ key: cmd[1], waiters })
				break
			}
			case 'zscore': {
				add(zscores, cmd[1], cmd[2], waiters)
				break
			}
			case 'zmscore': {
				// Split into per-member waiters, then reassemble
				const [, key, ...members] = cmd
				const results = new Array<unknown>(members.length)
				let remaining = members.length
				const parts = members.map((_, i) => ({
					reject: (e: unknown) => {
						failAll(waiters, e)
					},
					resolve: (v: unknown) => {
						results[i] = v
						if (--remaining === 0) {
							settleAll(waiters, results)
						}
					},
				}))
				if (members.length === 0) {
					settleAll(waiters, [])
				}
				members.forEach((m, i) => {
					add(zscores, key, m, [parts[i]!])
				})
				break
			}
			case 'sismember': {
				add(sismembers, cmd[1], cmd[2], waiters)
				break
			}
			default: {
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
					chunk.forEach((g) => {
						failAll(g.waiters, e)
					})
				},
				settle: (r) => {
					chunk.forEach((g, j) => {
						settleAll(g.waiters, (r as unknown[] | null)?.[j] ?? null)
					})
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
						chunk.forEach((m) => {
							failAll(byMember.get(m)!, e)
						})
					},
					settle: (r) => {
						chunk.forEach((m, j) => {
							settleAll(byMember.get(m)!, normalize((r as unknown[] | null)?.[j] ?? null))
						})
					},
				})
			}
		}
	}
	multi(zscores, 'zmscore', (v) => (v === null || v === undefined ? null : Number(v)))
	multi(sismembers, 'smismember', (v) => Number(v ?? 0))
	return units
}
