import { withPayload } from '@payloadcms/next/withPayload'

// DEV_PLUGIN=dist builds against the published package (dist/, as an app installing it would) instead of src/
const fromDist =
	process.env.DEV_PLUGIN === 'dist'
		? Object.fromEntries(
				['', '/upstash', '/vercel', '/cloudflare', '/memory'].map((sub) => [
					`payload-kv${sub}`,
					`../dist/${sub === '' ? 'index' : `exports${sub}`}.js`,
				]),
			)
		: {}

/** @type { import('next').NextConfig } */
const nextConfig = {
	// Portless serves the dev app at http://payload-kv.localhost (and *.payload-kv.localhost for worktrees)
	allowedDevOrigins: ['payload-kv.localhost', '*.payload-kv.localhost', 'payload-kv-e2e.localhost'],
	/**
	 * @param { { resolve: { extensionAlias?: Record<string, string[]> } } } webpackConfig The webpack
	 *   config Next.js built; only its module resolution is adjusted.
	 */
	webpack: (webpackConfig) => {
		webpackConfig.resolve.extensionAlias = {
			'.cjs': ['.cts', '.cjs'],
			'.js': ['.ts', '.tsx', '.js', '.jsx'],
			'.mjs': ['.mts', '.mjs'],
		}
		return webpackConfig
	},
	turbopack: { resolveAlias: fromDist },
	serverExternalPackages: ['mongodb-memory-server', 'embedded-postgres', 'miniflare'],
}

export default withPayload(nextConfig, { devBundleServerPackages: false })
