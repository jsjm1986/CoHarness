/** Actual Gateway model administration, credential discovery and target lifetime. @module */
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'

const databaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
// Each PostgreSQL group owns a fresh process and its own cleanup deadline.
for (const [backend, group] of [
  ['sqlite', undefined],
  ['postgres', 'authority'],
  ['postgres', 'changes'],
  ['postgres', 'late-discovery'],
] as const) {
  const suite = group === undefined ? backend : `${backend}-${group}`
  it.skipIf(backend === 'postgres' && databaseUrl === undefined)(`retains administrator and target authority through ${suite} model settings and quota writes`, async () => {
    const mode = process.env.DSH_EXAMPLE_MODE ?? 'src'
    if (mode !== 'src' && mode !== 'lib') throw new Error('DSH_EXAMPLE_MODE must be src or lib.')
    const root = await mkdtemp(join(tmpdir(), 'model-admin-assembly-'))
    try {
      const result = await promisify(execFile)(process.execPath, [
        ...(mode === 'src' ? ['--import', import.meta.resolve('tsx/esm')] : []),
        fileURLToPath(new URL('./fixtures/model-administration.mjs', import.meta.url)), mode, backend,
        ...(mode === 'lib' && process.env.DSH_GATEWAY_ARTIFACT_ROOT !== undefined ? [process.env.DSH_GATEWAY_ARTIFACT_ROOT] : []),
      ], { cwd: root, timeout: 60_000, killSignal: 'SIGKILL', env: {
        ...process.env, NODE_OPTIONS: undefined, NODE_PATH: undefined,
        DSH_HOME: join(root, '.dsh'), DSH_AGENTS_HOME: join(root, '.agents'), DSH_MANAGED_DATA_MANIFEST: undefined,
        DSH_MODEL_ADMIN_GROUP: group, DSH_MODEL_ADMIN_SCENARIO: undefined,
        TSX_TSCONFIG_PATH: mode === 'src' ? fileURLToPath(new URL('../../tsconfig.json', import.meta.url)) : undefined,
      } })
      await expect(result.stdout).toMatchFileSnapshot(fileURLToPath(new URL(`./expected/projects/model-administration-${suite}.jsonl`, import.meta.url)))
    } finally { await rm(root, { recursive: true, force: true }) }
  }, 70_000)
}
