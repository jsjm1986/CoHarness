/** A durable browser prompt through the shipped headless Loader and a second cold Host. */
import { fileURLToPath } from 'node:url'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { expect, it } from 'vitest'

it('preserves a foreground workflow fault and lists its browser conversation after restart', async () => {
  const driver = fileURLToPath(new URL('./fixtures/workflow-draft-driver.ts', import.meta.url))
  const result = await runLoaderSmoke({
    label: 'foreground workflow fault', tempDirPrefix: 'dsh-workflow-draft-',
    binScript: driver, libBinScript: driver,
    configPath: fileURLToPath(new URL('../../../examples/headless-agent/cordis.yml', import.meta.url)),
    tsconfigPath: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)), sourceImport: 'tsx/esm',
  })
  expect(result.stdout).toBe('workflow error\ntool failure with primary and cleanup diagnostics\nvisible browser-task\n')
}, LOADER_SMOKE_TEST_TIMEOUT_MS)
