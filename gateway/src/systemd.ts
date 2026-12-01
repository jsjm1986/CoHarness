/**
 * Phase 2 (Linux production): render the per-user systemd unit that confines a
 * dsh instance to the user's granted directories via the kernel mount
 * namespace. For regular and project runtimes this is the authoritative
 * directory boundary across the whole process tree (bash, fs tools, MCP
 * servers), even if a session switches the in-app dsh sandbox off.
 * Administrators deliberately retain host visibility under their non-root
 * runtime account. The in-dsh `dsh-directory-guard` plugin is the
 * defense-in-depth layer above it (and the only layer on macOS, where systemd
 * is absent).
 *
 * Pure string generation: no filesystem or systemctl side effects, so the
 * grant→confinement mapping is fully unit-tested off a Linux host.
 */

import { posix } from 'node:path'
import type { RuntimeRecoveryPolicy } from './launcher.ts'
import { DEFAULT_SYSTEMD_PROJECT_SUPERVISOR } from './systemd-project-supervisor.ts'

export interface SystemdOptions {
  /** Parent of all per-user directories, masked for non-privileged units then selectively re-bound. */
  usersRoot: string
  /** Parent of all host-owned project runtime homes. */
  projectRuntimesRoot: string
  /** Host roots containing every project directory exposed through grants. */
  projectPathRoots: readonly string[]
  /** ExecStart argv; `{port}` is replaced with the instance port. */
  execStart: readonly string[] | string
  /** Host-installed project PID namespace supervisor. */
  projectSupervisor?: string
  /** Gateway code/data directory made inaccessible to instances. */
  gatewayDir: string
  /** Additional Gateway-owned files or directories hidden from every instance. */
  inaccessiblePaths?: readonly string[]
  /** systemd `MemoryMax` value, e.g. `1G`. */
  memoryMax: string
  /** systemd `CPUQuota` value, e.g. `100%`. */
  cpuQuota: string
}

export interface SystemdUser {
  /** Private recovery policy copied into systemd's read-only credentials directory. */
  recoveryPolicy?: RuntimeRecoveryPolicy
  kind?: 'user' | 'project'
  ownerId?: number
  username: string
  /** Unit identity when it differs from the human username. */
  runtimeKey?: string
  /** Exact Linux account; defaults to `harness-${username}`. */
  systemUser?: string
  /** Administrator policy removes managed-root masks and read-only system/home protection. */
  privileged?: boolean
  /** Resident units restart on any exit instead of only on failure. */
  resident?: boolean
  port: number
  /** Absolute writable home (also the instance cwd / workspace root). */
  homePath: string
  /** Absolute `$DSH_HOME` for this instance. */
  dshHome: string
  /** Node-local recovery proof authorizes these exact existing paths outside standard personal/profile roots. */
  retainedData?: true
}

export interface GrantEntry {
  path: string
  mode: 'ro' | 'rw'
}

const USERNAME_RE = /^[a-z][a-z0-9-]{1,30}$/
const RUNTIME_KEY_RE = /^[a-z][a-z0-9_-]{1,30}$/

/** Reject values that would break a systemd unit line or the `src:dst` bind grammar. */
function assertSafePath(path: string): void {
  if (/[\u0000-\u001f\u007f]/u.test(path)) throw new Error(`unsafe path (control): ${JSON.stringify(path)}`)
  if (path.includes(':')) throw new Error(`unsafe path (colon breaks bind grammar): ${path}`)
  if (path.trim() === '' || !path.startsWith('/')) throw new Error(`path must be absolute: ${path}`)
}

