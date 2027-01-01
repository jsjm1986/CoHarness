/** Current-profile plugin and bundle management over shared dsh plugin operations. */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { brandString } from '@deepseek-ai/dsh-brand'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import type { Entry, EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import z from '@deepseek-ai/schemastery'
import { TypertRemoteService, Remote, RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { installPluginReference } from './plugin-reference.ts'
import { pluginEntryId, readPluginInventory, readRuntimePluginEntries } from '@deepseek-ai/dsh-host-plugin-inventory'
import {
  readPluginMeta, readProfileManifest, resolveBundleDir, loadOverlayPatches, composeEntries,
  readProfilePatches, readConfigLayers, PROFILE_PATCH_FILENAME, OPTIONAL_BUNDLES, bundlePatchPaths,
  evaluatePluginCompatibility, readProfileCompatibility, readProfileVersionExemptions,
  setProfileVersionExemption, PROFILE_COMPATIBILITY_FILENAME, ResolutionRestartRequired,
} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-hmr'
import { ResourceAdmissionError } from '@deepseek-ai/dsh-resource-budget'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ProfileContext, ProfileManifest } from '@deepseek-ai/dsh-app-boot'
import { bundleManifest, readProfileRegistry, registryArguments, runProfilePnpm, saveManifest, viewProfilePackage } from './operations.ts'
import { installationStream } from './install-stream.ts'
import { classifyInstallFailure } from './install-failure.ts'
import { dependencySpec, InvalidInstallSpecError, parseInstallSpec } from './install-spec.ts'
import { attributeFailure, normalizeRegistry, NPMMIRROR_REGISTRY, OFFICIAL_NPM_REGISTRY, registryPlan } from './registry.ts'
import { writePluginConfig, writePluginEnabled } from './patch.ts'
import { applyDesiredState, readDesiredState } from './desired-state.ts'
import { incompatiblePlugin, ManagementFailure } from './failure.ts'
import { approveBuilds, capturePendingBuilds } from './build-approval.ts'
import { checkGithubConnection } from './github-connection.ts'
import { packageProcessArgv, PackageProcessCleanupError, type PackageProcessSpawn } from './package-process.ts'
import type {
  BundleInfo, BundleRowInfo, ChangeResult, InspectOptions, InstallBundleOptions, ManagementError, PackageResult, PluginChange,
  PluginEntryId, PluginInfo, PluginInventoryReport, PluginInspectProblem, PluginInstallCancellation, PluginInstallProgress,
  PluginInstallRequestId, PluginInstallFrame, PluginManagementAccess, PluginManagementCapability, PluginRegistries,
  PluginSpecInspection, PluginManagementAuthorization, PluginSelectionId, ParsedInstallSpec, Registry,
  PluginConfigDescription, PluginConfigValue,
} from './types.ts'
export type * from './types.ts'
export { classifyInstallFailure, type InstallFailureFacts } from './install-failure.ts'
export { InvalidInstallSpecError, parseInstallSpec } from './install-spec.ts'

/** The pnpm executable, registries, and limits for diagnostics, lookups and connection checks. */
export interface Config {
  /** Local operators manage their profile; managed deployments require an authorization provider. */
  authorization?: 'local' | 'required'
  /** The pnpm executable name or path; resolved through `PATH` like the `dsh plugin` command. */
  pnpmCommand?: string
  /** Maximum retained package-operation diagnostic bytes. */
  outputBytes?: number
  /** Maximum queued UTF-8 bytes for one installation progress stream. */
  progressBufferBytes?: number
  /** Maximum time to wait for another process's profile package operation. */
  lockWaitMs?: number
  /** Bound on one registry lookup an inspection runs, in milliseconds. */
  inspectTimeoutMs?: number
  /** Maximum duration of the GitHub repository connection check before installation, in milliseconds. */
  githubConnectionTimeoutMs?: number
  /** Maximum time one captured package run may print nothing before the manager terminates it, in milliseconds. */
  idleTimeoutMs?: number
  /** The registry lookups and installations ask first, as an http(s) URL; absent, the one pnpm's own configuration names. */
  registry?: string
  /**
   * Registries asked in turn, as http(s) URLs, while the one before is unreachable or holds no copy of the package.
   * A registry outside this set and `registry` is asked alone, and so is the one pnpm's own configuration names
   * unless that is npm's own registry or one of these.
   */
  fallbackRegistries?: string[]
}

/** An http(s) URL, as pnpm's `--registry` takes it. */
const REGISTRY_URL = /^https?:\/\/\S+$/

const protectedModules = new Set([
  '@deepseek-ai/dsh-plugin-manager', '@deepseek-ai/cordis-plugin-loader',
  '@deepseek-ai/cordis-plugin-include', '@deepseek-ai/dsh-api-gateway',
  '@deepseek-ai/dsh-host-webserver', '@deepseek-ai/dsh-client-modules',
  '@deepseek-ai/dsh-client-ui-plugin-manager',
  '@deepseek-ai/dsh-host-plugin-inventory', '@deepseek-ai/dsh-typert-registry',
  '@deepseek-ai/dsh-api-remotes',
  '@deepseek-ai/cordis-plugin-timer', '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-host-frontend-static', '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-hmr',
])

/** The profile files an installation writes and a failed or cancelled one restores. */
const RESTORED_FILES = ['package.json', 'pnpm-lock.yaml'] as const

/** pnpm's colour escapes, which a JSON answer may be wrapped in. */
const ANSI_SEQUENCE = /\x1b\[[0-9;]*m/g

/** Flatten only the groups addressable by the profile's patch composer. */
function flatten(rows: EntryOptions[]): EntryOptions[] {
  return rows.flatMap(row => [row, ...(row.group && Array.isArray(row.config) ? flatten(row.config as EntryOptions[]) : [])])
}

/** Preserve the exact observed diagnostic, including non-Error failures. */
function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error) }

/** An expected refusal keeps its code; anything else becomes an operation error carrying its exact diagnostic. */
function managementError(error: unknown): ManagementError {
  if (!(error instanceof ManagementFailure)) return { code: 'operation-error', diagnostic: messageOf(error) }
  return { code: error.code, ...error.incompatible === undefined ? {} : { incompatible: error.incompatible } }
}

/** The caller stopped an installation; its files are restored before this is thrown. */
class InstallCancelledError extends Error {
  constructor() {
    super('Installation cancelled')
    this.name = 'InstallCancelledError'
  }
}

/** One installation the manager owns until its call settles. */
interface InstallControl {
  readonly abort: AbortController
  /** `applying` once pnpm has exited and the bundle is being selected and loaded, which cannot be stopped. */
  phase: 'installing' | 'applying'
  /** The active install's result, shared with clients recovering a lost response. */
  result: Promise<ChangeResult | null>
}

/** A manifest field that is a string, when the manifest carries one. */
function stringField(manifest: object, field: string): string | undefined {
  const value = (manifest as Record<string, unknown>)[field]
  return typeof value === 'string' ? value : undefined
}

/** The fields of the dsh installation's own manifest the manager reads. */
interface InstallationManifest {
  dependencies?: Record<string, string>
}

/** What a package manifest says about the package: identity, one-liner, and whether it is a bundle. */
function inspectionOf(kind: 'registry' | 'path', manifest: object, registry: Registry): Extract<PluginSpecInspection, { status: 'accepted' }> {
  const dsh = (manifest as { dsh?: unknown }).dsh
  const declared = typeof dsh === 'object' && dsh !== null ? dsh as { bundle?: unknown } : undefined
  const bundle = declared !== undefined && typeof declared.bundle === 'object' && declared.bundle !== null
  const name = stringField(manifest, 'name')
  const version = stringField(manifest, 'version')
  const description = stringField(manifest, 'description')
  return {
    status: 'accepted', kind, bundle, registry,
    ...name === undefined ? {} : { name },
    ...version === undefined ? {} : { version },
    ...description === undefined || description === '' ? {} : { description },
  }
}

function refused(problem: PluginInspectProblem, reason: string): PluginSpecInspection {
  return { status: 'refused', problem, reason }
}

/** The refusal `pnpm view --json` prints on stdout, `{ error: { code, message } }`, as one log line; empty for anything else. */
function printedError(printed: string): string {
  let parsed: unknown
  try { parsed = JSON.parse(printed || 'null') }
  catch { return '' /* not JSON: nothing pnpm printed as a refusal */ }
  const error = typeof parsed === 'object' && parsed !== null ? (parsed as { error?: unknown }).error : undefined
  if (typeof error !== 'object' || error === null) return ''
  const { code, message } = error as { code?: unknown; message?: unknown }
  return [code, message].filter((part): part is string => typeof part === 'string').join('  ')
}

/** What applying the saved profile reports into a change result. */
type Reload = Pick<ChangeResult, 'warnings' | 'restartReason'>

/** The bundles a profile manifest selects. */
function bundleSelection(manifest: ProfileManifest): readonly string[] {
  return manifest.dsh?.profile?.bundles ?? []
}

