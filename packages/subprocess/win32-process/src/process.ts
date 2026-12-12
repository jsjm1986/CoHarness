/**
 * Typed Win32 process operations over the shared binding table.
 * All spawn variants retain an unassigned process handle until exit. If
 * termination or observation fails, an AggregateError includes the startup
 * failure and the initial cleanup errors. A pending wait keeps Node alive.
 */

import { setTimeout as delay } from 'node:timers/promises'
import * as abi from './abi.ts'
import { inheritedControlStdio } from './control-stdio.ts'
import { Win32Error } from './errors.ts'
import {
  allocProcessInfo,
  allocPtrSlot,
  allocStartupInfo,
  allocUint32,
  decodeProcessInfo,
  decodePtr,
  decodeUint32,
  encodeStartupInfo,
  isNullPtr,
  throwLastError,
  throwWin32,
} from './ffi.ts'
import type { CurrentTokenProcessBindings, NativePtr, ProcessInfoOutput, Win32ProcessBindings } from './ffi.ts'
import { requireKoffi } from './koffi.ts'

/**
 * Quote one argument according to CommandLineToArgvW parsing.
 * @param argument - one argv entry.
 * @returns bare or quoted command-line segment.
 */
export function quoteArg(argument: string): string {
  if (argument === '') return '""'
  if (!/[\s"]/u.test(argument)) return argument
  let quoted = '"'
  for (let index = 0; index < argument.length; index++) {
    let backslashes = 0
    while (index < argument.length && argument.charAt(index) === '\\') {
      backslashes += 1
      index += 1
    }
    if (index === argument.length) {
      quoted += '\\'.repeat(backslashes * 2)
    } else if (argument.charAt(index) === '"') {
      quoted += '\\'.repeat(backslashes * 2 + 1) + '"'
    } else {
      quoted += '\\'.repeat(backslashes) + argument.charAt(index)
    }
  }
  return quoted + '"'
}

/**
 * Build the mutable command line accepted by CreateProcessAsUserW.
 * @param program - executable argv entry.
 * @param args - remaining argv entries.
 * @returns joined Win32 command line.
 */
export function buildCommandLine(program: string, args: readonly string[]): string {
  return [program, ...args].map(quoteArg).join(' ')
}

function compareWindowsEnvironmentKeys(
  [left]: readonly [string, string],
  [right]: readonly [string, string],
): number {
  const foldedLeft = left.toUpperCase()
  const foldedRight = right.toUpperCase()
  return foldedLeft < foldedRight ? -1 : foldedLeft > foldedRight ? 1 : 0
}

function encodeWindowsEnvironment(env: Readonly<Record<string, string>>): Buffer {
  const entries = Object.entries(env).sort(compareWindowsEnvironmentKeys)
  const strings = entries.map(([key, value]) => {
    if (key.length === 0 || key.includes('\0') || key.includes('=') && !/^=[A-Za-z]:$/u.test(key) || value.includes('\0')) {
      throw Object.assign(new TypeError('Invalid Windows environment entry'), { code: 'ERR_INVALID_ARG_VALUE' })
    }
    return `${key}=${value}`
  })
  return Buffer.from(`${strings.join('\0')}\0\0`, 'utf16le')
}

interface ProcessSpawnOptions {
  /** Executable argv entry passed through CreateProcess. */
  command: string
  /** Arguments excluding the executable. */
  args: readonly string[]
  /** Existing child working directory. */
  cwd: string
}

/** Ordinary process creation inputs used by the local Win32 runner. */
export interface CurrentTokenProcessSpawnOptions extends ProcessSpawnOptions {
  /** Resolved executable path passed separately from the preserved argv entry. */
  applicationName: string
  /** Complete target environment with ordinary names or Windows drive-directory entries. */
  env: Readonly<Record<string, string>>
  /** Runner CRT descriptors carrying target stdin, stdout, and stderr. */
  stdio: CurrentTokenStdioFileDescriptors
}

/** Runner CRT descriptors whose OS handles become the target standard handles. */
export interface CurrentTokenStdioFileDescriptors {
  stdin: number
  stdout: number
  stderr: number
  /** Optional carrier and target descriptor for the inherited control pipe. */
  control?: 7
}

/** Restricted-token process creation inputs owned by the Windows ACL sandbox. */
export interface RestrictedProcessSpawnOptions extends ProcessSpawnOptions {
  /** Restricted primary token supplied by sandbox policy. */
  token: NativePtr
  /** Optional control pipe inherited at the same descriptor in the payload. */
  controlFileDescriptor?: 7
  /** Private name used by a local grant owner to observe or drain this exact Job. */
  jobName?: string
}

/** Piped Job with two caller-owned read ends. */
export interface SpawnedPipedProcess extends SpawnedJobProcess {
  /** Stdout pipe read end closed by drainPipe. */
  stdoutRead: NativePtr
  /** Stderr pipe read end closed by drainPipe. */
  stderrRead: NativePtr
}

/** Suspended child assigned to one caller-owned kill-on-close Job before resume. */
export interface SpawnedJobProcess {
  /** Direct child process id. */
  pid: number
  /** Process handle closed by waitForProcessExit. */
  process: NativePtr
  /** Job handle closed by the lifecycle owner. */
  job: NativePtr
}

interface PipePair {
  read: NativePtr
  write: NativePtr
}

function freeNative(pointer: NativePtr | undefined): void {
  if (pointer !== undefined) requireKoffi().free(pointer)
}

function closeBestEffort(api: Win32ProcessBindings, handle: NativePtr | null | undefined): void {
  if (!isNullPtr(handle)) api.closeHandle(handle)
}

function createPipe(api: Win32ProcessBindings, owned: Set<NativePtr>): PipePair {
  const readSlot = allocPtrSlot()
  let writeSlot: NativePtr | undefined
  try {
    writeSlot = allocPtrSlot()
    if (api.createPipe(readSlot, writeSlot, null, 0) === 0) throwLastError(api, 'CreatePipe')
    const read = decodePtr(readSlot)
    const write = decodePtr(writeSlot)
    if (read === null || write === null) {
      closeBestEffort(api, read)
      closeBestEffort(api, write)
      throwLastError(api, 'CreatePipe', 'null pipe handle')
    }
    owned.add(read)
    owned.add(write)
    return { read, write }
  } finally {
    freeNative(writeSlot)
    requireKoffi().free(readSlot)
  }
}

function closeAllOwned(api: Win32ProcessBindings, owned: Set<NativePtr>): void {
  for (const handle of owned) api.closeHandle(handle)
  owned.clear()
}

function createRestrictedProcess(
  api: Win32ProcessBindings,
  options: RestrictedProcessSpawnOptions,
  commandLine: string,
  creationFlags: number,
  startupInfo: NativePtr,
  processInfo: NativePtr,
): number {
  // The sandbox mutates its process environment before this call. Passing an
  // explicit block through Koffi makes CreateProcessAsUserW reject the request
  // with ERROR_INVALID_PARAMETER, so lpEnvironment remains NULL.
  return api.createProcessAsUserW(
    options.token,
    null,
    commandLine,
    null,
    null,
    1,
    creationFlags,
    null,
    options.cwd,
    startupInfo,
    processInfo,
  )
}

/**
 * Spawn a restricted child in a kill-on-close Job with captured stdout and stderr.
 * @param api - active binding table.
 * @param options - command, cwd, args, and restricted primary token.
 * @returns caller-owned Job, process and pipe read handles. Stdin is closed.
 */
export function spawnPipedProcess(
  api: Win32ProcessBindings,
  options: RestrictedProcessSpawnOptions,
): SpawnedPipedProcess {
  const owned = new Set<NativePtr>()
  try {
    const stdIn = createPipe(api, owned)
    const stdOut = createPipe(api, owned)
    const stdErr = createPipe(api, owned)
    const commandLine = buildCommandLine(options.command, options.args)
    const jobProcess = spawnJobProcess(api, options,
      () => ({ stdin: stdIn.read, stdout: stdOut.write, stderr: stdErr.write }),
      'CreateProcessAsUserW', (startupInfo, processInfo) =>
        createRestrictedProcess(api, options, commandLine, abi.CREATE_SUSPENDED, startupInfo, processInfo))
    owned.delete(stdOut.read)
    owned.delete(stdErr.read)
    return { ...jobProcess, stdoutRead: stdOut.read, stderrRead: stdErr.read }
  } finally {
    closeAllOwned(api, owned)
  }
}

const DEFAULT_PIPE_MAX_BYTES = 16 * 1024 * 1024
const PIPE_READ_BYTES = 64 * 1024

/**
 * Drain one anonymous pipe within its output budget.
 * @param api - active binding table.
 * @param handle - caller-owned pipe read end.
 * @param options - capture byte limit and cancellation signal.
 * @returns complete bytes read before EOF; the handle is always closed.
 */
export async function drainPipe(
  api: Win32ProcessBindings,
  handle: NativePtr,
  options: { maxBytes?: number; signal?: AbortSignal } = {},
): Promise<Buffer> {
  const maxBytes = options.maxBytes ?? DEFAULT_PIPE_MAX_BYTES
  let output = Buffer.alloc(0), bytes = 0
  let countSlot: NativePtr | undefined
  try {
    countSlot = allocUint32()
    for (;;) {
      options.signal?.throwIfAborted()
      if (api.peekNamedPipe(handle, null, 0, null, countSlot, null) === 0) {
        const win32Code = api.getLastError()
        if (win32Code === abi.ERROR_BROKEN_PIPE || win32Code === abi.ERROR_NO_DATA) return output.subarray(0, bytes)
        throwLastError(api, 'PeekNamedPipe', `drain failure after ${bytes} bytes`)
      }
      const available = decodeUint32(countSlot)
      if (available > maxBytes - bytes) throw new RangeError(`Windows process output exceeds ${maxBytes} bytes per stream`)
      if (available > 0) {
        const end = bytes + Math.min(available, PIPE_READ_BYTES)
        if (end > output.length) {
          const expanded = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(end, output.length * 2, 4096)))
          output.copy(expanded, 0, 0, bytes)
          output = expanded
        }
        const chunk = output.subarray(bytes, end)
        if (api.readFile(handle, chunk, chunk.length, countSlot, null) === 0) {
          throwLastError(api, 'ReadFile', `drain failure after ${bytes} bytes`)
        }
        bytes += decodeUint32(countSlot)
      }
      await delay(1)
    }
  } finally {
    freeNative(countSlot)
    api.closeHandle(handle)
  }
}

