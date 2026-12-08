import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

import { defined } from '../../src/utils/invariant.js'

const login = async (page: Page) => {
	await page.goto('/admin')
	const email = page.locator('input[name="email"]')
	const loginForm = await email
		.waitFor({ state: 'visible', timeout: 3000 })
		.then(() => true)
		.catch(() => false)
	if (loginForm) {
		await email.fill('dev@payloadcms.com')
		await page.locator('input[name="password"]').fill('test')
		await page.locator('button[type="submit"]').click()
	}
	await expect(page).not.toHaveURL(/login/u, { timeout: 60_000 })
}

type Post = {
	id: number
	title: string
	views: number
}

const getJSON = async <T>(page: Page, url: string): Promise<T> => {
	const res = await page.request.get(url)
	const body = (await res.json()) as T
	return body
}

const posts = async (page: Page, query = ''): Promise<Post[]> => {
	const { docs } = await getJSON<{ docs: Post[] }>(page, `/api/posts?limit=100${query}`)
	return docs
}

/** @description The one seeded post with this title. */
const postTitled = async (page: Page, title: string): Promise<Post> => {
	const [post] = await posts(page, `&where[title][equals]=${title}`)
	return defined(post, `seeded post "${title}"`)
}

const save = async (page: Page) => page.getByRole('button', { exact: true, name: 'Save' }).click()

test.beforeEach(async ({ page }) => {
	await login(page)
})

// @lat: [[tests#Admin UI and benchmark#Admin UI]]
test('posts list shows KV counters and sorts by them', async ({ page }) => {
	await page.goto('/admin/collections/posts?sort=-views')
	const rows = page.locator('table tbody tr')
	await expect(rows).toHaveCount(3, { timeout: 60_000 })
	await expect(rows.nth(0)).toContainText('Counting things fast')
	await expect(rows.nth(0)).toContainText('450')
	await expect(rows.nth(2)).toContainText('Weekend notes')

	await page.goto('/admin/collections/posts?sort=views')
	await expect(page.locator('table tbody tr').nth(0)).toContainText('Weekend notes')
})

test('atomic REST operations from the browser session are reflected in the admin', async ({
	page,
}) => {
	const post = await postTitled(page, 'Weekend notes')
	const res = await page.request.post(`/api/posts/${post.id}/kv/views/incr`, {
		data: { by: 1000 },
	})
	expect(res.status()).toBe(200)
	const incremented = (await res.json()) as { value: unknown }
	expect(incremented.value).toBe(1030)
	const like = await page.request.post(`/api/posts/${post.id}/kv/likes/toggle`)
	const toggled = (await like.json()) as { value: unknown }
	expect(toggled.value).toBe(true)

	await page.goto('/admin/collections/posts?sort=-views')
	await expect(page.locator('table tbody tr').nth(0)).toContainText('Weekend notes', {
		timeout: 30_000,
	})

	await page.goto(`/admin/collections/posts/${post.id}`)
	await expect(page.locator('#field-views')).toHaveValue('1030', { timeout: 30_000 })
	await expect(page.locator('#field-views')).toBeDisabled()
})

test('editing a document keeps KV counters and saves kvValue fields', async ({ page }) => {
	const post = await postTitled(page, 'Launch day')
	await page.goto(`/admin/collections/posts/${post.id}`)
	await page.locator('#field-score').fill('77')
	await page.locator('#field-title').fill('Launch day (edited)')
	await save(page)
	await expect(page.getByText(/updated successfully/iu).first()).toBeVisible({ timeout: 30_000 })
	const doc = await getJSON<Post & { score: number }>(page, `/api/posts/${post.id}`)
	expect(doc).toMatchObject({ score: 77, title: 'Launch day (edited)', views: 120 })
})

test('KV-only collection: create, list, edit and delete in the admin', async ({ page }) => {
	await page.goto('/admin/collections/reservations/create')
	await page.locator('#field-code').fill('E2E-1')
	await page.locator('#field-seats').fill('4')
	await save(page)
	await expect(page).toHaveURL(/\/collections\/reservations\/[0-9A-Z]{26}/u, { timeout: 30_000 })
	const id = defined(new URL(page.url()).pathname.split('/').pop(), 'reservation id in the URL')

	await page.goto('/admin/collections/reservations')
	await expect(page.locator('table tbody tr').filter({ hasText: 'E2E-1' })).toHaveCount(1, {
		timeout: 30_000,
	})

	await page.goto(`/admin/collections/reservations/${id}`)
	await expect(page.locator('#field-seats')).toHaveValue('4', { timeout: 30_000 })
	await page.locator('#field-seats').fill('6')
	await save(page)
	await expect(page.getByText(/successfully/iu).first()).toBeVisible({ timeout: 30_000 })
	const doc = await getJSON<{ expiresAt: string; seats: number }>(page, `/api/reservations/${id}`)
	expect(doc.seats).toBe(6)
	expect(Date.parse(doc.expiresAt)).toBeGreaterThan(Date.now())

	const del = await page.request.delete(`/api/reservations/${id}`)
	expect(del.status()).toBe(200)
	await page.goto('/admin/collections/reservations')
	await expect(page.locator('table tbody tr').filter({ hasText: 'E2E-1' })).toHaveCount(0, {
		timeout: 30_000,
	})
})

test('kvRef: a database document points at a KV document and populates', async ({ page }) => {
	const created = await page.request.post('/api/reservations', {
		data: { code: 'E2E-REF', seats: 2 },
	})
	expect(created.status()).toBe(201)
	const { doc: reservation } = (await created.json()) as { doc: { id: string } }
	const post = await postTitled(page, 'Counting things fast')
	const patched = await page.request.patch(`/api/posts/${post.id}`, {
		data: { pinnedReservation: reservation.id },
	})
	expect(patched.status()).toBe(200)
	const deep = await getJSON<{ pinnedReservation: { code: string } }>(
		page,
		`/api/posts/${post.id}?depth=1`,
	)
	expect(deep.pinnedReservation.code).toBe('E2E-REF')

	await page.goto(`/admin/collections/posts/${post.id}`)
	await expect(page.locator('#field-pinnedReservation')).toContainText('E2E-REF', {
		timeout: 30_000,
	})
})
