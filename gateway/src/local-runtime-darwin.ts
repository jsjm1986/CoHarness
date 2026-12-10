/** macOS launchd + XNU coalition ownership for one recoverable local Runtime generation. */
import { randomUUID } from 'node:crypto'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runGatewayChildCommand } from './child-command.ts'
import type { LocalRuntimeOwnerRecord } from './local-runtime-owner.ts'

const LAUNCHCTL = '/bin/launchctl'
const PROC_UID_ONLY = 4
const PROC_PIDCOALITIONINFO = 20
const COALITION_INFO_BYTES = 40
const CTL_KERN = 1
const KERN_PROC = 14
const KERN_PROC_PID = 1
const KINFO_PROC_BYTES = 648
const KINFO_PROC_P_STAT_OFFSET = 36
const SZOMB = 5
const ESRCH = 3
const POLL_MS = 25
const MAX_INCOMPLETE_SCAN_RETRIES = 8

interface LibprocBindings {
  procListPids(type: number, typeInfo: number, buffer: Buffer | null, bufferSize: number): number
  procPidInfo(pid: number, flavor: number, arg: number, buffer: Buffer, bufferSize: number): number
  sysctl(
    name: Int32Array,
    nameLen: number,
    oldp: Buffer,
    oldLenP: BigUint64Array,
    newp: null,
    newLen: number,
  ): number
  errno(): number
}

interface NativeLibrary {
  func(signature: string): unknown
}

let libproc: LibprocBindings | undefined

function bindings(): LibprocBindings {
  if (libproc === undefined) {
    if (process.platform !== 'darwin') throw new Error('macOS coalition ownership is unavailable.')
    const koffi = createRequire(import.meta.url)('koffi') as {
      load(path: string): NativeLibrary
      errno(): number
    }
    const lib = koffi.load('/usr/lib/libSystem.B.dylib')
    libproc = {
      procListPids: lib.func('int proc_listpids(uint32 type, uint32 typeinfo, void *buffer, int buffersize)') as LibprocBindings['procListPids'],
      procPidInfo: lib.func('int proc_pidinfo(int pid, int flavor, uint64 arg, void *buffer, int buffersize)') as LibprocBindings['procPidInfo'],
      sysctl: lib.func('int sysctl(int *name, uint32 namelen, void *oldp, size_t *oldlenp, void *newp, size_t newlen)') as LibprocBindings['sysctl'],
      errno: () => koffi.errno(),
    }
  }
  return libproc
}

/** Validated macOS launchd + XNU coalition capability established by a real probe. */
export interface LocalDarwinCoalitionProbe {
  /** launchd per-user domain (`user/<uid>`), available in both GUI and headless SSH sessions. */
  readonly domain: string
  /** Gateway's own XNU resource coalition ID; every supervised Runtime must receive a distinct ID. */
  readonly gatewayCoalitionId: string
}

/** Observed state of one transient macOS launchd service and its XNU coalition. */
export interface LocalDarwinRuntimeObservation {
  /** Whether launchd still holds the transient service definition. */
  readonly serviceLoaded: boolean
  /** Whether launchd reports the service as actively running or scheduled. */
  readonly serviceRunning: boolean
  /** Whether no processes remain in the service or its XNU resource coalition. */
  readonly processesEmpty: boolean
  /** Kernel 64-bit resource coalition ID when recorded or observed from launchd. */
  readonly coalitionId: string | undefined
}

function requireDarwinUid(): number {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') {
    throw new Error('macOS launchd user domain is unavailable.')
  }
  return process.getuid()
}

/**
 * Resolve the per-user launchd domain (`user/<uid>`) that works in both desktop
 * Aqua sessions and headless SSH sessions without root privileges.
 * @returns canonical launchd user domain target.
 */
export function localDarwinDomain(): string {
  return `user/${String(requireDarwinUid())}`
}

/**
 * Derive the transient launchd service label from the generation's private,
 * immutable allocation nonce.
 * @param record - exact generation's owner record (or nonce carrier).
 * @returns non-reusable launchd label independent of operating-system PIDs.
 */
export function localDarwinLaunchdLabel(record: Pick<LocalRuntimeOwnerRecord, 'nonce'>): string {
  return `com.deepseek.dsh.runtime.${record.nonce.replaceAll('-', '')}`
}