/** Stop and join an owned Job with admission already closed.
 * @param api - active Win32 bindings.
 * @param job - the caller's retained Job handle.
 */
export async function drainJob(api: Win32ProcessBindings, job: NativePtr): Promise<void> {
  if (isJobEmpty(api, job)) return
  terminateJob(api, job, 1)
  const observation = AbortSignal.timeout(5_000)
  while (!isJobEmpty(api, job)) await delay(10, undefined, { signal: observation })
}

async function waitForDirectExit(api: Win32ProcessBindings, process: NativePtr, signal: AbortSignal): Promise<number> {
  for (;;) {
    signal.throwIfAborted()
    const exitCode = pollProcessExit(api, process)
    if (exitCode !== undefined) return exitCode
    await delay(10)
  }
}

/**
 * Own both readers, the process and its Job until capture settles.
 * @param api - active binding table.
 * @param child - resources from spawnPipedProcess, transferred to this wait.
 * @param maxBytes - maximum bytes captured separately from stdout and stderr.
 * @returns direct exit and complete output, after any surviving descendants are stopped.
 */
export async function waitForPipedProcess(
  api: Win32ProcessBindings,
  child: SpawnedPipedProcess,
  maxBytes?: number,
): Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }> {
  const cancellation = new AbortController()
  const options = { ...maxBytes === undefined ? {} : { maxBytes }, signal: cancellation.signal }
  const settlement = [
    drainPipe(api, child.stdoutRead, options),
    drainPipe(api, child.stderrRead, options),
    waitForDirectExit(api, child.process, cancellation.signal).then(async (exitCode) => {
      await drainJob(api, child.job)
      return exitCode
    }),
  ] as const
  let result: { stdout: Buffer; stderr: Buffer; exitCode: number } | undefined
  const failures: unknown[] = []
  try {
    const [stdout, stderr, exitCode] = await Promise.all(settlement)
    result = { stdout, stderr, exitCode }
  } catch (error) {
    failures.push(error)
    cancellation.abort(error)
    await Promise.allSettled(settlement)
    try { await drainJob(api, child.job) }
    catch (cleanup) { failures.push(cleanup) }
  }
  for (const [handle, label] of [[child.process, 'piped process'], [child.job, 'piped process Job']] as const) {
    try { closeHandleChecked(api, handle, label) }
    catch (error) { failures.push(error) }
  }
  if (result !== undefined && failures.length === 0) return result
  if (failures.length === 1) throw failures[0]
  throw new AggregateError(failures, 'Windows process capture failed')
}