/**
 * The package an installation spec names before pnpm runs: a registry name, a local directory's manifest name, or the
 * dependency saved with this git or tarball spec, compared as the plugin list shows saved specs.
 * @param spec The installation spec.
 * @param dependencies The profile's saved dependencies.
 * @param profileDir The profile directory saved local paths are relative to.
 * @returns The package name, or `undefined` when only the installation tells it.
 */
function specPackageName(spec: string, dependencies: Readonly<Record<string, string>>, profileDir: string): string | undefined {
  const parsed = parsedForRegistry(spec)
  if (parsed.alias !== undefined) return parsed.alias
  if (parsed.kind === 'registry') return parsed.name
  if (parsed.kind === 'path') return packageName(parsed.path)
  const specs = parsed.kind === 'tarball' && parsed.path !== undefined ? [spec, `file:${parsed.path}`] : [spec]
  return Object.entries(dependencies).find(([dependency, saved]) => specs.includes(dependencySpec(dependency, saved, profileDir)))?.[0]
}

/** The package name a local directory declares, or `undefined` without a readable manifest. */
function packageName(dir: string): string | undefined {
  try {
    return readProfileManifest('dsh', dir).name
  } catch (_error) {
    // pnpm reports the unreadable directory itself.
    return undefined
  }
}

/** The spec's form, for deciding whether a failed attempt was the registry's; a form the parser refuses has no host of its own. */
function parsedForRegistry(spec: string): ParsedInstallSpec {
  try {
    return parseInstallSpec(spec)
  } catch (error) {
    /* v8 ignore next -- parseInstallSpec throws nothing but its own refusal */
    if (!(error instanceof InvalidInstallSpecError)) throw error
    return { kind: 'registry', spec, name: spec }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Persistent management of the current profile's composition and packages. */
    pluginManager: PluginManager
    /** Deployment policy shared by management tools and direct service calls. */
    pluginManagementAuthorization: PluginManagementAuthorization
  }
}

/** Manage profile files and apply their declared reload lifecycle. */
export class PluginManager extends TypertRemoteService {
  static inject = ['loader', 'profileContext']
  static Config: z<Config> = z.object({
    authorization: z.union(['local', 'required']).default('local'),
    pnpmCommand: z.string().default('pnpm'),
    outputBytes: z.number().step(1).min(1).default(16384),
    progressBufferBytes: z.number().step(1).min(1).default(1048576),
    lockWaitMs: z.number().step(1).min(0).default(120000),
    inspectTimeoutMs: z.number().step(1).min(1000).default(20000),
    githubConnectionTimeoutMs: z.number().step(1).min(1000).default(5000),
    idleTimeoutMs: z.number().step(1).min(1000).default(600000),
    registry: z.string().pattern(REGISTRY_URL),
    fallbackRegistries: z.array(z.string().pattern(REGISTRY_URL)).default([NPMMIRROR_REGISTRY]),
  })
  /** Management bundles remain protected if their files become unreadable. */
  private readonly managementBundles = new Set<string>()
  /**
   * The registry each package was last installed from by this manager in this process. pnpm verifies lockfile tarball
   * URLs against its default registry unless they belong to a named registry, so a later removal names it again.
   */
  private readonly installedFrom = new Map<string, Registry>()
  private readonly ownerEntryId: string | undefined
  private readonly packageOperations = new Set<Promise<unknown>>()
  private readonly profile: ProfileContext
  private readonly outputBytes: number
  private readonly progressBufferBytes: number
  private readonly lockWaitMs: number
  private readonly inspectTimeoutMs: number
  private readonly githubConnectionTimeoutMs: number
  private readonly idleTimeoutMs: number
  private readonly pnpmCommand: string
  private readonly configuredRegistries: Omit<PluginRegistries, 'resolved'>
  private readonly ownerContext: Context
  private readonly authorizationRequired: boolean
  private readonly abort = new AbortController()
  private localPackageRuntime: Fiber | undefined
  /** Installations by request id, from their call until it settles. */
  private readonly installs = new Map<PluginInstallRequestId, InstallControl>()

  constructor(ctx: Context, config: Config) {
    super(ctx, 'pluginManager')
    this.ownerEntryId = ctx.fiber.entry?.id
    this.ownerContext = ctx
    this.authorizationRequired = config.authorization === 'required'
    this.profile = ctx.profileContext
    for (const name of this.profile.startedBundles) this.protectsManager(name)
    this.outputBytes = (config as Required<Config>).outputBytes
    this.progressBufferBytes = (config as Required<Config>).progressBufferBytes
    this.lockWaitMs = (config as Required<Config>).lockWaitMs
    this.inspectTimeoutMs = (config as Required<Config>).inspectTimeoutMs
    this.githubConnectionTimeoutMs = (config as Required<Config>).githubConnectionTimeoutMs
    this.idleTimeoutMs = (config as Required<Config>).idleTimeoutMs
    this.pnpmCommand = (config as Required<Config>).pnpmCommand
    this.configuredRegistries = {
      registry: config.registry === undefined ? null : normalizeRegistry(config.registry),
      fallbackRegistries: (config as Required<Config>).fallbackRegistries.map(normalizeRegistry),
    }
    ctx.effect(() => async () => {
      this.abort.abort(new Error('Plugin Manager is shutting down'))
      if (this.inventoryTimer !== undefined) clearTimeout(this.inventoryTimer)
      await Promise.allSettled([...this.packageOperations, this.syncTail])
    }, 'plugin-manager: package cancellation')
    ctx.effect(() => installPluginReference(ctx, {
      listBundles: async (names) => {
        await this.authorize('read')
        return this.readBundles(new Set(names))
      },
      readInventory: async () => {
        await this.authorize('read')
        return readPluginInventory(ctx)
      },
      confirmRead: async () => {
        await this.authorize('read')
        this.abort.signal.throwIfAborted()
        return this.authorizationRequired || ctx.get('pluginManagementAuthorization') !== undefined ? 'managed' : 'local'
      },
      bundleDir: name => resolveBundleDir('dsh', name, this.profile.installAnchor, this.profile.dir),
      profile: this.profile,
    }), 'plugin-manager: plugin references')
    // Startup and every burst of loader-entry transitions report one settled
    // inventory, so spaces that never open the manager still become visible.
    ctx.on('internal/status', (fiber) => {
      if (this.isLoaderFiber(fiber)) this.scheduleInventoryReport()
    }, { global: true })
    this.scheduleInventoryReport()
  }

  /** Check deployment authority independently of tool approval or sandbox mode.
   * @param capability - the deployment's authorization provider gates both
   * 'read' and 'manage'; without a provider, reads stay open unless the
   * profile requires authorization.
   * @returns After the current caller is permitted the operation.
   */
  async authorize(capability: PluginManagementCapability = 'manage'): Promise<void> {
    this.abort.signal.throwIfAborted()
    const policy = this.ownerContext.get('pluginManagementAuthorization')
    if (policy !== undefined) await policy.authorize(capability)
    else if (this.authorizationRequired && capability !== 'read') {
      throw new RemoteError('plugin-management/forbidden', 'Profile management authorization is unavailable.', {})
    }
  }

  /**
   * Read the market index policy retained by this profile.
   * @returns the deployment's market index choices, or undefined for an unrestricted profile.
   */
  approvedMarketIndexes(): readonly string[] | undefined {
    const policy = this.ownerContext.get('pluginManagementAuthorization')
    return policy === undefined && this.authorizationRequired ? [] : policy?.approvedMarketIndexes
  }

  /** Report whether the caller may change the profile, for interfaces gating controls on it.
   * @returns `manage` after probing the deployment policy.
   */
  @Remote
  async access(): Promise<PluginManagementAccess> {
    this.abort.signal.throwIfAborted()
    const policy = this.ownerContext.get('pluginManagementAuthorization')
    if (policy === undefined) return { manage: !this.authorizationRequired }
    try {
      await policy.authorize('manage')
      return { manage: true }
    } catch (error) {
      // Authorization refusals answer `manage:false`; transport and service failures still fail the call.
      if (remoteErrorOf(error) !== undefined) return { manage: false }
      throw error
    }
  }

  /** Read exact plugin-version exemptions saved in this profile.
   * @returns Accepted package-name@version keys with the runtime versions they may run on, and any
   * record or file problem the reader rejected, which the caller reports instead of failing.
   */
  @Remote
  async listVersionExemptions(): Promise<{ exemptions: Record<string, string[]>; warnings: string[] }> {
    await this.authorize('read')
    const { exemptions, warnings } = readProfileCompatibility(this.profile.dir)
    return { exemptions, warnings }
  }

