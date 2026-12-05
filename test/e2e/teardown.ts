import { execFile } from 'node:child_process'

const removeAlias = async (alias: string): Promise<void> =>
	new Promise((resolve) => {
		execFile('portless', ['alias', '--remove', alias], { timeout: 10_000 }, () => {
			// Errors mean the proxy is already gone
			resolve()
		})
	})

/** @description Removes the static portless alias registered by playwright.config.ts. */
export default async function teardown(): Promise<void> {
	const alias = process.env.E2E_PORTLESS_ALIAS
	if (alias) {
		await removeAlias(alias)
	}
}
