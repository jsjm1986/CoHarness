/** PowerShell queue cancellation and command closure use independent lifetimes. */
import { EventEmitter, getEventListeners } from 'node:events'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { isDeadlineKilledCommand, runWindowsShellProbe } from '../src/child-command.ts'

const execute = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async () => {
  const { promisify } = await import('node:util')
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) }
})
vi.mock('../src/windows-system-executable.ts', () => ({ windowsSystemExecutable: () => 'fixture-powershell' }))
afterEach(() => { execute.mockReset() })

it('distinguishes output exhaustion from a deadline even when the child was killed', () => {
  expect(isDeadlineKilledCommand({ killed: true, code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })).toBe(false)
  expect(isDeadlineKilledCommand({ killed: true, code: null, signal: 'SIGKILL' })).toBe(true)
})

function command(failure?: Error) {
  const child = Object.assign(new EventEmitter(), { pid: 41, kill: vi.fn() })
  let finish!: () => void
  const operation = new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    finish = () => failure === undefined ? resolve({ stdout: 'done', stderr: '' }) : reject(failure)
  })
  return { request: Object.assign(operation, { child }), child, finish, close: () => child.emit('close') }
}

it('rejects a queued cancellation immediately and keeps the following probe serialized', async () => {
  const first = command(), last = command()
  execute.mockReturnValueOnce(first.request).mockReturnValueOnce(last.request)
  const controller = new AbortController(), reason = new Error('request cancelled')
  const active = runWindowsShellProbe(['first'], 500)
  await nextTurn()
  let rejection: unknown
  const cancelled = runWindowsShellProbe(['cancelled'], 500, controller.signal).catch((error: unknown) => { rejection = error })
  const following = runWindowsShellProbe(['last'], 500)
  controller.abort(reason)
  await nextTurn()
  const earlyFailure = rejection
  expect(execute).toHaveBeenCalledTimes(1)
  expect(first.child.kill).not.toHaveBeenCalled()
  first.finish()
  first.close()
  await active
  await cancelled
  await nextTurn()
  last.finish()
  last.close()
  await expect(following).resolves.toMatchObject({ stdout: 'done' })
  expect(earlyFailure).toBe(reason)
  expect(execute.mock.calls.map(call => call[1])).toEqual([['first'], ['last']])
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
})

it('waits for an already running command to close before rejecting its cancellation', async () => {
  const active = command()
  execute.mockReturnValueOnce(active.request)
  const controller = new AbortController(), reason = new Error('running command cancelled')
  let rejection: unknown
  const probe = runWindowsShellProbe(['running'], 500, controller.signal).catch((error: unknown) => { rejection = error })
  await nextTurn()
  controller.abort(reason)
  active.finish()
  await nextTurn()
  expect(rejection).toBeUndefined()
  expect(active.child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
  active.close()
  await probe
  expect(rejection).toBe(reason)
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  await expect(runWindowsShellProbe(['already cancelled'], 500, controller.signal)).rejects.toBe(reason)
  expect(execute).toHaveBeenCalledTimes(1)
})

it('holds the queue through one cold-start retry and releases it after failure', async () => {
  const failure = new Error('CouldNotAutoloadMatchingModule')
  const initial = command(failure), retry = command(failure), following = command()
  execute.mockReturnValueOnce(initial.request).mockReturnValueOnce(retry.request).mockReturnValueOnce(following.request)
  const probe = expect(runWindowsShellProbe(['retry'], 500)).rejects.toBe(failure)
  const next = runWindowsShellProbe(['after'], 500)
  for (const attempt of [initial, retry, following]) {
    await nextTurn()
    attempt.finish()
    attempt.close()
  }
  await probe
  await expect(next).resolves.toMatchObject({ stdout: 'done' })
  expect(execute.mock.calls.map(call => call[1])).toEqual([['retry'], ['retry'], ['after']])
})
