/**
 * Failure-path unit tests with minimal stub binding tables: the spawn
 * helpers retain an unassigned process until its exit is observed, and
 * every generic process failure remains owned by the shared package.
 * Pure stubs — no real Win32 calls, so these run on every platform.
 */

import { describe, expect, it, vi } from 'vitest'
import koffi from 'koffi'

import {
  Win32Error,
  drainPipe,
  spawnInheritedJobProcess,
  spawnPipedProcess,
  waitForProcessExit,
  waitForPipedProcess,
} from '../src/index.ts'
import type { NativePtr, Win32ProcessBindings } from '../src/index.ts'
import * as abi from '../src/abi.ts'
import { processInformationType } from '../src/ffi.ts'

const PVOID = koffi.pointer('void')

/** The stub the CreateProcessAsUserW failure branch needs: pipes "succeed", the spawn fails with Win32 5. */
function pipeFailureApi(): { api: Win32ProcessBindings; closed: bigint[]; closeHandle: ReturnType<typeof vi.fn> } {
  const closed: bigint[] = []
  let next = 1n
  const closeHandle = vi.fn((handle: NativePtr) => {
    closed.push(handle)
    return 1
  })
  const api: Partial<Win32ProcessBindings> = {
    createJobObjectW: vi.fn(() => 50n as NativePtr),
    setInformationJobObject: vi.fn(() => 1),
    createPipe: vi.fn((readSlot: NativePtr, writeSlot: NativePtr) => {
      koffi.encode(readSlot, PVOID, next++)
      koffi.encode(writeSlot, PVOID, next++)
      return 1
    }),
    setHandleInformation: vi.fn(() => 1),
    createProcessAsUserW: vi.fn(() => 0),
    getLastError: vi.fn(() => 5), // ERROR_ACCESS_DENIED: the failure the branch reports
    closeHandle,
    formatMessageW: vi.fn(() => 0),
  }
  return { api: api as Win32ProcessBindings, closed, closeHandle }
}

describe('spawn failure paths close their handles', () => {
  // A dummy token value; the stubbed spawn never reads it.
  const token = 1n as NativePtr

  it('closes all six pipe handles before throwing when CreateProcessAsUserW fails', () => {
    const { api, closed, closeHandle } = pipeFailureApi()
    let caught: unknown
    try {
      spawnPipedProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Win32Error)
    expect((caught as Win32Error).api).toBe('CreateProcessAsUserW')
    expect((caught as Win32Error).win32Code).toBe(5)
    expect(closeHandle).toHaveBeenCalledTimes(7)
    expect(closed).toEqual([50n, 1n, 2n, 3n, 4n, 5n, 6n])
  })

})

/** The stub the pipe-happy path needs: CreatePipe fills both out slots with fresh handles. */
function pipeOkApi(overrides: Partial<Win32ProcessBindings> = {}): {
  api: Win32ProcessBindings
  closed: bigint[]
  closeHandle: ReturnType<typeof vi.fn>
} {
  const closed: bigint[] = []
  let next = 1n
  const closeHandle = vi.fn((handle: NativePtr) => {
    closed.push(handle)
    return 1
  })
  const api: Partial<Win32ProcessBindings> = {
    createJobObjectW: vi.fn(() => 50n as NativePtr),
    setInformationJobObject: vi.fn(() => 1),
    createPipe: vi.fn((readSlot: NativePtr, writeSlot: NativePtr) => {
      koffi.encode(readSlot, PVOID, next++)
      koffi.encode(writeSlot, PVOID, next++)
      return 1
    }),
    setHandleInformation: vi.fn(() => 1),
    createProcessAsUserW: vi.fn((
      _token: unknown, _app: unknown, _cmd: unknown, _pa: unknown, _ta: unknown,
      _inherit: unknown, _flags: unknown, _env: unknown, _cwd: unknown, _si: unknown, processInfo: NativePtr,
    ) => {
      koffi.encode(processInfo, processInformationType(), { hProcess: 200n, hThread: 201n, dwProcessId: 1234, dwThreadId: 5678 })
      return 1
    }),
    getLastError: vi.fn(() => 5),
    closeHandle,
    formatMessageW: vi.fn(() => 0),
    ...overrides,
  }
  return { api: api as Win32ProcessBindings, closed, closeHandle }
}