/**
 * Wait for a process and always close its handle.
 * @param api - active binding table.
 * @param process - caller-owned process handle.
 * @returns direct process exit code.
 */
export function waitForProcessExit(api: Win32ProcessBindings, process: NativePtr): number {
  let exitCodeSlot: NativePtr | undefined
  try {
    if (api.waitForSingleObject(process, abi.INFINITE) === 0xFFFFFFFF) {
      throwLastError(api, 'WaitForSingleObject')
    }
    exitCodeSlot = allocUint32()
    if (api.getExitCodeProcess(process, exitCodeSlot) === 0) throwLastError(api, 'GetExitCodeProcess')
    return decodeUint32(exitCodeSlot)
  } finally {
    freeNative(exitCodeSlot)
    api.closeHandle(process)
  }
}

function createKillOnCloseJob(api: Win32ProcessBindings, name: string | null = null): NativePtr {
  const job = api.createJobObjectW(null, name)
  if (isNullPtr(job)) throwLastError(api, 'CreateJobObjectW')
  if (name !== null && api.getLastError() === 183) {
    closeHandleChecked(api, job, 'existing Job name')
    throwWin32(api, 'CreateJobObjectW', 183, 'Job name already exists')
  }
  const information = Buffer.alloc(abi.JOBOBJECT_EXTENDED_LIMIT_SIZE)
  information.writeUInt32LE(
    abi.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    abi.JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET,
  )
  if (api.setInformationJobObject(
    job,
    abi.JobObjectExtendedLimitInformation,
    information,
    information.length,
  ) === 0) {
    const win32Code = api.getLastError()
    api.closeHandle(job)
    throwWin32(api, 'SetInformationJobObject', win32Code)
  }
  return job
}

