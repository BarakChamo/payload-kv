export type Paginated<T> = {
	docs: T[]
	hasNextPage: boolean
	hasPrevPage: boolean
	limit: number
	nextPage: null | number
	page: number
	pagingCounter: number
	prevPage: null | number
	totalDocs: number
	totalPages: number
}

/**
 * @description Up to this many candidates (or twice the page size, if larger), loading the candidates directly
 * (one MGET) beats sorting by index scores first (ZMSCORE, then MGET of the page).
 */
const DIRECT_LOAD_THRESHOLD = 10
export const directLoad = (candidates: number, limit: number) =>
	candidates <= Math.max(DIRECT_LOAD_THRESHOLD, limit * 2)

export const paginate = <T>(
	all: T[],
	total: number,
	limitArg: number | undefined,
	pageArg: number | undefined,
	pagination: boolean | undefined,
	sliced = false,
): Paginated<T> => {
	const usePagination = pagination !== false && limitArg !== 0
	const limit = usePagination ? (limitArg ?? 10) : total
	const page = usePagination ? Math.max(1, pageArg ?? 1) : 1
	// As Payload: `pagination: false` still honors a limit, and then counts only the returned documents
	const window = usePagination
		? all.slice((page - 1) * limit, page * limit)
		: all.slice(0, limitArg === 0 ? undefined : limitArg)
	const docs = sliced ? all : window
	const totalPages = usePagination ? Math.max(1, Math.ceil(total / Math.max(1, limit))) : 1
	return {
		docs,
		hasNextPage: page < totalPages,
		hasPrevPage: page > 1,
		limit: usePagination ? limit : (limitArg ?? 0),
		nextPage: page < totalPages ? page + 1 : null,
		page,
		pagingCounter: (page - 1) * limit + 1,
		prevPage: page > 1 ? page - 1 : null,
		totalDocs: usePagination ? total : docs.length,
		totalPages,
	}
}