describe('spawn pipe failures close their handles', () => {
  const token = 1n as NativePtr

  it('reports a CreatePipe failure', () => {
    const api = {
      createPipe: vi.fn(() => 0),
      getLastError: vi.fn(() => 5),
      formatMessageW: vi.fn(() => 0),
    } as unknown as Win32ProcessBindings
    let caught: unknown
    try {
      spawnPipedProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Win32Error)
    expect((caught as Win32Error).api).toBe('CreatePipe')
  })

  it('reports a NULL pipe handle after CreatePipe succeeds', () => {
    const api = {
      createPipe: vi.fn(() => 1),
      getLastError: vi.fn(() => 5),
      formatMessageW: vi.fn(() => 0),
    } as unknown as Win32ProcessBindings
    let caught: unknown
    try {
      spawnPipedProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Win32Error)
    expect((caught as Win32Error).api).toBe('CreatePipe')
  })

  it('reports a SetHandleInformation failure', () => {
    const { api } = pipeOkApi({ setHandleInformation: vi.fn(() => 0) })
    let caught: unknown
    try {
      spawnPipedProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Win32Error)
    expect((caught as Win32Error).api).toBe('SetHandleInformation')
  })

  it('rejects NULL process/thread handles after a successful spawn', () => {
    const { api } = pipeOkApi({
      createProcessAsUserW: vi.fn((
        _token: unknown, _app: unknown, _cmd: unknown, _pa: unknown, _ta: unknown,
        _inherit: unknown, _flags: unknown, _env: unknown, _cwd: unknown, _si: unknown, processInfo: NativePtr,
      ) => {
        koffi.encode(processInfo, processInformationType(), { hProcess: null, hThread: null, dwProcessId: 1234, dwThreadId: 5678 })
        return 1
      }),
    })
    expect(() => spawnPipedProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token }))
      .toThrow(/null process\/thread handles/u)
  })

  it('releases all pipes while the suspended process finishes an accepted termination', () => {
    vi.useFakeTimers()
    try {
      const terminateProcess = vi.fn(() => 1)
      const { api, closed } = pipeOkApi({
        assignProcessToJobObject: vi.fn(() => 0),
        terminateProcess,
        waitForSingleObject: vi.fn(() => 0).mockReturnValueOnce(abi.WAIT_TIMEOUT),
      })
      expect(() => spawnPipedProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token }))
        .toThrow('AssignProcessToJobObject failed')
      expect(closed).toEqual([201n, 50n, 1n, 2n, 3n, 4n, 5n, 6n])
      vi.advanceTimersToNextTimer()
      expect(terminateProcess).toHaveBeenCalledExactlyOnceWith(200n, 1)
      expect(closed).toEqual([201n, 50n, 1n, 2n, 3n, 4n, 5n, 6n, 200n])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('spawnInheritedJobProcess failure paths', () => {
  const token = 1n as NativePtr

  /** The stub the inherited-happy path needs; overrides flip one call per test. */
  function inheritedApi(overrides: Partial<Win32ProcessBindings> = {}): {
    api: Win32ProcessBindings
    closed: bigint[]
    closeHandle: ReturnType<typeof vi.fn>
  } {
    const closed: bigint[] = []
    let std = 50n
    const closeHandle = vi.fn((handle: NativePtr) => {
      closed.push(handle)
      return 1
    })
    const api = {
      createJobObjectW: vi.fn(() => 100n),
      setInformationJobObject: vi.fn(() => 1),
      getStdHandle: vi.fn(() => std++),
      setHandleInformation: vi.fn(() => 1),
      createProcessAsUserW: vi.fn((
        _token: unknown, _app: unknown, _cmd: unknown, _pa: unknown, _ta: unknown,
        _inherit: unknown, _flags: unknown, _env: unknown, _cwd: unknown, _si: unknown, processInfo: NativePtr,
      ) => {
        koffi.encode(processInfo, processInformationType(), { hProcess: 200n, hThread: 201n, dwProcessId: 1234, dwThreadId: 5678 })
        return 1
      }),
      assignProcessToJobObject: vi.fn(() => 1),
      resumeThread: vi.fn(() => 0),
      terminateProcess: vi.fn(() => 1),
      waitForSingleObject: vi.fn(() => 0),
      getLastError: vi.fn(() => 5),
      closeHandle,
      formatMessageW: vi.fn(() => 0),
      ...overrides,
    } as Win32ProcessBindings
    return { api, closed, closeHandle }
  }

  it('closes the job and reports when GetStdHandle yields a NULL handle', () => {
    const { api, closeHandle } = inheritedApi({ getStdHandle: vi.fn(() => 0n as NativePtr) })
    let caught: unknown
    try {
      spawnInheritedJobProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Win32Error)
    expect((caught as Win32Error).api).toBe('GetStdHandle')
    expect(closeHandle).toHaveBeenCalledWith(100n)
  })

  it('reports a SetHandleInformation failure while enabling stdio inheritance', () => {
    const { api } = inheritedApi({ setHandleInformation: vi.fn(() => 0) })
    let caught: unknown
    try {
      spawnInheritedJobProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Win32Error)
    expect((caught as Win32Error).api).toBe('SetHandleInformation')
  })

  it('closes the job and reports when CreateProcessAsUserW fails', () => {
    const { api, closeHandle } = inheritedApi({ createProcessAsUserW: vi.fn(() => 0) })
    let caught: unknown
    try {
      spawnInheritedJobProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Win32Error)
    expect((caught as Win32Error).api).toBe('CreateProcessAsUserW')
    expect(closeHandle).toHaveBeenCalledWith(100n)
  })

  it('closes the job and rejects NULL process/thread handles after a successful spawn', () => {
    const { api, closeHandle } = inheritedApi({
      createProcessAsUserW: vi.fn((
        _token: unknown, _app: unknown, _cmd: unknown, _pa: unknown, _ta: unknown,
        _inherit: unknown, _flags: unknown, _env: unknown, _cwd: unknown, _si: unknown, processInfo: NativePtr,
      ) => {
        koffi.encode(processInfo, processInformationType(), { hProcess: null, hThread: null, dwProcessId: 1234, dwThreadId: 5678 })
        return 1
      }),
    })
    expect(() => spawnInheritedJobProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token }))
      .toThrow(/null process\/thread handles/u)
    expect(closeHandle).toHaveBeenCalledWith(100n)
  })

  it('terminates the suspended child before closing handles when Job assignment fails', () => {
    const terminateProcess = vi.fn(() => 1)
    const { api, closeHandle, closed } = inheritedApi({
      assignProcessToJobObject: vi.fn(() => 0),
      terminateProcess,
    })
    let caught: unknown
    try {
      spawnInheritedJobProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ api: 'AssignProcessToJobObject', win32Code: 5 })
    expect(terminateProcess).toHaveBeenCalledWith(200n, 1)
    expect(closeHandle).toHaveBeenCalledWith(201n)
    expect(closeHandle).toHaveBeenCalledWith(200n)
    expect(closeHandle).toHaveBeenCalledWith(100n)
    expect(closed).toEqual([201n, 200n, 100n])
  })

  it.each([abi.WAIT_TIMEOUT, 0xFFFFFFFF])('retains the original process after failed termination and wait result %i', (initialWait) => {
    vi.useFakeTimers()
    try {
      let exited = false
      const waitForSingleObject = vi.fn((): number => exited ? 0 : abi.WAIT_TIMEOUT).mockReturnValueOnce(initialWait)
      const terminateProcess = vi.fn(() => 1).mockReturnValueOnce(0)
      const resumeThread = vi.fn(() => 0)
      const { api, closed } = inheritedApi({
        resumeThread,
        assignProcessToJobObject: vi.fn(() => 0),
        getLastError: vi.fn(() => 87).mockReturnValueOnce(5).mockReturnValueOnce(31),
        terminateProcess, waitForSingleObject,
      })
      let caught: unknown
      try {
        spawnInheritedJobProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
      } catch (error) {
        caught = error
      }
      expect(caught).toMatchObject({
        name: 'AggregateError',
        errors: [
          { api: 'AssignProcessToJobObject', win32Code: 5 },
          { api: 'TerminateProcess', win32Code: 31 },
          ...initialWait === abi.WAIT_TIMEOUT ? [] : [{ api: 'WaitForSingleObject', win32Code: 87 }],
        ],
      })
      expect((caught as Error).message).toContain('TerminateProcess failed (Win32 31)')
      expect(resumeThread).not.toHaveBeenCalled()
      expect(closed).toEqual([201n, 100n])
      vi.advanceTimersToNextTimer()
      vi.advanceTimersToNextTimer()
      expect(terminateProcess.mock.calls).toEqual([[200n, 1], [200n, 1]])
      expect(closed).toEqual([201n, 100n])
      exited = true
      vi.advanceTimersToNextTimer()
      expect(waitForSingleObject).toHaveBeenLastCalledWith(200n, 0)
      expect(closed).toEqual([201n, 100n, 200n])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('recognizes an already exited process when termination was refused', () => {
    const waitForSingleObject = vi.fn(() => 0)
    const { api, closed } = inheritedApi({
      waitForSingleObject,
      assignProcessToJobObject: vi.fn(() => 0),
      terminateProcess: vi.fn(() => 0),
    })
    expect(() => spawnInheritedJobProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token }))
      .toThrow('TerminateProcess failed')
    expect(waitForSingleObject).toHaveBeenCalledExactlyOnceWith(200n, 0)
    expect(closed).toEqual([201n, 200n, 100n])
  })

  it('closes the assigned child and Job when ResumeThread fails', () => {
    const { api, closeHandle, closed } = inheritedApi({ resumeThread: vi.fn(() => 0xFFFFFFFF) })
    let caught: unknown
    try {
      spawnInheritedJobProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ api: 'ResumeThread', win32Code: 5 })
    expect(closeHandle).toHaveBeenCalledWith(201n)
    expect(closeHandle).toHaveBeenCalledWith(200n)
    expect(closeHandle).toHaveBeenCalledWith(100n)
    expect(closed).toEqual([201n, 200n, 100n])
  })

  it('closes the job and reports when SetInformationJobObject fails', () => {
    const { api, closeHandle } = inheritedApi({ setInformationJobObject: vi.fn(() => 0) })
    let caught: unknown
    try {
      spawnInheritedJobProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Win32Error)
    expect((caught as Win32Error).api).toBe('SetInformationJobObject')
    expect(closeHandle).toHaveBeenCalledWith(100n)
  })

  it('closes the job and reports a NULL job object', () => {
    const { api } = inheritedApi({ createJobObjectW: vi.fn(() => 0n as NativePtr) })
    let caught: unknown
    try {
      spawnInheritedJobProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Win32Error)
    expect((caught as Win32Error).api).toBe('CreateJobObjectW')
  })

  it('returns the pid, process handle, and kill-on-close job when every call succeeds', () => {
    const assignProcessToJobObject = vi.fn(() => 1)
    const resumeThread = vi.fn(() => 0)
    const { api, closeHandle } = inheritedApi({ assignProcessToJobObject, resumeThread })
    const spawned = spawnInheritedJobProcess(api, { command: 'probe.exe', args: [], cwd: 'C:\\', token })
    expect(spawned.pid).toBe(1234)
    expect(spawned.process).toBe(200n)
    expect(spawned.job).toBe(100n)
    // thread handle closed by the spawn; process and job handles stay with the caller.
    expect(closeHandle).toHaveBeenCalledWith(201n)
    expect(closeHandle).not.toHaveBeenCalledWith(200n)
    expect(closeHandle).not.toHaveBeenCalledWith(100n)
    expect(assignProcessToJobObject).toHaveBeenCalledWith(100n, 200n)
    expect(resumeThread).toHaveBeenCalledWith(201n)
  })
})

