/** Native allocation probes, exact-generation signalling and whole-slice stop evidence. */
import { constants } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { localLinuxRuntimeCommand, localLinuxRuntimeEmpty, localRuntimeSlice, probeLocalLinuxScope, stopLocalLinuxRuntime } from '../src/local-runtime-linux.ts'
import type { LocalRuntimeOwnerNonce, LocalRuntimeOwnerRecord } from '../src/local-runtime-owner.ts'

const command = vi.hoisted(() => vi.fn())
const write = vi.hoisted(() => vi.fn())
vi.mock('../src/child-command.ts', () => ({ runGatewayChildCommand: command }))
vi.mock('node:fs/promises', () => ({ writeFile: write }))
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeEach(() => { Object.defineProperty(process, 'platform', { ...platform, value: 'linux' }) })
afterEach(() => { Object.defineProperty(process, 'platform', platform); command.mockReset(); write.mockReset() })
const record: LocalRuntimeOwnerRecord = {
  version: 1, nativeRange: 'linux-slice', nonce: '01234567-89ab-4def-8123-0123456789ab' as LocalRuntimeOwnerNonce,
  token: 'a'.repeat(43), bootId: '01234567-89ab-4def-8123-0123456789ab', phase: 'reserved',
  lock: { device: '1', inode: '2' },
  identity: { node: 'node', kind: 'user', ownerId: 1, runtimeKey: 'user-1', generation: 2, credentialHash: 'a'.repeat(64) },
}
const slice = 'dshruntime0123456789ab4def81230123456789ab.slice'
const group = `/user.slice/user-501.slice/user@501.service/${slice}`
function state(tasks: string, active = 'active', load = 'loaded', controlGroup = group) {
  return { stdout: `LoadState=${load}\nActiveState=${active}\nTasksCurrent=${tasks}\nControlGroup=${controlGroup}\n`, stderr: '' }
}

