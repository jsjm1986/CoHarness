import { availableParallelism } from 'node:os'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'
import { BUILT_BIN_SMOKE_SUITES, KEYLESS_INTEGRATION_E2E_SUITES } from './scripts/keyless-e2e-suites.ts'
import { sourcePlaneAliases, standardDecoratorPlugin, vitestExecArgv } from './vitest.shared.ts'

const sharedPlugins = () => [tsconfigPaths({ projects: ['./tsconfig.base.json'] }), standardDecoratorPlugin()]

/**
 * Keyless integration and built-artifact e2e suites. Runs in keyless CI
 * (`node-24-consumers`) and locally via `pnpm run test:e2e:keyless` without
 * requiring any provider API key.
 */
export default defineConfig({
  test: {
    maxWorkers: Math.min(5, availableParallelism()),
    projects: [
      {
        plugins: sharedPlugins(),
        resolve: { alias: sourcePlaneAliases },
        test: {
          name: 'integration',
          execArgv: vitestExecArgv,
          setupFiles: ['./scripts/test-proxy-environment.ts'],
          include: [...KEYLESS_INTEGRATION_E2E_SUITES],
          testTimeout: 120_000,
          hookTimeout: 30_000,
        },
      },
      {
        plugins: sharedPlugins(),
        resolve: { alias: sourcePlaneAliases },
        test: {
          name: 'built-smoke',
          execArgv: vitestExecArgv,
          setupFiles: ['./scripts/test-proxy-environment.ts'],
          include: [...BUILT_BIN_SMOKE_SUITES],
          testTimeout: 120_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
})
