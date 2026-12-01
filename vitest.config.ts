import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  resolve: { tsconfigPaths: true },
  root: dirname,
  test: {
    coverage: {
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.tsx', 'src/exports/**'],
      reporter: ['text', 'html'],
    },
    projects: [
      {
        extends: true,
        test: { name: 'unit', environment: 'node', include: ['test/unit/**/*.test.ts'] },
      },
      {
        extends: true,
        test: {
          name: 'int',
          environment: 'node',
          include: ['test/int/**/*.test.ts', 'examples/**/*.test.ts'],
          hookTimeout: 120_000,
          testTimeout: 60_000,
          fileParallelism: false,
          setupFiles: ['test/helpers/env.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'bench',
          environment: 'node',
          include: ['test/bench/**/*.test.ts'],
          hookTimeout: 600_000,
          testTimeout: 600_000,
          fileParallelism: false,
          setupFiles: ['test/helpers/env.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'live',
          env: { KV_LIVE: '1' },
          environment: 'node',
          include: ['test/live/**/*.test.ts'],
          hookTimeout: 600_000,
          testTimeout: 600_000,
          fileParallelism: false,
          setupFiles: ['test/helpers/env.ts'],
        },
      },
    ],
  },
})