interface ProcessStandardHandles {
  stdin: NativePtr
  stdout: NativePtr
  stderr: NativePtr
  control?: { fileDescriptor: 7; handle: NativePtr }
}

// Koffi exposes PVOID as an unsigned 64-bit bigint on supported Windows hosts.
const UV_INVALID_OS_FILE_HANDLE = 0xffff_ffff_ffff_ffffn
const UV_INVALID_FILE_DESCRIPTOR = 0xffff_ffff_ffff_fffen

function inheritedStandardHandles(api: Win32ProcessBindings, controlFileDescriptor?: 7): ProcessStandardHandles {
  const get = (selector: number, label: string): NativePtr => {
    const handle = api.getStdHandle(selector)
    if (!isNullPtr(handle)) return handle
    throwLastError(api, 'GetStdHandle', `null ${label} handle`)
  }
  return {
    stdin: get(abi.STD_INPUT_HANDLE, 'stdin'),
    stdout: get(abi.STD_OUTPUT_HANDLE, 'stdout'),
    stderr: get(abi.STD_ERROR_HANDLE, 'stderr'),
    ...controlFileDescriptor === undefined ? {} : {
      control: { fileDescriptor: controlFileDescriptor, handle: descriptorHandle(api, controlFileDescriptor, 'control') },
    },
  }
}

