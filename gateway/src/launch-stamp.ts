/**
 * Per-generation Runtime launch identity. A launch stamp digests the complete
 * code closure and every Gateway-side startup input a Runtime was booted
 * with, so a survivor may be re-attached only when the recorded stamp still
 * matches what this Gateway would mint today — deployment paths and rebuilds
 * that change nothing observable produce identical stamps.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import type { GatewayConfig } from './config.ts'
import { readReleaseRuntimeDigest, runtimeDependencyDigest, runtimeTreeDigest } from './runtime-dependency-fingerprint.ts'
import { readSystemdProjectSupervisor } from './systemd-project-supervisor.ts'

const LAUNCH_STAMP_FORMAT = 2
/** Administrator-guard patch living beside the member patch inside the guard package. */
export const ADMIN_GUARD_PATCH_FILENAME = 'cordis.admin.patch.yml'

/** Reserved project-runtime overlay: collaboration plugins replace per-user persistence. */
const PROJECT_RUNTIME_PATCH = `- id: session-persistence-jsonl
  disabled: true
- insert:
    - id: collaboration-gateway
      name: '@deepseek-ai/dsh-collaboration-gateway'
    - id: collaboration-context
      name: '@deepseek-ai/dsh-collaboration-context'
    - id: session-persistence-gateway
      name: '@deepseek-ai/dsh-session-persistence-gateway'
- id: permission
  config:
    presets:
      read-only:
        sandbox: read-only
        approval: ask
      workspace-write:
        sandbox: workspace-write
        approval: ask
      danger-full-access:
        sandbox: danger-full-access
        approval: never
- id: memory
  config:
    space: project
`

/**
 * Managed-desktop patch stanza appended when the node declares an interactive
 * desktop identifier: the runtime mounts the computer-use service and the
 * provisioned Cua Driver provider, and `gateway-execution` starts publishing
 * the managed desktop authorization policy for that identifier.
 */
function managedDesktopPatch(cfg: GatewayConfig, desktop: string, verification: boolean): string {
  const settings = `${verification ? '\n    verificationHosts: true' : ''}\n    desktopIdleMs: ${String(cfg.desktop.idleTtlMs)}`
  if (cfg.windowDriver) {
    return `- id: gateway-execution
  config:
    desktop: ${JSON.stringify(desktop)}${settings}
- insert:
    - id: computer-use
      name: '@deepseek-ai/dsh-computer-use'
    - id: cua-window
      name: '@deepseek-ai/dsh-experimental-cua-window'
      inject: [resourceBudget, computerUseAuthorization]
      config: ${JSON.stringify({ enabled: true, ...cfg.windowDriver })}
`
  }
  const driverConfig: string[] = []
  if (cfg.desktopDriverCommand !== undefined) driverConfig.push(`        command: ${JSON.stringify(cfg.desktopDriverCommand)}`)
  if (cfg.desktopDriverArgs !== undefined) driverConfig.push(`        args: ${JSON.stringify(cfg.desktopDriverArgs)}`)
  if (cfg.desktopPreview) driverConfig.push('        preview: true')
  const config = driverConfig.length === 0 ? '' : `\n      config:\n${driverConfig.join('\n')}`
  return `- id: gateway-execution
  config:
    desktop: ${JSON.stringify(desktop)}${settings}
- insert:
    - id: computer-use
      name: '@deepseek-ai/dsh-computer-use'
    - id: computer-use-cua-driver-mcp
      name: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp'
      inject: [resourceBudget]${config}
`
}

/** The role axes that change a Runtime's boot inputs; steward only exists for project runtimes. */
export interface LaunchVariant {
  readonly admin: boolean
  readonly kind: 'user' | 'project'
  readonly steward: boolean
}

/** Every variant this build can mint: membership decides whether a recorded stamp is still compatible. */
const LAUNCH_VARIANTS: readonly LaunchVariant[] = [
  { admin: false, kind: 'user', steward: false },
  { admin: true, kind: 'user', steward: false },
  { admin: false, kind: 'project', steward: false },
  { admin: true, kind: 'project', steward: false },
  { admin: false, kind: 'project', steward: true },
  { admin: true, kind: 'project', steward: true },
]

const variantKey = (variant: LaunchVariant): string =>
  `${variant.admin ? 'admin' : 'member'}:${variant.kind}:${variant.steward ? 'steward' : 'standard'}`