  /** Grant or revoke one exact plugin/runtime exemption and reevaluate live plugins.
   * @param packageVersion Exact manifest package name followed by @ and its version; never an installation spec or alias.
   * @param runtimeVersion Exact current DSH version for grants; revocation may name a previous runtime.
   * @param enabled Whether to grant rather than revoke the exemption.
   * @param acceptRisk Required true for grants after the user accepts possible crashes and data loss.
   * @returns Saved and runtime outcomes. Startup-only profiles require restart.
   */
  @Remote
  async setVersionExemption(packageVersion: string, runtimeVersion: string, enabled: boolean, acceptRisk?: boolean): Promise<ChangeResult> {
    await this.authorize()
    return this.change(result => this.configure(async () => {
      await setProfileVersionExemption(this.profile.dir, packageVersion, runtimeVersion, enabled, acceptRisk === true)
      Object.assign(result, await this.reload())
    }), { stage: 'enable', target: packageVersion, enabled }, 'bundle')
  }

  /** Read current plugins, including why a row cannot be changed through the profile patch.
   * @param includeMetadata Whether to read each entry's display resources; defaults to true. False returns controls without metadata.
   * @returns Current runtime entries with persistent patch targets.
   */
  @Remote
  async listPlugins(includeMetadata?: boolean): Promise<PluginInfo[]> {
    await this.authorize('read')
    return this.readPlugins(includeMetadata !== false)
  }

  /** Read runtime entries with persistent patch targets; the caller checked authorization already. */
  private readPlugins(includeMetadata = true): PluginInfo[] {
    const rows = flatten(composeEntries([readProfilePatches('dsh', this.profile)]))
    return readRuntimePluginEntries(this.ctx, includeMetadata).map((entry) => {
      const actual = [...this.ctx.loader.entries()].find(row => row.id === entry.entryId)
      const candidates = rows.filter(row => row.id === actual?.options.id)
      const candidate = candidates[0]
      if (this.protectedModule(entry.moduleName) || entry.entryId === this.ownerEntryId) {
        return { ...entry, readOnlyReason: 'management-required' as const }
      }
      if (candidate === undefined || candidates.length > 1 || candidate.name !== entry.moduleName
        || actual?.parent.tree.ctx.fiber.entry?.id !== 'include') {
        return { ...entry, readOnlyReason: 'unaddressable' as const }
      }
      return { ...entry, patchId: candidate.id }
    })
  }

  /** Read the profile's installed bundles, the bundles this dsh installation supplies, and the selected names that are not bundles.
   * A dependency without a bundle patch is listed, as a `not-bundle` problem, only while it is selected.
   * @returns Package versions, manifest descriptions, the installable spec of profile dependencies, rows, optional
   * display metadata, activation selections, whether the installation offers the bundle, and removal availability.
   */
  @Remote
  async listBundles(): Promise<BundleInfo[]> {
    await this.authorize('read')
    return this.readBundles()
  }

  /** Read the profile's bundle composition; the caller checked authorization already. */
  private async readBundles(only?: ReadonlySet<string>): Promise<BundleInfo[]> {
    const manifest = readProfileManifest('dsh', this.profile.dir)
    const exemptions = readProfileVersionExemptions(this.profile.dir)
    const selected = manifest.dsh?.profile?.bundles ?? []
    const recorded = manifest.dependencies ?? {}
    const dependencies = Object.keys(recorded)
    const installation = JSON.parse(readFileSync(this.profile.installAnchor, 'utf8')) as InstallationManifest
    const names = [...new Set([...selected, ...dependencies, ...Object.keys(installation.dependencies ?? {})])]
    const bundles: BundleInfo[] = []
    for (const name of names) {
      if (only !== undefined && !only.has(name)) continue
      const installed = dependencies.includes(name)
      const optional = OPTIONAL_BUNDLES.includes(name)
      const enabled = selected.includes(name)
      const shipped = Object.hasOwn(installation.dependencies ?? {}, name)
      // Installation-owned copies stay protected; an enabled name without a package only needs deselection.
      const owned = installed && !shipped
      const removable = owned || (enabled && !installed && !shipped)
      // Bundle resolution reads the installation first, so a profile dependency the installation manifest also names,
      // like one it forbids removing, is not the loaded copy.
      const sourceOf = (packageName?: string): { source?: string } =>
        owned ? { source: dependencySpec(name, recorded[name] as string, this.profile.dir, packageName) } : {}
      const readOnlyReason = this.protectsManager(name) ? 'management-required' as const : undefined
      let version: string | undefined
      try {
        const info = bundleManifest(name, this.profile.dir, this.profile.installAnchor)
        if (info === undefined) {
          if (enabled) bundles.push({ name, ...sourceOf(), enabled, installed, optional,
            removable: removable && readOnlyReason === undefined,
            ...(readOnlyReason === undefined ? {} : { readOnlyReason }), error: { code: 'not-bundle' }, rows: [], overrides: [] })
          continue
        }
        version = info.version
        const compatibility = evaluatePluginCompatibility(info, exemptions)
        if (compatibility !== undefined && !compatibility.exempted) throw new ManagementFailure('incompatible-version', [incompatiblePlugin(compatibility)])
        const dir = resolveBundleDir('dsh', name, this.profile.installAnchor, this.profile.dir)
        const meta = readPluginMeta(info.name ?? name, pathToFileURL(join(dir, 'package.json')).href)
        bundles.push({ name, ...(version === undefined ? {} : { version }),
          ...(info.description === undefined || info.description === '' ? {} : { description: info.description }),
          ...meta === undefined ? {} : { meta },
          ...sourceOf(info.name), enabled, installed, optional, removable: removable && readOnlyReason === undefined,
          ...(readOnlyReason === undefined ? {} : { readOnlyReason }),
          ...this.declaredRows(name, info) })
      } catch (error) {
        if (enabled || installed) {
          bundles.push({ name, ...sourceOf(), enabled, installed, optional, removable: removable && readOnlyReason === undefined,
            ...(readOnlyReason === undefined ? {} : { readOnlyReason }), ...(version === undefined ? {} : { version }),
            error: managementError(error), rows: [], overrides: [] })
        }
      }
    }
    return Promise.resolve(bundles)
  }

  /** Read the registries this manager asks: the configured first one, its fallbacks in order, and what pnpm's own configuration names.
   * @returns The registries in pnpm's comparison form; null is the one pnpm's own configuration names, `resolved` as pnpm reads it now.
   */
  @Remote
  async registries(): Promise<PluginRegistries> {
    return this.ownPackageOperation(async () => {
      await this.authorize('read')
      return this.readRegistries(this.abort.signal)
    })
  }

  private async readRegistries(signal: AbortSignal): Promise<PluginRegistries> {
    signal.throwIfAborted()
    return {
      ...this.configuredRegistries, fallbackRegistries: [...this.configuredRegistries.fallbackRegistries],
      resolved: await readProfileRegistry(this.profile.dir, {
        ...this.profile.packageManager ?? { command: this.pnpmCommand }, timeoutMs: this.inspectTimeoutMs, signal,
        ...this.packageProcessOptions(),
      }),
    }
  }

  private packageProcessOptions(): { spawn?: PackageProcessSpawn } {
    const ctx = this.ownerContext
    if (ctx.get('resourceBudgetRequired') !== true && ctx.get('resourceBudget') === undefined) return {}
    return {
      spawn: async (spec) => {
        let local: Fiber
        try {
          spec.signal?.throwIfAborted()
          local = this.localPackageRuntime ??= ctx.isolate('subprocess').plugin(LocalSubprocessRuntime)
          await local.await()
          spec.signal?.throwIfAborted()
        } catch (cause) {
          throw new ResourceAdmissionError(spec.signal?.aborted === true ? 'cancelled' : 'unavailable',
            'The local package process could not begin admission.', { cause })
        }
        return local.ctx.subprocess.spawn({ ...spec, argv: packageProcessArgv(spec.argv) })
      },
    }
  }

  private async packageRegistryPlan(spec: ParsedInstallSpec, requested: Registry | undefined, signal: AbortSignal): Promise<Registry[]> {
    const policy = this.ownerContext.get('pluginManagementAuthorization')
    await policy?.authorizeInstall?.(spec)
    const registries = await this.readRegistries(signal)
    const plan = registryPlan(requested, registries)
    if (policy?.allowsInstallRegistry === undefined) return plan
    const configured = new Set([OFFICIAL_NPM_REGISTRY, this.configuredRegistries.registry, ...this.configuredRegistries.fallbackRegistries])
    // Pin the URL that was authorized, including when pnpm's own registry was selected.
    const resolved = registries.resolved === null ? OFFICIAL_NPM_REGISTRY : normalizeRegistry(registries.resolved)
    const admitted: Registry[] = []
    for (const [index, candidate] of plan.entries()) {
      const registry = candidate ?? resolved
      if (policy.allowsInstallRegistry(registry, configured.has(registry))) admitted.push(registry)
      else if (index === 0) {
        throw new RemoteError('plugin-management/install-source', 'The organization did not approve the selected package registry.', {})
      }
    }
    return admitted
  }