function descriptorHandle(api: Win32ProcessBindings, fileDescriptor: number, label: string): NativePtr {
  const handle = api.uvGetOsfhandle(fileDescriptor)
  if (
    isNullPtr(handle)
      || handle === UV_INVALID_OS_FILE_HANDLE
      || handle === UV_INVALID_FILE_DESCRIPTOR
  ) {
    throw new Error(`uv_get_osfhandle returned an invalid handle for target ${label} fd ${String(fileDescriptor)}`)
  }
  return handle
}

function targetCarrierHandles(
  api: CurrentTokenProcessBindings,
  descriptors: CurrentTokenStdioFileDescriptors,
): ProcessStandardHandles {
  return {
    stdin: descriptorHandle(api, descriptors.stdin, 'stdin'),
    stdout: descriptorHandle(api, descriptors.stdout, 'stdout'),
    stderr: descriptorHandle(api, descriptors.stderr, 'stderr'),
    ...descriptors.control === undefined ? {} : {
      control: { fileDescriptor: descriptors.control, handle: descriptorHandle(api, descriptors.control, 'control') },
    },
  }
}

/** An unassigned child has no kill-on-close owner. Keep its exact handle until exit. */
function failUnassignedSpawn(api: Win32ProcessBindings, job: NativePtr, info: ProcessInfoOutput, failure: Error): never {
  const child = info.hProcess
  const failures = [failure]
  let pending = false
  if (child === null) {
    closeBestEffort(api, info.hThread)
  } else {
    const detail = `pid ${info.dwProcessId}`
    let accepted = api.terminateProcess(child, 1) !== 0
    if (!accepted) failures.push(new Win32Error('TerminateProcess', api.getLastError(), detail))
    closeBestEffort(api, info.hThread)
    const wait = api.waitForSingleObject(child, 0)
    if (wait === 0) {
      api.closeHandle(child)
    } else {
      pending = true
      if (wait !== abi.WAIT_TIMEOUT) failures.push(new Win32Error('WaitForSingleObject', api.getLastError(), detail))
      // A referenced timer keeps the runner alive. Only retry a refused request
      // after the same process object is observed to be unsignalled.
      const timer = setInterval(() => {
        const state = api.waitForSingleObject(child, 0)
        if (state === 0) {
          clearInterval(timer)
          api.closeHandle(child)
        } else if (state === abi.WAIT_TIMEOUT && !accepted) {
          accepted = api.terminateProcess(child, 1) !== 0
        }
      }, 100)
    }
  }
  api.closeHandle(job)
  if (failures.length === 1) throw failure
  const status = pending ? 'Child exit remains unconfirmed. Cleanup continues.' : 'Child exit confirmed.'
  throw new AggregateError(failures, `${failures.map(error => error.message).join('. ')}. ${status}`, { cause: failure })
}

