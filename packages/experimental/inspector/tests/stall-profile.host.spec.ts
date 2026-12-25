/** A second Profiler session disables branch collection for the entire Node isolate. */
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

it('serves a real V8 stall profile privately and drops retained captures on shutdown', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--import', import.meta.resolve('tsx/esm'),
    fileURLToPath(new URL('./fixtures/stall-profile.mjs', import.meta.url)),
  ], {
    timeout: 15_000, killSignal: 'SIGKILL',
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      TSX_TSCONFIG_PATH: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
    },
  })
  expect(stdout).toContain('Private profile verified and released')
}, 20_000)
