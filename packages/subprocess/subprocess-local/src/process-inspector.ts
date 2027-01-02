/** Platform process-table inspection for terminal readiness, signals, and teardown. */

import { closeSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { constants } from 'node:os'
import { fileURLToPath } from 'node:url'
import type { SubprocessTerminalSignal } from '@deepseek-ai/dsh-subprocess'
import { createLazyRequire } from '@deepseek-ai/dsh-lazy-require'
import { createWindowsProcessInspector } from './windows-inspector.ts'
import { parseProcStat } from './proc-stat.ts'

export { parseProcStat, linuxProcessGroupLiveMember } from './proc-stat.ts'

/** PID plus start identity, preventing teardown escalation after PID reuse. */
export interface ProcessIdentity {
  pid: number
  started: string
}

interface FileStatus {
  readonly rdev: number
  isCharacterDevice(): boolean
}

/**
 * One observation of the platform process table, shared by every question a
 * single readiness poll or teardown pass asks.
 *
 * Each snapshot reads the table at most once with `/bin/ps` on macOS, a
 * `/proc` walk on Linux or Toolhelp32 on Windows. macOS also caches the
 * first native identity and state read for each requested PID. Windows
 * reads liveness from a handle, so it skips enumeration for liveness alone.
 *
 * A snapshot answers what the process table showed, which is what batch
 * filtering wants and what signalling must not use: {@link ProcessInspector.isAlive}
 * is the fence a signal takes, because it reads current state instead.
 */
export interface ProcessSnapshot {
  /** Whether the process-table scan omitted no unreadable rows; absent means unverified. */
  readonly complete?: boolean
  /**
   * Return the root and its transitive descendants as observed, children first.
   * @param rootPid - tree root to descend from.
   * @returns Observed root and descendants, children before parents.
   */
  tree(rootPid: number): ProcessIdentity[]
  /**
   * Return observed members of one POSIX process session.
   * @param sessionId - POSIX session identifier.
   * @returns Observed session members, empty where the platform's table omits session ids.
   */
  session(sessionId: number): ProcessIdentity[]
  /**
   * Return whether the exact identity was a non-quiescent process.
   * @param identity - PID plus start identity to match.
   * @returns Whether that exact identity — not merely that PID — was running.
   * @throws when the platform cannot distinguish an unreadable process from an exited one.
   */
  alive(identity: ProcessIdentity): boolean
}

/** Injectable OS process operations used by one local PTY session. */
export interface ProcessInspector {
  /** Require a verified root before signalling the shell, including during synchronous Host exit. */
  readonly requireVerifiedRoot?: boolean
  foregroundPgid(shellPid: number): number | undefined
  /**
   * Capture an independent start identity while the backend still owns the newly spawned root.
   * @param pid - PID returned by the synchronous terminal allocation.
   * @returns A current identity check, or undefined when independent ownership is unavailable.
   */
  captureTerminalRoot?(pid: number): (() => boolean) | undefined
  /**
   * Report whether the foreground group waits on the terminal shell's stdin.
   *
   * @param pgid Foreground process-group identifier.
   * @param shellPid Persistent terminal shell process identifier.
   * @returns Whether a group member is blocked reading the shell's terminal input.
   */
  isStdinWaiting(pgid: number, shellPid: number): boolean
  /**
   * Read the process table once and answer tree, session, and liveness from it.
   * @returns A process-table observation whose reads are shared.
   * @throws when the platform process table cannot be enumerated.
   */
  snapshot(): ProcessSnapshot
  /**
   * Return whether the exact identity is a non-quiescent process right now.
   *
   * Reads the narrowest per-identity source the platform offers rather than a
   * whole table, so a signalling round can re-check every target without
   * paying for a scan. Callers filtering many members at once want
   * {@link ProcessSnapshot.alive} instead.
   *
   * @param identity - PID plus start identity to match.
   * @returns Whether that exact identity — not merely that PID — is running.
   * @throws when the platform cannot determine that identity's state.
   */
  isAlive(identity: ProcessIdentity): boolean
  signalGroup(pgid: number, signal: SubprocessTerminalSignal): void
  /**
   * Signal one exact process identity, fenced against PID reuse.
   *
   * The fence reads current state immediately before the signal. An observation
   * taken earlier in the same round cannot stand in for it: the observation
   * preserves the original PID-to-start-time pairing, so a recycled PID would
   * still match and take a signal meant for the process that exited.
   *
   * @param identity - PID plus start identity to signal.
   * @param signal - termination signal to deliver.
   */
  signalProcess(identity: ProcessIdentity, signal: 'SIGTERM' | 'SIGKILL'): void
}

/** Testable boundary around filesystem, process-table, and signal syscalls. */
export interface ProcessInspectorInternals {
  readFile(path: string): string
  readDir(path: string): string[]
  readLink(path: string): string
  stat(path: string): FileStatus
  open(path: string): number
  read(fd: number, buffer: Buffer, length: number, position: number): number
  close(fd: number): void
  exec(file: string, args: string[]): string
  kill(pid: number, signal: NodeJS.Signals): void
  /** A native process record, undefined on ESRCH. Other inspection failures throw. */
  readMacProcess?: (pid: number) => { parentPid: number; started: string; zombie: boolean; foreground?: number } | undefined
}

const requireKoffi = createLazyRequire<typeof import('koffi')['default']>('koffi', import.meta.url)

/* v8 ignore start -- thin OS bindings; injected logic is unit-tested and real platform composition exercises them. */
function defaultProcessInspectorInternals(commandTimeoutMs: number, platform: NodeJS.Platform): ProcessInspectorInternals {
  return {
    readFile: path => readFileSync(path, 'utf8'),
    readDir: path => readdirSync(path),
    readLink: path => readlinkSync(path, 'utf8'),
    stat: path => statSync(path),
    open: path => openSync(path, 'r'),
    read: (fd, buffer, length, position) => readSync(fd, buffer, 0, length, position),
    close: closeSync,
    exec: (file, args) => execFileSync(file, args, { encoding: 'utf8', timeout: Math.ceil(commandTimeoutMs), killSignal: 'SIGKILL' }),
    kill: (pid, signal) => process.kill(pid, signal),
    ...platform === 'darwin' && process.platform === 'darwin' ? { readMacProcess: macProcessReader() } : {},
  }
}

/**
 * Read the macOS SDK's 64-bit proc_bsdinfo layout, shared by arm64 and x64.
 * @returns a reader that returns undefined on ESRCH and throws for an unreadable identity.
 */
export function macProcessReader(): NonNullable<ProcessInspectorInternals['readMacProcess']> {
  type ProcPidInfo = (pid: number, flavor: number, arg: bigint, buffer: Buffer, size: number) => number
  const PROC_PIDTBSDINFO = 3
  const SZOMB = 5
  const record = Buffer.alloc(136)
  let read: ProcPidInfo | undefined
  return (pid) => {
    const koffi = requireKoffi()
    read ??= koffi.load(null).func(
      'int proc_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int buffersize)',
    ) as ProcPidInfo
    const size = read(pid, PROC_PIDTBSDINFO, 0n, record, record.length)
    if (size === 0) {
      const errno = koffi.errno()
      if (errno === constants.errno.ESRCH) return undefined
      throw new Error(`Cannot inspect process identity: proc_pidinfo(${pid}) failed with errno ${errno}`)
    }
    if (size !== record.length || record.readUInt32LE(12) !== pid) {
      throw new Error(`Cannot inspect process identity: invalid proc_pidinfo record for ${pid}`)
    }
    return {
      parentPid: record.readUInt32LE(16),
      started: `${record.readBigUInt64LE(120)}:${record.readBigUInt64LE(128)}`,
      zombie: record.readUInt32LE(4) === SZOMB,
      ...record.readInt32LE(112) > 0 ? { foreground: record.readInt32LE(112) } : {},
    }
  }
}
/* v8 ignore stop */

function readLinuxStat(internals: ProcessInspectorInternals, pid: number): ReturnType<typeof parseProcStat> {
  try {
    const stat = parseProcStat(internals.readFile(`/proc/${pid}/stat`))
    return stat?.pid === pid ? stat : undefined
  } catch (_unreadableProcEntry) {
    return undefined
  }
}

// `/proc/<pid>/stat` renders tty_nr as a signed 32-bit device number, while
// Node exposes the same st_rdev bits as a nonnegative number.
function linuxDeviceNumber(value: number): number {
  return value >>> 0
}

// `/dev/tty` reports the alias device instead of the selected PTY through stat,
// so its owning process's tty_nr is the only comparable terminal identity.
function readLinuxTerminalDevice(
  internals: ProcessInspectorInternals,
  pid: number,
  ttyDevice: number,
  tid?: number,
): number | undefined {
  const terminalDevice = linuxDeviceNumber(ttyDevice)
  if (terminalDevice === 0) return undefined
  const path = tid === undefined ? `/proc/${pid}/fd/0` : `/proc/${pid}/task/${tid}/fd/0`
  try {
    const target = internals.readLink(path)
    if (target === '/dev/tty') return terminalDevice
    const status = internals.stat(path)
    return status.isCharacterDevice() && linuxDeviceNumber(status.rdev) === terminalDevice
      ? terminalDevice
      : undefined
  } catch (_unreadableStdinDevice) {
    return undefined
  }
}

function numericEntries(internals: ProcessInspectorInternals, path: string): number[] | undefined {
  try {
    return internals.readDir(path).filter(entry => /^\d+$/.test(entry)).map(Number)
  } catch (_unreadableProcDirectory) {
    return undefined
  }
}

interface SyscallInfo {
  number: number
  args: number[]
}

function readSyscall(internals: ProcessInspectorInternals, pid: number, tid: number): SyscallInfo | undefined {
  try {
    const text = internals.readFile(`/proc/${pid}/task/${tid}/syscall`).trim()
    if (text === 'running' || text.startsWith('-1 ')) return undefined
    const fields = text.split(/\s+/)
    const number = Number(fields[0])
    const args = fields.slice(1, 7).map(field => Number.parseInt(field, 16))
    if (!Number.isSafeInteger(number) || args.some(value => !Number.isSafeInteger(value))) return undefined
    return { number, args }
  } catch (_unreadableSyscall) {
    return undefined
  }
}

function readMemory(
  internals: ProcessInspectorInternals,
  pid: number,
  address: number,
  length: number,
): Buffer | undefined {
  let fd: number | undefined
  try {
    fd = internals.open(`/proc/${pid}/mem`)
    const buffer = Buffer.alloc(length)
    const count = internals.read(fd, buffer, length, address)
    return buffer.subarray(0, count)
  } catch (_unreadableProcessMemory) {
    return undefined
  } finally {
    if (fd !== undefined) internals.close(fd)
  }
}

function fdSetHasStdin(internals: ProcessInspectorInternals, pid: number, address: number): boolean {
  return address !== 0 && (readMemory(internals, pid, address, 8)?.[0] ?? 0) % 2 === 1
}

function pollHasStdin(
  internals: ProcessInspectorInternals,
  pid: number,
  address: number,
  count: number,
): boolean {
  if (address === 0 || count <= 0) return false
  const memory = readMemory(internals, pid, address, Math.min(count, 1024) * 8)
  if (memory === undefined) return false
  for (let offset = 0; offset + 8 <= memory.length; offset += 8) {
    if (memory.readInt32LE(offset) === 0 && (memory.readInt16LE(offset + 4) & 0x001) !== 0) return true
  }
  return false
}

function epollHasStdin(internals: ProcessInspectorInternals, pid: number, tid: number, epfd: number): boolean {
  const EPOLLIN = 0x001
  const EPOLLRDNORM = 0x040
  try {
    return internals.readFile(`/proc/${pid}/task/${tid}/fdinfo/${epfd}`)
      .split('\n')
      .some((line) => {
        const events = /^\s*tfd:\s+0\s+events:\s+([\da-fA-F]+)(?:\s|$)/.exec(line)?.[1]
        return events !== undefined && (Number.parseInt(events, 16) & (EPOLLIN | EPOLLRDNORM)) !== 0
      })
  } catch (_unreadableFdInfo) {
    return false
  }
}

interface SyscallTable {
  read: number
  select?: number
  pselect: number
  poll?: number
  ppoll: number
  epollWait?: number
  epollPwait: number
}

const SYSCALLS: Partial<Record<NodeJS.Architecture, SyscallTable>> = {
  x64: { read: 0, select: 23, pselect: 270, poll: 7, ppoll: 271, epollWait: 232, epollPwait: 281 },
  arm64: { read: 63, pselect: 72, ppoll: 73, epollPwait: 22 },
}

const SUPPORTED_SYSCALL_TABLES = Object.values(SYSCALLS)

// `/proc/<pid>/task/<tid>/syscall` uses the kernel ABI's numbers. User-mode
// emulation can therefore expose a supported table different from process.arch.
function linuxSyscallTables(arch: NodeJS.Architecture): readonly SyscallTable[] | undefined {
  const primary = SYSCALLS[arch]
  if (primary === undefined) return undefined
  return [primary, ...SUPPORTED_SYSCALL_TABLES.filter(table => table !== primary)]
}

function syscallWaitsOnStdin(
  internals: ProcessInspectorInternals,
  pid: number,
  tid: number,
  syscall: SyscallInfo,
  tables: readonly SyscallTable[],
): boolean {
  const [a0 = 0, a1 = 0, a2 = 0] = syscall.args
  for (const table of tables) {
    if (syscall.number === table.read) return a0 === 0
    if (syscall.number === table.select || syscall.number === table.pselect) {
      return a0 >= 1 && fdSetHasStdin(internals, pid, a1)
    }
    if (syscall.number === table.poll || syscall.number === table.ppoll) {
      return a1 >= 1 && pollHasStdin(internals, pid, a0, a1)
    }
    if (syscall.number === table.epollWait || syscall.number === table.epollPwait) {
      return a2 >= 1 && epollHasStdin(internals, pid, tid, a0)
    }
  }
  return false
}

abstract class PosixProcessInspector implements ProcessInspector {
  constructor(protected readonly internals: ProcessInspectorInternals) {}

  abstract foregroundPgid(shellPid: number): number | undefined
  abstract isStdinWaiting(pgid: number, shellPid: number): boolean
  abstract snapshot(): ProcessSnapshot
  abstract isAlive(identity: ProcessIdentity): boolean

  signalGroup(pgid: number, signal: SubprocessTerminalSignal): void {
    this.internals.kill(-pgid, signal)
  }

  signalProcess(identity: ProcessIdentity, signal: 'SIGTERM' | 'SIGKILL'): void {
    if (this.isAlive(identity)) this.internals.kill(identity.pid, signal)
  }
}

interface ProcessTreeEntry {
  pid: number
  parentPid: number
}

/** One process-table row, carrying the fields a platform's table exposes. */
interface ProcessRow extends ProcessTreeEntry, ProcessIdentity {
  /** POSIX session identifier, or undefined where the table omits it. */
  session: number | undefined
  /** Single-letter process state, or undefined where the table omits it. */
  state: string | undefined
}

// Zombie and dead states answer "present in the table" but never "still
// running"; a table without a state column can only report presence.
function quiescent(state: string | undefined): boolean {
  return state !== undefined && /^[ZXx]$/.test(state)
}

/** Incomplete enumeration cannot establish absence; a present row still carries its own identity. */
function observedAlive(row: ProcessRow | undefined, identity: ProcessIdentity, complete: boolean): boolean {
  if (row === undefined && !complete) throw new Error('Cannot inspect process identity: process observation is incomplete')
  return row?.started === identity.started && !quiescent(row.state)
}

class PosixProcessSnapshot implements ProcessSnapshot {
  private readonly byPid: Map<number, ProcessRow>

  constructor(private readonly rows: ProcessRow[], readonly complete: boolean) {
    this.byPid = new Map(rows.map(row => [row.pid, row]))
  }

  tree(rootPid: number): ProcessIdentity[] {
    return processTree(this.rows, rootPid, row => row.started)
  }

  session(sessionId: number): ProcessIdentity[] {
    return this.rows.flatMap(row =>
      row.session === sessionId ? [{ pid: row.pid, started: row.started }] : [])
  }

  alive(identity: ProcessIdentity): boolean {
    return observedAlive(this.byPid.get(identity.pid), identity, this.complete)
  }
}

function processTree<T extends ProcessTreeEntry>(
  entries: T[],
  rootPid: number,
  identify: (entry: T) => string | undefined,
): ProcessIdentity[] {
  const byPid = new Map(entries.map(entry => [entry.pid, entry]))
  const root = byPid.get(rootPid)
  if (root === undefined) return []
  const byParent = new Map<number, T[]>()
  for (const entry of entries) {
    const children = byParent.get(entry.parentPid) ?? []
    children.push(entry)
    byParent.set(entry.parentPid, children)
  }
  const visited = new Set<number>()
  const result: ProcessIdentity[] = []
  const visit = (entry: T): void => {
    if (visited.has(entry.pid)) return
    visited.add(entry.pid)
    const started = identify(entry)
    if (started === undefined) return
    for (const child of byParent.get(entry.pid) ?? []) visit(child)
    result.push({ pid: entry.pid, started })
  }
  visit(root)
  return result
}

class LinuxProcessInspector extends PosixProcessInspector {
  constructor(
    private readonly arch: NodeJS.Architecture,
    internals: ProcessInspectorInternals,
  ) {
    super(internals)
  }

  foregroundPgid(shellPid: number): number | undefined {
    const tpgid = readLinuxStat(this.internals, shellPid)?.tpgid
    return tpgid !== undefined && tpgid > 0 ? tpgid : undefined
  }

  isStdinWaiting(pgid: number, shellPid: number): boolean {
    const tables = linuxSyscallTables(this.arch)
    if (tables === undefined) return false
    const shell = readLinuxStat(this.internals, shellPid)
    if (shell === undefined) return false
    const terminalDevice = readLinuxTerminalDevice(this.internals, shellPid, shell.ttyDevice)
    if (terminalDevice === undefined) return false
    for (const pid of numericEntries(this.internals, '/proc') ?? []) {
      const process = readLinuxStat(this.internals, pid)
      if (process?.pgrp !== pgid) continue
      for (const tid of numericEntries(this.internals, `/proc/${pid}/task`) ?? []) {
        const syscall = readSyscall(this.internals, pid, tid)
        if (syscall !== undefined
          && syscallWaitsOnStdin(this.internals, pid, tid, syscall, tables)
          && readLinuxTerminalDevice(this.internals, pid, process.ttyDevice, tid) === terminalDevice) return true
      }
    }
    return false
  }

  isAlive(identity: ProcessIdentity): boolean {
    let contents: string
    try {
      contents = this.internals.readFile(`/proc/${identity.pid}/stat`)
    } catch (error: unknown) {
      if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH')) return false
      throw error
    }
    const stat = parseProcStat(contents)
    if (stat === undefined || stat.pid !== identity.pid) throw new Error('Cannot inspect process identity: process stat is invalid')
    return stat.started === identity.started && !quiescent(stat.state)
  }

  snapshot(): ProcessSnapshot {
    const pids = numericEntries(this.internals, '/proc')
    if (pids === undefined) throw new Error('Cannot inspect processes: /proc directory is unreadable')
    let complete = true
    const rows = pids.flatMap((pid) => {
      const stat = readLinuxStat(this.internals, pid)
      if (stat === undefined) complete = false
      return stat === undefined ? [] : [{
        pid,
        parentPid: stat.parentPid,
        started: stat.started,
        session: stat.session,
        state: stat.state,
      }]
    })
    return new PosixProcessSnapshot(rows, complete)
  }

}

function macProcessRow(internals: ProcessInspectorInternals, pid: number): ProcessRow | undefined {
  if (internals.readMacProcess === undefined) throw new Error('Cannot inspect process identity: native macOS reader unavailable')
  const record = internals.readMacProcess(pid)
  if (record === undefined) return undefined
  return { pid, parentPid: record.parentPid, started: record.started, session: undefined, state: record.zombie ? 'Z' : undefined }
}

// ps supplies topology only. Read native records just for the requested
// trees and tracked identities, leaving unrelated processes unqueried.
function macProcessSnapshot(internals: ProcessInspectorInternals): ProcessSnapshot {
  let complete = true
  const links = internals.exec('/bin/ps', ['-axo', 'pid=,ppid=']).split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
    if (match?.[1] === undefined || match[2] === undefined) {
      if (line.trim().length > 0) complete = false
      return []
    }
    return [{ pid: Number(match[1]), parentPid: Number(match[2]) }]
  })
  const pids = new Set(links.map(link => link.pid))
  const rows = new Map<number, ProcessRow | undefined>()
  function lookup(pid: number): ProcessRow | undefined {
    if (!pids.has(pid)) return undefined
    if (!rows.has(pid)) rows.set(pid, macProcessRow(internals, pid))
    return rows.get(pid)
  }
  return {
    get complete() { return complete },
    tree(rootPid) {
      return processTree(links, rootPid, ({ pid, parentPid }) => {
        const row = lookup(pid)
        if (row?.parentPid !== parentPid) {
          complete = false
          return undefined
        }
        return row.started
      })
    },
    session: () => [],
    alive: identity => observedAlive(lookup(identity.pid), identity, complete),
  }
}

