/** Project model read publication through real Gateway HTTP and PostgreSQL. @module */
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'

const databaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
it.skipIf(databaseUrl === undefined)('publishes project model data with current account, ownership and exact computer authority', async () => {
  const mode = process.env.DSH_EXAMPLE_MODE ?? 'src'
  if (mode !== 'src' && mode !== 'lib') throw new Error('DSH_EXAMPLE_MODE must be src or lib.')
  const root = await mkdtemp(join(tmpdir(), 'project-model-read-assembly-'))
  try {
    let result: { stdout: string; stderr: string }
    try {
      result = await promisify(execFile)(process.execPath, [
        ...(mode === 'src' ? ['--import', import.meta.resolve('tsx/esm')] : []),
        fileURLToPath(new URL('./fixtures/project-model-read.mjs', import.meta.url)), mode,
        ...(mode === 'lib' && process.env.DSH_GATEWAY_ARTIFACT_ROOT !== undefined ? [process.env.DSH_GATEWAY_ARTIFACT_ROOT] : []),
      ], { cwd: root, timeout: 120_000, killSignal: 'SIGKILL', env: {
        ...process.env, NODE_OPTIONS: undefined, NODE_PATH: undefined,
        DSH_HOME: join(root, '.dsh'), DSH_AGENTS_HOME: join(root, '.agents'), DSH_MANAGED_DATA_MANIFEST: undefined,
        TSX_TSCONFIG_PATH: mode === 'src' ? fileURLToPath(new URL('../../tsconfig.json', import.meta.url)) : undefined,
      } })
    } catch (error) {
      const details = error instanceof Error && typeof error === 'object' ? error as Error & {
        code?: unknown; signal?: unknown; killed?: unknown; stdout?: unknown; stderr?: unknown
      } : undefined
      throw new Error(
        `project-model-read fixture failed (code=${String(details?.code)}, signal=${String(details?.signal)}, killed=${String(details?.killed)})\n`
        + `stdout:\n${String(details?.stdout ?? '').trim()}\n`
        + `stderr:\n${String(details?.stderr ?? '').trim()}`,
        { cause: error },
      )
    }
    await expect(result.stdout).toMatchFileSnapshot(fileURLToPath(new URL('./expected/projects/model-read-publication.jsonl', import.meta.url)))
  } finally { await rm(root, { recursive: true, force: true }) }
}, 150_000)
