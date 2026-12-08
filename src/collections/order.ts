import type { KVCommand } from '../drivers/types.js'
import { toNumber } from '../drivers/types.js'
import { defined } from '../utils/invariant.js'
import { coerce, compare } from './coerce.js'
import { chunk } from './commands.js'
import type { StoreContext } from './context.js'
import { resolveFieldInfo } from './where.js'

type Scores = (null | number)[]

/** @description ZMSCORE results, one score (or null) per member. */
const toScores = (row: unknown[]): Scores => row.map((v) => toNumber(v))

const notExpired = (expiry: null | number | undefined, now: number) =>
	expiry === null || (expiry !== undefined && expiry > now)

/**
 * @description Ids that exist (are in the `all` index — id lists in a where come straight from the operand)
 * and have not expired. One pipeline.
 */
export const alive = async (ctx: StoreContext, ids: string[]): Promise<string[]> => {
	if (ids.length === 0) {
		return ids
	}
	const withTTL = Boolean(ctx.options.ttl)
	const exists: Scores = []
	const expiries: Scores = []
	const cmds: KVCommand[] = []
	// Where each command's scores go, in command order
	const targets: Scores[] = []
	for (const part of chunk(ids, 1000)) {
		cmds.push(['zmscore', ctx.keys.all(ctx.slug), ...part])
		targets.push(exists)
		if (withTTL) {
			cmds.push(['zmscore', ctx.keys.expiry(ctx.slug), ...part])
			targets.push(expiries)
		}
	}
	const results = (await ctx.driver.exec(cmds)) as unknown[][]
	for (const [r, target] of targets.entries()) {
		target.push(...toScores(results[r] ?? []))
	}
	const now = Date.now()
	return ids.filter((_, i) => exists[i] !== null && (!withTTL || notExpired(expiries[i], now)))
}

/**
 * @description The sorted set holding sort scores for `path`, or `'id'` for id ordering, or
 * undefined.
 */
export const sortSource = (ctx: StoreContext, path: string): string | undefined => {
	if (path === 'createdAt') {
		return ctx.keys.all(ctx.slug)
	}
	if (path === 'id') {
		return 'id'
	}
	if (ctx.options.indexes.some((i) => i.field === path && i.type === 'range')) {
		return ctx.keys.range(ctx.slug, path)
	}
	return undefined
}

/** @description Existence, expiry and sort scores of `all`, from one pipeline. */
const indexScores = async (
	ctx: StoreContext,
	all: string[],
	source: string,
): Promise<{ exists: Scores; expiries: Scores; scores: Scores }> => {
	const cmds: KVCommand[] = []
	const chunks = chunk(all, 1000)
	const withTTL = Boolean(ctx.options.ttl)
	const allKey = ctx.keys.all(ctx.slug)
	const separateScores = source !== 'id' && source !== allKey
	for (const part of chunks) {
		// Existence (and createdAt scores)
		cmds.push(['zmscore', allKey, ...part])
		if (withTTL) {
			cmds.push(['zmscore', ctx.keys.expiry(ctx.slug), ...part])
		}
		if (separateScores) {
			cmds.push(['zmscore', source, ...part])
		}
	}
	const rows = ((await ctx.driver.exec(cmds)) as unknown[][]).values()
	const exists: Scores = []
	const expiries: Scores = []
	const scores: Scores = []
	for (const part of chunks) {
		const nulls = () => part.map(() => null)
		const created = toScores(rows.next().value ?? nulls())
		exists.push(...created)
		if (withTTL) {
			expiries.push(...toScores(rows.next().value ?? nulls()))
		}
		if (separateScores) {
			scores.push(...toScores(rows.next().value ?? nulls()))
		} else if (source === allKey) {
			scores.push(...created)
		}
	}
	return { exists, expiries, scores }
}

const byScore =
	(desc: boolean) =>
	(a: { id: string; score: null | number }, b: { id: string; score: null | number }) => {
		if (a.score === b.score) {
			return b.id.localeCompare(a.id)
		}
		if (a.score === null) {
			return 1
		}
		if (b.score === null) {
			return -1
		}
		return desc ? b.score - a.score : a.score - b.score
	}

/**
 * @description Drops expired ids and orders the rest by index scores (nulls last, ties by id desc — the same
 * order as sortDocs). Expiry and sort scores come from one pipeline.
 */
export const orderByIndex = async (
	ctx: StoreContext,
	all: string[],
	path: string,
	desc: boolean,
): Promise<string[]> => {
	const source = defined(sortSource(ctx, path), `sort source of "${path}"`)
	const { exists, expiries, scores } = await indexScores(ctx, all, source)
	const withTTL = Boolean(ctx.options.ttl)
	const now = Date.now()
	const live = all
		.map((id, i) => ({ i, id }))
		.filter(({ i }) => exists[i] !== null && (!withTTL || notExpired(expiries[i], now)))
	if (source === 'id') {
		// As sortDocs: numeric when the collection's id field is a number
		const { type } = resolveFieldInfo(ctx.fields, 'id')
		return live
			.map((x) => x.id)
			.toSorted((a, b) => compare(coerce(desc ? b : a, type), coerce(desc ? a : b, type)))
	}
	return live
		.map(({ i, id }) => ({ id, score: scores[i] ?? null }))
		.toSorted(byScore(desc))
		.map((x) => x.id)
}