class MacProcessInspector extends PosixProcessInspector {
  captureTerminalRoot(pid: number): (() => boolean) | undefined {
    const read = this.internals.readMacProcess
    if (read === undefined) return undefined
    const childStart = (): string | undefined => {
      const row = read(pid)
      return row?.parentPid === process.pid && !row.zombie ? row.started : undefined
    }
    const started = childStart()
    return started === undefined ? undefined : () => childStart() === started
  }

  foregroundPgid(shellPid: number): number | undefined {
    try {
      const value = Number(this.internals.exec('/bin/ps', ['-o', 'tpgid=', '-p', String(shellPid)]).trim())
      return Number.isSafeInteger(value) && value > 0 ? value : undefined
    } catch (_missingProcess) {
      return undefined
    }
  }

  isStdinWaiting(_pgid: number, _shellPid: number): boolean {
    return false
  }

  isAlive(identity: ProcessIdentity): boolean {
    return observedAlive(macProcessRow(this.internals, identity.pid), identity, true)
  }

  snapshot(): ProcessSnapshot {
    return macProcessSnapshot(this.internals)
  }

}

/**
 * Create the supported platform inspector or fail at plugin load.
 * @param commandTimeoutMs - owning spawn's grace period, bounding each native helper independently.
 * @param platform - target Node platform.
 * @param arch - target CPU architecture for Linux syscall numbers.
 * @param internals - filesystem/process boundary, injectable for deterministic tests.
 * @returns Platform process inspector.
 */
