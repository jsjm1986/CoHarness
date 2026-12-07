import { spawnSync as nodeSpawnSync } from 'node:child_process'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  createWindowsProcessInspector,
  isInvalidHandle,
  windowsProcessTree,
  WindowsProcessInspector,
} from '@deepseek-ai/dsh-subprocess-local/src/windows-inspector.ts'
import type {
  NativePtr,
  ProcessEntry,
  WindowsProcessInspectorInternals,
  WindowsProcessState,
} from '@deepseek-ai/dsh-subprocess-local/src/windows-inspector.ts'
import type { ProcessInspector } from '../src/process-inspector.ts'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) }
})

function fakeInternals() {
  const entries: ProcessEntry[] = []
  const states = new Map<number, WindowsProcessState>()
  const kills: Array<[number, boolean]> = []
  const counts = { enumerations: 0, stateReads: 0 }
  return {
    counts,
    internals: {
      snapshot: () => { counts.enumerations += 1; return [...entries] },
      processState: (pid, observe) => {
        counts.stateReads += 1
        const state = states.get(pid)
        if (state !== undefined) observe?.(state)
        return state
      },
      taskkill: (pid: number, force: boolean) => { kills.push([pid, force]) },
    } satisfies WindowsProcessInspectorInternals,
    add(entry: ProcessEntry, started?: string, active = true): void {
      entries.push(entry)
      if (started !== undefined) states.set(entry.pid, { started, active })
    },
    kills,
  }
}

describe('WindowsProcessInspector table enumeration', () => {
  it('enumerates the process table only for questions that need it', () => {
    const fake = fakeInternals()
    fake.add({ pid: 10, parentPid: 0 }, 't10')
    fake.add({ pid: 11, parentPid: 10 }, 't11')
    const inspector = new WindowsProcessInspector(1000, fake.internals)

    // Liveness is a per-handle question on Windows, so a snapshot asked only
    // for liveness must not pay a Toolhelp32 walk. The terminal's Windows
    // teardown polls exactly this way, every 25 ms.
    const observed = inspector.snapshot()
    expect(observed.alive({ pid: 11, started: 't11' })).toBe(true)
    expect(fake.counts.enumerations).toBe(0)

    expect(observed.tree(10)).toHaveLength(2)
    expect(fake.counts.enumerations).toBe(1)

    // A second tree question reuses the same observation.
    observed.tree(10)
    expect(fake.counts.enumerations).toBe(1)
  })
})

describe('windowsProcessTree', () => {
  it('walks a table children-first with readable identities only', () => {
    const started = (pid: number): string | undefined => pid === 12 ? undefined : `t${pid}`
    expect(windowsProcessTree([
      { pid: 10, parentPid: 0 },
      { pid: 11, parentPid: 10 },
      { pid: 12, parentPid: 11 },
      { pid: 13, parentPid: 11 },
      { pid: 14, parentPid: 10 },
    ], 10, started)).toEqual([
      { pid: 13, started: 't13' },
      { pid: 11, started: 't11' },
      { pid: 14, started: 't14' },
      { pid: 10, started: 't10' },
    ])
  })

  it('returns an empty walk for an absent root', () => {
    expect(windowsProcessTree([{ pid: 10, parentPid: 0 }], 99, () => 't')).toEqual([])
  })

  it('terminates on a parent cycle instead of recursing forever', () => {
    const entries = [
      { pid: 10, parentPid: 11 },
      { pid: 11, parentPid: 10 },
    ]
    expect(windowsProcessTree(entries, 10, () => 't')).toHaveLength(2)
  })

  it('excludes unrelated processes predating a recycled Windows parent PID', () => {
    const times = new Map<number, string>([
      [100, '10:5000'], // root shell started at 10:5000 (recycled PID 100)
      [200, '10:1000'], // older unrelated process whose dead parent had PID 100
      [201, '10:6000'], // child of the unrelated older process — must also be excluded
      [300, '10:5000'], // child created at same FILETIME tick as root — included
      [301, '10:7000'], // grandchild created after exited intermediate 302 — included
      [303, '10:2000'], // unrelated process under exited 302 predating root — excluded
    ])
    expect(windowsProcessTree([
      { pid: 100, parentPid: 0 },
      { pid: 200, parentPid: 100 },
      { pid: 201, parentPid: 200 },
      { pid: 300, parentPid: 100 },
      { pid: 302, parentPid: 100 },
      { pid: 301, parentPid: 302 },
      { pid: 303, parentPid: 302 },
    ], 100, pid => times.get(pid))).toEqual([
      { pid: 300, started: '10:5000' },
      { pid: 301, started: '10:7000' },
      { pid: 100, started: '10:5000' },
    ])
  })
})