/** Shared suspended-create, Job-assignment, and resume lifecycle. */
function spawnJobProcess(
  api: Win32ProcessBindings,
  options: ProcessSpawnOptions,
  resolveStdio: () => ProcessStandardHandles,
  createName: 'CreateProcessAsUserW' | 'CreateProcessW',
  create: (startupInfo: NativePtr, processInfo: NativePtr) => number,
  jobName?: string,
): SpawnedJobProcess {
  const job = createKillOnCloseJob(api, jobName ?? null)
  const enabled: NativePtr[] = []
  let startupInfo: NativePtr | undefined
  let processInfo: NativePtr | undefined
  let controlDescriptorBlock: { pointer: NativePtr; length: number } | undefined
  let created = 0
  let createFailureCode = 0
  try {
    const stdio = resolveStdio()
    const inherited: Array<readonly [NativePtr, string]> = [
      [stdio.stdin, 'stdin'],
      [stdio.stdout, 'stdout'],
      [stdio.stderr, 'stderr'],
    ]
    if (stdio.control !== undefined) inherited.push([stdio.control.handle, 'control'])
    for (const [handle, label] of inherited) {
      if (api.setHandleInformation(handle, abi.HANDLE_FLAG_INHERIT, abi.HANDLE_FLAG_INHERIT) === 0) {
        throwLastError(api, 'SetHandleInformation', `${label} (enable inherit)`)
      }
      enabled.push(handle)
    }
    const controlBytes = stdio.control === undefined
      ? undefined
      : inheritedControlStdio(api, { ...stdio, control: stdio.control })
    if (controlBytes !== undefined) {
      const koffi = requireKoffi()
      controlDescriptorBlock = { pointer: koffi.alloc('uint8', controlBytes.length) as NativePtr, length: controlBytes.length }
      koffi.encode(controlDescriptorBlock.pointer, 'uint8', controlBytes, controlBytes.length)
    }
    startupInfo = allocStartupInfo()
    encodeStartupInfo(startupInfo, {
      cb: abi.STARTUPINFOW_SIZE,
      // Preserve console inheritance: CREATE_NO_WINDOW can fail restricted-token DLL initialization.
      dwFlags: abi.STARTF_USESTDHANDLES | abi.STARTF_USESHOWWINDOW,
      wShowWindow: abi.SW_HIDE,
      hStdInput: stdio.stdin,
      hStdOutput: stdio.stdout,
      hStdError: stdio.stderr,
      ...controlDescriptorBlock === undefined ? {} : {
        cbReserved2: controlDescriptorBlock.length,
        lpReserved2: controlDescriptorBlock.pointer,
      },
    })
    processInfo = allocProcessInfo()
    created = create(startupInfo, processInfo)
    if (created === 0) createFailureCode = api.getLastError()
  } catch (error) {
    freeNative(processInfo)
    api.closeHandle(job)
    throw error
  } finally {
    freeNative(startupInfo)
    freeNative(controlDescriptorBlock?.pointer)
    for (const handle of enabled) {
      // The runner spawns nothing else; cleanup failure must not mask the child.
      api.setHandleInformation(handle, abi.HANDLE_FLAG_INHERIT, 0)
    }
  }
  if (created === 0) {
    freeNative(processInfo)
    api.closeHandle(job)
    throwWin32(
      api,
      createName,
      createFailureCode,
      `command: ${options.command}, cwd: ${options.cwd}`,
    )
  }
  let info: ReturnType<typeof decodeProcessInfo>
  try {
    info = decodeProcessInfo(processInfo)
  } finally {
    freeNative(processInfo)
  }
  if (info.hProcess === null || info.hThread === null) {
    failUnassignedSpawn(api, job, info,
      new Error(`${createName} succeeded but returned null process/thread handles (pid ${info.dwProcessId})`))
  }
  if (api.assignProcessToJobObject(job, info.hProcess) === 0) {
    failUnassignedSpawn(api, job, info,
      new Win32Error('AssignProcessToJobObject', api.getLastError(), `pid ${info.dwProcessId}`))
  }
  if (api.resumeThread(info.hThread) === 0xFFFFFFFF) {
    const win32Code = api.getLastError()
    closeBestEffort(api, info.hThread)
    closeBestEffort(api, info.hProcess)
    api.closeHandle(job)
    throwWin32(api, 'ResumeThread', win32Code, `pid ${info.dwProcessId}`)
  }
  closeBestEffort(api, info.hThread)
  return { pid: info.dwProcessId, process: info.hProcess, job }
}

/**
 * Spawn a restricted-token process suspended with hidden initial windows, assign its Job, then resume it.
 * @param api - active binding table.
 * @param options - command, cwd, args, and restricted primary token.
 * @returns caller-owned process and Job handles after successful resume.
 * @remarks Node clears stdio handle inheritability at startup through
 * uv_disable_stdio_inheritance. This operation temporarily restores the bits
 * required by STARTF_USESTDHANDLES. Restoring them afterward is best-effort:
 * failure must not replace the already-created child's outcome.
 */
