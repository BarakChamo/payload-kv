import { withPayload } from '@payloadcms/next/withPayload'

/** @type {import('next').NextConfig} */
const nextConfig = {
  // portless serves the dev app at http://payload-kv.localhost (and *.payload-kv.localhost for worktrees)
  allowedDevOrigins: ['payload-kv.localhost', '*.payload-kv.localhost', 'payload-kv-e2e.localhost'],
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