  /** Read what a spec names before installing it.
   * @param spec One package spec: a registry name, an absolute path, a git address, or a tarball.
   * @param options The registry asked first.
   * @param signal Ends a registry lookup early.
   * @returns The package the spec names, or why it is refused.
   */
  @Remote
  async inspect(spec: string, options?: InspectOptions, signal?: AbortSignal): Promise<PluginSpecInspection> {
    const operation = signal === undefined ? this.abort.signal : AbortSignal.any([this.abort.signal, signal])
    return this.ownPackageOperation(() => this.inspectOwned(spec, options, operation))
  }

  private async inspectOwned(spec: string, options: InspectOptions | undefined, signal: AbortSignal): Promise<PluginSpecInspection> {
    this.abort.signal.throwIfAborted()
    await this.authorize()
    this.abort.signal.throwIfAborted()
    let parsed
    try {
      parsed = parseInstallSpec(spec)
    } catch (error) {
      /* v8 ignore next 2 -- parseInstallSpec throws nothing but its own refusal */
      if (!(error instanceof InvalidInstallSpecError)) throw error
      return refused('invalid-spec', error.reason)
    }
    let plan: Registry[]
    try { plan = await this.packageRegistryPlan(parsed, options?.registry, signal) }
    catch (error) {
      if (remoteErrorOf(error)?.code === 'plugin-management/install-source') return refused('invalid-spec', messageOf(error))
      throw error
    }
    const manifest = readProfileManifest('dsh', this.profile.dir)
    const installation = JSON.parse(readFileSync(this.profile.installAnchor, 'utf8')) as InstallationManifest
    const known = new Set([
      ...bundleSelection(manifest), ...Object.keys(manifest.dependencies ?? {}), ...Object.keys(installation.dependencies ?? {}),
    ])
    const registry = plan[0] as Registry
    switch (parsed.kind) {
      case 'git': return { status: 'accepted', kind: 'git', bundle: null, registry, host: parsed.host }
      case 'tarball':
        if (parsed.path !== undefined && !existsSync(parsed.path)) return refused('not-a-package', 'the tarball does not exist')
        return { status: 'accepted', kind: 'tarball', bundle: null, registry, ...parsed.host === undefined ? {} : { host: parsed.host } }
      case 'path': {
        if (!existsSync(parsed.path)) return refused('not-a-package', 'the path does not exist')
        let read: object
        try {
          read = JSON.parse(await readFile(join(parsed.path, 'package.json'), { encoding: 'utf8', signal: this.abort.signal })) as object
        } catch (error) {
          this.abort.signal.throwIfAborted()
          return refused('not-a-package', `no readable package.json at the path: ${messageOf(error)}`)
        }
        const inspection = inspectionOf('path', read, registry)
        if (inspection.name === undefined) return refused('not-a-package', 'the package.json names no package')
        if (known.has(inspection.name)) return refused('already-installed', `${inspection.name} is already installed`)
        if (!inspection.bundle) return refused('not-a-bundle', `${inspection.name} declares no dsh.bundle`)
        return inspection
      }
      case 'registry': {
        if (known.has(parsed.name)) return refused('already-installed', `${parsed.name} is already installed`)
        const registries: Registry[] = []
        const refusedBy = (problem: PluginInspectProblem, reason: string): PluginSpecInspection =>
          ({ status: 'refused', problem, reason, registries })
        for (const current of plan) {
          registries.push(current)
          const view = await viewProfilePackage(this.profile.dir, spec.trim(), {
            ...this.profile.packageManager ?? { command: this.pnpmCommand },
            timeoutMs: this.inspectTimeoutMs, signal, registry: current,
            ...this.packageProcessOptions(),
          })
          this.abort.signal.throwIfAborted()
          const printed = view.stdout.replace(ANSI_SEQUENCE, '').trim()
          if (view.exitCode !== 0 || view.cause !== undefined || view.timedOut) {
            // pnpm prints a refusal as `{ error: { code, message } }` on stdout, with nothing on stderr.
            const log = [view.stderr.trim(), printedError(printed), view.cause === undefined ? '' : messageOf(view.cause)].filter(Boolean).join('\n')
            const kind = classifyInstallFailure({ log, timedOut: view.timedOut, ...view.cause === undefined ? {} : { cause: view.cause } })
            // A lookup the caller dropped is not carried to the next registry.
            if (registries.length < plan.length && !signal.aborted && attributeFailure(kind, log, parsed) === 'registry') continue
            const reason = view.timedOut ? `pnpm view timed out after ${String(this.inspectTimeoutMs)}ms` : log || printed || `pnpm view exited with ${String(view.exitCode)}`
            if (kind === 'not-found' || kind === 'no-matching-version') return refusedBy('not-found', reason)
            if (kind === 'network' || kind === 'timeout') return refusedBy('network', reason)
            return refusedBy('unknown', reason)
          }
          let answer: unknown
          try {
            answer = JSON.parse(printed || 'null')
          } catch (error) {
            return refusedBy('unknown', `unreadable pnpm view output: ${messageOf(error)}`)
          }
          // A range answers one object per matching version, oldest first.
          const latest: unknown = Array.isArray(answer) ? answer.at(-1) : answer
          if (typeof latest !== 'object' || latest === null) return refusedBy('unknown', 'pnpm view answered no package')
          const inspection = inspectionOf('registry', latest, current)
          const named = inspection.name === undefined ? { ...inspection, name: parsed.name } : inspection
          if (!named.bundle) return refusedBy('not-a-bundle', `${named.name} declares no dsh.bundle`)
          return named
        }
        /* v8 ignore next -- the plan is never empty: every attempt returns or continues to the next */
        throw new Error('no registry was asked')
      }
    }
  }

  /** Persist a plugin entry's desired enablement and apply it on live profiles.
   * @param id Loader entry identity returned by listPlugins.
   * @param enabled Whether the plugin should run.
   * @returns Saved and runtime outcomes, including higher-priority overrides.
   */
  @Remote
  async setPluginEnabled(id: PluginEntryId, enabled: boolean): Promise<ChangeResult> {
    await this.authorize()
    return this.change(result => this.configure(async () => {
      const row = (await this.listPlugins()).find(item => item.entryId === id)
      if (row === undefined) throw new ManagementFailure('unknown-plugin')
      if (row.readOnlyReason !== undefined) throw new ManagementFailure(row.readOnlyReason)
      await writePluginEnabled(this.profile.patchPath, row.patchId, row.moduleName, enabled,
        this.ownerContext.get('pluginManagementAuthorization')?.observeSelection !== undefined)
      Object.assign(result, await this.reload(enabled ? [row.patchId] : []))
      const current = (await this.listPlugins()).find(item => item.entryId === id)
      return current?.enabled !== enabled && this.ownerContext.get('hmr') !== undefined ? 'overridden' : undefined
    }), { stage: 'enable', target: id, enabled }, 'plugin')
  }

  /** Read one plugin row's current config and its schema, when the module declares one.
   * The schema serializes through schemastery `toJSON` for form rendering;
   * modules without a `Config` schema report `schema: undefined`.
   * @param id Loader entry identity returned by listPlugins.
   * @returns The entry's declared config and its JSON-serialized schema.
   */
  @Remote
  async describePluginConfig(id: PluginEntryId): Promise<PluginConfigDescription> {
    await this.authorize('read')
    const actual = [...this.ctx.loader.entries()].find(row => row.id === id)
    if (actual === undefined) throw new ManagementFailure('unknown-plugin')
    let schema: unknown
    try {
      const candidate = actual.fiber?.runtime?.Config as { toJSON?: () => unknown } | undefined
      schema = typeof candidate?.toJSON === 'function' ? candidate.toJSON() : undefined
    } catch {
      schema = undefined
    }
    const options = actual.options as { config?: PluginConfigValue }
    return { config: options.config ?? null, ...(schema === undefined ? {} : { schema: schema as PluginConfigValue }) }
  }

  /** Validate and replace the effective plugin config. Only a local host can edit a shared home override.
   * `config: null` clears matching overrides in the selected file so composition defaults apply. The loader
   * rejects a failing schema at reload as well; validating here first reports a
   * readable error instead of a broken reload.
   * @param id Loader entry identity returned by listPlugins.
   * @param config JSON-serializable config object, or `null` to clear the override.
   * @returns Saved and runtime outcomes.
   */
  @Remote
  async setPluginConfig(id: PluginEntryId, config: PluginConfigValue | null): Promise<ChangeResult> {
    await this.authorize()
    return this.change(result => this.configure(async () => {
      const row = (await this.listPlugins()).find(item => item.entryId === id)
      if (row === undefined) throw new ManagementFailure('unknown-plugin')
      if (row.readOnlyReason !== undefined) throw new ManagementFailure(row.readOnlyReason)
      if (config !== null && (typeof config !== 'object' || Array.isArray(config))) {
        throw new ManagementFailure('invalid-config')
      }
      if (config !== null) {
        const actual = [...this.ctx.loader.entries()].find(item => item.id === id)
        const schema = actual?.fiber?.runtime?.Config as
          { '~standard'?: { validate: (value: unknown) => { issues?: unknown[] } | Promise<{ issues?: unknown[] }> } } | undefined
        if (schema?.['~standard'] !== undefined) {
          const verdict = await schema['~standard'].validate(config)
          if (verdict.issues !== undefined && verdict.issues.length > 0) throw new ManagementFailure('invalid-config')
        }
      }
      const saved = await withFileLock(join(this.profile.home, PROFILE_PATCH_FILENAME), async () => {
        await this.authorize()
        const layers = readConfigLayers(this.profile)
        const source = layers.source(row.patchId, row.moduleName)
        if (source === 'overlay') return false
        if (source === 'home' && this.ownerContext.get('pluginManagementAuthorization') !== undefined) {
          throw new ManagementFailure('unaddressable')
        }
        const target = source === 'home' ? realpathSync(layers.homePath) : this.profile.patchPath
        result.changed = await writePluginConfig(target, row.patchId, row.moduleName, config,
          this.ownerContext.get('pluginManagementAuthorization')?.observeSelection !== undefined)
        return true
      })
      if (!saved) return 'overridden'
      Object.assign(result, await this.reload([row.patchId]))
      return undefined
    }), { stage: 'configure', target: id }, 'plugin')
  }

