/** Public plugin management records shared with clients. */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { PluginLocalizedMeta } from '@deepseek-ai/dsh-package-manifest'
import type { PluginInventoryEntry } from '@deepseek-ai/dsh-host-plugin-inventory/types'
export type { PluginEntryId } from '@deepseek-ai/dsh-host-plugin-inventory/types'
import type { PluginEntryId } from '@deepseek-ai/dsh-host-plugin-inventory/types'

/** How deep into the profile a caller's operation reaches. */
export type PluginManagementCapability = 'read' | 'manage'

/** Identifies one managed switch while the Host holds the profile lock. */
export type PluginSelectionId = Branded<'PluginSelectionId'>

/** The same edit reports the ordered composition before the write and after activation settles. */
export type PluginSelectionObservation = { id: PluginSelectionId; state: PluginDesiredState }
  & ({ step: 'begin'; replacing?: string } | { step: 'finish'; outcome: ChangeResult['application'] })

/**
 * One desired patch row as the state store records it: only rows whose keys
 * stay within id, name, and disabled, so a projection can replace them
 * without touching the profile's other declarations.
 */
export interface PluginDesiredEntry {
  id: string
  name?: string
  disabled: boolean
}

/** The deployment's complete desired plugin composition for one profile. */
export interface PluginDesiredState {
  /** Patch rows the profile's management layer carries, in declaration order. */
  entries: PluginDesiredEntry[]
  /** The profile's ordered bundle selection (`dsh.profile.bundles`). */
  bundles: string[]
}

/** A desired-state row and the optimistic-concurrency revision guarding it. */
export interface PluginDesiredStateSnapshot {
  /** '0' when no desired state has been saved for the profile yet. */
  revision: string
  state: PluginDesiredState | null
  /**
   * The revision the reader's own profile files were materialized from, when
   * the deployment tracks it. A publisher that never saw `revision` must base
   * its next write on this marker, not on `revision`, so a newer saved state
   * still conflicts instead of being silently overwritten.
   */
  appliedRevision?: string
}

/**
 * The profile's observed plugin inventory as the deployment's inventory store
 * records it: the same bundle and entry projections the management reads
 * return, reported by the runtime when its composition changes or settles.
 */
export interface PluginInventoryReport {
  /** The profile's bundles exactly as `listBundles` returns them, including source specs and load errors. */
  bundles: BundleInfo[]
  /** The profile's runtime entries exactly as `listPlugins` returns them, including fiber phases. */
  plugins: PluginInfo[]
  /** Latest change that explicitly requested restart during this Host lifetime. */
  restartNotice?: { target: string; reason?: RestartReason }
}

/** The outcome of publishing the profile's observed composition to the store. */
export type PluginDesiredStatePublish =
  | { status: 'applied'; revision: string }
  | {
    status: 'conflict'
    /** The revision that replaced the publisher's base, plus the state it saved. */
    current: PluginDesiredStateSnapshot
  }

