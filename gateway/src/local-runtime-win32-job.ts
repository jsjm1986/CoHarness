/**
 * Kernel Job Object ownership for Windows Runtime generations.
 * The supervisor joins the Job before spawning work. Recovery uses its private
 * generation name to confirm that no members remain.
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'

type NativePtr = unknown
interface Kernel32 {
  openProcess(access: number, inherit: number, pid: number): NativePtr
  createJobObjectW(attributes: null, name: string): NativePtr
  openJobObjectW(access: number, inherit: number, name: string): NativePtr
  queryInformationJobObject(job: NativePtr, cls: number, information: Buffer, length: number, returnedLength: null): number
  setInformationJobObject(job: NativePtr, cls: number, information: Buffer, length: number): number
  assignProcessToJobObject(job: NativePtr, process: NativePtr): number
  terminateJobObject(job: NativePtr, exitCode: number): number
  closeHandle(handle: NativePtr): number
  getLastError(): number
  setLastError(code: number): void
}
type NativeLibrary = { func(abi: string, name: string, result: string, args: string[]): unknown }

// AssignProcessToJobObject requires PROCESS_SET_QUOTA and PROCESS_TERMINATE.
const PROCESS_JOB_ACCESS = 0x0100 | 0x0001
const JOB_OBJECT_QUERY = 0x0004
const JOB_OBJECT_TERMINATE = 0x0008
const JobObjectBasicAccountingInformation = 1
const JobObjectExtendedLimitInformation = 9
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
const JOBOBJECT_EXTENDED_LIMIT_SIZE = 144
const JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET = 16
const JOBOBJECT_BASIC_ACCOUNTING_SIZE = 48
const JOBOBJECT_ACTIVE_PROCESSES_OFFSET = 40
const ERROR_FILE_NOT_FOUND = 2
const ERROR_ALREADY_EXISTS = 183

let kernel32: Kernel32 | undefined
function bindings(): Kernel32 {
  if (kernel32 === undefined) {
    const system = process.env.SystemRoot
    if (process.platform !== 'win32' || system === undefined) throw new Error('Windows Job Object ownership is unavailable.')
    const ffi = createRequire(import.meta.url)('koffi') as { load(path: string): NativeLibrary }
    const lib = ffi.load(join(system, 'System32', 'kernel32.dll'))
    kernel32 = {
      openProcess: lib.func('__stdcall', 'OpenProcess', 'void *', ['uint32', 'int', 'uint32']) as Kernel32['openProcess'],
      createJobObjectW: lib.func('__stdcall', 'CreateJobObjectW', 'void *', ['void *', 'str16']) as Kernel32['createJobObjectW'],
      openJobObjectW: lib.func('__stdcall', 'OpenJobObjectW', 'void *', ['uint32', 'int', 'str16']) as Kernel32['openJobObjectW'],
      queryInformationJobObject: lib.func('__stdcall', 'QueryInformationJobObject', 'int', ['void *', 'int', 'void *', 'uint32', 'void *']) as Kernel32['queryInformationJobObject'],
      setInformationJobObject: lib.func('__stdcall', 'SetInformationJobObject', 'int', ['void *', 'int', 'void *', 'uint32']) as Kernel32['setInformationJobObject'],
      assignProcessToJobObject: lib.func('__stdcall', 'AssignProcessToJobObject', 'int', ['void *', 'void *']) as Kernel32['assignProcessToJobObject'],
      terminateJobObject: lib.func('__stdcall', 'TerminateJobObject', 'int', ['void *', 'uint32']) as Kernel32['terminateJobObject'],
      closeHandle: lib.func('__stdcall', 'CloseHandle', 'int', ['void *']) as Kernel32['closeHandle'],
      getLastError: lib.func('__stdcall', 'GetLastError', 'uint32', []) as Kernel32['getLastError'],
      setLastError: lib.func('__stdcall', 'SetLastError', 'void', ['uint32']) as Kernel32['setLastError'],
    }
  }
  return kernel32
}

function isNull(pointer: NativePtr): boolean {
  return pointer === null || pointer === 0 || pointer === 0n
}

function win32Error(api: Kernel32, operation: string): Error {
  return new Error(`${operation} failed with Windows error ${api.getLastError()}`)
}

function jobName(nonce: string): string {
  return `Global\\hgw-runtime-${nonce}`
}


/** One kill-on-close Job handle; closing the last handle ends every assigned process. */
export interface Win32RuntimeJob {
  /** Atomically end every process in the Job, including descendants spawned later. */
  terminate(exitCode: number): void
  /** Release the caller's Job handle; the kernel ends remaining members on last close. */
  close(): void
}