  /** Select or remove a bundle layer while retaining installed dependencies.
   * @param name Bundle package name.
   * @param enabled Whether the bundle contributes its patch layer.
   * @returns Persisted and runtime outcomes.
   */
  @Remote
  async setBundleEnabled(name: string, enabled: boolean): Promise<ChangeResult> {
    await this.authorize()
    return this.change(result => this.configure(async () => {
      await this.selectBundle(name, enabled)
      Object.assign(result, enabled ? await this.publishAndReload(this.bundleRows(name).map(row => row.id)) : await this.reload())
    }), { stage: 'enable', target: name, enabled }, 'bundle')
  }

  /**
   * Install a package using the same pnpm implementation as dsh plugin. GitHub
   * repositories get a connection check bounded by githubConnectionTimeoutMs before pnpm starts;
   * only network failures or timeouts stop installation, while pnpm owns authentication and transport fallback. A run
   * that fails, is cancelled, or adds a package without a bundle patch restores
   * `package.json` and `pnpm-lock.yaml` as they were; downloaded files can stay.
   * @param spec One package spec, including local paths relative to the invocation directory.
   * @param options Whether to activate the installed bundle (defaults to true), the request id a cancellation names,
   * the pending build scripts to allow for this profile before pnpm runs, and the registry asked first.
   * @param signal Cancellation from the calling tool or Remote transport.
   * @returns Package-manager diagnostics, the registries asked, and the observed activation outcome.
   */
  @Remote
  async installBundle(spec: string, options?: InstallBundleOptions, signal?: AbortSignal): Promise<ChangeResult> {
    signal?.throwIfAborted()
    await this.authorize()
    return this.startInstallation(spec, options, signal)
  }

  private startInstallation(spec: string, options?: InstallBundleOptions, signal?: AbortSignal): Promise<ChangeResult> {
    this.abort.signal.throwIfAborted()
    const requestId = options?.requestId
    if (requestId !== undefined && this.installs.has(requestId)) {
      throw new Error('Plugin installation request is already running.')
    }
    const control: InstallControl = { abort: new AbortController(), phase: 'installing', result: Promise.resolve(null) }
    const operationSignal = signal === undefined ? control.abort.signal : AbortSignal.any([control.abort.signal, signal])
    const stopped = (): boolean => operationSignal.aborted || this.abort.signal.aborted
    if (requestId !== undefined) this.installs.set(requestId, control)
    const announce = (phase: PluginInstallProgress['phase'], attempt?: PluginInstallProgress['attempt']): void => {
      if (requestId !== undefined) this.ownerContext.emit('plugin-manager/install-state', { requestId, phase, ...attempt === undefined ? {} : { attempt } })
    }
    // A streamed installation acknowledges itself before the writer lock, so a queued run is already observable.
    announce('installing')
    const result = this.change(async (result) => {
      if (spec.trim() === '' || spec.startsWith('-')) throw new ManagementFailure('invalid-spec')
      if (stopped()) throw new InstallCancelledError()
      const sourcePolicy = this.ownerContext.get('pluginManagementAuthorization')
      let admitted: Registry[] | undefined
      if (sourcePolicy?.authorizeInstall !== undefined || sourcePolicy?.allowsInstallRegistry !== undefined) {
        let parsed: ParsedInstallSpec
        try { parsed = parseInstallSpec(spec) } catch { throw new ManagementFailure('invalid-spec') }
        try { admitted = await this.packageRegistryPlan(parsed, options?.registry, AbortSignal.any([operationSignal, this.abort.signal])) }
        catch (error) {
          if (remoteErrorOf(error)?.code === 'plugin-management/install-source') throw new ManagementFailure('install-source')
          if (stopped()) throw new InstallCancelledError()
          throw error
        }
      }
      if (stopped()) throw new InstallCancelledError()
      const before = readProfileManifest('dsh', this.profile.dir).dependencies ?? {}
      // With HMR, an installed package is removed before another version is installed, so its plugins stop first.
      const known = specPackageName(spec, before, this.profile.dir)
      if (this.ownerContext.get('hmr') !== undefined && known !== undefined && Object.hasOwn(before, known)) {
        throw new ManagementFailure('already-installed')
      }
      if (options?.approvedBuilds !== undefined) {
        await approveBuilds(this.profile.dir, options.approvedBuilds, async () => {
          await this.authorize()
          if (stopped()) throw new InstallCancelledError()
        })
        result.approvedBuilds = options.approvedBuilds
      }
      const files = await this.readRestoredFiles()
      let name: string
      let version: string | undefined
      try {
        result.registries = []
        const connection = checkGithubConnection(parsedForRegistry(spec), this.profile.dir, {
          timeoutMs: this.githubConnectionTimeoutMs, outputBytes: this.outputBytes,
          signal: AbortSignal.any([this.abort.signal, operationSignal]),
          ...this.profile.packageManager?.env === undefined ? {} : { env: this.profile.packageManager.env },
          ...this.packageProcessOptions(),
        })
        this.packageOperations.add(connection)
        let connectionFailure: PackageResult | undefined
        try { connectionFailure = await connection }
        finally { this.packageOperations.delete(connection) }
        if (stopped()) throw new InstallCancelledError()
        if (connectionFailure?.kind === 'network' || connectionFailure?.kind === 'timeout') {
          result.packageResult = connectionFailure
          result.failedAt = 'spec-host'
          throw new Error(connectionFailure.output)
        }
        // The last run is the result's; the registries asked stay listed whatever the outcome.
        const plan = admitted ?? registryPlan(options?.registry, await this.registries())
        let run: PackageResult | undefined
        let used: Registry = null
        for (const [index, registry] of plan.entries()) {
          if (index > 0) await this.restoreFiles(files)
          await this.authorize()
          if (stopped()) throw new InstallCancelledError()
          result.registries.push(registry)
          used = registry
          announce('installing', { registry, index: index + 1, total: plan.length })
          run = await this.runPnpm(['add', spec, ...registryArguments(registry)], operationSignal, requestId)
          result.packageResult = run
          if (stopped()) throw new InstallCancelledError()
          // A compatibility refusal is the package's own answer, so no other registry is asked.
          if (run.incompatible !== undefined) throw new ManagementFailure('incompatible-version', run.incompatible)
          // A run this manager terminated is not a success, even when pnpm trapped the signal and exited 0.
          if (run.exitCode === 0 && run.timedOut !== true) break
          /* v8 ignore next 2 -- runPnpm classifies every run it does not report as succeeded */
          if (run.kind === undefined) break
          // What the last failed run could not reach; a later run that succeeds leaves nothing to say.
          delete result.failedAt
          // A run this manager terminated got no answer from the registry at all, so no registry explains it.
          if (run.timedOut === true) break
          const failedAt = attributeFailure(run.kind, run.output, parsedForRegistry(spec))
          if (failedAt !== 'other') result.failedAt = failedAt
          if (failedAt !== 'registry' || index === plan.length - 1) break
        }
        /* v8 ignore next -- the plan is never empty, so a run always settled */
        if (run === undefined) throw new Error('no registry was asked')
        // A terminated run reports no usable exit status, so neither its files nor its bundle are trusted.
        const succeeded = run.exitCode === 0 && run.timedOut !== true
        if (succeeded) delete result.failedAt
        if (!succeeded) {
          // The undecided ignored builds pnpm recorded in node_modules must enter
          // allowBuilds before restoreFiles rolls back, so approval survives cleanup.
          try { result.pendingBuilds = await capturePendingBuilds(this.profile.dir) }
          catch (error) {
            this.ownerContext.logger.warn('Could not read pending build approvals after pnpm failed', error)
          }
          throw new Error(run.output)
        }
        const after = readProfileManifest('dsh', this.profile.dir).dependencies ?? {}
        const installed = Object.keys(after).filter(name => before[name] !== after[name])
        // Without HMR a repeated installation can leave the saved dependency as it was.
        if (installed.length === 0) {
          const local = specPackageName(spec, after, this.profile.dir)
          if (local !== undefined && Object.hasOwn(after, local)) installed.push(local)
        }
        const target = installed[0]
        if (installed.length !== 1 || target === undefined) throw new ManagementFailure('ambiguous-install')
        name = target
        const dir = resolveBundleDir('dsh', name, this.profile.installAnchor, this.profile.dir)
        const manifest = bundleManifest(name, this.profile.dir, this.profile.installAnchor)
        if (manifest?.dsh?.bundle === undefined) throw new ManagementFailure('not-bundle')
        const compatibility = evaluatePluginCompatibility(manifest, readProfileVersionExemptions(this.profile.dir))
        if (compatibility !== undefined && !compatibility.exempted) throw new ManagementFailure('incompatible-version', [incompatiblePlugin(compatibility)])
        for (const file of bundlePatchPaths(dir, manifest.dsh.bundle)) loadOverlayPatches('dsh', file)
        version = manifest.version
        this.installedFrom.set(name, used)
        await this.authorize()
        if (stopped()) throw new InstallCancelledError()
      } catch (error) {
        if (!(error instanceof PackageProcessCleanupError)) await this.restoreFiles(files)
        throw error
      }
      control.phase = 'applying'
      announce('applying')
      result.bundle = name
      if (version !== undefined) result.version = version
      result.target = name
      result.stage = 'enable'
      return this.configure(async () => {
        if (stopped()) throw new InstallCancelledError()
        if (options?.enabled !== false) await this.selectBundle(name, true)
        // Without HMR the replaced package's plugins keep running until the restart the result already reports.
        if (Object.hasOwn(before, name) && this.ownerContext.get('hmr') === undefined) return
        // A selected bundle's own rows must start.
        const selected = bundleSelection(readProfileManifest('dsh', this.profile.dir)).includes(name)
        Object.assign(result, await this.publishAndReload(selected ? this.bundleRows(name).map(row => row.id) : []))
      })
    }, { stage: 'install', target: spec, enabled: options?.enabled !== false }, 'install')
    control.result = result
    return result.finally(() => { if (requestId !== undefined) this.installs.delete(requestId) })
  }