/** Deployment-owned authority for current-profile management. */
export interface PluginManagementAuthorization {
  /** Modules a managed profile cannot disable or replace through a bundle. */
  readonly protectedModules: ReadonlySet<string>
  /** Exact operator-approved market URLs when the deployment restricts its project index destinations. */
  readonly approvedMarketIndexes?: readonly string[]
  /** Recheck the current caller before profile reads or writes.
   * @param capability - the deployment's policy gates both 'read' and 'manage'; an unqualified account sees nothing.
   * @returns After the deployment permits the operation; rejects without permission.
   */
  authorize(capability?: PluginManagementCapability): Promise<void>
  /**
   * Gate one installable spec before inspection or installation. Present only in
   * deployments that restrict install sources; absent means any spec form is
   * acceptable. The parsed spec, not the raw string, reaches the policy so a
   * URL spelled several ways cannot slip past a host rule.
   * @param spec - the parsed install spec.
   * @returns After the deployment permits the source; rejects with
   * 'plugin-management/install-source' otherwise.
   */
  authorizeInstall?(spec: ParsedInstallSpec): Promise<void>
  /**
   * Admit an effective registry URL before lookup or installation. Omit for
   * profiles that accept caller-selected registries.
   * @param registry - the normalized URL supplied to pnpm.
   * @param configured - whether the profile's deployment configuration offers this URL.
   * @returns Whether this registry may be contacted.
   */
  allowsInstallRegistry?(registry: string, configured: boolean): boolean
  /**
   * Read the profile's saved desired state. Present only in deployments with
   * a durable state store; standalone profiles manage files directly.
   * @returns the store's current snapshot.
   */
  readDesiredState?(): Promise<PluginDesiredStateSnapshot>
  /**
   * Record a managed switch under the profile lock. Standalone profiles omit this hook.
   * @param selection - the managed entries and ordered bundles before or after the operation.
   * @returns once recorded. A rejected begin prevents the edit. A rejected finish adds a review warning.
   */
  observeSelection?(selection: PluginSelectionObservation): Promise<void>
  /**
   * Publish the profile's observed composition after a committed change.
   * @param state - the managed rows and bundle selection the profile files now hold.
   * @param baseRevision - the store revision the publisher last saw.
   * @returns 'applied' with the new revision, or 'conflict' carrying the store's current state.
   */
  publishDesiredState?(state: PluginDesiredState, baseRevision: string): Promise<PluginDesiredStatePublish>
  /**
   * Publish the profile's observed inventory for administrative visibility.
   * Present only in deployments that record per-space inventories; runtime-scoped,
   * it never carries a caller's account. Failures surface as warnings, not errors.
   * @param snapshot - the bundle and entry projections observed at report time.
   * @returns after the store accepted the report.
   */
  reportInventory?(snapshot: PluginInventoryReport): Promise<void>
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Profile management requires current deployment authorization. */
    'plugin-management/forbidden': Record<string, never>
    /** The deployment's install-source policy refused the spec's form or host. */
    'plugin-management/install-source': Record<string, never>
  }
}

/** Reasons a profile control cannot modify its target. */
export type ReadOnlyReason = 'management-required' | 'unaddressable'

/** A package whose declared DSH requirements reject the running DSH version, without an exemption for the exact pair. */
export interface IncompatiblePlugin {
  name: string
  version: string
  runtimeVersion: string
  /** Only the requirements the running version does not satisfy, keyed `engines.dsh` or by DSH peer package name. */
  requirements: Record<string, string>
}

/** Localizable management failure and optional external diagnostic. */
export interface ManagementError {
  code: ReadOnlyReason | 'unknown-plugin' | 'invalid-spec' | 'invalid-config' | 'already-installed' | 'ambiguous-install' | 'not-bundle' | 'not-removable' | 'stop-profile' | 'bundle-in-use' | 'stale-approval' | 'incompatible-version' | 'install-source' | 'operation-error'
  diagnostic?: string
  /** Present with `incompatible-version`: the packages the running DSH version rejects. */
  incompatible?: IncompatiblePlugin[]
}

/**
 * Why a change waits for the next start: `no-hmr` profiles apply changes only at startup; `package-moved` changes map an
 * installed package to another directory without removing it first, or change or locally override a package the DSH
 * installation provides; `host-module` changes reach
 * modules the running process itself imports; `unmanaged-plugin` changes reach a plugin running outside a Loader entry;
 * `module-comparison` means loaded modules could not be compared with disk.
 */
export type RestartReason = 'no-hmr' | 'package-moved' | 'host-module' | 'unmanaged-plugin' | 'module-comparison'

/** One running-profile entry, its optional display metadata, and its persistent control availability. */
export type PluginInfo = PluginInventoryEntry & { meta?: PluginLocalizedMeta } & (
  | { patchId: string; readOnlyReason?: never }
  | { patchId?: never; readOnlyReason: ReadOnlyReason }
)