describe('drainPipe', () => {
  it('stops at ERROR_NO_DATA and closes the read end', () => {
    const closeHandle = vi.fn(() => 1)
    const api = {
      peekNamedPipe: vi.fn(() => 0),
      getLastError: vi.fn(() => abi.ERROR_NO_DATA),
      closeHandle,
      formatMessageW: vi.fn(() => 0),
    } as unknown as Win32ProcessBindings
    return drainPipe(api, 30n as NativePtr).then((buffer) => {
      expect(buffer.length).toBe(0)
      expect(closeHandle).toHaveBeenCalledWith(30n)
    })
  })

  it('reports a PeekNamedPipe failure that is not a clean EOF', () => {
    const closeHandle = vi.fn(() => 1)
    const api = {
      peekNamedPipe: vi.fn(() => 0),
      getLastError: vi.fn(() => 5),
      closeHandle,
      formatMessageW: vi.fn(() => 0),
    } as unknown as Win32ProcessBindings
    return expect(drainPipe(api, 30n as NativePtr)).rejects.toMatchObject({ api: 'PeekNamedPipe' })
      .then(() => { expect(closeHandle).toHaveBeenCalledWith(30n) })
  })

  it('reports a ReadFile failure after data was reported available', () => {
    const api = {
      peekNamedPipe: vi.fn((_pipe: unknown, _buffer: unknown, _size: unknown, _read: unknown, totalAvail: NativePtr) => {
        koffi.encode(totalAvail, 'uint32', 4)
        return 1
      }),
      readFile: vi.fn(() => 0),
      getLastError: vi.fn(() => 5),
      closeHandle: vi.fn(() => 1),
      formatMessageW: vi.fn(() => 0),
    } as unknown as Win32ProcessBindings
    return expect(drainPipe(api, 30n as NativePtr)).rejects.toMatchObject({ api: 'ReadFile' })
  })

  it('assembles successive short reads and stops at ERROR_BROKEN_PIPE', () => {
    let peeks = 0
    const pieces = ['ab', 'cd']
    const api: Partial<Win32ProcessBindings> = {
      peekNamedPipe: vi.fn((_pipe: unknown, _buffer: unknown, _size: unknown, _read: unknown, totalAvail: NativePtr) => {
        peeks++
        if (peeks > pieces.length) return 0
        koffi.encode(totalAvail, 'uint32', 4)
        return 1
      }),
      readFile: vi.fn((_file: unknown, chunk: Buffer, _count: unknown, read: NativePtr) => {
        koffi.encode(read, 'uint32', chunk.write(pieces[peeks - 1]!))
        return 1
      }),
      getLastError: vi.fn(() => abi.ERROR_BROKEN_PIPE),
      closeHandle: vi.fn(() => 1),
      formatMessageW: vi.fn(() => 0),
    }
    return drainPipe(api as Win32ProcessBindings, 30n as NativePtr).then((buffer) => {
      expect(buffer.toString('utf8')).toBe('abcd')
    })
  })
})

