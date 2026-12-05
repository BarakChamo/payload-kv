import { defined } from '../../src/utils/invariant.js'
import type { TestContext } from './payload.js'

type DBMethod = (
	args: { collection?: string; limit?: number; where?: unknown } | undefined,
) => unknown

/** @description Database calls recorded by `method:collection`, each with its arguments. */
export type DBCalls = Record<string, { collection?: string; limit?: number; where?: unknown }[]>

const IN_LIST = /"in":\[(?<ids>[^\]]*)\]/u

/**
 * @description Measuring helpers for the efficiency suites, bound to the suite's Payload (read
 * through `context` once setup has run).
 */
export const efficiencyTools = (context: () => TestContext) => {
	/** @description A key under this run's prefix and the current storage version. */
	const P = (s: string) => `${context().prefix}:v1:${s}`

	/** @description Database calls by method:collection while `fn` runs. */
	const dbCalls = async <T>(fn: () => Promise<T>): Promise<{ calls: DBCalls; result: T }> => {
		const db = context().payload.db as unknown as Record<string, DBMethod>
		const calls: DBCalls = {}
		const originals: Record<string, DBMethod> = {}
		for (const m of ['count', 'find', 'findOne', 'updateOne']) {
			const original = defined(db[m], `db.${m}`)
			originals[m] = original
			db[m] = function recorded(this: unknown, args) {
				;(calls[`${m}:${args?.collection}`] ??= []).push(args ?? {})
				return original.call(this, args)
			}
		}
		try {
			const result = await fn()
			return { calls, result }
		} finally {
			Object.assign(db, originals)
		}
	}

	/** @description Keys read by MGET since the last stats reset. */
	const mgetKeys = () =>
		context()
			.stats.commands.filter((c) => c[0] === 'mget')
			.reduce((n, c) => n + c.length - 1, 0)

	/** @description Commands of one kind since the last stats reset (0 when there were none). */
	const opCount = (op: string) => context().stats.byOp[op] ?? 0

	return { P, dbCalls, mgetKeys, opCount }
}

/** @description The calls made for `key` (`method:collection`), none when there were none. */
export const callsFor = (calls: DBCalls, key: string) => calls[key] ?? []

/** @description The length of each `in` list in the `where` of these database calls. */
export const inListSizes = (calls: DBCalls[string]): number[] =>
	calls.map((args) => {
		const ids = IN_LIST.exec(JSON.stringify(args.where ?? {}))?.groups?.ids
		return ids === undefined ? 0 : ids.split(',').length
	})

/** @description The largest `limit` among these database calls (0 when none set one). */
export const largestLimit = (calls: DBCalls[string]): number =>
	Math.max(0, ...calls.map((args) => args.limit ?? 0))

/**
 * @description The comparable form of a query's titles: as returned when the query sorts, sorted
 * otherwise (an unsorted query promises no order).
 */
export const comparableTitles = (query: Record<string, unknown>, titles: string[]): string[] =>
	query.sort ? titles : titles.toSorted()

/**
 * @description Makes the database's next `updateOne` fail once with "database unavailable".
 * Returns a function that restores the original.
 */
export const failNextUpdate = (t: TestContext): (() => void) => {
	const db = t.payload.db as unknown as { updateOne: (a: unknown) => Promise<unknown> }
	const original = db.updateOne
	let failOnce = true
	db.updateOne = async function updateOne(this: unknown, args: unknown) {
		if (failOnce) {
			failOnce = false
			throw new Error('database unavailable')
		}
		return original.call(this, args)
	}
	return () => {
		db.updateOne = original
	}
}