/** One row a bundle's patch declares, with its live entry while the bundle contributes it. */
export interface BundleRowInfo {
  /** The row id as the patch declares it. */
  rowId: string
  /** The module the row names. */
  moduleName: string
  /** Local package display metadata, including rows whose bundle is disabled. */
  meta?: PluginLocalizedMeta
  /** The Loader entry carrying this row, when exactly one live entry has its id. */
  entryId?: PluginEntryId
}

/** One installed or installation-provided bundle. */
export interface BundleInfo {
  name: string
  version?: string
  /** Local display text with available translations or literal fallbacks, or a metadata diagnostic. */
  meta?: PluginLocalizedMeta
  /** Untranslated `description` of this bundle's package manifest. */
  description?: string
  /** Selected in the profile manifest; a load error means its layer was skipped. */
  enabled: boolean
  /** Whether the profile's own dependencies hold the package; false for a bundle the dsh installation supplies. */
  installed: boolean
  /**
   * Present for a profile dependency the installation does not also supply: the spec `pnpm add` accepts, with local
   * paths made absolute and the user information of an http(s) URL removed.
   */
  source?: string
  /**
   * Whether the installation ships the bundle for the person to switch on: named by the launcher's `OPTIONAL_BUNDLES`,
   * held by the installation's dependencies, selected by no shipped template, and never removable.
   */
  optional: boolean
  removable: boolean
  readOnlyReason?: ReadOnlyReason
  error?: ManagementError
  /** The rows the bundle's patch inserts, in declaration order; empty when the patch cannot be read. */
  rows: BundleRowInfo[]
  /** Ids of rows the bundle's patch changes without declaring them: the built-in rows it configures or disables. */
  overrides: string[]
}

/** A registry to install from: an http(s) URL, or null for the one pnpm's own configuration names. */
export type Registry = string | null

/** The registries the manager asks: the configured first one, its fallbacks in order, and what pnpm's own configuration names. */
export interface PluginRegistries {
  readonly registry: Registry
  readonly fallbackRegistries: readonly string[]
  /** The URL pnpm's own configuration names in the profile, read from pnpm; null when it could not be read. */
  readonly resolved: string | null
}

/** How a package operation failed, read off how it ended and what it printed. */
export type PluginInstallFailureKind =
  | 'pnpm-missing'
  | 'timeout'
  | 'not-found'
  | 'no-matching-version'
  | 'network'
  | 'disk-full'
  | 'permission'
  | 'build-blocked'
  | 'integrity'
  | 'unknown'

/** Package operation completion, including Git checks and a retrieval path for unabridged diagnostics. */
export interface PackageResult {
  exitCode: number
  output: string
  truncated: boolean
  logPath: string
  /** Present when the run failed: what kind of failure its exit and output describe. */
  kind?: PluginInstallFailureKind
  /** The manager terminated the run after it printed nothing for its silence bound; `exitCode` still reports how it ended. */
  timedOut?: boolean
  /** Present when a compatibility check refused the run: the packages the running DSH version rejects. */
  incompatible?: IncompatiblePlugin[]
}

/** JSON value crossing the Remote boundary for plugin entry configuration. */
export type PluginConfigValue = null | boolean | number | string | PluginConfigValue[] | { [key: string]: PluginConfigValue }

/** One entry's config plus its schemastery `toJSON` serialization, when declared. */
export interface PluginConfigDescription {
  /** The composition entry's config; `null` when no row declares one. */
  config: PluginConfigValue | null
  /** Schemastery-serialized `Config` schema for form rendering; absent without a schema. */
  schema?: PluginConfigValue
}

