/** The one Web scenario that needs the Gateway's PostgreSQL schema. */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

/** Dedicated serial owner, relative to the repository root. */
export const handoffFile = 'apps/web/tests/project-handoff-postgres.e2e.ts'

/**
 * @param parent - Environment of the Web runner.
 * @returns A copy without either local or runner-owned handoff database settings.
 */
export function webChildEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...parent }
  delete env.HGW_TEST_DATABASE_URL
  delete env.DSH_WEB_HANDOFF_DATABASE_URL
  return env
}

/**
 * Vitest can report a successful file with every case skipped.
 * @param root - Web runner working directory.
 * @param text - Dedicated JSON report from this invocation.
 * @returns Number of passing cases for the selected file.
 * @throws If any case was skipped, failed or belongs to a different file.
 */
export function assertHandoffReport(root: string, text: string): number {
  const report: unknown = JSON.parse(text)
  const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
  const files: unknown = record(report) && report.testResults
  const file: unknown = Array.isArray(files) && files.length === 1 && files[0]
  const cases: unknown = record(file) && file.assertionResults
  if (!record(report) || report.success !== true || report.numFailedTests !== 0 || report.numPendingTests !== 0
    || report.numTodoTests !== 0 || !record(file) || file.status !== 'passed' || file.name !== resolve(root, handoffFile)
    || !Array.isArray(cases) || cases.length === 0 || report.numTotalTests !== cases.length || report.numPassedTests !== cases.length
    || !cases.every((item: unknown) => record(item) && item.status === 'passed')) {
    throw new Error('Project handoff requires a passing result for every case in ' + handoffFile)
  }
  return cases.length
}

const execute = promisify(execFile)

/**
 * Run one CI child against a private, socket-only cluster. A developer-supplied test URI stays local.
 * @param root - Repository root passed to Vitest.
 * @param run - Start the one file with its own environment and await process close.
 * @param signal - Cancel further startup steps and the browser child while allowing database shutdown.
 * @returns The child exit code, after checking the report for a successful process.
 */
export async function runProjectHandoff(
  root: string,
  run: (environment: NodeJS.ProcessEnv, extra: string[]) => Promise<number>,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted()
  const env = webChildEnvironment(process.env)
  if (!process.env.CI && !process.env.GITHUB_ACTIONS) {
    if (process.env.HGW_TEST_DATABASE_URL) env.HGW_TEST_DATABASE_URL = process.env.HGW_TEST_DATABASE_URL
    return run(env, [])
  }

  // Never reuse a runner's database, service file, default port or user-supplied connection options.
  // pg_ctl detaches the server. Preserve the runner's tracking marker for forced job termination.
  const pgEnv = { PATH: process.env.PATH, LC_ALL: 'C', RUNNER_TRACKING_ID: process.env.RUNNER_TRACKING_ID }
  const bin = process.env.HGW_TEST_PG_BINDIR ?? (await execute('pg_config', ['--bindir'], { env: pgEnv })).stdout.trim()
  if (!isAbsolute(bin)) throw new Error('Project handoff requires an absolute PostgreSQL binary directory')
  const pg = (tool: string, args: string[]) => execute(join(bin, tool), args, { env: pgEnv })
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'dsh-pg-'))
  const data = join(directory, 'data')
  const report = join(directory, 'vitest.json')
  try {
    const username = userInfo().username
    signal?.throwIfAborted()
    await pg('initdb', ['-D', data, '--username', username, '--auth-local=peer', '--auth-host=reject',
      '--no-locale', '--encoding=UTF8', '--wal-segsize=1'])
    const socket = directory.replaceAll('\\', '\\\\').replaceAll("'", "''")
    await appendFile(join(data, 'postgresql.conf'), [
      '', "listen_addresses = ''", `unix_socket_directories = '${socket}'`, 'unix_socket_permissions = 0700',
      'shared_buffers = 16MB', 'max_connections = 22', 'max_locks_per_transaction = 128', 'max_wal_size = 24MB', 'min_wal_size = 2MB', '',
    ].join('\n'))
    signal?.throwIfAborted()
    await pg('pg_ctl', ['-w', '-D', data, '-l', join(directory, 'postgres.log'), 'start'])
    const database = 'hgw_handoff_test'
    signal?.throwIfAborted()
    await pg('createdb', ['-h', directory, '-p', '5432', '-U', username, '--no-password', '--maintenance-db=postgres', database])
    const url = new URL(`postgresql://localhost:5432/${database}`)
    url.username = username
    url.searchParams.set('host', directory)
    env.DSH_WEB_HANDOFF_DATABASE_URL = url.href
    signal?.throwIfAborted()
    const status = await run(env, ['--reporter=default', '--reporter=json', `--outputFile.json=${report}`])
    signal?.throwIfAborted()
    if (status === 0) {
      const passed = assertHandoffReport(root, await readFile(report, 'utf8'))
      console.log(`project handoff: ${passed} passed, 0 skipped in ${handoffFile}`)
    }
    return status
  } finally {
    if (existsSync(join(data, 'postmaster.pid'))) await pg('pg_ctl', ['-w', '-D', data, 'stop', '-m', 'fast'])
    await rm(directory, { recursive: true, force: true })
  }
}