const hashFile = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

/** Digest one file, or the literal marker when absent. */
function fileDigest(path: string): string {
  try { return hashFile(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '<absent>'
    throw error
  }
}

/** The local owner and the modules used to start, identify, and terminate its process range. */
function supervisorDigest(cfg: GatewayConfig): string | undefined {
  if (cfg.launcher !== 'local') return undefined
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js'
  const modules = ['local-runtime-supervisor', 'local-runtime-protocol', 'local-runtime-owner', 'local-runtime-owner-win32-acl',
    'local-runtime-control', 'local-runtime-darwin', 'local-runtime-linux', 'local-runtime-win32-job', 'runtime-shutdown', 'runtime-log',
    'node-private-file', 'child-command', 'child-environment', 'windows-system-executable']
  return createHash('sha256').update(JSON.stringify(modules.map(name =>
    [name, fileDigest(fileURLToPath(new URL(`./${name}.${extension}`, import.meta.url)))],
  ))).digest('hex')
}

function packageContaining(entry: string): string | undefined {
  if (!isAbsolute(entry) || !existsSync(entry)) return undefined
  for (let path = dirname(realpathSync(entry)); ; path = dirname(path)) {
    if (existsSync(join(path, 'package.json'))) return path
    if (path === dirname(path)) return undefined
  }
}

const NODE_PRELOADS = new Set(['--import', '--require', '-r', '--loader', '--experimental-loader'])
const NODE_FILE_INPUTS = new Set([...NODE_PRELOADS, '--env-file', '--env-file-if-exists', '--experimental-config-file', '--openssl-config'])

// These Node options can precede the entry and take a separate argument.
// With --name=value the entire option already occupies one argv element.
const NODE_VALUE_OPTIONS = new Set([
  ...NODE_FILE_INPUTS, '--conditions', '-C', '--title', '--diagnostic-dir', '--redirect-warnings',
  '--report-dir', '--report-directory', '--report-filename', '--allow-fs-read', '--allow-fs-write',
])

/** The application owns every argument after the entry, including paths it writes during startup. */
function entryIndex(command: readonly string[]): number {
  const executable = command[0] ?? ''
  if (executable !== process.execPath && !/^node(?:js|\.exe)?$/iu.test(basename(executable))) return 1
  for (let index = 1; index < command.length; index++) {
    const arg = command[index]!
    if (arg === '--') return index + 1
    if (NODE_VALUE_OPTIONS.has(arg)) index++
    else if (!arg.startsWith('-')) return index
  }
  return command.length
}

function configuredCli(command: readonly string[], index: number): string | undefined {
  const executable = command[0]
  const direct = executable === 'dsh'
    ? (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(path => join(path, executable)).find(existsSync)
    : executable
  for (const entry of [direct, command[index]]) {
    const root = entry === undefined ? undefined : packageContaining(entry)
    if (root === undefined) continue
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: string }
    if (manifest.name === '@deepseek-ai/dsh') return root
  }
  return undefined
}

function codeDigest(cfg: GatewayConfig, entry: number): string | undefined {
  if (cfg.releaseRoot !== undefined) {
    const recorded = readReleaseRuntimeDigest(cfg.releaseRoot)
    if (recorded !== undefined) return recorded
  }
  const workspaceCli = join(cfg.dshRepoRoot, 'apps', 'cli')
  const configured = cfg.releaseRoot === undefined ? configuredCli(cfg.dshCommand, entry) : undefined
  const external = configured !== undefined && (!existsSync(workspaceCli) || realpathSync(workspaceCli) !== configured)
  const cli = external ? configured : workspaceCli
  if (!existsSync(join(cli, 'package.json')) && cfg.releaseRoot === undefined) return undefined
  const source = cfg.releaseRoot === undefined && !external && cfg.dshCommand[entry] !== join(cli, 'lib', 'bin.js')
  const roots = [cli]
  const web = join(cfg.dshRepoRoot, 'apps', 'web')
  if (cfg.releaseRoot !== undefined || !external && existsSync(join(web, 'package.json'))) roots.push(web)
  for (const [index, argument] of cfg.dshCommand.entries()) {
    if (index >= entry) break
    if (!NODE_PRELOADS.has(cfg.dshCommand[index - 1] ?? '')) continue
    const preload = packageContaining(argument)
    if (preload !== undefined) roots.push(preload)
  }
  return runtimeDependencyDigest(roots, source, cfg.releaseRoot)
}

/**
 * Use the shipped CLI path within the installation. Preserve custom argv and
 * include bytes for an explicit executable, entry script, or runtime preload.
 */
function commandSignature(cfg: GatewayConfig, entry: number): string[] {
  const cli = join(cfg.dshRepoRoot, 'apps', 'cli')
  const commands = new Map([[join(cli, 'lib', 'bin.js'), 'apps/cli/lib/bin.js'], [join(cli, 'src', 'bin.ts'), 'apps/cli/src/bin.ts']])
  return cfg.dshCommand.map((element, index) => {
    if (index === 0 && element === process.execPath) return `node:${process.version}`
    if (index > entry || (index !== 0 && index !== entry && !NODE_FILE_INPUTS.has(cfg.dshCommand[index - 1] ?? ''))) return element
    const shipped = commands.get(element)
    if (shipped !== undefined) return `${shipped}:${fileDigest(element)}`
    if (isAbsolute(element) && statSync(element, { throwIfNoEntry: false })?.isFile()) {
      return `sha256:${fileDigest(element)}`
    }
    return element
  })
}

/**
 * The policy patch text materialized into every Runtime profile: governance
 * package patch, Gateway-injected config lines, role overlays, and node
 * integration stanzas.
 * @param cfg - resolved Gateway configuration.
 * @param variant - role axes resolved from the launch descriptor.
 * @returns exact text `mountPolicyBundles` writes for the variant.
 */
export function policyPatchText(cfg: GatewayConfig, variant: LaunchVariant): string {
  const governanceDir = cfg.modelGovernancePackage
  const governancePatch = join(governanceDir, 'cordis.patch.yml')
  if (!existsSync(join(governanceDir, 'package.json')) || !existsSync(governancePatch)) {
    throw new Error(`model-governance package is incomplete: ${governanceDir}`)
  }
  let patchText = readFileSync(governancePatch, 'utf8').trimEnd() + '\n'
  const readinessPlugins = ['model-governance', 'gateway-execution', 'desktop-availability', ...(cfg.guardPatch === '' ? [] : ['directory-guard'])]
  if (cfg.windowDriver) readinessPlugins.push('cua-window')
  if (variant.kind === 'project' && !variant.steward) {
    readinessPlugins.push('project-questions-gateway')
    if (cfg.verificationPackage) {
      readinessPlugins.push('tool-verify-host')
      patchText += `- insert:
    - id: tool-verify-host
      name: '@deepseek-ai/dsh-experimental-tool-verify-host'
      inject: [verificationAuthorization, approval, sandboxPolicy, workspaceChanges]
      config:
        enabled: true
`
    }
  }
  patchText += `- id: gateway-runtime\n  config:\n    requiredPlugins: ${JSON.stringify(readinessPlugins)}\n    modelTimings: ${String(cfg.performanceEnabled)}\n`
  patchText += `- id: gateway-resource-budget\n  config:\n    requestTimeoutMs: ${String(cfg.runtimeRequestTimeoutMs)}\n    cleanupTimeoutMs: ${String(cfg.runtimeCleanupTimeoutMs)}\n`
  // Cordis replaces the connection config as a whole for each patch row.
  const historyLimit = cfg.runtimePreparedHistoryMessages === undefined
    ? ''
    : `    preparedHistoryMessages: ${String(cfg.runtimePreparedHistoryMessages)}\n`
  patchText += `- id: connection
  config:
    serverTiming: ${String(cfg.performanceEnabled)}
    browserPerformanceSamplePercent: ${String(cfg.browserPerformanceSamplePercent)}
    rpcTimeoutMs: ${String(cfg.runtimeBrowserRpcTimeoutMs)}
${historyLimit}    recovery:
      streamOpenTimeoutMs: ${String(cfg.runtimeBrowserStreamTimeoutMs)}
      generationReadyTimeoutMs: ${String(cfg.runtimeBrowserReadyTimeoutMs)}
`
  const guardPatch = cfg.guardPatch
  if (guardPatch !== '') {
    if (!existsSync(guardPatch)) {
      throw new Error(`directory-guard patch not found: ${guardPatch} (set HGW_GUARD_PATCH=off to disable)`)
    }
    patchText += readFileSync(guardPatch, 'utf8').trimEnd() + '\n'
    if (variant.admin) {
      const adminPatch = join(dirname(guardPatch), ADMIN_GUARD_PATCH_FILENAME)
      if (!existsSync(adminPatch)) throw new Error(`directory-guard admin patch not found: ${adminPatch}`)
      patchText += readFileSync(adminPatch, 'utf8').trimEnd() + '\n'
    }
  }
  if (variant.kind === 'project') patchText += PROJECT_RUNTIME_PATCH
  if (variant.kind === 'project' && !variant.steward) {
    patchText += `- insert:
    - id: project-questions-gateway
      name: '@deepseek-ai/dsh-project-questions-gateway'
      config:
        acceptNewQuestions: ${String(cfg.projectQuestionsEnabled)}
`
  }
  if (variant.steward) {
    const stewardPackage = cfg.steward.toolsPackage
    const stewardPatch = join(stewardPackage, 'cordis.patch.yml')
    if (!existsSync(join(stewardPackage, 'package.json')) || !existsSync(stewardPatch)) {
      throw new Error(`steward tools package is incomplete: ${stewardPackage}`)
    }
    patchText += readFileSync(stewardPatch, 'utf8').trimEnd() + '\n'
  }
  patchText += '- id: plugin-manager\n  inject: [pluginManagementAuthorization]\n  config:\n    authorization: required\n'
  patchText += '- id: api-gateway\n  inject: [executionAuthority]\n'
  if (cfg.officeFontMetadataCacheDirectory !== undefined) {
    patchText += `- id: office-kit\n  config:\n    fontMetadataCacheDirectory: ${JSON.stringify(cfg.officeFontMetadataCacheDirectory)}\n`
  }
  patchText += "- insert:\n    - id: desktop-availability\n      name: '@deepseek-ai/dsh-gateway-execution/desktop-availability'\n"
  if (cfg.remoteDesktopEnabled && cfg.launcher === 'systemd') {
    patchText += '- id: remote-desktop-vnc\n  inject: [gatewayRuntime]\n  config:\n    gatewayStore: true\n    gatewayAuthentication: true\n'
  } else if (cfg.remoteDesktopEnabled) patchText += `- id: remote-desktop-vnc
  inject: [gatewayRuntime]
  config:
    gatewayAuthentication: true
    endpointsFile: ${JSON.stringify(join(cfg.remoteDesktopDir, 'endpoints.json'))}
    grantsFile: ${JSON.stringify(join(cfg.remoteDesktopDir, 'grants.jsonl'))}
    auditFile: ${JSON.stringify(join(cfg.remoteDesktopDir, 'audit.jsonl'))}
    recordingDir: ${JSON.stringify(join(cfg.remoteDesktopDir, 'recordings'))}
`
  else patchText += '- id: remote-desktop-vnc\n  disabled: true\n- id: remote-desktop-stream\n  disabled: true\n'
  if (cfg.browserProfiles.enabled && !variant.steward) {
    patchText += `- insert:
    - id: browser-profile-gateway
      name: '@deepseek-ai/dsh-browser-profile-gateway'
    - id: tool-browser-profile
      name: '@deepseek-ai/dsh-tool-browser-profile'
`
  }
  const verification = variant.kind === 'project' && !variant.steward && !!cfg.verificationPackage
  if (cfg.desktopId !== undefined) patchText += managedDesktopPatch(cfg, cfg.desktopId, verification)
  else if (verification) patchText += '- id: gateway-execution\n  config:\n    verificationHosts: true\n'
  return patchText
}

/** Package content copied by `mountPolicyBundles`: manifest plus the shipped `lib` tree. */
function policyPackageDigest(packageDir: string): { manifest: string; lib: string; locale: string } {
  return {
    manifest: fileDigest(join(packageDir, 'package.json')),
    lib: runtimeTreeDigest(join(packageDir, 'lib')),
    locale: runtimeTreeDigest(join(packageDir, 'locale')),
  }
}

/** The launch stamps one build mints: the compatible set plus per-variant recording. */
export interface LaunchStampSet {
  /** Every stamp this build can still mint; a survivor's recorded stamp must be a member to re-attach. */
  readonly stamps: ReadonlySet<string>
  /**
   * @param variant - role axes resolved from a start descriptor.
   * @returns the stamp `beginStart` records for the launch.
   * @throws the captured policy error when the variant cannot be minted on this build.
   */
  stampFor(variant: LaunchVariant): string
}

/**
 * Mint the launch stamp set for this build. A variant whose policy inputs are
 * missing contributes no stamp — its rows retire and its starts fail loud —
 * and when no variant can be minted at all the computation itself fails so
 * misconfiguration never silently retires healthy survivors.
 * @param cfg - resolved Gateway configuration.
 * @param principalPublicKey - principal public key shipped in the Runtime credential.
 * @param profile - runtime profile directory name.
 * @param nodeId - optional Gateway compute node identity shipped in the Runtime credential.
 * @returns the compatible set plus the per-variant recorder.
 */
export function computeLaunchStamps(
  cfg: GatewayConfig, principalPublicKey: string, profile: string, nodeId?: string,
): LaunchStampSet {
  const guardPatch = cfg.guardPatch
  const entry = entryIndex(cfg.dshCommand)
  const inputs = {
    format: LAUNCH_STAMP_FORMAT,
    code: codeDigest(cfg, entry),
    sourceResolution: cfg.releaseRoot === undefined ? fileDigest(join(cfg.dshRepoRoot, 'tsconfig.base.json')) : undefined,
    supervisor: supervisorDigest(cfg),
    command: commandSignature(cfg, entry),
    launcher: cfg.launcher,
    execPath: process.execPath,
    node: [process.version, process.platform, process.arch],
    profile,
    credential: {
      version: 1,
      port: cfg.port,
      organizationSlug: cfg.organizationSlug,
      ...(nodeId === undefined ? {} : { nodeId }),
      principalPublicKey,
      streamPrincipalRenewal: cfg.streamPrincipalRenewal,
      pluginInstallSources: cfg.pluginInstallSources,
    },
    defaultEnv: cfg.defaultEnvFile === '' ? '' : fileDigest(cfg.defaultEnvFile),
    governancePackage: policyPackageDigest(cfg.modelGovernancePackage),
    guardPackage: guardPatch === '' ? '<off>' : policyPackageDigest(dirname(guardPatch)),
    desktopDriverPackage: cfg.desktopId === undefined ? '<none>' : policyPackageDigest(cfg.desktopDriverPackage),
  }
  const base = createHash('sha256').update(JSON.stringify(inputs)).digest('hex')
  const stamps = new Set<string>()
  const stamped = new Map<string, string>()
  const failures = new Map<string, unknown>()
  let projectSupervisor: { bytes: Buffer } | { failure: unknown } | undefined
  if (cfg.launcher === 'systemd') {
    try { projectSupervisor = { bytes: readSystemdProjectSupervisor(cfg.systemdProjectSupervisor) } }
    catch (error) { projectSupervisor = { failure: error } }
  }
  for (const variant of LAUNCH_VARIANTS) {
    const key = variantKey(variant)
    try {
      const stamp = createHash('sha256').update(base).update('\0').update(JSON.stringify(variant))
        .update('\0').update(variant.steward ? JSON.stringify(policyPackageDigest(cfg.steward.toolsPackage)) : '')
        .update('\0').update(policyPatchText(cfg, variant))
      if (variant.kind === 'project') {
        if (!variant.steward && cfg.verificationPackage) stamp.update('\0verification\0').update(JSON.stringify(policyPackageDigest(cfg.verificationPackage)))
        stamp.update('\0market-indexes\0').update(JSON.stringify(cfg.projectPluginMarketIndexes))
          .update('\0web-proxies\0').update(JSON.stringify(cfg.trustedProjectWebProxyOrigins))
      }
      if (variant.kind === 'project' && projectSupervisor !== undefined) {
        if ('failure' in projectSupervisor) throw projectSupervisor.failure
        stamp.update('\0project-supervisor\0').update(projectSupervisor.bytes)
      }
      const digest = stamp.digest('hex')
      stamps.add(digest)
      stamped.set(key, digest)
    } catch (error) { failures.set(key, error) }
  }
  if (stamps.size === 0) {
    const first = failures.values().next().value
    throw first instanceof Error ? first : new Error(String(first))
  }
  return {
    stamps,
    stampFor: (variant: LaunchVariant) => {
      const key = variantKey(variant)
      const stamp = stamped.get(key)
      if (stamp !== undefined) return stamp
      const failure = failures.get(key)
      throw failure instanceof Error ? failure : new Error(`runtime launch variant ${key} is unavailable: ${String(failure)}`)
    },
  }
}
