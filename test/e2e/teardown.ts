import { execFileSync } from 'node:child_process'

/** @description Removes the static portless alias registered by playwright.config.ts. */
export default function teardown() {
	const alias = process.env.E2E_PORTLESS_ALIAS
	if (!alias) {
		return
	}
	try {
		execFileSync('portless', ['alias', '--remove', alias], { stdio: 'ignore', timeout: 10_000 })
	} catch {
		// Proxy already gone
	}
}