describe('WindowsProcessInspector (injected internals)', () => {
  it('hides the default taskkill helper window for both termination tiers', () => {
    vi.stubEnv('SystemRoot', 'R:\\Windows')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const taskkill = vi.mocked(nodeSpawnSync)
    taskkill.mockReturnValueOnce({} as never).mockReturnValueOnce({} as never)
    const inspector = createWindowsProcessInspector(1000)
    inspector.signalGroup(77, 'SIGKILL')
    inspector.signalGroup(78, 'SIGTERM')
    inspector.signalGroup(0, 'SIGKILL')
    expect(taskkill).toHaveBeenCalledTimes(2)
    expect(taskkill).toHaveBeenNthCalledWith(
      1,
      'R:\\Windows\\System32\\taskkill.exe',
      ['/PID', '77', '/T', '/F'],
      { stdio: 'ignore', windowsHide: true, timeout: 1000, killSignal: 'SIGKILL' },
    )
    expect(taskkill).toHaveBeenNthCalledWith(
      2,
      'R:\\Windows\\System32\\taskkill.exe',
      ['/PID', '78', '/T'],
      { stdio: 'ignore', windowsHide: true, timeout: 1000, killSignal: 'SIGKILL' },
    )
  })

  it('keeps unsupported Windows foreground and input reads unknown', () => {
    const fake = fakeInternals()
    const inspector: ProcessInspector = new WindowsProcessInspector(1000, fake.internals)
    expect(inspector.foregroundPgid(77)).toBeUndefined()
    expect(inspector.isStdinWaiting(77, 10)).toBe(false)
    expect(inspector.snapshot().session(77)).toEqual([])
  })

  it('delegates tree walks and identity checks to the internals', () => {
    const fake = fakeInternals()
    fake.add({ pid: 10, parentPid: 0 }, 't10')
    fake.add({ pid: 11, parentPid: 10 }, 't11')
    const inspector = new WindowsProcessInspector(1000, fake.internals)
    expect(inspector.snapshot().tree(10)).toEqual([
      { pid: 11, started: 't11' },
      { pid: 10, started: 't10' },
    ])
    expect(inspector.isAlive({ pid: 11, started: 't11' })).toBe(true)
    expect(inspector.isAlive({ pid: 11, started: 'stale' })).toBe(false)
    expect(inspector.isAlive({ pid: 99, started: 't99' })).toBe(false)

    fake.add({ pid: 12, parentPid: 10 }, 't12', false)
    expect(inspector.isAlive({ pid: 12, started: 't12' })).toBe(false)
  })

  it('maps SIGKILL to a forced taskkill and other signals to the grace form', () => {
    const fake = fakeInternals()
    const inspector = new WindowsProcessInspector(1000, fake.internals)
    inspector.signalGroup(77, 'SIGKILL')
    inspector.signalGroup(77, 'SIGTERM')
    inspector.signalGroup(0, 'SIGKILL')
    expect(fake.kills).toEqual([[77, true], [77, false], [0, true]])
  })

  it('signals a process only while its start identity matches', () => {
    const fake = fakeInternals()
    fake.add({ pid: 10, parentPid: 0 }, 't10')
    fake.add({ pid: 11, parentPid: 10 }, 't11', false)
    const inspector = new WindowsProcessInspector(1000, fake.internals)
    inspector.signalProcess({ pid: 10, started: 't10' }, 'SIGKILL')
    inspector.signalProcess({ pid: 11, started: 't11' }, 'SIGKILL')
    inspector.signalProcess({ pid: 10, started: 'stale' }, 'SIGTERM')
    expect(fake.kills).toEqual([[10, true]])
  })

  it('keeps the observed process object through tree signalling', () => {
    const fake = fakeInternals()
    const operations: string[] = []
    const inspector = new WindowsProcessInspector(1000, {
      ...fake.internals,
      processState: (_pid, observe) => {
        const state = { started: 'exact', active: true }
        operations.push('opened')
        observe?.(state)
        operations.push('closed')
        return state
      },
      taskkill: () => { operations.push('signalled') },
    })
    inspector.signalProcess({ pid: 10, started: 'exact' }, 'SIGKILL')
    expect(operations).toEqual(['opened', 'signalled', 'closed'])
  })

  it('accepts an injected internals factory through the creator', () => {
    const fake = fakeInternals()
    expect(createWindowsProcessInspector(1000, fake.internals)).toBeInstanceOf(WindowsProcessInspector)
    expect(createWindowsProcessInspector(1000)).toBeInstanceOf(WindowsProcessInspector)
  })
})

describe('isInvalidHandle', () => {
  it('rejects null, zero, and the all-ones INVALID_HANDLE_VALUE forms', () => {
    const ptr = (value: bigint): NativePtr => value as NativePtr
    expect(isInvalidHandle(null)).toBe(true)
    expect(isInvalidHandle(undefined)).toBe(true)
    expect(isInvalidHandle(ptr(0n))).toBe(true)
    expect(isInvalidHandle(ptr(0xFFFFFFFFFFFFFFFFn))).toBe(true)
    expect(isInvalidHandle(ptr(-1n))).toBe(true)
    expect(isInvalidHandle(ptr(1234n))).toBe(false)
  })
})

const win32 = process.platform === 'win32' ? describe : describe.skip

win32('WindowsProcessInspector over the real koffi bindings', () => {
  it('walks the live process table from the test runner itself', () => {
    const inspector: ProcessInspector = createWindowsProcessInspector(1000)
    const tree = inspector.snapshot().tree(process.pid)
    const self = tree.find(member => member.pid === process.pid)
    expect(self).toBeDefined()
    expect(inspector.snapshot().alive(self!)).toBe(true)
    expect(inspector.foregroundPgid(process.pid)).toBeUndefined()
  })

  it('reports absent process identities and no-ops tree signalling', () => {
    const inspector = createWindowsProcessInspector(1000)
    expect(inspector.isAlive({ pid: 0x7FFFFFFF, started: 'absent' })).toBe(false)
    expect(() => { inspector.signalGroup(0x7FFFFFFF, 'SIGKILL') }).not.toThrow()
    expect(() => { inspector.signalGroup(0x7FFFFFFF, 'SIGTERM') }).not.toThrow()
    expect(() => { inspector.signalGroup(0, 'SIGKILL') }).not.toThrow()
    expect(() => { inspector.signalProcess({ pid: 0x7FFFFFFF, started: 'absent' }, 'SIGKILL') }).not.toThrow()
  })
})
