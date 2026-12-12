/** Direct execution owns the selector while packaged callers supply it after import. */
import { afterEach, expect, it, vi } from 'vitest'
import { startRunnerEntry, SUBPROCESS_RUNNER_ENV, WINDOWS_RUNNER_SELECTION } from '../src/runner-launch.ts'
import { reportSpawnRunnerFailure, runSpawnRunner } from '../src/spawn-runner.ts'

vi.mock('../src/spawn-runner.ts', () => ({
  runSpawnRunner: vi.fn(),
  reportSpawnRunnerFailure: vi.fn(),
}))

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})

it('leaves the environment and target untouched when a packaged host imports the runner', async () => {
  vi.resetModules()
  vi.stubEnv(SUBPROCESS_RUNNER_ENV, WINDOWS_RUNNER_SELECTION)
  await import('../src/bin.ts')
  expect(process.env[SUBPROCESS_RUNNER_ENV]).toBe(WINDOWS_RUNNER_SELECTION)
  expect(runSpawnRunner).not.toHaveBeenCalled()
})

it('returns exit code 127 when a directly invoked runner has no selection', () => {
  const host = { env: {}, exitCode: undefined }
  const run = vi.fn<() => Promise<void>>()
  startRunnerEntry(true, host, run)
  expect(host.exitCode).toBe(127)
  expect(run).not.toHaveBeenCalled()
})

it('removes the selector from the environment before starting the runner', () => {
  const host = { env: { [SUBPROCESS_RUNNER_ENV]: WINDOWS_RUNNER_SELECTION }, exitCode: undefined }
  const run = vi.fn((selection: string) => {
    expect(host.env).not.toHaveProperty(SUBPROCESS_RUNNER_ENV)
    expect(selection).toBe(WINDOWS_RUNNER_SELECTION)
    return Promise.resolve()
  })
  startRunnerEntry(true, host, run)
  expect(run).toHaveBeenCalledOnce()
  expect(host.exitCode).toBeUndefined()
})

it('forwards the delimiter and literal target arguments from the packaged host', async () => {
  const { runSelectedSubprocessRunner } = await import('../src/bin.ts')
  const argv = process.argv
  const target = ['--', 'fixture.exe', 'two words']
  try {
    process.argv = [process.execPath, 'runner.js', ...target]
    await runSelectedSubprocessRunner(WINDOWS_RUNNER_SELECTION)
    expect(runSpawnRunner).toHaveBeenCalledExactlyOnceWith(WINDOWS_RUNNER_SELECTION, target)
    expect(reportSpawnRunnerFailure).not.toHaveBeenCalled()
  } finally {
    process.argv = argv
  }
})

it('reports a packaged startup failure with the original selector and error', async () => {
  const { runSelectedSubprocessRunner } = await import('../src/bin.ts')
  const failure = new Error('fixture startup failed')
  vi.mocked(runSpawnRunner).mockRejectedValueOnce(failure)
  await runSelectedSubprocessRunner('fixture-request')
  expect(reportSpawnRunnerFailure).toHaveBeenCalledExactlyOnceWith('fixture-request', failure)
})