/**
 * Read the kernel-assigned 64-bit XNU resource coalition ID for one PID via
 * `<libproc.h>` `proc_pidinfo(PROC_PIDCOALITIONINFO)`.
 * @param pid - process identifier to inspect (defaults to the current process).
 * @returns positive decimal coalition ID string, or undefined when absent/non-darwin.
 */
export function readDarwinCoalitionId(pid: number = process.pid): string | undefined {
  if (process.platform !== 'darwin') return undefined
  const api = bindings()
  const buffer = Buffer.alloc(COALITION_INFO_BYTES)
  if (api.procPidInfo(pid, PROC_PIDCOALITIONINFO, 0, buffer, COALITION_INFO_BYTES) !== COALITION_INFO_BYTES) {
    return undefined
  }
  const id = buffer.readBigUInt64LE(0)
  return id > 0n ? id.toString() : undefined
}

function xmlEscape(value: string): string {
  if (value.includes('\0')) throw new Error('macOS launchd plist values cannot contain NUL bytes.')
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

/**
 * Render an ephemeral macOS launchd plist for one Background-session supervisor.
 * Never embeds Runtime credentials; secrets travel only over the authenticated
 * loopback bootstrap channel.
 * @param options - label, executable argv, working directory, and scrubbed environment.
 * @returns XML plist document.
 */
export function renderDarwinLaunchdPlist(options: {
  label: string
  command: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
}): string {
  const argsXml = options.command.map(arg => `    <string>${xmlEscape(arg)}</string>`).join('\n')
  const envEntries = Object.entries(options.env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`)
    .join('\n')
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key><string>${xmlEscape(options.label)}</string>`,
    '  <key>LimitLoadToSessionType</key><string>Background</string>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>AbandonProcessGroup</key><false/>',
    `  <key>WorkingDirectory</key><string>${xmlEscape(options.cwd)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argsXml,
    '  </array>',
    ...(envEntries === '' ? [] : ['  <key>EnvironmentVariables</key>', '  <dict>', envEntries, '  </dict>']),
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

/**
 * Write an exclusive `0o600` ephemeral plist, bootstrap it into `user/<uid>`,
 * and immediately unlink the plist file once launchd has admitted the job.
 * @param options - private owner directory, launchd job inputs, and command deadline.
 */
export async function bootstrapLocalDarwinSupervisor(options: {
  directory: string
  label: string
  command: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  timeoutMs: number
  signal?: AbortSignal
}): Promise<void> {
  const plistPath = join(options.directory, `.launchd-${randomUUID()}.plist`)
  const xml = renderDarwinLaunchdPlist({
    label: options.label, command: options.command, cwd: options.cwd, env: options.env,
  })
  const handle = await open(plistPath, 'wx', 0o600)
  try {
    try { await handle.writeFile(xml, 'utf8') } finally { await handle.close() }
    await runGatewayChildCommand(LAUNCHCTL, ['bootstrap', localDarwinDomain(), plistPath], options.timeoutMs, options.signal, 64 * 1024)
  } finally {
    await rm(plistPath, { force: true })
  }
}

/**
 * Parse `launchctl print user/<uid>/<label>` output using brace-depth tracking
 * so nested coalition `state = active` lines are never confused with the
 * top-level service `state = running | not running` property.
 * @param stdout - raw stdout produced by `launchctl print`.
 * @returns parsed service running flag and optional XNU resource coalition ID.
 */
export function parseLaunchctlServicePrint(stdout: string): { running: boolean; coalitionId: string | undefined } {
  let depth = 0
  let section = ''
  let serviceState: string | undefined
  let coalitionId: string | undefined
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (trimmed === '') continue
    if (trimmed.endsWith('{')) {
      if (depth === 1) section = trimmed.slice(0, -1).replace(/\s*=\s*$/u, '').trim()
      depth += 1
      continue
    }
    if (trimmed === '}') {
      depth = Math.max(0, depth - 1)
      if (depth <= 1) section = ''
      continue
    }
    if (depth === 1) {
      const match = /^state\s*=\s*(.+)$/u.exec(trimmed)
      if (match?.[1] !== undefined) serviceState = match[1].trim()
    } else if (depth === 2 && section === 'resource coalition') {
      const match = /^ID\s*=\s*([1-9]\d*)$/u.exec(trimmed)
      if (match?.[1] !== undefined) coalitionId = match[1]
    }
  }
  if (serviceState === undefined) {
    throw new Error('Invalid local Runtime launchd service observation')
  }
  return { running: serviceState !== 'not running', coalitionId }
}

function errorCodeAndStderr(error: unknown): { code: unknown; stderr: string } | undefined {
  if (!(error instanceof Error)) return undefined
  const fields = error as { code?: unknown; stderr?: unknown }
  return { code: fields.code, stderr: typeof fields.stderr === 'string' ? fields.stderr : '' }
}

function isMissingLaunchdService(error: unknown): boolean {
  const fields = errorCodeAndStderr(error)
  return fields !== undefined
    && (fields.code === 113 || fields.code === 3)
    && (/Could not find service\b/u.test(fields.stderr) || /No such process\b/u.test(fields.stderr))
}

function isBootoutInProgress(error: unknown): boolean {
  const fields = errorCodeAndStderr(error)
  return fields !== undefined && fields.code === 36 && /Operation now in progress\b/u.test(fields.stderr)
}

/**
 * Observe one launchd service without mutating it.
 * @param label - launchd service label inside `user/<uid>`.
 * @param timeoutMs - control-command deadline.
 * @returns whether the service is loaded/running and its kernel resource coalition ID if present.
 */
export async function observeLocalDarwinService(
  label: string,
  timeoutMs: number,
): Promise<{ loaded: boolean; running: boolean; coalitionId: string | undefined }> {
  try {
    const { stdout } = await runGatewayChildCommand(LAUNCHCTL, ['print', `${localDarwinDomain()}/${label}`], timeoutMs, undefined, 256 * 1024)
    const parsed = parseLaunchctlServicePrint(stdout)
    return { loaded: true, running: parsed.running, coalitionId: parsed.coalitionId }
  } catch (error) {
    if (isMissingLaunchdService(error)) return { loaded: false, running: false, coalitionId: undefined }
    throw error
  }
}

/**
 * Boot out a transient launchd service idempotently.
 * @param label - launchd service label inside `user/<uid>`.
 * @param timeoutMs - control-command deadline.
 */
export async function bootoutLocalDarwinService(label: string, timeoutMs: number): Promise<void> {
  try {
    await runGatewayChildCommand(LAUNCHCTL, ['bootout', `${localDarwinDomain()}/${label}`], timeoutMs, undefined, 64 * 1024)
  } catch (error) {
    if (isMissingLaunchdService(error) || isBootoutInProgress(error)) return
    throw error
  }
}

/**
 * Probe whether this macOS host supports unprivileged `user/<uid>` launchd
 * transient jobs with distinct kernel XNU coalitions readable via `<libproc.h>`.
 * Hosts where Mach IPC to launchd is blocked (such as nested Seatbelt sandboxes)
 * return undefined and retain the POSIX process-group fallback.
 * @param timeoutMs - probe command deadline.
 * @param signal - caller cancellation retained through native probe closure.
 * @returns verified probe descriptor, or undefined when unavailable.
 */
export async function probeLocalDarwinCoalition(
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<LocalDarwinCoalitionProbe | undefined> {
  signal?.throwIfAborted()
  if (process.platform !== 'darwin') return undefined
  const gatewayCoalitionId = readDarwinCoalitionId(process.pid)
  if (gatewayCoalitionId === undefined) return undefined
  const probeDir = await mkdtemp(join(tmpdir(), 'hgw-darwin-probe-'))
  const label = `com.deepseek.dsh.probe.${randomUUID().replaceAll('-', '')}`
  try {
    await bootstrapLocalDarwinSupervisor({
      directory: probeDir,
      label,
      command: ['/usr/bin/true'],
      cwd: probeDir,
      env: {},
      timeoutMs,
      signal,
    })
    const observed = await observeLocalDarwinService(label, timeoutMs)
    if (!observed.loaded || observed.coalitionId === undefined || observed.coalitionId === gatewayCoalitionId) {
      return undefined
    }
    // Verify the complete UID process-table scan works without EPERM.
    listLocalDarwinCoalitionPids(observed.coalitionId)
    return { domain: localDarwinDomain(), gatewayCoalitionId }
  } catch {
    signal?.throwIfAborted()
    return undefined
  } finally {
    await bootoutLocalDarwinService(label, Math.min(timeoutMs, 5_000)).catch(() => {
      // Best-effort cleanup of an ephemeral probe label on probe failure.
    })
    await rm(probeDir, { recursive: true, force: true })
  }
}

function isDarwinZombie(api: LibprocBindings, pid: number, kinfoBuffer: Buffer, lenBuffer: BigUint64Array): boolean {
  const mib = new Int32Array([CTL_KERN, KERN_PROC, KERN_PROC_PID, pid])
  lenBuffer[0] = BigInt(KINFO_PROC_BYTES)
  const rc = api.sysctl(mib, 4, kinfoBuffer, lenBuffer, null, 0)
  return rc === 0 && Number(lenBuffer[0]) === KINFO_PROC_BYTES && kinfoBuffer.readUInt8(KINFO_PROC_P_STAT_OFFSET) === SZOMB
}

/** Process churn prevented a complete scan. No empty coalition was established. */
export class LocalDarwinObservationIncompleteError extends Error {
  constructor() {
    super('Incomplete macOS process observation for coalition membership')
    this.name = 'LocalDarwinObservationIncompleteError'
  }
}

/**
 * Enumerate every process owned by the current UID belonging to one exact
 * 64-bit XNU resource coalition ID. Enforces complete-table semantics: any
 * unreadable row throws fail-closed, any mid-scan `ESRCH` triggers a fresh
 * retry, and `SZOMB` zombies are skipped only after a second scan confirms
 * they were already dead before the scan began (closing the fork-then-exit
 * race).
 * @param coalitionId - canonical decimal 64-bit resource coalition ID.
 * @param options - optional PID exclusion (for a supervisor sweeping its own descendants) and retry cap.
 * @returns sorted live PIDs currently in `coalitionId`.
 */
export function listLocalDarwinCoalitionPids(
  coalitionId: string,
  options?: { excludePid?: number; maxRetries?: number },
): number[] {
  const target = BigInt(coalitionId)
  if (target <= 0n) throw new Error(`Invalid macOS coalition ID: ${coalitionId}`)
  const uid = requireDarwinUid()
  const api = bindings()
  const maxRetries = options?.maxRetries ?? MAX_INCOMPLETE_SCAN_RETRIES
  const excludePid = options?.excludePid
  const infoBuffer = Buffer.alloc(COALITION_INFO_BYTES)
  const kinfoBuffer = Buffer.alloc(KINFO_PROC_BYTES)
  const kinfoLen = new BigUint64Array(1)
  let priorZombies: Set<number> | undefined

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const neededBytes = api.procListPids(PROC_UID_ONLY, uid, null, 0)
    if (neededBytes < 0) throw new Error(`macOS proc_listpids sizing failed (errno ${String(api.errno())})`)
    let capacity = Math.max(neededBytes + 512, 4096)
    let pidBuffer = Buffer.alloc(capacity)
    let actualBytes = api.procListPids(PROC_UID_ONLY, uid, pidBuffer, capacity)
    while (actualBytes >= capacity - 4) {
      capacity *= 2
      pidBuffer = Buffer.alloc(capacity)
      actualBytes = api.procListPids(PROC_UID_ONLY, uid, pidBuffer, capacity)
    }
    if (actualBytes < 0) throw new Error(`macOS proc_listpids failed (errno ${String(api.errno())})`)

    const count = Math.floor(actualBytes / 4)
    const matches: number[] = []
    const zombies = new Set<number>()
    let incomplete = false
    for (let index = 0; index < count; index++) {
      const pid = pidBuffer.readInt32LE(index * 4)
      if (pid <= 0 || pid === excludePid) continue
      const size = api.procPidInfo(pid, PROC_PIDCOALITIONINFO, 0, infoBuffer, COALITION_INFO_BYTES)
      if (size === COALITION_INFO_BYTES) {
        if (infoBuffer.readBigUInt64LE(0) === target) matches.push(pid)
        continue
      }
      const err = api.errno()
      if (err === ESRCH) {
        if (isDarwinZombie(api, pid, kinfoBuffer, kinfoLen)) {
          zombies.add(pid)
          if (priorZombies === undefined || !priorZombies.has(pid)) incomplete = true
        } else {
          incomplete = true
        }
        continue
      }
      throw new Error(`macOS coalition inspection denied for pid ${String(pid)} (errno ${String(err)})`)
    }
    if (matches.length > 0) return matches.sort((a, b) => a - b)
    if (!incomplete) return []
    priorZombies = zombies
  }
  throw new LocalDarwinObservationIncompleteError()
}

/**
 * Send `SIGKILL` to every live process in one exact 64-bit XNU resource
 * coalition, re-verifying coalition membership immediately before each signal.
 * Never signals the caller itself or its own coalition unless `excludePid === process.pid`.
 * @param coalitionId - exact generation's 64-bit resource coalition ID.
 * @param options - optional self-exclusion for a supervisor sweeping escaped descendants.
 * @returns count of processes signaled in this sweep.
 */
export function killLocalDarwinCoalitionMembers(
  coalitionId: string,
  options?: { excludePid?: number },
): number {
  const selfCoalition = readDarwinCoalitionId(process.pid)
  if (selfCoalition === coalitionId && options?.excludePid !== process.pid) {
    throw new Error('Refusing to signal the caller process coalition')
  }
  const members = listLocalDarwinCoalitionPids(coalitionId, { excludePid: options?.excludePid ?? process.pid })
  let signaled = 0
  for (const pid of members) {
    if (pid === process.pid) continue
    // Re-verify exact 64-bit coalition membership immediately before signaling.
    if (readDarwinCoalitionId(pid) !== coalitionId) continue
    try {
      process.kill(pid, 'SIGKILL')
      signaled += 1
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue
      throw error
    }
  }
  return signaled
}

/**
 * Observe both the launchd service registration and live XNU coalition members
 * for one `darwin-coalition` allocation without mutating anything.
 * @param record - exact native allocation record.
 * @param timeoutMs - control-command deadline.
 * @returns service registration state, process emptiness, and resolved coalition ID.
 */
export async function observeLocalDarwinRuntime(
  record: LocalRuntimeOwnerRecord,
  timeoutMs: number,
): Promise<LocalDarwinRuntimeObservation> {
  const service = await observeLocalDarwinService(localDarwinLaunchdLabel(record), timeoutMs)
  const coalitionId = record.darwinCoalitionId ?? service.coalitionId
  if (service.running) {
    return { serviceLoaded: service.loaded, serviceRunning: true, processesEmpty: false, coalitionId }
  }
  if (coalitionId === undefined) {
    return { serviceLoaded: service.loaded, serviceRunning: false, processesEmpty: !service.loaded, coalitionId }
  }
  const members = listLocalDarwinCoalitionPids(coalitionId)
  return {
    serviceLoaded: service.loaded,
    serviceRunning: false,
    processesEmpty: members.length === 0,
    coalitionId,
  }
}

/**
 * Confirm that both the launchd transient service is unloaded and zero
 * processes remain in the generation's XNU resource coalition.
 * @param record - exact native allocation record.
 * @param timeoutMs - control-command deadline.
 * @returns whether launchd and the kernel coalition both confirm emptiness.
 */
export async function localDarwinRuntimeEmpty(record: LocalRuntimeOwnerRecord, timeoutMs: number): Promise<boolean> {
  const observation = await observeLocalDarwinRuntime(record, timeoutMs)
  return !observation.serviceLoaded && observation.processesEmpty
}

/**
 * Force every process in a `darwin-coalition` generation (including `setsid()`
 * and double-forked descendants) to exit and retire its launchd service.
 * @param record - exact native allocation record.
 * @param timeoutMs - bounded termination deadline.
 */
export async function stopLocalDarwinRuntime(record: LocalRuntimeOwnerRecord, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs
  const label = localDarwinLaunchdLabel(record)
  const initial = await observeLocalDarwinService(label, Math.max(1, Math.floor(deadline - performance.now())))
  let coalitionId = record.darwinCoalitionId ?? initial.coalitionId
  if (initial.loaded) {
    await bootoutLocalDarwinService(label, Math.max(1, Math.floor(deadline - performance.now())))
  }
  for (;;) {
    if (coalitionId !== undefined) {
      const remaining = listLocalDarwinCoalitionPids(coalitionId)
      if (remaining.length > 0) {
        killLocalDarwinCoalitionMembers(coalitionId)
      }
    }
    const remainingMs = Math.max(1, Math.floor(deadline - performance.now()))
    const service = await observeLocalDarwinService(label, remainingMs)
    coalitionId ??= service.coalitionId
    if (!service.loaded) {
      if (coalitionId === undefined || listLocalDarwinCoalitionPids(coalitionId).length === 0) return
    } else if (performance.now() < deadline) {
      await bootoutLocalDarwinService(label, Math.max(1, Math.floor(deadline - performance.now())))
    }
    if (performance.now() >= deadline) {
      throw new Error('Local Runtime Darwin coalition remains occupied')
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(POLL_MS, Math.max(1, deadline - performance.now()))))
  }
}