/**
 * Assign a live process to a new generation-specific kill-on-close Job.
 * @param pid - supervised process to assign before it can start any Runtime work.
 * @param nonce - private capability from the generation's durable reservation.
 * @returns the caller-owned Job, retained while its generation may run.
 */
export function assignRuntimeKillJob(pid: number, nonce: string): Win32RuntimeJob {
  const api = bindings()
  const process = api.openProcess(PROCESS_JOB_ACCESS, 0, pid)
  if (isNull(process)) throw win32Error(api, `OpenProcess (pid ${String(pid)})`)
  api.setLastError(0)
  const job = api.createJobObjectW(null, jobName(nonce))
  if (isNull(job)) {
    api.closeHandle(process)
    throw win32Error(api, 'CreateJobObjectW')
  }
  if (api.getLastError() === ERROR_ALREADY_EXISTS) {
    api.closeHandle(job)
    api.closeHandle(process)
    throw new Error('Windows Runtime Job already exists for this generation')
  }
  const information = Buffer.alloc(JOBOBJECT_EXTENDED_LIMIT_SIZE)
  information.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET)
  if (api.setInformationJobObject(job, JobObjectExtendedLimitInformation, information, information.length) === 0) {
    const error = win32Error(api, 'SetInformationJobObject')
    api.closeHandle(job); api.closeHandle(process)
    throw error
  }
  if (api.assignProcessToJobObject(job, process) === 0) {
    const error = win32Error(api, `AssignProcessToJobObject (pid ${String(pid)})`)
    api.closeHandle(job); api.closeHandle(process)
    throw error
  }
  api.closeHandle(process)
  return {
    terminate(exitCode: number) {
      if (api.terminateJobObject(job, exitCode) === 0) throw win32Error(api, 'TerminateJobObject')
    },
    close() {
      if (api.closeHandle(job) === 0) throw win32Error(api, 'CloseHandle (job)')
    },
  }
}

/**
 * Confirm a generation's named Job is gone or has no members.
 * @param nonce - private capability from the generation's durable reservation.
 * @param mode - optional termination of a currently occupied Job before its next observation.
 * @returns whether the kernel confirms the Job is absent or empty.
 */
export function win32RuntimeJobEmpty(nonce: string, mode: 'observe' | 'terminate'): boolean {
  const api = bindings()
  const rights = JOB_OBJECT_QUERY | (mode === 'terminate' ? JOB_OBJECT_TERMINATE : 0)
  const job = api.openJobObjectW(rights, 0, jobName(nonce))
  if (isNull(job)) {
    if (api.getLastError() === ERROR_FILE_NOT_FOUND) return true
    throw win32Error(api, 'OpenJobObjectW')
  }
  try {
    const accounting = Buffer.alloc(JOBOBJECT_BASIC_ACCOUNTING_SIZE)
    if (api.queryInformationJobObject(job, JobObjectBasicAccountingInformation, accounting, accounting.length, null) === 0) {
      throw win32Error(api, 'QueryInformationJobObject')
    }
    if (accounting.readUInt32LE(JOBOBJECT_ACTIVE_PROCESSES_OFFSET) === 0) return true
    if (mode === 'terminate' && api.terminateJobObject(job, 1) === 0) throw win32Error(api, 'TerminateJobObject')
    return false
  } finally {
    if (api.closeHandle(job) === 0) throw win32Error(api, 'CloseHandle (job)')
  }
}
