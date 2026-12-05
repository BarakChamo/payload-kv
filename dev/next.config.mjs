import { withPayload } from '@payloadcms/next/withPayload'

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
	serverExternalPackages: ['mongodb-memory-server', 'embedded-postgres', 'miniflare'],
}

export default withPayload(nextConfig, { devBundleServerPackages: false })