describe('piped Job capture settlement', () => {
  const child = {
    pid: 123, process: 60n as NativePtr, job: 50n as NativePtr,
    stdoutRead: 31n as NativePtr, stderrRead: 32n as NativePtr,
  }

  function fixture(stdout: string, answerExit: boolean) {
    const pending = new Map<NativePtr, string>([[child.stdoutRead, stdout], [child.stderrRead, 'ok']])
    let terminated = false
    const terminateJobObject = vi.fn(() => { terminated = true; return 1 })
    const closeHandle = vi.fn((_handle: NativePtr) => 1)
    const readFile = vi.fn((handle: NativePtr, buffer: Buffer, _length: number, slot: NativePtr) => {
      const value = pending.get(handle)!
      koffi.encode(slot, 'uint32', buffer.write(value))
      pending.delete(handle)
      return 1
    })
    const queryJob = vi.fn((_job: NativePtr, _type: number, info: Buffer) => {
      info.writeUInt32LE(Number(!terminated), abi.JOBOBJECT_BASIC_ACCOUNTING_ACTIVE_PROCESSES_OFFSET)
      return 1
    })
    const api: Partial<Win32ProcessBindings> = {
      waitForSingleObject: vi.fn(() => answerExit ? 0 : abi.WAIT_TIMEOUT),
      getExitCodeProcess: vi.fn((_process: NativePtr, slot: NativePtr) => { koffi.encode(slot, 'uint32', 5); return 1 }),
      queryInformationJobObject: queryJob,
      terminateJobObject, closeHandle, readFile,
      peekNamedPipe: vi.fn((handle: NativePtr, _buffer, _length, _read, available: NativePtr) => {
        const value = pending.get(handle)
        if (value === undefined) return 0
        koffi.encode(available, 'uint32', Buffer.byteLength(value))
        return 1
      }),
      getLastError: vi.fn(() => abi.ERROR_BROKEN_PIPE),
    }
    return { api: api as Win32ProcessBindings, terminateJobObject, closeHandle, readFile, queryJob }
  }

  it('captures both streams and terminates descendants before releasing the Job', async () => {
    const { api, terminateJobObject, closeHandle } = fixture('done', true)
    await expect(waitForPipedProcess(api, child, 4)).resolves.toEqual({
      stdout: Buffer.from('done'), stderr: Buffer.from('ok'), exitCode: 5,
    })
    expect(terminateJobObject).toHaveBeenCalledExactlyOnceWith(child.job, 1)
    expect(closeHandle.mock.calls.flat()).toEqual([child.stdoutRead, child.stderrRead, child.process, child.job])
  })

  it('keeps both streams without a capture limit when the Job already drained', async () => {
    const { api, terminateJobObject, queryJob } = fixture('complete', true)
    queryJob.mockImplementationOnce((_job, _type, info) => {
      info.writeUInt32LE(0, abi.JOBOBJECT_BASIC_ACCOUNTING_ACTIVE_PROCESSES_OFFSET)
      return 1
    })
    await expect(waitForPipedProcess(api, child)).resolves.toEqual({
      stdout: Buffer.from('complete'), stderr: Buffer.from('ok'), exitCode: 5,
    })
    expect(terminateJobObject).not.toHaveBeenCalled()
  })

  it('waits for a fresh Job observation after termination starts', async () => {
    const { api, terminateJobObject, closeHandle, queryJob } = fixture('done', true)
    const query = queryJob.getMockImplementation()!
    queryJob.mockImplementationOnce(query).mockImplementationOnce((_job, _type, info) => {
      expect(terminateJobObject).toHaveBeenCalledTimes(1)
      expect(closeHandle).not.toHaveBeenCalledWith(child.job)
      info.writeUInt32LE(1, abi.JOBOBJECT_BASIC_ACCOUNTING_ACTIVE_PROCESSES_OFFSET)
      return 1
    })
    await expect(waitForPipedProcess(api, child, 4)).resolves.toMatchObject({ exitCode: 5 })
    expect(queryJob).toHaveBeenCalledTimes(3)
    expect(closeHandle).toHaveBeenCalledWith(child.job)
  })

  it('rejects an oversized stream before reading it and closes its sibling and running Job', async () => {
    const { api, terminateJobObject, closeHandle, readFile } = fixture('oversize', false)
    await expect(waitForPipedProcess(api, child, 4)).rejects.toThrow('output exceeds 4 bytes per stream')
    expect(readFile.mock.calls.map(([handle]) => handle)).toEqual([child.stderrRead])
    expect(terminateJobObject).toHaveBeenCalledExactlyOnceWith(child.job, 1)
    expect(closeHandle.mock.calls.flat()).toEqual([child.stdoutRead, child.stderrRead, child.process, child.job])
  })

  it('reports capture, Job termination and handle close failures together', async () => {
    const { api, terminateJobObject, closeHandle } = fixture('oversize', false)
    terminateJobObject.mockReturnValue(0)
    closeHandle.mockImplementation(handle => Number(handle !== child.process))
    api.formatMessageW = vi.fn(() => 0)

    await expect(waitForPipedProcess(api, child, 4)).rejects.toMatchObject({
      name: 'AggregateError',
      errors: [
        expect.objectContaining({ message: 'Windows process output exceeds 4 bytes per stream' }),
        expect.objectContaining({ api: 'TerminateJobObject' }),
        expect.objectContaining({ api: 'CloseHandle' }),
      ],
    })
    expect(closeHandle.mock.calls.flat()).toEqual([child.stdoutRead, child.stderrRead, child.process, child.job])
  })
})

