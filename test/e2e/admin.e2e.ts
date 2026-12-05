import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

const login = async (page: Page) => {
	await page.goto('/admin')
	const email = page.locator('input[name="email"]')
	if (await email.isVisible({ timeout: 3000 }).catch(() => false)) {
		await email.fill('dev@payloadcms.com')
		await page.locator('input[name="password"]').fill('test')
		await page.locator('button[type="submit"]').click()
	}
	await expect(page).not.toHaveURL(/login/, { timeout: 60_000 })
}

type Post = {
	id: number
	title: string
	views: number
}

const posts = async (page: Page, query = ''): Promise<Post[]> =>
	((await (await page.request.get(`/api/posts?limit=100${query}`)).json()) as { docs: Post[] }).docs

const save = async (page: Page) => page.getByRole('button', { exact: true, name: 'Save' }).click()

test.beforeEach(async ({ page }) => {
	await login(page)
})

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
	const [post] = await posts(page, '&where[title][equals]=Weekend notes')
	const res = await page.request.post(`/api/posts/${post!.id}/kv/views/incr`, {
		data: { by: 1000 },
	})
	expect(res.status()).toBe(200)
	expect((await res.json()).value).toBe(1030)
	const like = await page.request.post(`/api/posts/${post!.id}/kv/likes/toggle`)
	expect((await like.json()).value).toBe(true)

	await page.goto('/admin/collections/posts?sort=-views')
	await expect(page.locator('table tbody tr').nth(0)).toContainText('Weekend notes', {
		timeout: 30_000,
	})

	await page.goto(`/admin/collections/posts/${post!.id}`)
	await expect(page.locator('#field-views')).toHaveValue('1030', { timeout: 30_000 })
	await expect(page.locator('#field-views')).toBeDisabled()
})

test('editing a document keeps KV counters and saves kvValue fields', async ({ page }) => {
	const [post] = await posts(page, '&where[title][equals]=Launch day')
	await page.goto(`/admin/collections/posts/${post!.id}`)
	await page.locator('#field-score').fill('77')
	await page.locator('#field-title').fill('Launch day (edited)')
	await save(page)
	await expect(page.getByText(/updated successfully/i).first()).toBeVisible({ timeout: 30_000 })
	const doc = (await (await page.request.get(`/api/posts/${post!.id}`)).json()) as Post & {
		score: number
	}
	expect(doc).toMatchObject({ score: 77, title: 'Launch day (edited)', views: 120 })
})

test('KV-only collection: create, list, edit and delete in the admin', async ({ page }) => {
	await page.goto('/admin/collections/reservations/create')
	await page.locator('#field-code').fill('E2E-1')
	await page.locator('#field-seats').fill('4')
	await save(page)
	await expect(page).toHaveURL(/\/collections\/reservations\/[0-9A-Z]{26}/, { timeout: 30_000 })
	const id = page.url().split('/').pop()!.split('?')[0]!

	await page.goto('/admin/collections/reservations')
	await expect(page.locator('table tbody tr').filter({ hasText: 'E2E-1' })).toHaveCount(1, {
		timeout: 30_000,
	})

	await page.goto(`/admin/collections/reservations/${id}`)
	await expect(page.locator('#field-seats')).toHaveValue('4', { timeout: 30_000 })
	await page.locator('#field-seats').fill('6')
	await save(page)
	await expect(page.getByText(/successfully/i).first()).toBeVisible({ timeout: 30_000 })
	const doc = (await (await page.request.get(`/api/reservations/${id}`)).json()) as {
		expiresAt: string
		seats: number
	}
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
	const [post] = await posts(page, '&where[title][equals]=Counting things fast')
	const patched = await page.request.patch(`/api/posts/${post!.id}`, {
		data: { pinnedReservation: reservation.id },
	})
	expect(patched.status()).toBe(200)
	const deep = (await (await page.request.get(`/api/posts/${post!.id}?depth=1`)).json()) as {
		pinnedReservation: { code: string }
	}
	expect(deep.pinnedReservation.code).toBe('E2E-REF')

	await page.goto(`/admin/collections/posts/${post!.id}`)
	await expect(page.locator('#field-pinnedReservation')).toContainText('E2E-REF', {
		timeout: 30_000,
	})
})