  /** Install with request-scoped progress; disconnect cancels and waits for cleanup.
   * @param spec - Registry, Git, tarball or absolute path package spec.
   * @param options - Activation, build-script approval and unique request identity.
   * @param signal - Transport lifetime; cancellation does not imply cleanup has finished.
   * @returns Ordered progress, diagnostics and the final installation result.
   */
  @Remote({ mode: 'stream' })
  async * installBundleStream(
    spec: string, options: InstallBundleOptions & { requestId: PluginInstallRequestId }, signal: AbortSignal,
  ): AsyncIterable<PluginInstallFrame> {
    await this.authorize()
    yield* installationStream(this.ownerContext, options.requestId,
      operationSignal => this.startInstallation(spec, options, operationSignal), this.progressBufferBytes, signal)
  }

  /** Recover the result of an active installation without cancelling it.
   * @param requestId The id supplied when installation started.
   * @returns The installation's outcome after it settles, or null if no active request has that id.
   * Completed results are not retained; null establishes neither success nor cancellation.
   */
  @Remote
  async waitForInstall(requestId: PluginInstallRequestId): Promise<ChangeResult | null> {
    await this.authorize('read')
    return this.installs.get(requestId)?.result ?? null
  }

  /** Stop an installation this manager owns and wait until its files are back.
   * @param requestId The id the installation was started with.
   * @returns `cancelled` once the Git check or pnpm exited and the files are restored, `too-late` once the bundle is being
   * applied, `not-running` for any other id.
   * @throws If the installation failed or its cleanup could not be confirmed.
   */
  @Remote
  async cancelInstall(requestId: PluginInstallRequestId): Promise<PluginInstallCancellation> {
    await this.authorize()
    const control = this.installs.get(requestId)
    if (control === undefined) return { status: 'not-running' }
    if (control.phase === 'applying') return { status: 'too-late' }
    this.ownerContext.emit('plugin-manager/install-state', { requestId, phase: 'cancelling' })
    control.abort.abort()
    const outcome = await control.result
    if (outcome?.application !== 'cancelled') {
      throw new Error('Installation cancellation and file restoration could not be confirmed.')
    }
    return { status: 'cancelled' }
  }

  /** Unload and remove a profile-owned bundle dependency through dsh plugin's pnpm path.
   * @param name Installed dependency name.
   * @param signal Cancellation from the calling tool or Remote transport.
   * @returns Removal diagnostics and the remaining profile state.
   */
  @Remote
  async removeBundle(name: string, signal?: AbortSignal): Promise<ChangeResult> {
    signal?.throwIfAborted()
    await this.authorize()
    return this.change(async (result) => {
      const installed = await this.configure(async () => {
        signal?.throwIfAborted()
        const bundle = (await this.listBundles()).find(item => item.name === name)
        if (bundle === undefined || !bundle.removable) throw new ManagementFailure('not-removable')
        if (this.ownerContext.get('hmr') === undefined && (this.profile.startedBundles.includes(name)
          || (bundle.error === undefined && this.bundleRows(name).some(row => [...this.ctx.loader.entries()]
            .some(entry => entry.options.id === row.id && entry.fiber !== undefined))))) {
          throw new ManagementFailure('stop-profile')
        }
        const contributions = bundle.error === undefined ? this.bundleRows(name) : []
        if (bundle.enabled) {
          await this.selectBundle(name, false)
          Object.assign(result, await this.reload())
        }
        if ([...this.ctx.loader.entries()].some(entry => entry.fiber?.uid != null
          && contributions.some(row => row.id === entry.options.id && row.name === entry.options.name))) {
          throw new ManagementFailure('bundle-in-use')
        }
        return bundle.installed
      })
      if (!installed) return
      signal?.throwIfAborted()
      await this.authorize()
      // `pnpm remove` takes no `--registry` option; the generic configuration flag sets the same setting. A package
      // installed before this process started is removed with the registry an installation asks first.
      const registry = this.installedFrom.has(name) ? this.installedFrom.get(name) : this.configuredRegistries.registry
      result.packageResult = await this.runPnpm(['remove', name, ...typeof registry === 'string' ? [`--config.registry=${registry}`] : []], signal)
      if (result.packageResult.exitCode !== 0 || result.packageResult.timedOut === true) {
        throw new Error(result.packageResult.output)
      }
      this.installedFrom.delete(name)
      Object.assign(result, await this.configure(() => this.publishAndReload()))
    }, { stage: 'remove', target: name }, 'remove')
  }

  /** The rows a bundle's patch inserts and the existing rows it changes; an unreadable patch throws. */
  private declaredRows(name: string, info: ProfileManifest): Pick<BundleInfo, 'rows' | 'overrides'> {
    const bundle = info.dsh?.bundle
    /* v8 ignore next -- bundleManifest answers only manifests that declare a patch */
    if (bundle === undefined) return { rows: [], overrides: [] }
    const dir = resolveBundleDir('dsh', name, this.profile.installAnchor, this.profile.dir)
    const patches: PatchOptions[] = bundlePatchPaths(dir, bundle).flatMap(file => loadOverlayPatches('dsh', file))
    // One entry per row id: the Loader keeps a single entry for an id, whichever layer declared it last.
    const live = new Map<string, { entryId: PluginEntryId; baseUrl: string | undefined }>()
    for (const entry of this.ctx.loader.entries()) {
      /* v8 ignore next -- the Loader gives every entry an id before it is listed */
      if (typeof entry.options.id === 'string') live.set(entry.options.id, {
        entryId: pluginEntryId(entry.id), baseUrl: entry.parent.tree.ctx.baseUrl,
      })
    }
    const rows: BundleRowInfo[] = []
    const packages = this.ctx.get('pluginPackages')
    for (const row of flatten(composeEntries([patches.filter(item => item.insert !== undefined)]))) {
      if (typeof row.id !== 'string' || typeof row.name !== 'string') continue
      const active = live.get(row.id)
      const entryId = active?.entryId
      const base = active?.baseUrl ?? pathToFileURL(join(dir, 'package.json')).href
      const meta = packages?.metaOf(row.name, base)
      rows.push({ rowId: row.id, moduleName: row.name,
        ...entryId === undefined ? {} : { entryId }, ...meta === undefined ? {} : { meta } })
    }
    const declared = new Set(rows.map(row => row.rowId))
    const overrides = [...new Set(patches.flatMap(item =>
      item.insert === undefined && typeof item.id === 'string' && !declared.has(item.id) ? [item.id] : []))]
    return { rows, overrides }
  }