/** Persisted change and independently observed application outcome. */
export interface ChangeResult {
  changed: boolean
  /** `cancelled` is an installation the caller stopped, its files restored. */
  application: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'
  /** Present with `restart-required`: why the change takes effect only at the next start. */
  restartReason?: RestartReason
  /** Last attempted step; successful installation can proceed to enablement. */
  stage: 'install' | 'enable' | 'remove' | 'configure'
  target: string
  enabled?: boolean
  error?: ManagementError
  /** Files may have changed without a confirmed startup selection. Check the space before restarting. */
  selectionUnconfirmed?: true
  /** Activation diagnostics and warnings about desired-state publication. */
  warnings?: string[]
  packageResult?: PackageResult
  /** The bundle an installation added, once pnpm and the bundle check accepted it. */
  bundle?: string
  /** The installed bundle's manifest version, when declared; pnpm's `minimumReleaseAge` can make it older than the newest release. */
  version?: string
  /**
   * Exact `allowBuilds` keys awaiting an explicit script decision in the profile's `pnpm-workspace.yaml`
   * — bare package names for registry packages, source-qualified keys for file/git sources; reported
   * after a failed run.
   */
  pendingBuilds?: string[]
  /** `allowBuilds` keys approved before this installation attempt. */
  approvedBuilds?: string[]
  /** The registries the installation asked, in order; `packageResult` is the last one's run. */
  registries?: Registry[]
  /**
   * What the last failed run could not reach or get an answer from: the registry it asked, or the host a git or
   * tarball spec is fetched from, which no registry stands in for; absent for a failure neither explains.
   */
  failedAt?: 'registry' | 'spec-host'
}

/** Identifies one installation from its start to its settlement, including its log chunks and cancellation. */
export type PluginInstallRequestId = Branded<'PluginInstallRequestId'>

/** Bundle installation defaults to activation; callers that offer cancellation supply their request id. */
export interface InstallBundleOptions {
  enabled?: boolean
  requestId?: PluginInstallRequestId
  /**
   * Explicitly allow these pending `allowBuilds` keys' scripts for this profile, then install;
   * a key no longer pending refuses the call.
   */
  approvedBuilds?: string[]
  /** The registry asked first; absent, the configured one. The configured fallbacks follow while a registry is unreachable or stale. */
  registry?: Registry
}

/** Where an inspection asks. */
export interface InspectOptions {
  /** The registry asked first; absent, the configured one. */
  readonly registry?: Registry
}

/** The form one install spec takes, in pnpm's vocabulary. */
export type InstallSpecKind = 'registry' | 'path' | 'git' | 'tarball'

/**
 * One spec read into its form and the parts an inspection needs. A git spec
 * and a tarball URL carry the `host` pnpm fetches them from, which no registry
 * stands in for; only their dependencies come from the registry.
 */
export type ParsedInstallSpec = { readonly alias?: string } & (
  | { readonly kind: 'registry'; readonly spec: string; readonly name: string; readonly range?: string }
  | { readonly kind: 'path'; readonly spec: string; readonly path: string }
  | { readonly kind: 'tarball'; readonly spec: string; readonly path?: string; readonly host?: string }
  | { readonly kind: 'git'; readonly spec: string; readonly host: string }
)

/** Why a spec was refused before anything installed. */
export type PluginInspectProblem =
  | 'invalid-spec'
  | 'already-installed'
  | 'not-found'
  | 'not-a-package'
  | 'not-a-bundle'
  | 'network'
  | 'unknown'

/**
 * What a spec names, read before installing it: the registry's answer for a
 * name, a directory's manifest for a path, and only the form for a git or
 * tarball spec, whose package is known once pnpm has fetched it.
 */
export type PluginSpecInspection =
  | {
    readonly status: 'accepted'
    readonly kind: InstallSpecKind
    readonly name?: string
    readonly version?: string
    /** `description` of the package manifest. */
    readonly description?: string
    /** Whether the package declares a bundle patch; null when the spec's form does not say. */
    readonly bundle: boolean | null
    /** The registry that answered for a name, and for the other forms the one an install of the spec asks first. */
    readonly registry: Registry
    /** The host a git spec or a tarball URL is fetched from, which no registry stands in for. */
    readonly host?: string
  }
  | {
    readonly status: 'refused'
    readonly problem: PluginInspectProblem
    /** What pnpm, the registry, or the file system said. */
    readonly reason: string
    /** The registries asked, in order, when the refusal came from asking them; `reason` is the last one's. */
    readonly registries?: Registry[]
  }