describe('waitForProcessExit', () => {
  it('reports a WaitForSingleObject failure', () => {
    const closeHandle = vi.fn(() => 1)
    const api = {
      waitForSingleObject: vi.fn(() => 0xFFFFFFFF),
      getLastError: vi.fn(() => 5),
      closeHandle,
      formatMessageW: vi.fn(() => 0),
    } as unknown as Win32ProcessBindings
    expect(() => waitForProcessExit(api, 200n as NativePtr)).toThrow(Win32Error)
    expect(closeHandle).toHaveBeenCalledWith(200n)
  })

  it('reports a GetExitCodeProcess failure', () => {
    const closeHandle = vi.fn(() => 1)
    const api = {
      waitForSingleObject: vi.fn(() => 0),
      getExitCodeProcess: vi.fn(() => 0),
      getLastError: vi.fn(() => 5),
      closeHandle,
      formatMessageW: vi.fn(() => 0),
    } as unknown as Win32ProcessBindings
    expect(() => waitForProcessExit(api, 200n as NativePtr)).toThrow(Win32Error)
    expect(closeHandle).toHaveBeenCalledWith(200n)
  })

  it('returns the exit code and closes the process handle', () => {
    const closeHandle = vi.fn(() => 1)
    const api = {
      waitForSingleObject: vi.fn(() => 0),
      getExitCodeProcess: vi.fn((_process: unknown, slot: NativePtr) => {
        koffi.encode(slot, 'uint32', 42)
        return 1
      }),
      closeHandle,
      formatMessageW: vi.fn(() => 0),
    } as unknown as Win32ProcessBindings
    expect(waitForProcessExit(api, 200n as NativePtr)).toBe(42)
    expect(closeHandle).toHaveBeenCalledWith(200n)
  })
})