/** The systemd 255 executor re-parses mount paths after the unit file is read. */
function assertSafeMountPath(path: string): void {
  assertSafePath(path)
  if (/['"\\]| $/u.test(path)) throw new Error(`systemd cannot preserve this mount path: ${JSON.stringify(path)}`)
}

function commandWords(value: string): string[] {
  const words: string[] = []
  let current = ''
  let quote: '\'' | '"' | undefined
  let escaped = false
  let started = false
  for (const character of value) {
    if (escaped) {
      current += character
      escaped = false
      started = true
      continue
    }
    if (character === '\\' && quote !== '\'') {
      escaped = true
      started = true
      continue
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined
      else current += character
      started = true
      continue
    }
    if (character === '\'' || character === '"') {
      quote = character
      started = true
      continue
    }
    if (/\s/u.test(character)) {
      if (started) {
        words.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += character
    started = true
  }
  if (escaped || quote !== undefined) throw new Error('systemd ExecStart contains an unterminated quote or escape')
  if (started) words.push(current)
  return words
}

function execStartArgs(value: SystemdOptions['execStart']): string[] {
  const args = typeof value === 'string' ? commandWords(value) : [...value]
  if (args.length === 0) throw new Error('systemd ExecStart must contain an executable')
  for (const arg of args) {
    if (/[\u0000-\u001f\u007f]/u.test(arg) || arg.includes('%')) {
      throw new Error('systemd ExecStart contains an unsafe control or specifier character')
    }
  }
  return args
}

/** Quote one argv field using systemd's C-style unit-file escaping. */
function quoteExecArg(value: string): string {
  return quoteUnitWord(value.replaceAll('$', () => '$$'))
}

function quoteUnitWord(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function escapeSpecifiers(value: string): string {
  return value.replaceAll('%', '%%')
}

/** Bind, namespace, and environment lists each parse one quoted word. */
function literalUnitWord(value: string): string {
  const escaped = escapeSpecifiers(value)
  return /[\s'"\\]/u.test(escaped) ? quoteUnitWord(escaped) : escaped
}

/** The systemd 255 executor splits the serialized LoadCredential source on spaces. */
function literalCredentialPath(path: string): string {
  assertSafePath(path)
  if (/[ \\]/u.test(path)) throw new Error(`systemd cannot preserve this credential path: ${JSON.stringify(path)}`)
  return escapeSpecifiers(path)
}

function assertResourceValue(value: string, name: string): void {
  const valid = name === 'MemoryMax'
    ? value === 'infinity' || /^[1-9][0-9]*(?:K|M|G|T|P|E)?$/u.test(value)
    : value === 'infinity' || /^[1-9][0-9]*(?:\.[0-9]+)?%$/u.test(value)
  if (!valid) {
    throw new Error(`${name} is not a valid systemd resource value`)
  }
}

function containsPath(root: string, path: string): boolean {
  const nested = posix.relative(root, path)
  return nested === '' || (!nested.startsWith('../') && nested !== '..' && !posix.isAbsolute(nested))
}

function strictlyContainsPath(root: string, path: string): boolean {
  return root !== path && containsPath(root, path)
}

/**
 * Name one issued Runtime or its pre-generation legacy unit.
 * @param runtimeKey - safe supervisor key; generated personal keys use an account-independent namespace.
 * @param generation - durable generation; absent only for a legacy unit.
 * @param credentialHash - bearer fingerprint distinguishing restored generation numbers.
 * @returns an exact systemd service name.
 */
export function unitName(runtimeKey: string, generation?: number, credentialHash?: string): string {
  if (!RUNTIME_KEY_RE.test(runtimeKey)) throw new Error(`invalid runtime key: ${runtimeKey}`)
  if (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 1)) throw new Error('invalid runtime generation')
  if ((generation === undefined) !== (credentialHash === undefined) || credentialHash !== undefined && !/^[a-f0-9]{64}$/.test(credentialHash)) {
    throw new Error('invalid runtime credential fingerprint')
  }
  return `harness-${runtimeKey}${generation === undefined ? '' : `@${String(generation)}-${credentialHash!}`}.service`
}

/**
 * Render the complete per-user systemd service unit. A full per-user unit
 * (rather than a shared template + drop-in) keeps every confinement directive
 * explicit and avoids systemd's ExecStart-override pitfalls.
 */
export function renderUserUnit(
  user: SystemdUser,
  grants: readonly GrantEntry[],
  opts: SystemdOptions,
  gatewayCredentialPath?: string,
  shutdownReceiptPath?: string,
): string {
  const runtimeKey = user.runtimeKey ?? user.username
  if (!RUNTIME_KEY_RE.test(runtimeKey)) throw new Error(`invalid runtime key: ${runtimeKey}`)
  const systemUser = user.systemUser ?? `harness-${user.username}`
  if (!USERNAME_RE.test(systemUser) || systemUser === 'root') throw new Error(`invalid system user: ${systemUser}`)
  for (const path of [
    user.homePath,
    user.dshHome,
    opts.usersRoot,
    opts.projectRuntimesRoot,
    ...opts.projectPathRoots,
    opts.gatewayDir,
    ...(opts.inaccessiblePaths ?? []),
  ]) assertSafeMountPath(path)
  const execArgs = execStartArgs(opts.execStart)
  assertResourceValue(opts.memoryMax, 'MemoryMax')
  assertResourceValue(opts.cpuQuota, 'CPUQuota')
  if (shutdownReceiptPath !== undefined) assertSafePath(shutdownReceiptPath)
  if (user.recoveryPolicy !== undefined) {
    if (!/^[a-f0-9]{64}$/u.test(user.recoveryPolicy.policySha256)) {
      throw new Error('invalid recovery policy handoff')
    }
  }
  // Project units may carry privileged confinement only for the reserved
  // steward space; the flag alone decides, and every other project stays masked.
  const privileged = user.privileged === true
  if (user.kind === 'project') {
    if (!user.retainedData && !strictlyContainsPath(opts.projectRuntimesRoot, user.dshHome)) {
      throw new Error(`project dsh home is outside projectRuntimesRoot: ${user.dshHome}`)
    }
    if (!opts.projectPathRoots.some(root => strictlyContainsPath(root, user.homePath))) {
      throw new Error(`project home is outside projectPathRoots: ${user.homePath}`)
    }
  } else if (!user.retainedData && (!strictlyContainsPath(opts.usersRoot, user.homePath)
    || !strictlyContainsPath(opts.usersRoot, user.dshHome))) {
    throw new Error(`user runtime paths are outside usersRoot: ${user.username}`)
  }

  const binds: string[] = []
  const seen = new Set<string>()
  for (const grant of grants) {
    assertSafeMountPath(grant.path)
    const runtimeOwned = containsPath(user.homePath, grant.path) || containsPath(user.dshHome, grant.path)
    const projectPath = opts.projectPathRoots.some(root => strictlyContainsPath(root, grant.path))
    if (!privileged && !runtimeOwned && !projectPath) {
      throw new Error(`grant is outside managed roots: ${grant.path}`)
    }
    if (seen.has(grant.path)) continue
    seen.add(grant.path)
    binds.push(`${grant.mode === 'rw' ? 'BindPaths' : 'BindReadOnlyPaths'}=${literalUnitWord(grant.path)}`)
  }
  // The user home is always writable even if the caller omitted it from grants.
  if (!seen.has(user.homePath)) binds.unshift(`BindPaths=${literalUnitWord(user.homePath)}`)
  const masks = privileged
    ? []
    : [...new Set([opts.usersRoot, opts.projectRuntimesRoot, ...opts.projectPathRoots])]
      .map(path => `TemporaryFileSystem=${literalUnitWord(path + ':ro')}`)

  const command = execArgs.map(arg => arg.replaceAll('{port}', String(user.port)))
  if (user.kind === 'project') {
    const supervisor = opts.projectSupervisor ?? DEFAULT_SYSTEMD_PROJECT_SUPERVISOR
    assertSafePath(supervisor)
    if (supervisor.includes('%')) throw new Error('Project supervisor path cannot contain systemd specifiers')
    if ([opts.gatewayDir, opts.usersRoot, opts.projectRuntimesRoot, ...opts.projectPathRoots,
      ...opts.inaccessiblePaths ?? []].some(root => containsPath(root, supervisor))) {
      throw new Error('Project supervisor path must be outside masked Runtime and Gateway roots')
    }
    command.unshift(supervisor)
  }
  const renderedExecStart = command.map(quoteExecArg).join(' ')
  const v8HeapLimitMb = deriveV8OldSpaceLimitMb(opts.memoryMax)

  return `[Unit]
Description=DeepSeek Harness instance for ${runtimeKey}
After=network-online.target
Wants=network-online.target

[Service]
Type=exec
User=${systemUser}
WorkingDirectory=${escapeSpecifiers(user.homePath)}
Environment=${literalUnitWord(`HOME=${user.homePath}`)}
Environment=${literalUnitWord(`DSH_HOME=${user.dshHome}`)}
Environment=MALLOC_ARENA_MAX=2
${v8HeapLimitMb === undefined ? '' : `Environment=NODE_OPTIONS=--max-old-space-size=${String(v8HeapLimitMb)}
`}Environment=${literalUnitWord(`NODE_COMPILE_CACHE=${posix.join(user.dshHome, 'compile-cache')}`)}
Environment=${literalUnitWord(`DSH_MANAGED_DATA_MANIFEST=${posix.join(user.dshHome, 'managed-data.jsonl')}`)}
Environment=${literalUnitWord(`DSH_DIRECTORY_GRANTS=${posix.join(user.dshHome, 'directory-grants.json')}`)}
${user.recoveryPolicy === undefined ? '' : `Environment=HGW_RECOVERY_POLICY_FILE=%d/dsh-recovery
Environment=HGW_RECOVERY_POLICY_SHA256=${user.recoveryPolicy.policySha256}
LoadCredential=dsh-recovery:${literalCredentialPath(user.recoveryPolicy.policyFile)}
`}${gatewayCredentialPath === undefined ? '' : `Environment=DSH_GATEWAY_CREDENTIAL_FILE=%d/dsh-gateway
LoadCredential=dsh-gateway:${literalCredentialPath(gatewayCredentialPath)}
`}${shutdownReceiptPath === undefined ? '' : `Environment=${literalUnitWord(`DSH_GATEWAY_SHUTDOWN_RECEIPT=${shutdownReceiptPath}`)}
KillMode=mixed
RestartPreventExitStatus=80 81 82 83
`}ExecStart=${renderedExecStart}
Restart=${user.resident === true ? 'always' : 'on-failure'}
RestartSec=5

# ── kernel confinement (authoritative directory boundary) ──
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=${privileged ? 'off' : 'strict'}
ProtectHome=${privileged ? 'no' : 'tmpfs'}
${user.kind === 'project' ? `CapabilityBoundingSet=CAP_SYS_ADMIN CAP_SETPCAP
AmbientCapabilities=CAP_SYS_ADMIN CAP_SETPCAP` : 'CapabilityBoundingSet=~CAP_SYS_ADMIN'}
# Hide managed user, project-runtime, and project-data roots, then re-bind only this runtime's paths.
${masks.join('\n')}
${binds.join('\n')}
# Never expose the gateway's own code/state or private credential material to an instance.
${[...new Set([opts.gatewayDir, ...(opts.inaccessiblePaths ?? [])])].map(path => `InaccessiblePaths=${literalUnitWord(`-${path}`)}`).join('\n')}

# ── resource limits ──
MemoryMax=${opts.memoryMax}
CPUQuota=${opts.cpuQuota}
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
`
}

/**
 * Derive a V8 old-space heap cap from a systemd `MemoryMax` string so Node GCs
 * before cgroup OOM kills the Runtime. Returns undefined for non-sized values
 * such as `infinity`.
 */
function deriveV8OldSpaceLimitMb(memoryMax: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*([KMGT])?$/i.exec(memoryMax.trim())
  if (match === null) return undefined
  const value = Number(match[1])
  if (!Number.isFinite(value) || value <= 0) return undefined
  const unit = (match[2] ?? '').toUpperCase()
  const mib = unit === 'K' ? value / 1024
    : unit === 'M' ? value
      : unit === 'G' ? value * 1024
        : unit === 'T' ? value * 1024 * 1024
          : value / (1024 * 1024)
  if (!Number.isFinite(mib) || mib < 256) return undefined
  return Math.min(4096, Math.max(256, Math.floor(mib * 0.6)))
}