/**
 * The Host phase of one installation, before its install call settles; `installing` is announced once when the
 * run is queued, without an attempt, and again once per registry asked.
 */
export interface PluginInstallProgress {
  readonly requestId: PluginInstallRequestId
  readonly phase: 'installing' | 'cancelling' | 'applying'
  /** With `installing`: the registry this attempt asks, its one-based position, and how many the installation may ask. */
  readonly attempt?: { readonly registry: Registry; readonly index: number; readonly total: number }
}

/** Cancellation is confirmed only after process exit and file restoration. */
export interface PluginInstallCancellation {
  readonly status: 'cancelled' | 'too-late' | 'not-running'
}

/** One chunk of a pnpm run's output, as the run produces it. */
export interface PluginInstallLogChunk {
  /** The installation the run belongs to, when its caller supplied a request id. */
  readonly requestId?: PluginInstallRequestId
  /** The run the chunk belongs to. */
  readonly jobId: string
  /** The command line the run executes: pnpm's command name, then its arguments. */
  readonly argv: readonly string[]
  /** The directory the run executes in: the profile directory. */
  readonly cwd: string
  readonly stream: 'stdout' | 'stderr'
  readonly text: string
  /** Present on the run's last chunk: pnpm's exit code, null when it ended without one. */
  readonly exitCode?: number | null
}

/** One installation's private stream; the final result follows all retained diagnostics. */
export type PluginInstallFrame =
  | { readonly type: 'progress'; readonly progress: PluginInstallProgress }
  | { readonly type: 'log'; readonly chunk: PluginInstallLogChunk }
  | { readonly type: 'result'; readonly value: ChangeResult }

/** The caller's management authorization, for interfaces that gate controls on it. */
export interface PluginManagementAccess {
  /** Whether the caller may change the profile's plugins and bundles. */
  manage: boolean
}

/** One live authorized management read; absence of a profile returns empty lists and no mutation grant. */
export interface PluginManagementCatalog extends PluginManagementAccess {
  /** Whether this Host currently has persistent profile management. */
  managementAvailable: boolean
  /** The same bundle records exposed by the existing list operation. */
  bundles: BundleInfo[]
  /** Current plugin entries and control availability; display metadata is absent when `includeEntryMetadata` is false. */
  plugins: PluginInfo[]
}

/** What changed in the profile, for consumers that show it. */
export interface PluginChange {
  /** The operation that changed it; `desired-state` is a convergence the state store drove, not a caller's operation. */
  readonly reason: 'plugin' | 'bundle' | 'install' | 'remove' | 'desired-state'
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * The profile's plugins, bundles, or composition changed: a manager
     * operation completed. A patch generation applied outside the manager,
     * by HMR's watcher after a CLI or hand edit, announces nothing here.
     * @mode emit
     * @param change - what changed.
     */
    'plugin-manager/changed'(change: PluginChange): void
    /**
     * One chunk of a pnpm run's output, streamed as the run produces it.
     * @mode emit
     * @param chunk - the chunk and the run it belongs to.
     */
    'plugin-manager/install-log'(chunk: PluginInstallLogChunk): void
    /**
     * An installation moved between its Host phases. `installing` is announced once when the run is queued,
     * without an attempt, and once per registry the installation asks, with the attempt's registry and
     * position; `cancelling` and `applying` once.
     * @mode emit
     * @param progress - the installation's request id and phase, with the attempt while installing.
     */
    'plugin-manager/install-state'(progress: PluginInstallProgress): void
  }
}
