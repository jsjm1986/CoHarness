/** Managed package commands join native cleanup on every captured response. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { expect, it, vi } from 'vitest'
import { capturePackageProcess, confirmPackageProcessExit, packageProcessArgv } from '../src/package-process.ts'

function processHandle(overrides: Partial<SubprocessHandle> = {}): SubprocessHandle {
  return {
    pid: undefined,
    stdin: undefined, stdout: undefined, stderr: undefined, control: undefined, collected: {},
    done: Promise.resolve({ exitCode: 0, signal: null }),
    terminate: vi.fn(), waitForExit: vi.fn(async () => true), ...overrides,
  }
}

it('passes arguments and exit diagnostics through the Windows shim runner', async () => {
  const argument = 'package@file:path with spaces'
  const command = [process.execPath, '--eval', 'console.log(process.argv[1]); console.error("stderr"); process.exitCode = 23', '--', argument]
  expect(packageProcessArgv(command, { platform: 'win32', packaged: true })).toBe(command)
  const [binary, ...args] = packageProcessArgv(command, { platform: 'win32', packaged: false })
  if (binary === undefined) throw new Error('missing fixture executable')
  await expect(promisify(execFile)(binary, args)).rejects.toMatchObject({
    code: 23, stdout: `${argument}\n`, stderr: 'stderr\n',
  })
})

it('returns a timed-out capture only after observing the managed range', async () => {
  const deadline = new AbortController()
  const terminate = vi.fn()
  const waitForExit = vi.fn(async () => true)
  const child = processHandle({
    done: Promise.resolve({ exitCode: null, signal: 'SIGTERM' }),
    collected: { stderr: { readFrom: () => ({ text: 'stderr', nextOffset: 6, lossy: false }) } },
    terminate, waitForExit,
  })
  const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  try {
    const captured = await capturePackageProcess(async () => { deadline.abort(); return child }, ['pnpm'], {
      cwd: process.cwd(), timeoutMs: 10,
    })
    expect(captured).toMatchObject({ exitCode: null, stdout: '', stderr: 'stderr', timedOut: true })
    expect(terminate).toHaveBeenCalledOnce()
    expect(waitForExit).toHaveBeenCalledOnce()
  } finally { timer.mockRestore() }
})

it('preserves a native cleanup failure instead of treating it as an empty response', async () => {
  const original = new Error('fixture could not observe the range')
  const terminate = vi.fn()
  const child = processHandle({ terminate, waitForExit: vi.fn(async () => { throw original }) })
  await expect(confirmPackageProcessExit(child)).rejects.toMatchObject({ message: 'Package process cleanup is incomplete', cause: original })
  expect(terminate).toHaveBeenCalledOnce()
})

it.each(['stdout', 'stderr'])('refuses truncated %s while confirming process exit', async (stream) => {
  const waitForExit = vi.fn(async () => true)
  const child = processHandle({ waitForExit, collected: {
    [stream]: { readFrom: () => ({ text: 'partial', nextOffset: 100, lossy: true }) },
  } })
  await expect(capturePackageProcess(async () => child, ['pnpm'], { cwd: process.cwd() }))
    .rejects.toThrow('output exceeded its collection limit')
  expect(waitForExit).toHaveBeenCalledOnce()
})
