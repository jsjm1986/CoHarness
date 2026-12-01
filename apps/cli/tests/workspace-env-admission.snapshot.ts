/** Keyless startup refusal through the user-facing CLI. */
import { spawnSync } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { resolveExampleMode } from '@deepseek-ai/dsh-loader-smoke'

it('reports a supervisor setting in the invoking directory before booting headless', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'dsh-env-admission-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const cwd = await realpath(scratch)
  const dotenv = join(cwd, '.env')
  await writeFile(dotenv, 'HGW_RECOVERY_POLICY_FILE=/var/lib/service/policy.json\n')
  const source = resolveExampleMode() === 'src'
  const bin = fileURLToPath(new URL(source ? '../src/bin.ts' : '../lib/bin.js', import.meta.url))
  const result = spawnSync(process.execPath, [
    ...source ? ['--import', import.meta.resolve('tsx/esm')] : [],
    bin, '--profile', 'headless', 'Reply with ready.',
  ], {
    cwd,
    env: {
      ...process.env, DSH_HOME: join(cwd, 'harness-home'), DSH_TELEMETRY_DISABLED: '1',
      ...source ? { TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.json', import.meta.url)) } : {},
    },
    encoding: 'utf8', timeout: 30_000,
  })
  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()
  expect(result.status).toBe(1)
  expect(result.stdout).toBe('')
  const diagnostic = result.stderr.split(/\r?\n/u).find(line => line.startsWith('Error: dsh:'))
  expect(diagnostic?.replace(dotenv, '<workspace>/.env')).toMatchInlineSnapshot(
    '"Error: dsh: <workspace>/.env sets \"HGW_RECOVERY_POLICY_FILE\", which only the launching environment may set (it decides how this process starts, where its code and instructions load from, or how it reaches the network); export HGW_RECOVERY_POLICY_FILE instead of putting it in a .env file"',
  )
})