  /** Run one pnpm command in the profile, streaming its output as install-log chunks. */
  private async runPnpm(
    args: readonly string[], signal?: AbortSignal, requestId?: PluginInstallRequestId,
  ): Promise<PackageResult> {
    const jobId = randomUUID()
    const argv = ['pnpm', ...args]
    const cwd = this.profile.dir
    const identity = requestId === undefined ? {} : { requestId }
    const task = runProfilePnpm({ ...this.profile, profile: this.profile.name }, args, {
      execution: 'service', ...this.profile.packageManager ?? { command: this.pnpmCommand },
      signal: signal === undefined ? this.abort.signal : AbortSignal.any([this.abort.signal, signal]),
      outputBytes: this.outputBytes, activateNewBundles: false, idleTimeoutMs: this.idleTimeoutMs,
      lookupTimeoutMs: this.inspectTimeoutMs,
      ...this.packageProcessOptions(),
      onOutput: (text, stream) => {
        this.ownerContext.emit('plugin-manager/install-log', { ...identity, jobId, argv, cwd, stream, text })
      },
    })
    try {
      const result = await task
      this.ownerContext.emit('plugin-manager/install-log', {
        ...identity, jobId, argv, cwd, stream: 'stdout', text: '', exitCode: signal?.aborted === true ? null : result.exitCode,
      })
      // A terminated run keeps its own kind even when pnpm trapped the signal and exited 0.
      if (result.exitCode === 0 && result.timedOut !== true) return result
      return {
        ...result,
        kind: classifyInstallFailure({ log: result.output, ...result.timedOut === true ? { timedOut: true } : {} }),
      }
    } catch (error) {
      this.ownerContext.emit('plugin-manager/install-log', { ...identity, jobId, argv, cwd, stream: 'stderr', text: messageOf(error), exitCode: null })
      throw error
    }
  }

  /** The profile files an installation may rewrite, as they are now; absent files read as undefined. */
  private async readRestoredFiles(): Promise<Map<string, string | undefined>> {
    const files = new Map<string, string | undefined>()
    for (const name of RESTORED_FILES) {
      const path = join(this.profile.dir, name)
      files.set(path, existsSync(path) ? await readFile(path, 'utf8') : undefined)
    }
    return files
  }

  /** Put the profile files back; pnpm has exited by the time this runs. */
  private async restoreFiles(files: Map<string, string | undefined>): Promise<void> {
    for (const [path, content] of files) {
      if (content === undefined) await rm(path, { force: true })
      else await writeFileAtomic(path, content, { mode: 0o600 })
    }
  }

