import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { assertHandoffReport, handoffFile, runProjectHandoff, webChildEnvironment } from './web-handoff-postgres.ts'

describe('project handoff execution evidence', () => {
  const root = resolve(import.meta.dirname, '..')
  const file = resolve(root, 'apps/web/tests/project-handoff-postgres.e2e.ts')
  const passed = { name: file, status: 'passed', assertionResults: [{ status: 'passed' }] }
  const success = {
    success: true, numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    testResults: [passed],
  }

  it('accepts a passing case in the selected file with CRLF report lines', () => {
    expect(handoffFile).toBe('apps/web/tests/project-handoff-postgres.e2e.ts')
    expect(assertHandoffReport(root, JSON.stringify(success, null, 2).replaceAll('\n', '\r\n'))).toBe(1)
  })

  it.each([
    ['no files', { testResults: [] }],
    ['no tests', { numTotalTests: 0, numPassedTests: 0, testResults: [{ ...passed, assertionResults: [] }] }],
    ['another owner', { testResults: [{ ...passed, name: resolve(root, 'apps/web/tests/project-handoff.e2e.ts') }] }],
    ['duplicate file', { testResults: [passed, passed] }],
    ['skipped file', { numPassedTests: 0, numPendingTests: 1, testResults: [{ ...passed, assertionResults: [{ status: 'pending' }] }] }],
    ['one skipped case', { numTotalTests: 2, numPendingTests: 1, testResults: [{ ...passed, assertionResults: [{ status: 'passed' }, { status: 'pending' }] }] }],
    ['failed suite', { testResults: [{ ...passed, status: 'failed' }] }],
    ['failed run', { success: false }],
    ['inconsistent counts', { numPassedTests: 2, numTotalTests: 2 }],
    ['missing assertions', { testResults: [{ name: file, status: 'passed' }] }],
  ] as const)('rejects %s even with process exit zero', (_name, change) => {
    expect(() => assertHandoffReport(root, JSON.stringify({ ...success, ...change }))).toThrow(/handoff/)
  })

  it('refuses incomplete output', () => {
    expect(() => assertHandoffReport(root, '{')).toThrow()
  })

  it('keeps database settings out of other Web children without changing the parent', () => {
    const source = { HGW_TEST_DATABASE_URL: 'unused', DSH_WEB_HANDOFF_DATABASE_URL: 'unused', DSH_SNAPSHOT: 'replay' }
    expect(webChildEnvironment(source)).toEqual({ DSH_SNAPSHOT: 'replay' })
    expect(source.HGW_TEST_DATABASE_URL).toBe('unused')
    expect(source.DSH_WEB_HANDOFF_DATABASE_URL).toBe('unused')
  })
})

describe('handoff child lifecycle', () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each([undefined, 'local-test'])('keeps the explicit local setting %s and child status', async (database) => {
    vi.stubEnv('CI', undefined)
    vi.stubEnv('GITHUB_ACTIONS', undefined)
    vi.stubEnv('HGW_TEST_DATABASE_URL', database)
    vi.stubEnv('DSH_WEB_HANDOFF_DATABASE_URL', 'unrelated')
    const result = await runProjectHandoff(process.cwd(), async (env, args) => {
      expect(env.HGW_TEST_DATABASE_URL).toBe(database)
      expect(env.DSH_WEB_HANDOFF_DATABASE_URL).toBeUndefined()
      expect(args).toEqual([])
      return 17
    })
    expect(result).toBe(17)
  })

  it('refuses cancellation before database setup even with an invalid tool location', async () => {
    vi.stubEnv('CI', '1')
    vi.stubEnv('HGW_TEST_PG_BINDIR', 'invalid')
    const run = vi.fn(async () => 0)
    const reason = new Error('cancelled')
    await expect(runProjectHandoff(process.cwd(), run, AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(run).not.toHaveBeenCalled()
  })
})