export function createProcessInspector(
  commandTimeoutMs: number,
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
  internals: ProcessInspectorInternals = defaultProcessInspectorInternals(commandTimeoutMs, platform),
): ProcessInspector {
  if (platform === 'linux') return new LinuxProcessInspector(arch, internals)
  if (platform === 'darwin') return new MacProcessInspector(internals)
  if (platform === 'win32') return createWindowsProcessInspector(commandTimeoutMs)
  throw new Error(`subprocess-local: terminal inspection is unsupported on platform ${platform}`)
}

type TreeRow = ProcessTreeEntry & ProcessIdentity

function readTreeResult(value: unknown, root: ProcessIdentity): TreeRow[] {
  if (!Array.isArray(value)) throw new Error('Invalid terminal query result')
  const rows: TreeRow[] = []
  const seen = new Set<number>()
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object'
      || !('pid' in item) || typeof item.pid !== 'number' || !Number.isSafeInteger(item.pid) || item.pid <= 1
      || !('parentPid' in item) || typeof item.parentPid !== 'number' || !Number.isSafeInteger(item.parentPid)
      || !('started' in item) || typeof item.started !== 'string' || !/^\d+:\d+$/u.test(item.started)
      || seen.has(item.pid)) throw new Error('Malformed terminal process identity')
    if (rows.length === 0
      ? item.pid !== root.pid || item.started !== root.started || item.parentPid !== process.pid
      : !seen.has(item.parentPid)) throw new Error('Unowned terminal process')
    seen.add(item.pid)
    rows.push({ pid: item.pid, parentPid: item.parentPid, started: item.started })
  }
  return rows
}