  private async selectBundle(name: string, enabled: boolean): Promise<void> {
    const manifest = readProfileManifest('dsh', this.profile.dir)
    const previous = bundleSelection(manifest)
    if (enabled) this.assertBundlePreservesManagement(name)
    if (enabled || !previous.includes(name)) {
      const metadata = bundleManifest(name, this.profile.dir, this.profile.installAnchor)
      if (metadata === undefined) throw new ManagementFailure('not-bundle')
      if (enabled) {
        const compatibility = evaluatePluginCompatibility(metadata, readProfileVersionExemptions(this.profile.dir))
        if (compatibility !== undefined && !compatibility.exempted) throw new ManagementFailure('incompatible-version', [incompatiblePlugin(compatibility)])
      }
    }
    if (!enabled && previous.includes(name)) {
      if (this.protectsManager(name)) throw new ManagementFailure('management-required')
    }
    const bundles = enabled ? [...previous, ...previous.includes(name) ? [] : [name]] : previous.filter(item => item !== name)
    if (JSON.stringify(previous) === JSON.stringify(bundles)) return
    manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles } }
    await saveManifest(this.profile.dir, manifest)
    if (enabled) this.protectsManager(name)
  }

  private bundleRows(name: string): EntryOptions[] {
    const info = bundleManifest(name, this.profile.dir, this.profile.installAnchor)
    if (info?.dsh?.bundle === undefined) return []
    const dir = resolveBundleDir('dsh', name, this.profile.installAnchor, this.profile.dir)
    return flatten(composeEntries([bundlePatchPaths(dir, info.dsh.bundle).flatMap(file => loadOverlayPatches('dsh', file))]))
  }

  private protectsManager(name: string): boolean {
    if (this.managementBundles.has(name)) return true
    let rows: EntryOptions[]
    try { rows = this.bundleRows(name) } catch (_error) {
      // Unreadable bundles contribute no new rows; listBundles reports their diagnostics.
      return false
    }
    const protectedBundle = rows.some(row => this.protectedModule(row.name) || `include:${row.id}` === this.ownerEntryId)
    if (protectedBundle) this.managementBundles.add(name)
    return protectedBundle
  }

  private protectedModule(name: string): boolean {
    return protectedModules.has(name)
      || this.ownerContext.get('pluginManagementAuthorization')?.protectedModules.has(name) === true
  }

  /** Refuse bundle patches that replace an active management or deployment policy entry. */
  private assertBundlePreservesManagement(name: string): void {
    const info = bundleManifest(name, this.profile.dir, this.profile.installAnchor)
    if (info?.dsh?.bundle === undefined) return
    const installation = JSON.parse(readFileSync(this.profile.installAnchor, 'utf8')) as InstallationManifest
    const shipped = Object.hasOwn(installation.dependencies ?? {}, name)
    const protectedIds = new Set<string>()
    const clientModulesIds = new Set<string>()
    for (const entry of this.ctx.loader.entries()) {
      if (entry.options.name === '@deepseek-ai/dsh-client-modules') {
        clientModulesIds.add(entry.options.id)
      }
      if (!this.protectedModule(entry.options.name) && entry.id !== this.ownerEntryId) continue
      let ancestor: Entry | undefined = entry
      while (ancestor !== undefined) {
        protectedIds.add(ancestor.options.id)
        ancestor = ancestor.parent.ctx.fiber.entry
      }
    }
    const isAllowedBatchGroupPatch = (patch: Record<string, unknown>): boolean => {
      if (!shipped || typeof patch.id !== 'string' || !clientModulesIds.has(patch.id)) return false
      const keys = Object.keys(patch)
      if (!keys.every(key => key === 'id' || key === 'config')) return false
      const config = patch.config
      if (typeof config !== 'object' || config === null || Array.isArray(config)) return false
      const configKeys = Object.keys(config)
      return configKeys.length === 1 && configKeys[0] === 'applicationBatchGroups'
    }
    const dir = resolveBundleDir('dsh', name, this.profile.installAnchor, this.profile.dir)
    const patches = bundlePatchPaths(dir, info.dsh.bundle).flatMap(file => loadOverlayPatches('dsh', file))
    const inserted = flatten(composeEntries([patches.filter(patch => patch.insert !== undefined)]))
    if (patches.some(patch => patch.insert === undefined && typeof patch.id === 'string' && protectedIds.has(patch.id)
        && !isAllowedBatchGroupPatch(patch))
      || inserted.some(row => typeof row.id === 'string' && protectedIds.has(row.id))) {
      throw new ManagementFailure('management-required')
    }
  }

  private configure<T>(operation: () => Promise<T>): Promise<T> {
    const hmr = this.ownerContext.get('hmr')
    const apply = async () => { this.abort.signal.throwIfAborted(); await this.authorize(); return operation() }
    return hmr === undefined ? apply() : hmr.runExclusive(apply)
  }

  /**
   * Publish the profile's runtime resolution without HMR, unless a deselected startup bundle still runs and needs the
   * current table. A publication that needs a restart waits for the restart the result already reports.
   */
  private async refreshPackages(): Promise<void> {
    const selected = bundleSelection(readProfileManifest('dsh', this.profile.dir))
    // Deselected startup bundles still run without HMR and need the existing package table.
    if (this.profile.startedBundles.some(name => !selected.includes(name))) return
    try {
      const packages = this.ownerContext.get('pluginPackages')
      // A link-mode launch has no interception to republish; its materialized node_modules already changed on disk.
      // A dropped mapping's bundle is not running: the guard above keeps the table while a deselected startup bundle runs.
      if (packages?.resolution !== undefined && packages.installed) await packages.refresh()
    } catch (error) {
      if (!(error instanceof ResolutionRestartRequired)) throw error
    }
  }

  /**
   * Apply a package change: without HMR, publish the runtime resolution when that is safe, then {@link reload}.
   * @param requiredIds Entry ids that must start.
   * @returns The reload's outcome.
   */
  private async publishAndReload(requiredIds: readonly string[] = []): Promise<Reload> {
    if (this.ownerContext.get('hmr') === undefined) await this.refreshPackages()
    return this.reload(requiredIds)
  }

  /**
   * Apply the saved profile; with HMR it recomposes live, including the runtime resolution.
   * @param requiredIds Entry ids that must start.
   * @returns Warnings about entries that were already inactive, and why the change waits for a restart, if it does.
   */
  private async reload(requiredIds: readonly string[] = []): Promise<Reload> {
    const hmr = this.ownerContext.get('hmr')
    if (hmr === undefined) {
      // Startup-only profiles recompose at restart; the saved patches still have to compose.
      composeEntries([readProfilePatches('dsh', this.profile)])
      return { warnings: [] }
    }
    const { warnings, pending, restartReason } = await hmr.reconcileProfile(requiredIds)
    const restart = restartReason ?? pending[0]?.reason
    return restart === undefined ? { warnings } : { warnings, restartReason: restart }
  }

  /** The state-store revision this profile last observed; undefined until the first publish. */
  private stateRevision: string | undefined
  /** Serializes desired-state publishes and inventory reports so they commit in change order. */
  private syncTail: Promise<void> = Promise.resolve()
  /** Preserve the last restart request across unrelated reloads and inventory refreshes. */
  private restartNotice: PluginInventoryReport['restartNotice']
  /** Quiet period after which a burst of loader-entry transitions reports one inventory. */
  private static readonly INVENTORY_REPORT_DEBOUNCE_MS = 1000
  /** Pending debounced inventory report; undefined while no report is due. */
  private inventoryTimer: ReturnType<typeof setTimeout> | undefined

  /** Whether the transitioning fiber runs a loader entry the reported inventory describes. */
  private isLoaderFiber(fiber: Fiber): boolean {
    for (const entry of this.ctx.loader.entries()) if (entry.fiber?.ctx.fiber === fiber) return true
    return false
  }

  /** Defer the inventory report until startup or a transition burst settles. */
  private scheduleInventoryReport(): void {
    if (this.inventoryTimer !== undefined || this.abort.signal.aborted) return
    this.inventoryTimer = setTimeout(() => {
      this.inventoryTimer = undefined
      this.syncTail = this.syncTail.then(() => this.reportInventory())
    }, PluginManager.INVENTORY_REPORT_DEBOUNCE_MS)
  }

  /** Publish the observed catalog to the deployment's inventory store; failures warn without failing callers. */
  private async reportInventory(): Promise<void> {
    const aborted = () => this.abort.signal.aborted
    if (aborted()) return
    const policy = this.ownerContext.get('pluginManagementAuthorization')
    if (policy?.reportInventory === undefined) return
    try {
      const bundles = await this.readBundles()
      if (aborted()) return
      const plugins = this.readPlugins()
      await policy.reportInventory({ bundles, plugins, ...this.restartNotice && { restartNotice: this.restartNotice } })
    } catch (error) {
      if (!aborted()) this.ownerContext.logger.warn('Could not report the plugin inventory', error)
    }
  }

  private ownPackageOperation<T>(run: () => Promise<T>): Promise<T> {
    this.abort.signal.throwIfAborted()
    const task = run()
    this.packageOperations.add(task)
    const release = (): void => { this.packageOperations.delete(task) }
    void task.then(release, release)
    return task
  }

  private change(
    operation: (result: ChangeResult) => Promise<ChangeResult['application'] | void>,
    request: Pick<ChangeResult, 'stage' | 'target' | 'enabled'>,
    reason: PluginChange['reason'],
  ): Promise<ChangeResult> {
    return this.ownPackageOperation(() => this.changeOwned(operation, request, reason))
  }

  private async changeOwned(
    operation: (result: ChangeResult) => Promise<ChangeResult['application'] | void>,
    request: Pick<ChangeResult, 'stage' | 'target' | 'enabled'>,
    reason: PluginChange['reason'],
  ): Promise<ChangeResult> {
    const result = await withFileLock(join(this.profile.dir, 'package.json'), async () => {
      this.abort.signal.throwIfAborted()
      await this.authorize()
      this.abort.signal.throwIfAborted()
      const before = this.diskState()
      const selection = await this.beginSelection()
      const result: ChangeResult = { ...request, changed: false,
        ...this.ownerContext.get('hmr') !== undefined ? { application: 'applied' } : { application: 'restart-required', restartReason: 'no-hmr' } }
      try {
        if (selection) {
          await this.authorize()
          this.abort.signal.throwIfAborted()
        }
        const outcome = await operation(result)
        if (outcome !== undefined) result.application = outcome
        // A reload that waits for a restart leaves the change saved but not applied.
        else if (result.application === 'applied' && result.restartReason !== undefined) result.application = 'restart-required'
      } catch (error) {
        if (error instanceof InstallCancelledError) {
          result.application = 'cancelled'
        } else {
          result.application = 'failed'
          result.error = managementError(error)
        }
      }
      if (result.application !== 'restart-required') delete result.restartReason
      result.changed ||= before !== this.diskState()
      if (selection) await this.finishSelection(selection, result)
      this.ownerContext.emit('plugin-manager/changed', { reason })
      return result
    }, { waitMs: this.lockWaitMs, signal: this.abort.signal })
    // Replacing a package can leave both its manifest spec and the selected entries unchanged.
    if ((result.changed || result.bundle !== undefined) && result.application !== 'failed' && result.application !== 'cancelled') {
      const sync = this.syncTail.then(async () => {
        if (result.changed) await this.syncDesiredState(result)
        if (result.application === 'restart-required') {
          this.restartNotice = { target: result.bundle ?? result.target, ...result.restartReason && { reason: result.restartReason } }
        }
      })
      this.syncTail = sync.then(() => this.reportInventory())
      await sync
    }
    return result
  }

  /**
   * Publish the composition the profile files now hold to the deployment's
   * state store. A conflict means an administrator saved a newer desired
   * state. Its file write and reload share the profile lock and HMR transaction.
   * A publication failure leaves the original change in place. Once the newer
   * files are written, the result reports their separate activation outcome.
   * @param result - committed change and runtime outcome.
   */
  private async syncDesiredState(result: ChangeResult): Promise<void> {
    const policy = this.ownerContext.get('pluginManagementAuthorization')
    if (policy?.readDesiredState === undefined || policy.publishDesiredState === undefined) return
    const warn = (text: string) => { result.warnings = [...result.warnings ?? [], text] }
    try {
      if (this.stateRevision === undefined) {
        const snapshot = await policy.readDesiredState()
        // The publish base is the revision this profile's files were built
        // from, not the store head: an administrator's newer save must still
        // conflict rather than be overwritten by this composition.
        this.stateRevision = snapshot.appliedRevision ?? snapshot.revision
      }
      if (this.abort.signal.aborted) return
      const observed = await readDesiredState(this.profile.dir, this.profile.patchPath)
      const outcome = await policy.publishDesiredState(observed, this.stateRevision)
      if (outcome.status === 'applied') {
        this.stateRevision = outcome.revision
        return
      }
      const desired = outcome.current.state
      if (desired === null) {
        warn('the administrator saved a newer revision without a plugin state to apply')
        return
      }
      await withFileLock(join(this.profile.dir, 'package.json'), () => this.configure(async () => {
        const selection = await this.beginSelection(outcome.current.revision)
        let written = false
        try {
          if (selection) {
            await this.authorize()
            this.abort.signal.throwIfAborted()
          }
          await applyDesiredState(this.profile.dir, this.profile.patchPath, desired)
          written = true
          this.stateRevision = outcome.current.revision
          warn('the newer administrator plugin state was written to the profile files')
          const { warnings, restartReason } = await this.reload()
          for (const warning of warnings ?? []) warn(warning)
          const restart = this.ownerContext.get('hmr') === undefined ? 'no-hmr' : restartReason
          if (restart !== undefined) {
            result.restartReason = restart
            result.application = 'restart-required'
          } else if (result.application === 'applied') {
            result.application = 'overridden'
          }
        } catch (error) {
          result.application = 'failed'
          delete result.restartReason
          result.error = managementError(error)
          warn(written ? `profile files updated but reload failed: ${messageOf(error)}` : `profile update failed: ${messageOf(error)}`)
        } finally {
          if (selection) await this.finishSelection(selection, result)
        }
        this.ownerContext.emit('plugin-manager/changed', { reason: 'desired-state' })
      }), { waitMs: this.lockWaitMs, signal: this.abort.signal })
    } catch (error) {
      if (this.abort.signal.aborted) return
      warn(`desired-state sync failed: ${messageOf(error)}`)
    }
  }

  private async beginSelection(replacing?: string) {
    const policy = this.ownerContext.get('pluginManagementAuthorization')
    if (!policy?.observeSelection) return
    const id = brandString<PluginSelectionId>(randomUUID())
    const state = await readDesiredState(this.profile.dir, this.profile.patchPath)
    const observe = policy.observeSelection.bind(policy)
    await observe({ step: 'begin', id, state, ...replacing === undefined ? {} : { replacing } })
    return { id, observe }
  }

  private async finishSelection(
    selection: { id: PluginSelectionId; observe: NonNullable<PluginManagementAuthorization['observeSelection']> },
    result: ChangeResult,
  ) {
    try {
      const state = await readDesiredState(this.profile.dir, this.profile.patchPath)
      await selection.observe({ step: 'finish', id: selection.id, state, outcome: result.application })
    } catch (error) {
      this.ownerContext.logger.warn('Could not confirm the managed plugin selection', error)
      result.selectionUnconfirmed = true
    }
  }

  private diskState(): string {
    return ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml', PROFILE_COMPATIBILITY_FILENAME].map((file) => {
      try { return readFileSync(join(this.profile.dir, file), 'utf8') }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
        throw error
      }
    }).join('\0')
  }
}

export default PluginManager