export function spawnInheritedJobProcess(
  api: Win32ProcessBindings,
  options: RestrictedProcessSpawnOptions,
): SpawnedJobProcess {
  const commandLine = buildCommandLine(options.command, options.args)
  return spawnJobProcess(api, options, () => inheritedStandardHandles(api, options.controlFileDescriptor), 'CreateProcessAsUserW', (startupInfo, processInfo) =>
    createRestrictedProcess(
      api,
      options,
      commandLine,
      abi.CREATE_SUSPENDED,
      startupInfo,
      processInfo,
    ), options.jobName)
}

/**
 * Spawn an ordinary process suspended with hidden initial windows, assign its Job, then resume it.
 * @param api - active binding table.
 * @param options - command, cwd, argv, and target carrier descriptors.
 * @returns caller-owned process and Job handles after successful resume.
 */
export function spawnCurrentTokenJobProcess(
  api: CurrentTokenProcessBindings,
  options: CurrentTokenProcessSpawnOptions,
): SpawnedJobProcess {
  const commandLine = buildCommandLine(options.command, options.args)
  const environment = encodeWindowsEnvironment(options.env)
  return spawnJobProcess(api, options, () => targetCarrierHandles(api, options.stdio), 'CreateProcessW', (startupInfo, processInfo) =>
    api.createProcessW(
      options.applicationName,
      commandLine,
      null,
      null,
      1,
      abi.CREATE_SUSPENDED | abi.CREATE_UNICODE_ENVIRONMENT,
      environment,
      options.cwd,
      startupInfo,
      processInfo,
    ))
}

/**
 * Verify that an unnamed kill-on-close Job can be created and released now.
 * @param api - active binding table.
 */
export function probeCurrentTokenJobSupport(api: CurrentTokenProcessBindings): void {
  const job = createKillOnCloseJob(api)
  closeHandleChecked(api, job, 'current-token Job capability probe')
}

/**
 * Poll one process handle without blocking the runner event loop.
 * @param api - active binding table.
 * @param process - caller-owned process handle.
 * @returns the direct exit code when signalled, or undefined while running.
 */
export function pollProcessExit(api: Win32ProcessBindings, process: NativePtr): number | undefined {
  const waitResult = api.waitForSingleObject(process, 0)
  if (waitResult === abi.WAIT_TIMEOUT) return undefined
  if (waitResult === 0xFFFFFFFF) throwLastError(api, 'WaitForSingleObject')
  const exitCodeSlot = allocUint32()
  try {
    if (api.getExitCodeProcess(process, exitCodeSlot) === 0) throwLastError(api, 'GetExitCodeProcess')
    return decodeUint32(exitCodeSlot)
  } finally {
    requireKoffi().free(exitCodeSlot)
  }
}

/**
 * Return whether a Job has no active processes.
 * @param api - active binding table.
 * @param job - caller-owned Job handle.
 * @returns true once the Job reports zero active processes.
 */
export function isJobEmpty(api: Win32ProcessBindings, job: NativePtr): boolean {
  const information = Buffer.alloc(abi.JOBOBJECT_BASIC_ACCOUNTING_SIZE)
  if (api.queryInformationJobObject(
    job,
    abi.JobObjectBasicAccountingInformation,
    information,
    information.length,
    null,
  ) === 0) {
    throwLastError(api, 'QueryInformationJobObject', 'active process count')
  }
  return information.readUInt32LE(abi.JOBOBJECT_BASIC_ACCOUNTING_ACTIVE_PROCESSES_OFFSET) === 0
}

/**
 * Terminate every process in a Job.
 * @param api - active binding table.
 * @param job - caller-owned Job handle.
 * @param exitCode - direct Windows exit code assigned to members.
 */
export function terminateJob(api: Win32ProcessBindings, job: NativePtr, exitCode: number): void {
  if (api.terminateJobObject(job, exitCode) === 0) throwLastError(api, 'TerminateJobObject')
}

/**
 * Close a caller-owned handle and report a labelled Win32 failure.
 * @param api - active binding table.
 * @param handle - handle to close.
 * @param detail - lifecycle label for diagnostics.
 */
export function closeHandleChecked(api: Win32ProcessBindings, handle: NativePtr, detail: string): void {
  if (api.closeHandle(handle) === 0) throwLastError(api, 'CloseHandle', detail)
}