describe('local native Runtime ownership', () => {
  it('selects native containment only after a real literal-argv scope succeeds', async () => {
    command.mockResolvedValue({ stdout: '', stderr: '' })
    expect(await probeLocalLinuxScope(1000)).toBe('literal-option')
    expect(command).toHaveBeenCalledWith('systemd-run', expect.arrayContaining(['--scope', '--expand-environment=no', '--', '/bin/true']), 1000, undefined)
  })

  it('uses the literal scope argv behavior of older systemd versions only after their own successful probe', async () => {
    command.mockRejectedValueOnce({ stderr: "systemd-run: unrecognized option '--expand-environment=no'" }).mockResolvedValueOnce({ stdout: '', stderr: '' })
    expect(await probeLocalLinuxScope(1000)).toBe('literal-default')
    expect(command.mock.calls[1]?.[1]).not.toContain('--expand-environment=no')
  })

  it.each(['old-manager-unavailable', 'manager-unavailable', 'executable-missing'])('retains process-group mode after %s', async kind => {
    if (kind === 'old-manager-unavailable') command.mockRejectedValueOnce({ stderr: "unrecognized option '--expand-environment=no'" })
    command.mockRejectedValue(new Error(kind))
    expect(await probeLocalLinuxScope(1000)).toBeUndefined()
  })

  it('does not launch a native probe on macOS', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
    expect(await probeLocalLinuxScope(1000)).toBeUndefined()
    expect(command).not.toHaveBeenCalled()
  })

  it('refuses an already cancelled probe without running a helper', async () => {
    const signal = AbortSignal.abort(new Error('cancelled before probe'))
    await expect(probeLocalLinuxScope(1000, signal)).rejects.toThrow('cancelled before probe')
    expect(command).not.toHaveBeenCalled()
  })

  it.each([false, true])('propagates cancellation during the actual scope probe, including legacy retry: %s', async legacy => {
    const controller = new AbortController(), reason = new Error('cancelled during probe')
    if (legacy) command.mockRejectedValueOnce({ stderr: "unrecognized option '--expand-environment=no'" })
    command.mockImplementationOnce(() => { controller.abort(reason); return Promise.reject(new Error('native child cancelled')) })
    await expect(probeLocalLinuxScope(1000, controller.signal)).rejects.toBe(reason)
    expect(command).toHaveBeenLastCalledWith('systemd-run', expect.any(Array), 1000, controller.signal)
  })

  it('derives a PID-independent slice and preserves every literal Runtime argument', () => {
    expect(localRuntimeSlice(record)).toBe(slice)
    const target = ['/bin/tool', '$HOME', 'a b', '']
    for (const mode of ['literal-option', 'literal-default'] as const) {
      const argv = localLinuxRuntimeCommand(record, mode, target)
      expect(argv).toContain(`--slice=${slice}`)
      expect(argv).toContain(`--unit=${slice.replace('.slice', '.scope')}`)
      expect(argv.includes('--expand-environment=no')).toBe(mode === 'literal-option')
      expect(argv.slice(argv.indexOf('--') + 1)).toEqual(target)
    }
  })

  it.each([
    ['1', 'active', 'loaded', false], ['0', 'active', 'loaded', true],
    ['[not set]', 'inactive', 'loaded', true], ['[not set]', 'inactive', 'not-found', true],
    ['[not set]', 'active', 'loaded', false], ['3', 'inactive', 'loaded', false],
  ])('observes the whole descendant slice: tasks=%s, state=%s, load=%s', async (tasks, active, load, empty) => {
    command.mockResolvedValue(state(String(tasks), String(active), String(load)))
    expect(await localLinuxRuntimeEmpty(record, 500)).toBe(empty)
    expect(command).toHaveBeenCalledWith('systemctl', expect.arrayContaining([slice, '--property=TasksCurrent']), 500)
  })

  it.each([
    '', 'LoadState=loaded\nActiveState=active\n',
    'LoadState=loaded\nActiveState=active\nTasksCurrent=0\n',
    `${state('0').stdout}LoadState=loaded\n`, state('0', 'inactive', 'unknown').stdout,
    state('0', 'unknown').stdout, state('-1', 'inactive').stdout,
    `${state('0').stdout}Unexpected=1\n`,
  ])('refuses incomplete or ambiguous systemd output %j', async stdout => {
    command.mockResolvedValue({ stdout, stderr: '' })
    await expect(localLinuxRuntimeEmpty(record, 500)).rejects.toThrow('Invalid local Runtime slice observation')
  })

  it('retains uncertainty when a native observation fails', async () => {
    const failure = new Error('manager unavailable'); command.mockRejectedValue(failure)
    await expect(localLinuxRuntimeEmpty(record, 500)).rejects.toBe(failure)
  })

  it('kills the exact descendant cgroup, then joins slice retirement and observes its absence', async () => {
    const entered = Promise.withResolvers<void>(), writeFinished = Promise.withResolvers<void>()
    command.mockResolvedValueOnce(state('3')).mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockResolvedValueOnce(state('[not set]', 'inactive', 'loaded', ''))
    write.mockImplementation(() => { entered.resolve(); return writeFinished.promise })
    const stop = stopLocalLinuxRuntime(record, 500)
    try {
      await Promise.race([entered.promise, stop])
      expect(command).toHaveBeenCalledTimes(1)
    } finally { writeFinished.resolve() }
    await stop
    expect(write).toHaveBeenCalledExactlyOnceWith(`/sys/fs/cgroup${group}/cgroup.kill`, '1\n', {
      flag: constants.O_WRONLY | constants.O_NOFOLLOW,
    })
    expect(command.mock.calls.map(call => call[1][1])).toEqual(['show', 'stop', 'show'])
  })

  it('does not signal a generation whose complete slice is already empty', async () => {
    command.mockResolvedValue(state('[not set]', 'inactive'))
    await stopLocalLinuxRuntime(record, 500)
    expect(write).not.toHaveBeenCalled()
    expect(command.mock.calls.map(call => call[1][1])).toEqual(['show', 'stop', 'show'])
  })

  it.each(['ENOENT', 'EACCES', 'EPERM', 'EROFS'])('leaves termination to the verified slice stop when cgroup.kill returns %s', async code => {
    write.mockRejectedValue(Object.assign(new Error('cgroup kill unavailable'), { code }))
    command.mockResolvedValueOnce(state('2')).mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockResolvedValueOnce(state('0', 'inactive'))
    await stopLocalLinuxRuntime(record, 500)
    expect(command.mock.calls.map(call => call[1][1])).toEqual(['show', 'stop', 'show'])
  })

  it('propagates an unclassified cgroup failure', async () => {
    const failure = Object.assign(new Error('cgroup command failed'), { code: 'EIO' })
    command.mockResolvedValue(state('2'))
    write.mockRejectedValue(failure)
    await expect(stopLocalLinuxRuntime(record, 500)).rejects.toBe(failure)
    expect(command).toHaveBeenCalledTimes(1)
  })

  it.each([group.slice(1), `/user.slice/../${slice}`, '/other.slice'])('refuses to signal an invalid cgroup path %j', async controlGroup => {
    command.mockResolvedValue(state('2', 'active', 'loaded', controlGroup))
    await expect(stopLocalLinuxRuntime(record, 500)).rejects.toThrow('Invalid local Runtime slice cgroup')
    expect(write).not.toHaveBeenCalled()
  })

  it('rejects a successful stop command while descendant tasks remain', async () => {
    command.mockResolvedValueOnce(state('3')).mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockResolvedValueOnce(state('1'))
    await expect(stopLocalLinuxRuntime(record, 500)).rejects.toThrow('descendant slice remains occupied')
  })
})