/** One instance per local terminal. Its root identity cannot be reassigned to another shell. */
class NativeTerminalInspector extends MacProcessInspector {
  readonly requireVerifiedRoot = true
  private root: ProcessIdentity | undefined

  constructor(private readonly timeoutMs: number) {
    super(defaultProcessInspectorInternals(timeoutMs, 'darwin'))
  }

  override captureTerminalRoot(pid: number): (() => boolean) | undefined {
    if (this.root !== undefined) throw new Error('Terminal root already captured')
    const row = macProcessRow(this.internals, pid)
    if (!row || row.parentPid !== process.pid || quiescent(row.state)) return undefined
    const { started } = row
    this.root = { pid, started }
    return () => {
      const current = macProcessRow(this.internals, pid)
      return current?.parentPid === process.pid && current.started === started && !quiescent(current.state)
    }
  }

  override foregroundPgid(pid: number): number | undefined {
    if (pid !== this.root?.pid) return undefined
    const row = this.internals.readMacProcess?.(pid)
    if (!row || row.started !== this.root.started || row.parentPid !== process.pid || row.zombie) return undefined
    return row.foreground
  }

  override snapshot(): ProcessSnapshot {
    const root = this.root
    if (!root) throw new Error('Terminal root could not be verified')
    const source = import.meta.url.endsWith('.ts')
    const entry = fileURLToPath(new URL(source ? './runner-darwin-tree.ts' : './runner-darwin-tree.js', import.meta.url))
    const loader = source ? ['--import', import.meta.resolve('tsx/esm')] : []
    const args = [...loader, entry, String(root.pid), root.started]
    const raw = execFileSync(process.execPath, args, {
      encoding: 'utf8', env: { NODE_DISABLE_COMPILE_CACHE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'], timeout: Math.ceil(this.timeoutMs), killSignal: 'SIGKILL',
    })
    const rows = readTreeResult(JSON.parse(raw), root)
    if (rows.length === 0 && this.isAlive(root)) throw new Error('Live terminal root missing from query')
    for (const entry of rows) {
      const current = macProcessRow(this.internals, entry.pid)
      if (!current || current.started !== entry.started || current.parentPid !== entry.parentPid) {
        throw new Error('Terminal identity changed during query')
      }
    }
    const members = processTree(rows, root.pid, entry => entry.started)
    return {
      complete: true,
      tree: pid => pid === root.pid ? members : [],
      session: () => [],
      // Check previously captured identities even after a child has changed parents.
      alive: identity => this.isAlive(identity),
    }
  }
}

/**
 * Allocate an inspector for one rescue shell on macOS, with a bounded native helper.
 * @param timeoutMs - maximum time per tree query, including helper startup.
 * @returns a terminal-scoped inspector that rejects failed or partial observations.
 */
export function createNativeTerminalInspector(timeoutMs: number): ProcessInspector {
  if (process.platform !== 'darwin' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Native terminal queries require macOS and a positive deadline')
  }
  return new NativeTerminalInspector(timeoutMs)
}
