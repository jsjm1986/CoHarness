import { z } from 'zod'
import { defaultDraftHistoryLimits, type DraftHistoryLimits } from './draft-history.ts'
import type { NodeResourceBudgetConfig } from './node-resource-budget.ts'
import type { RuntimeCapacityConfig } from './runtime-capacity.ts'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, posix, resolve, sep, win32 } from 'node:path'

/** Path grammar matching the hosting OS; deployment paths were validated POSIX-only before Windows hosts joined. */
const hostPath = process.platform === 'win32' ? win32 : posix
import { DEFAULT_DESKTOP_COORDINATOR_CONFIG, type DesktopCoordinatorConfig } from './desktop-coordinator.ts'
import { DEFAULT_PROGRESS_CONFIG, type ProgressConfig } from './postgres/progress-service.ts'
import { DEFAULT_RUNTIME_LOG_CAP_BYTES } from './runtime-log.ts'
import { loadNodeChannelConfig } from './node-channel-protocol.ts'
import { loadNodeServiceConfig } from './node-service.ts'
import { defaultPgConnectionCommand } from './pg-client-protocol.ts'
import { validTrustedProxy } from './login-source.ts'
import { DEFAULT_SYSTEMD_PROJECT_SUPERVISOR } from './systemd-project-supervisor.ts'
import { parseStewardRescueUrls } from './steward-rescue-url.ts'
import { resolveProjectReservations } from './project-directories.ts'

const windowDriver = z.strictObject({
  helperPath: z.string().refine(value => hostPath.isAbsolute(value) && !/[\x00-\x1f]/u.test(value)),
  helperSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  applications: z.array(z.strictObject({
    alias: z.string().regex(/^[a-zA-Z0-9_-]+$/u), selector: z.string().trim().min(1), identity: z.string().regex(/^[a-f0-9]{64}$/u),
  })).min(1).refine(rows => new Set(rows.map(app => app.alias)).size === rows.length),
  preview: z.boolean().default(false),
})

export interface GatewayConfig {
  /** Optional, fixed verification tool package mounted in ordinary project runtimes only. */
  verificationPackage?: string
  /** Native single-window pilot. Requires a managed desktop and an explicit allowlist. */
  windowDriver?: z.infer<typeof windowDriver>
  /** Exact operator-approved index URLs for project profiles. */
  projectPluginMarketIndexes: readonly string[]
  /** Operator policy governing package specs and registry hosts in managed profiles. */
  pluginInstallSources?: string
  /** Operator-approved proxy origins that apply an equivalent public-target policy. */
  trustedProjectWebProxyOrigins: readonly string[]
  /** Primary-only organization project-name key ring file. */
  projectNameKeyFile?: string

  /** Operator-enrolled, locally attested PostgreSQL content volume. */
  nodeContent?: { databaseUrlFile: string; dataDirectory: string; volumeId: string }

  /** Canonical immutable release directory for managed deployments. */
  releaseRoot?: string
  /** Public release identifier derived from the immutable directory name. */
  releaseId?: string
  port: number
  /** PostgreSQL organization selected by this Gateway process. */
  organizationSlug: string
  /** Operator-assigned deployment label published by the unauthenticated instance endpoint (HGW_INSTANCE_NAME). */
  instanceName?: string
  /** PostgreSQL compute node whose mounts, ports, and instances this process owns. */
  computeNodeName: string
  /** Private loopback port accepting authenticated usage outbox records. */
  intakePort: number
  /** IANA time zone used for natural-month usage accounting. */
  usageTimeZone: string
  publicOrigins: string[]
  /** Reverse-proxy peers (IP addresses or CIDR ranges) whose `X-Forwarded-For` hop is trusted (HGW_TRUSTED_PROXIES). */
  trustedProxies: string[]
  usersRoot: string
  /** Host-owned runtime homes for project-scoped Harness processes. */
  projectRuntimesRoot: string
  /** Host directory roots hidden from every systemd unit before authorized project paths are re-bound. */
  projectPathRoots: string[]
  /** Declared project exclusions mapped to their required real paths. A Git-only source resolves on use. */
  projectReservedRoots: ReadonlyMap<string, string | undefined>
  /** Root under which user-created project directories are allocated. */
  userProjectsRoot: string
  /** Root under which name-only admin project creation makes managed directories. */
  projectsRoot: string
  /** Linux account used by project-scoped systemd units. */
  projectRuntimeUser: string
  /** Private directory containing the Gateway's Ed25519 assertion keypair. */
  principalKeyDir: string
  /** Lifetime of one browser-request principal assertion. */
  principalAssertionTtlMs: number
  /** Private renewal of registered event WebSockets; disabled leaves fixed assertion expiry. */
  streamPrincipalRenewal: { enabled: boolean; intervalMs: number; requestTimeoutMs: number; maxBatchSize: number }
  /** Maximum time an HTTP/WebSocket proxy waits on one runtime upstream operation. */
  upstreamTimeoutMs: number
  /** Delay between bounded source checks and between visible preview checks. */
  artifactRefreshMs: number
  /** Deadline for browser model discovery, including preparation and provider HTTP. */
  modelDiscoveryTimeoutMs: number
  /** Loopback resource-accounting request deadline for managed Runtime plugins. */
  runtimeRequestTimeoutMs: number
  /** Foreground wait shared by all node sources in one document overview. */
  documentOverviewDeadlineMs: number
  /** Resource-accounting cleanup deadline, longer than one Runtime request. */
  runtimeCleanupTimeoutMs: number
  /** Managed browser readiness deadline, including its Host description and event streams. */
  runtimeBrowserReadyTimeoutMs: number
  /** Managed browser event-stream opening deadline. */
  runtimeBrowserStreamTimeoutMs: number
  /** Deadline for bounded browser RPC calls to managed Runtimes. */
  runtimeBrowserRpcTimeoutMs: number
  /** Optional limit on append-origin messages in prepared first history pages. */
  runtimePreparedHistoryMessages: number | undefined
  /** Idle keep-alive lifetime of the public HTTP listener; must outlive the front proxy's origin pool. */
  keepAliveTimeoutMs: number
  /** Maximum interval between durable access-revocation reads and listener reconnects. */
  accessInvalidationPollMs: number
  /** Reconciliation interval while PostgreSQL LISTEN is live and caught up (HGW_ACCESS_INVALIDATION_HEALTHY_POLL_MS). */
  accessInvalidationHealthyPollMs: number
  /** Memoization window for runtime-credential resolution; access invalidations flush early. */
  runtimeTokenCacheMs: number
  /** Memoization window for local node-service identity attestations when LISTEN is healthy (HGW_NODE_SERVICE_IDENTITY_CACHE_MS). */
  nodeServiceIdentityCacheMs: number
  /** Maximum byte budget for Center-side caching of remote immutable `/plugins/*` bundles (HGW_RUNTIME_ASSET_CACHE_MAX_BYTES; 0 disables). */
  runtimeAssetCacheMaxBytes: number
  /** Bounded server-side short-wait during cold `/api/prepare/v1/*` requests before returning 503 pending (HGW_RUNTIME_PREPARE_WAIT_MS; 0 disables). */
  runtimePrepareWaitMs: number
  /** Heartbeat interval for a managed runtime's execution revocation stream. */
  executionWatchHeartbeatMs: number
  /** Maximum bytes retained or streamed from one runtime upstream response. */
  upstreamResponseLimitBytes: number
  /** Per-file byte cap for a local-launcher runtime's `logs/runtime.log` (HGW_RUNTIME_LOG_CAP_BYTES). */
  runtimeLogCapBytes: number
  /** Maximum buffered body bytes accepted by one authenticated runtime API call. */
  runtimeApiBodyLimitBytes: number
  /** Days a trashed archive remains recoverable before purge. */
  archiveRetentionDays: number
  /** Initial delay before retrying a transient PostgreSQL startup failure. */
  databaseStartupRetryInitialMs: number
  /** Maximum delay between transient PostgreSQL startup retries. */
  databaseStartupRetryMaxMs: number
  /** Private host directory used as the source for systemd runtime credentials. */
  runtimeCredentialDir: string
  /** Owner-only AES-GCM master-key file for organization model credentials. */
  organizationModelCredentialKeyFile: string
  /** Owner-only AES-GCM master-key file for webhook endpoint signing secrets. */
  webhookSecretKeyFile: string
  /** Owner-only AES-GCM master-key file for public-access tunnel credentials. */
  tunnelCredentialKeyFile: string
  /** Private state directory for the managed cloudflared binary (HGW_TUNNEL_STATE_DIR). */
  tunnelStateDir: string
  /** Maximum time for a connector's registration witness and quick URL. */
  tunnelStartupTimeoutMs: number
  /** Maximum closure wait after forced tunnel termination. */
  tunnelCloseTimeoutMs: number
  /** Poll interval for the private connector registration witness. */
  tunnelProbeIntervalMs: number
  /** Explicit cloudflared binary path override (HGW_CLOUDFLARED); empty resolves PATH, managed, then well-known locations. */
  cloudflaredBin?: string
  /** Owner-only one-time file for a newly generated bootstrap administrator password. */
  bootstrapAdminPasswordFile: string
  /** Deployment backup directory holding dumps plus managed-file snapshots. */
  backupDir: string
  /** Remote-desktop administration directory shared with runtime providers. */
  remoteDesktopDir: string
  /** Mount the managed VNC provider in newly launched Runtimes (HGW_REMOTE_DESKTOP=on|off). */
  remoteDesktopEnabled: boolean
  /** Managed browser profiles configuration (HGW_BROWSER_PROFILES, HGW_BROWSER_PROFILES_ROOT, HGW_BROWSER_CHROME_PATH, HGW_BROWSER_CAMOUCAT_PATH, HGW_BROWSER_FINGERPRINT_CHROMIUM_PATH, HGW_BROWSER_VNC_BACKEND, HGW_BROWSER_VNC_DOCKER_IMAGE, HGW_BROWSER_HOST_MOUNT_ROOTS). */
  browserProfiles: {
    readonly enabled: boolean
    readonly profilesRoot: string
    readonly temporaryIdleSeconds: number
    readonly chromeExecutablePath?: string
    readonly camoucatExecutablePath?: string
    readonly camoucatDockerDir?: string
    readonly fingerprintChromiumExecutablePath?: string
    readonly vncDisplayBackend: 'auto' | 'xvfb_native' | 'docker_xvfb' | 'native_headed'
    readonly vncDockerImage: string
    readonly nativeVncHost?: string
    readonly nativeVncPort?: number
    readonly nativeVncPassword?: string
    readonly hostMountAllowedRoots: readonly string[]
  }
  /** Register new business questions for handoff in standard projects. Existing decisions remain recoverable. */
  projectQuestionsEnabled: boolean
  /** Stable private node-configuration file selected by the launcher. */
  nodeConfigFile: string
  /** Private database connection file; its location is backed up without exposing its contents. */
  databaseUrlFile?: string
  /** Applied configuration revision reported by the process health endpoint. */
  configurationRevision: number
  /** Node-owned JSONL approvals for custom provider data roots, qualified by runtime identity. */
  managedDataApprovalFile?: string
  /** Direct pg_dump command or wrapper implementing the private connection-input protocol. */
  pgDumpCommand: string[]
  /** pg_restore command prefix used for dump verification and restores. */
  pgRestoreCommand: string[]
  /** Optional SQL command wrapper; otherwise use the pg_restore command's psql sibling. */
  psqlCommand?: string[]
  /** Native local libpq resolver; built separately against the maintenance client's installation. */
  pgConnectionCommand: string[]
  /** Maximum time for local resolution or a wrapper's private-input acknowledgement. */
  pgConnectionTimeoutMs: number
  /** Interval at which this node publishes its maintenance acknowledgement heartbeat. */
  nodeHeartbeatMs: number
  /** Heartbeat age at which a node stops counting as a live writer for quiesce checks. */
  nodeStaleMs: number
  /** Migration directory the standalone applier diffs against `schema_migrations`. */
  deployMigrationsDir: string
  /** State root whose key and credential material the backup manifest covers. */
  stateRoot: string
  /** Private, non-restorable Node Agent enrollment configuration. */
  nodeConnectionFile: string
  dshCommand: string[]
  dshRepoRoot: string
  instancePortBase: number
  /** Node-wide managed Runtime cold-start and residency admission. */
  runtimeCapacity: RuntimeCapacityConfig
  /** Row and complete-response limits for environment-directory reads. */
  draftHistory: DraftHistoryLimits
  runtimeCatalog: import('./runtime-catalog.ts').RuntimeCatalogLimits
  /** Bounded node-local recovery inspection and administrator review pages. */
  recoveryInspection: { maxRows: number; maxBytes: number; pageSize: number }
  /** Outbound node enrollment and control leases; connectivity does not grant execution. */
  nodeAccess: import('./node-access.ts').NodeAccessConfig
  nodeChannel: import('./node-channel-protocol.ts').NodeChannelConfig
  /** Forwarding to an existing Gateway on an enrolled computer, with independent stream budgets. */
  nodeService: import('./node-service.ts').NodeServiceConfig
  /** Visible browser deployment-policy refresh interval; does not probe other computers. */
  deploymentContextRefreshMs: number
  /** Durable node-wide model, process and execution-worker admission. */
  resourceBudget: NodeResourceBudgetConfig
  /** Enable bounded Gateway performance observations. */
  performanceEnabled: boolean
  /** Percentage of browser documents collecting anonymous latency observations. */
  browserPerformanceSamplePercent: number
  /** Maximum completed versioned Session operations retained in memory on one Gateway. */
  performanceOperationSamples: number
  /** Event-loop histogram sampling interval, in milliseconds. */
  performanceEventLoopResolutionMs: number
  /** Maximum PostgreSQL connections for Gateway business operations. */
  databaseMaxConnections: number
  /** Maximum Gateway callers waiting for a PostgreSQL connection. */
  databaseMaxCheckoutQueue: number
  /** PostgreSQL connection checkout deadline, in milliseconds. */
  databaseConnectionTimeoutMs: number
  /** Connections kept open between bursts; remote nodes avoid a multi-RTT handshake per new client. */
  databaseMinConnections: number
  /** Independent PostgreSQL capacity for readiness, current epoch checks and node control leases. */
  databaseAdmissionMaxConnections: number
  databaseControlMaxConnections: number
  /** Maximum unresolved PostgreSQL checkouts on the control pool. */
  databaseControlMaxCheckoutQueue: number
  idleTimeoutMs: number
  readinessTimeoutMs: number
  /** Graceful shutdown stops every local Runtime instead of retaining survivors for the next boot (HGW_DRAIN_RUNTIMES_ON_SHUTDOWN). */
  drainRuntimesOnShutdown: boolean
  /** Wall-clock budget for all batches of an opted-in node Runtime drain. */
  runtimeDrainTimeoutMs: number
  /** Time a local Runtime has to checkpoint during a planned stop (HGW_LOCAL_RUNTIME_SHUTDOWN_GRACE_MS). */
  localRuntimeShutdownGraceMs: number
  /**
   * Periodic desired-state reconciliation on this node (HGW_RECONCILE_*).
   * Crashed ready runtimes are published failed and recently used stopped
   * runtimes are warmed through ordinary passive admission; manual and
   * access-change stops are never reverted.
   */
  reconcile: {
    /** Standing sweep toggle; disabled only for incident containment (HGW_RECONCILE). */
    enabled: boolean
    /** Activity window for legacy infrastructure stops without preserved running intent (HGW_RECONCILE_WARM_WINDOW_MS). */
    warmWindowMs: number
    /** Delay after the first consecutive failure before another automatic retry; doubles per failure (HGW_RECONCILE_BACKOFF_BASE_MS). */
    backoffBaseMs: number
    /** Longest delay between automatic retries for a consecutively failing target (HGW_RECONCILE_BACKOFF_MAX_MS). */
    backoffMaxMs: number
    /** Continuous ready time that clears a target's recorded failure streak (HGW_RECONCILE_STABLE_MS). */
    stableMs: number
  }
  sessionTtlMs: number
  sessionAbsoluteTtlMs: number
  /** Target interval between sliding session renewals, capped at half the idle lifetime. A zero interval renews every validation. */
  sessionRenewIntervalMs: number
  /** Limits for authentication work admitted by one Gateway process. */
  loginAdmission: { maxActive: number; maxQueued: number }
  secureCookies: boolean
  /** Instance launch backend: `local` child process (dev) or `systemd` (Linux prod). */
  launcher: 'local' | 'systemd'
  /** Derived font metadata shared by local runtimes; undefined retains each runtime's kit cache. */
  officeFontMetadataCacheDirectory?: string
  /** systemd MemoryMax per instance (systemd launcher only). */
  memoryMax: string
  /** systemd CPUQuota per instance (systemd launcher only). */
  cpuQuota: string
  /** Gateway install/data dir made inaccessible to instances (systemd launcher only). */
  gatewayDir: string
  /** Unit directory the systemd launcher writes per-user unit files into. */
  systemdUnitDir: string
  /** Maximum lifetime of each native systemctl control client. */
  systemdCommandTimeoutMs: number
  /** Root-owned executable that isolates projects sharing a systemd Runtime account. */
  systemdProjectSupervisor: string
  /**
   * Absolute path of the dsh-directory-guard bundle patch mounted into every
   * instance's home patch layer, or '' to disable (HGW_GUARD_PATCH=off). The
   * plugin package is expected beside the patch file; the instance manager
   * links it into the instance's profile node_modules so the loader can
   * resolve it.
   */
  guardPatch: string
  /** Directory containing the tree-external model-governance plugin. */
  modelGovernancePackage: string
  /**
   * Company default credentials file copied to each instance's
   * `$DSH_HOME/.env` on every start ('' = no seeding). dsh reads it as the
   * user-env layer, which the managed `.credentials.yaml` (a user's personal
   * key set from Settings) outranks — so seeding never clobbers a personal
   * key, while a rotated company key reaches instances on their next start.
  */
  defaultEnvFile: string
  /** Firebase Cloud Messaging project id; absent disables outbound push delivery. */
  fcmProjectId?: string
  /** Owner-only Firebase service-account JSON file used for FCM HTTP v1. */
  fcmServiceAccountFile?: string
  /** JPush application key used by the Gateway REST sender. */
  jpushAppKey?: string
  /** Owner-only JPush master secret used by the Gateway REST sender. */
  jpushMasterSecret?: string
  /** UnifiedPush endpoint host allowlist (exact or subdomain match); absent disables the provider. */
  upEndpointAllowlist?: readonly string[]
  /** Total budget for credential preparation and one outbound completion notification. */
  pushDeliveryTimeoutMs: number
  /** Maximum active push devices per account and candidates per completion. */
  pushMaxDevices: number
  /** Lifetime of a pending delivery claim before retry; exceeds the send budget. */
  pushDeliveryLeaseMs: number
  /** Interactive-desktop grant/queue TTLs and capacity (HGW_DESKTOP_*). */
  desktop: DesktopCoordinatorConfig
  /**
   * Node-local interactive desktop identifier launched runtimes report to the
   * coordinator; absent keeps managed desktop drivers unmounted
   * (HGW_DESKTOP_ID).
   */
  desktopId?: string
  /**
   * Absolute path of the provisioned computer-use package directory
   * materialized into runtime profiles (HGW_DESKTOP_DRIVER_PACKAGE).
   */
  desktopDriverPackage: string
  /** Driver executable path or PATH command overriding the `cua-driver` default (HGW_DESKTOP_DRIVER_COMMAND). */
  desktopDriverCommand?: string
  /** Driver argv replacing the default `mcp` arguments (HGW_DESKTOP_DRIVER_ARGS, JSON string array). */
  desktopDriverArgs?: string[]
  /** Show the operator the window screenshots their Agent observes through the MCP driver (HGW_DESKTOP_PREVIEW). */
  desktopPreview: boolean
  /** Online maintenance registration, entry discovery and legacy managed settings (HGW_STEWARD_*). */
  steward: StewardSpaceConfig
  /** Human-facing project progress digest gates and model-call bounds (HGW_PROGRESS_*). */
  progress: ProgressConfig
}

/** Online maintenance configuration. The computer owns the independent service lifecycle. */
export interface StewardSpaceConfig {
  /** Credential-free independent entries. Missing nodes have no browser maintenance destination. */
  rescueUrls?: ReturnType<typeof parseStewardRescueUrls>
  /** Reserved steward space toggle; postgres deployments only (HGW_STEWARD). */
  enabled: boolean
  /** Private file containing the organization's restricted PostgreSQL login URL (HGW_STEWARD_READ_DATABASE_URL_FILE). */
  readerDatabaseUrlFile?: string
  /** Reserved project display name (HGW_STEWARD_PROJECT_NAME). */
  projectName: string
  /**
   * Root owning the steward workspace. The systemd launcher treats it as an
   * additional project path root so the privileged steward unit passes path
   * validation while ordinary project units keep it masked
   * (HGW_STEWARD_ROOT).
   */
  root: string
  /** Gateway worktree for the reserved project (HGW_STEWARD_WORKSPACE). */
  workspacePath: string
  /**
   * Git repository used for the separate steward worktree
   * (HGW_STEWARD_SOURCE). Omission or an empty string skips Git preparation
   * and leaves any existing checkout intact. Explicit project exclusions still apply.
   */
  sourcePath: string
  /** Total Git workspace preparation deadline (HGW_STEWARD_PREPARE_TIMEOUT_MS). */
  prepareTimeoutMs: number
  /** Managed Git process termination grace (HGW_STEWARD_PREPARE_KILL_GRACE_MS). */
  prepareKillGraceMs: number
  /** Steward-tools policy package directory materialized into the steward profile (HGW_STEWARD_TOOLS_PACKAGE). */
  toolsPackage: string
  /**
   * Extra read-only roots projected into the steward runtime's directory
   * grants beyond the deployment tree itself — for example a releases
   * collection or a log directory (HGW_STEWARD_READ_ROOTS, JSON array).
   */
  readRoots: string[]
  /** Linux account steward systemd units run under (HGW_STEWARD_RUNTIME_USER, default HGW_PROJECT_RUNTIME_USER). */
  runtimeUser: string
}

const gatewayRoot = resolve(import.meta.dirname, '..')

function approvedProjectUrls(raw: string | undefined, kind: 'index' | 'proxy'): readonly string[] {
  if (raw === undefined || raw === '') return []
  const invalid = () => new Error(kind === 'index'
    ? 'HGW_PLUGIN_MARKET_INDEXES must be a JSON array of unique HTTP(S) URLs without credentials or fragments'
    : 'HGW_TRUSTED_PROJECT_WEB_PROXY_ORIGINS must be a JSON array of unique HTTP(S) origins without credentials')
  if (Buffer.byteLength(raw) > 16 * 1024) throw invalid()
  let values: unknown
  try { values = JSON.parse(raw) } catch { throw invalid() }
  if (!Array.isArray(values)) throw invalid()
  const addresses = new Set<string>()
  for (const value of values as unknown[]) {
    if (typeof value !== 'string' || !URL.canParse(value)) throw invalid()
    const url = new URL(value)
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== ''
      || url.href.includes('#') || kind === 'proxy' && url.href !== `${url.origin}/`) throw invalid()
    const address = kind === 'index' ? url.href : url.origin
    if (addresses.has(address)) throw invalid()
    addresses.add(address)
  }
  return [...addresses]
}
const SYSTEMD_ACCOUNT_RE = /^[a-z][a-z0-9-]{1,30}$/
export const DEFAULT_RUNTIME_API_BODY_LIMIT_BYTES = 64 * 1024 * 1024
export const DEFAULT_DATABASE_STARTUP_RETRY_INITIAL_MS = 1_000
export const DEFAULT_DATABASE_STARTUP_RETRY_MAX_MS = 30_000
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000
/**
 * Outlives the commonest front-proxy origin-pool idle timers (Cloudflare
 * cloudflared 90s, nginx 75s, AWS ALB 60s): a shorter listener timeout lets a
 * proxy reuse a socket the server is already closing, which the client sees as
 * an EOF/502.
 */
export const DEFAULT_KEEPALIVE_TIMEOUT_MS = 100_000
export const DEFAULT_EXECUTION_WATCH_HEARTBEAT_MS = 15_000
export const DEFAULT_UPSTREAM_RESPONSE_LIMIT_BYTES = 64 * 1024 * 1024
/** Maximum delay accepted by Node's timer-backed APIs (setTimeout/setInterval). */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

function projectDirectoryPath(value: unknown, key: string): string {
  if (typeof value !== 'string' || !hostPath.isAbsolute(value) || /[\u0000-\u001f\u007f]/u.test(value)
    || (process.platform === 'win32' && hostPath.parse(value).root.length === 1)) {
    throw new Error(`${key} must be an absolute directory path without control characters`)
  }
  const path = hostPath.resolve(value)
  if (path === hostPath.parse(path).root) throw new Error(`${key} must not be a filesystem root`)
  return path
}

function projectReservationPaths(value: string | undefined): string[] {
  if (value === undefined) return []
  let paths: unknown
  try {
    paths = JSON.parse(value)
  } catch (error) {
    throw new Error('HGW_PROJECT_RESERVED_ROOTS must be a JSON array of directory paths', { cause: error })
  }
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 64) {
    throw new Error('HGW_PROJECT_RESERVED_ROOTS must contain 1 to 64 directory paths')
  }
  return paths.map((path, index) => projectDirectoryPath(path, `HGW_PROJECT_RESERVED_ROOTS[${index}]`))
}

function projectPathRoots(value: string | undefined): string[] {
  if (value === undefined) return []
  const roots = value.split(',').map(path => path.trim()).filter(Boolean).map((path) => {
    if (!hostPath.isAbsolute(path)) throw new Error(`HGW_PROJECT_PATH_ROOTS must contain absolute paths: ${path}`)
    return hostPath.normalize(path)
  })
  for (const [index, root] of roots.entries()) {
    if (root === hostPath.parse(root).root) throw new Error('HGW_PROJECT_PATH_ROOTS must not include the filesystem root')
    for (const prior of roots.slice(0, index)) {
      if (pathsOverlap(prior, root)) throw new Error(`HGW_PROJECT_PATH_ROOTS contains overlapping roots: ${prior}, ${root}`)
    }
  }
  return roots
}

function strictlyNestedPath(root: string, path: string): boolean {
  const normalizedRoot = hostPath.normalize(root)
  const normalizedPath = hostPath.normalize(path)
  const relative = hostPath.relative(normalizedRoot, normalizedPath)
  return relative !== '' && relative.split(/[\\/]/u)[0] !== '..' && !hostPath.isAbsolute(relative)
}

function normalizedAbsolutePath(path: string): string {
  const normalized = hostPath.normalize(path)
  return normalized.length > 1 ? normalized.replace(/[\\/]+$/u, '') : normalized
}

function pathsOverlap(left: string, right: string): boolean {
  const nested = (root: string, candidate: string): boolean => {
    const relative = hostPath.relative(hostPath.normalize(root), hostPath.normalize(candidate))
    return relative === '' || (!relative.startsWith(`..${sep}`) && !relative.startsWith('../')
      && relative !== '..' && !hostPath.isAbsolute(relative))
  }
  return nested(left, right) || nested(right, left)
}

function canonicalDirectory(path: string, variable: string): string {
  try {
    return realpathSync(path)
  } catch (error) {
    throw new Error(`${variable} does not resolve to an existing path: ${path}`, { cause: error })
  }
}

function positiveSafeInteger(value: string | undefined, fallback: number, variable: string): number {
  const resolved = Number(value ?? fallback)
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new Error(`${variable} must be a positive safe integer`)
  }
  return resolved
}

function timerDelay(value: string | undefined, fallback: number, variable: string): number {
  const resolved = positiveSafeInteger(value, fallback, variable)
  if (resolved > MAX_TIMER_DELAY_MS) {
    throw new Error(`${variable} must be no greater than ${MAX_TIMER_DELAY_MS} (Node clamps longer timer delays)`)
  }
  return resolved
}

/** Parse a command line without invoking a shell or losing quoted argv fields. */
function parseCommandLine(value: string, variable = 'HGW_DSH_COMMAND'): string[] {
  const args: string[] = []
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
        args.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += character
    started = true
  }
  if (escaped || quote !== undefined) throw new Error(`${variable} contains an unterminated quote or escape`)
  if (started) args.push(current)
  if (args.length === 0) throw new Error(`${variable} must contain an executable`)
  return args
}

function systemdMemoryValue(value: string, variable: string): string {
  if (value !== 'infinity' && !/^[1-9][0-9]*(?:K|M|G|T|P|E)?$/u.test(value)) {
    throw new Error(`${variable} must be a positive systemd byte value or infinity`)
  }
  return value
}

function systemdCpuValue(value: string, variable: string): string {
  if (value !== 'infinity' && !/^[1-9][0-9]*(?:\.[0-9]+)?%$/u.test(value)) {
    throw new Error(`${variable} must be a systemd percentage of at least 1% or infinity`)
  }
  return value
}

function portNumber(value: string | undefined, fallback: number, variable: string): number {
  const resolved = Number(value ?? fallback)
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > 65_535) {
    throw new Error(`${variable} must be an integer between 1 and 65535`)
  }
  return resolved
}

/** Parse a bounded JSON string array used as an external process argv override. */
function parseDesktopDriverArgs(value: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error('HGW_DESKTOP_DRIVER_ARGS must be a JSON array of strings')
  }
  if (!Array.isArray(parsed) || parsed.length > 64
    || parsed.some(arg => typeof arg !== 'string' || arg === '' || arg.length > 4096 || /[\u0000-\u001f\u007f]/u.test(arg))) {
    throw new Error('HGW_DESKTOP_DRIVER_ARGS must be a JSON array of at most 64 non-empty strings without control characters')
  }
  return parsed as string[]
}

/**
 * Parse HGW_STEWARD_READ_ROOTS: a JSON array of absolute directory paths the
 * steward runtime may read on top of its workspace and the deployment tree.
 * @param value - raw environment value.
 * @returns validated absolute paths, preserving deployment order.
 */
function parseStewardReadRoots(value: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error('HGW_STEWARD_READ_ROOTS must be a JSON array of absolute paths')
  }
  if (!Array.isArray(parsed) || parsed.length > 64
    || parsed.some(path => typeof path !== 'string' || !hostPath.isAbsolute(path) || /[\u0000-\u001f\u007f]/u.test(path))) {
    throw new Error('HGW_STEWARD_READ_ROOTS must be a JSON array of at most 64 absolute paths without control characters')
  }
  return parsed as string[]
}

function requireReleasePath(actual: string, expected: string, variable: string): void {
  if (canonicalDirectory(actual, variable) !== canonicalDirectory(expected, 'HGW_RELEASE_ROOT')) {
    throw new Error(`${variable} must resolve inside the configured HGW_RELEASE_ROOT release`)
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const configurationRevision = Number(env.HGW_NODE_CONFIG_REVISION ?? '0')
  if (!Number.isSafeInteger(configurationRevision) || configurationRevision < 0) throw new Error('HGW_NODE_CONFIG_REVISION must be a non-negative safe integer')
  const port = portNumber(env.HGW_PORT, 8899, 'HGW_PORT')
  const publicOrigins = (env.HGW_PUBLIC_ORIGINS ?? `http://127.0.0.1:${port}`)
    .split(',').map(s => s.trim()).filter(Boolean)
  const trustedProxies = (env.HGW_TRUSTED_PROXIES ?? '127.0.0.1,::1').split(',').map(s => s.trim()).filter(Boolean)
  for (const entry of trustedProxies) {
    if (!validTrustedProxy(entry)) throw new Error(`HGW_TRUSTED_PROXIES entry is not an IP address or CIDR range: ${entry}`)
  }
  const configuredReleaseRoot = env.HGW_RELEASE_ROOT?.trim()
  const releaseRoot = configuredReleaseRoot === undefined || configuredReleaseRoot === ''
    ? undefined
    : canonicalDirectory(configuredReleaseRoot, 'HGW_RELEASE_ROOT')
  if (releaseRoot !== undefined) {
    requireReleasePath(gatewayRoot, join(releaseRoot, 'gateway'), 'running Gateway directory')
  }
  const dshRepoRoot = releaseRoot ?? env.HGW_DSH_REPO_ROOT ?? resolve(gatewayRoot, '..')
  if (releaseRoot !== undefined && env.HGW_DSH_REPO_ROOT !== undefined) {
    requireReleasePath(env.HGW_DSH_REPO_ROOT, releaseRoot, 'HGW_DSH_REPO_ROOT')
  }
  const usersRoot = env.HGW_USERS_ROOT ?? join(homedir(), 'harness-users')
  const projectNameKeyFile = env.HGW_PROJECT_NAME_KEY_FILE?.trim()
  if (projectNameKeyFile !== undefined && !hostPath.isAbsolute(projectNameKeyFile)) throw new Error('HGW_PROJECT_NAME_KEY_FILE requires an absolute path')
  const contentFile = env.HGW_NODE_CONTENT_DATABASE_URL_FILE?.trim()
  const contentData = env.HGW_NODE_CONTENT_PGDATA?.trim()
  const contentVolume = env.HGW_NODE_CONTENT_VOLUME_ID?.trim()
  let nodeContent: GatewayConfig['nodeContent']
  if (contentFile !== undefined || contentData !== undefined || contentVolume !== undefined) {
    if (!contentFile || !hostPath.isAbsolute(contentFile) || !contentData || !hostPath.isAbsolute(contentData)
      || !contentVolume || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(contentVolume)) {
      throw new Error('Node content storage requires absolute HGW_NODE_CONTENT_DATABASE_URL_FILE and HGW_NODE_CONTENT_PGDATA paths and a valid HGW_NODE_CONTENT_VOLUME_ID')
    }
    nodeContent = { databaseUrlFile: contentFile, dataDirectory: contentData, volumeId: contentVolume }
  }
  const stateRoot = resolve(env.HGW_STATE_ROOT ?? join(homedir(), '.harness-gateway'))
  const bootstrapAdminPasswordFile = normalizedAbsolutePath(resolve(
    env.HGW_BOOTSTRAP_ADMIN_PASSWORD_FILE ?? join(stateRoot, 'bootstrap-admin-password'),
  ))
  if (!hostPath.isAbsolute(bootstrapAdminPasswordFile) || bootstrapAdminPasswordFile === '/') {
    throw new Error('HGW_BOOTSTRAP_ADMIN_PASSWORD_FILE must be an absolute path')
  }
  const principalKeyDir = resolve(env.HGW_PRINCIPAL_KEY_DIR ?? join(stateRoot, 'principal-keys'))
  const runtimeCredentialDir = resolve(env.HGW_RUNTIME_CREDENTIAL_DIR ?? join(stateRoot, 'runtime-credentials'))
  const organizationModelCredentialKeyFile = resolve(
    env.HGW_ORGANIZATION_MODEL_CREDENTIAL_KEY_FILE ?? join(stateRoot, 'organization-model-credentials.key'),
  )
  const webhookSecretKeyFile = resolve(
    env.HGW_WEBHOOK_SECRET_KEY_FILE ?? join(stateRoot, 'webhook-secrets.key'),
  )
  const tunnelCredentialKeyFile = resolve(
    env.HGW_TUNNEL_CREDENTIAL_KEY_FILE ?? join(stateRoot, 'tunnel-credentials.key'),
  )
  const tunnelStateDir = resolve(env.HGW_TUNNEL_STATE_DIR ?? join(stateRoot, 'tunnel'))
  const tunnelStartupTimeoutMs = timerDelay(env.HGW_TUNNEL_STARTUP_TIMEOUT_MS, 30_000, 'HGW_TUNNEL_STARTUP_TIMEOUT_MS')
  const tunnelCloseTimeoutMs = timerDelay(env.HGW_TUNNEL_CLOSE_TIMEOUT_MS, 5_000, 'HGW_TUNNEL_CLOSE_TIMEOUT_MS')
  const tunnelProbeIntervalMs = timerDelay(env.HGW_TUNNEL_PROBE_INTERVAL_MS, 25, 'HGW_TUNNEL_PROBE_INTERVAL_MS')
  if (tunnelProbeIntervalMs > tunnelStartupTimeoutMs) throw new Error('HGW_TUNNEL_PROBE_INTERVAL_MS must not exceed HGW_TUNNEL_STARTUP_TIMEOUT_MS')
  const cloudflaredBin = env.HGW_CLOUDFLARED === undefined || env.HGW_CLOUDFLARED === ''
    ? undefined : normalizedAbsolutePath(env.HGW_CLOUDFLARED)
  const launcher = env.HGW_LAUNCHER ?? 'local'
  if (launcher !== 'local' && launcher !== 'systemd') throw new Error('HGW_LAUNCHER must be local or systemd')
  const configuredFontMetadataCache = env.HGW_OFFICE_FONT_METADATA_CACHE_DIR
  if (launcher !== 'local' && configuredFontMetadataCache !== undefined && configuredFontMetadataCache !== 'off') {
    throw new Error('HGW_OFFICE_FONT_METADATA_CACHE_DIR requires HGW_LAUNCHER=local')
  }
  const officeFontMetadataCacheDirectory = launcher === 'local' && configuredFontMetadataCache !== 'off'
    ? configuredFontMetadataCache ?? resolve(stateRoot, 'cache', 'office-font-metadata')
    : undefined
  if (officeFontMetadataCacheDirectory !== undefined
    && (!isAbsolute(officeFontMetadataCacheDirectory) || officeFontMetadataCacheDirectory.includes('\0'))) {
    throw new Error('HGW_OFFICE_FONT_METADATA_CACHE_DIR must be an absolute path or off')
  }
  const configuredProjectPathRoots = projectPathRoots(env.HGW_PROJECT_PATH_ROOTS)
  if (launcher === 'systemd' && configuredProjectPathRoots.length === 0) {
    throw new Error('HGW_PROJECT_PATH_ROOTS is required when HGW_LAUNCHER=systemd')
  }
  const userProjectsRoot = normalizedAbsolutePath(env.HGW_USER_PROJECTS_ROOT
    ?? join(configuredProjectPathRoots[0] ?? stateRoot, 'user-projects'))
  if (!hostPath.isAbsolute(userProjectsRoot) || userProjectsRoot === '/') {
    throw new Error('HGW_USER_PROJECTS_ROOT must be an absolute path')
  }
  if (launcher === 'systemd' && !configuredProjectPathRoots.some(root => strictlyNestedPath(root, userProjectsRoot))) {
    throw new Error('HGW_USER_PROJECTS_ROOT must be a strict descendant of HGW_PROJECT_PATH_ROOTS when HGW_LAUNCHER=systemd')
  }
  const projectsRoot = normalizedAbsolutePath(env.HGW_PROJECTS_ROOT
    ?? join(configuredProjectPathRoots[0] ?? homedir(), 'harness-projects'))
  if (!hostPath.isAbsolute(projectsRoot) || projectsRoot === '/') {
    throw new Error('HGW_PROJECTS_ROOT must be an absolute path')
  }
  if (launcher === 'systemd' && !configuredProjectPathRoots.some(root => strictlyNestedPath(root, projectsRoot))) {
    throw new Error('HGW_PROJECTS_ROOT must be a strict descendant of HGW_PROJECT_PATH_ROOTS when HGW_LAUNCHER=systemd')
  }
  const projectRuntimesRoot = env.HGW_PROJECT_RUNTIMES_ROOT ?? join(homedir(), 'harness-project-runtimes')
  const gatewayDir = releaseRoot === undefined ? env.HGW_GATEWAY_DIR ?? gatewayRoot : join(releaseRoot, 'gateway')
  const workspaceRoots = [usersRoot, projectRuntimesRoot, userProjectsRoot, projectsRoot, ...configuredProjectPathRoots]
  if (projectNameKeyFile !== undefined && [...workspaceRoots, gatewayDir, principalKeyDir, runtimeCredentialDir,
    bootstrapAdminPasswordFile, organizationModelCredentialKeyFile, webhookSecretKeyFile, tunnelCredentialKeyFile].some(path => pathsOverlap(path, projectNameKeyFile))) {
    throw new Error('HGW_PROJECT_NAME_KEY_FILE overlaps a workspace, Gateway or credential path')
  }
  if (nodeContent && (workspaceRoots.some(path => pathsOverlap(path, nodeContent.databaseUrlFile) || pathsOverlap(path, nodeContent.dataDirectory))
    || pathsOverlap(nodeContent.databaseUrlFile,nodeContent.dataDirectory)
    || projectNameKeyFile !== undefined && (pathsOverlap(nodeContent.databaseUrlFile,projectNameKeyFile) || pathsOverlap(nodeContent.dataDirectory,projectNameKeyFile)))) {
    throw new Error('Node content credentials and PGDATA must be separate from workspace and organization key paths')
  }
  if (releaseRoot !== undefined && env.HGW_GATEWAY_DIR !== undefined) {
    requireReleasePath(env.HGW_GATEWAY_DIR, gatewayDir, 'HGW_GATEWAY_DIR')
  }
  if (pathsOverlap(userProjectsRoot, usersRoot) || pathsOverlap(userProjectsRoot, projectRuntimesRoot)
    || pathsOverlap(userProjectsRoot, gatewayDir)) {
    throw new Error('HGW_USER_PROJECTS_ROOT overlaps a reserved Gateway directory')
  }
  if (pathsOverlap(projectsRoot, usersRoot) || pathsOverlap(projectsRoot, projectRuntimesRoot)
    || pathsOverlap(projectsRoot, gatewayDir) || pathsOverlap(projectsRoot, userProjectsRoot)) {
    throw new Error('HGW_PROJECTS_ROOT overlaps a reserved Gateway directory')
  }
  if (pathsOverlap(bootstrapAdminPasswordFile, usersRoot)
    || pathsOverlap(bootstrapAdminPasswordFile, projectRuntimesRoot)
    || pathsOverlap(bootstrapAdminPasswordFile, userProjectsRoot)
    || pathsOverlap(bootstrapAdminPasswordFile, projectsRoot)
    || pathsOverlap(bootstrapAdminPasswordFile, gatewayDir)
    || pathsOverlap(bootstrapAdminPasswordFile, principalKeyDir)
    || pathsOverlap(bootstrapAdminPasswordFile, runtimeCredentialDir)
    || pathsOverlap(bootstrapAdminPasswordFile, organizationModelCredentialKeyFile)
    || pathsOverlap(bootstrapAdminPasswordFile, webhookSecretKeyFile)) {
    throw new Error('HGW_BOOTSTRAP_ADMIN_PASSWORD_FILE overlaps a runtime, project, Gateway, or credential path')
  }
  // The default source-run entry is resolved to ABSOLUTE paths against
  // dshRepoRoot: instances spawn with cwd = user home (outside the repo), so
  // neither a relative `apps/cli/src/bin.ts` nor the bare `tsx/esm` specifier
  // would resolve from there. Production overrides this with HGW_DSH_COMMAND
  // pointing at the pinned npm `dsh` binary and never touches tsx.
  const resolveTsx = (): string => {
    try {
      return createRequire(join(dshRepoRoot, 'package.json')).resolve('tsx/esm')
    } catch {
      // No tsx under dshRepoRoot (tests replace dshCommand; production sets
      // HGW_DSH_COMMAND): keep the bare specifier so a failure surfaces at
      // spawn only if this default command is actually exercised.
      return 'tsx/esm'
    }
  }
  if (releaseRoot !== undefined && env.HGW_DSH_COMMAND !== undefined) {
    throw new Error('HGW_DSH_COMMAND must be unset when HGW_RELEASE_ROOT is configured')
  }
  const dshCommand = releaseRoot === undefined
    ? (env.HGW_DSH_COMMAND === undefined
      ? ['node', '--import', resolveTsx(), join(dshRepoRoot, 'apps/cli/src/bin.ts'), 'web', '--no-open', '--port', '{port}']
      : parseCommandLine(env.HGW_DSH_COMMAND))
    : [process.execPath, join(releaseRoot, 'apps/cli/lib/bin.js'), 'web', '--no-open', '--port', '{port}']
  if (env.HGW_DSH_COMMAND !== undefined && !dshCommand.includes('--no-open')) {
    throw new Error('HGW_DSH_COMMAND must include --no-open because Gateway runtimes are background services')
  }
  const releaseGuardPatch = releaseRoot === undefined
    ? undefined
    : join(releaseRoot, 'plugins/dsh-directory-guard/cordis.patch.yml')
  if (releaseGuardPatch !== undefined && env.HGW_GUARD_PATCH !== undefined && env.HGW_GUARD_PATCH !== 'off') {
    requireReleasePath(env.HGW_GUARD_PATCH, releaseGuardPatch, 'HGW_GUARD_PATCH')
  }
  const guardPatch = env.HGW_GUARD_PATCH === 'off'
    ? ''
    : releaseGuardPatch ?? env.HGW_GUARD_PATCH ?? join(dshRepoRoot, 'plugins/dsh-directory-guard/cordis.patch.yml')
  const releaseModelGovernancePackage = releaseRoot === undefined
    ? undefined
    : join(releaseRoot, 'plugins/dsh-model-governance')
  if (releaseModelGovernancePackage !== undefined && env.HGW_MODEL_GOVERNANCE_PACKAGE !== undefined) {
    requireReleasePath(
      env.HGW_MODEL_GOVERNANCE_PACKAGE,
      releaseModelGovernancePackage,
      'HGW_MODEL_GOVERNANCE_PACKAGE',
    )
  }
  const projectRuntimeUser = env.HGW_PROJECT_RUNTIME_USER ?? 'harness-project'
  if (!SYSTEMD_ACCOUNT_RE.test(projectRuntimeUser) || projectRuntimeUser === 'root') {
    throw new Error(`HGW_PROJECT_RUNTIME_USER is not a valid systemd account: ${projectRuntimeUser}`)
  }
  const runtimeApiBodyLimitBytes = positiveSafeInteger(
    env.HGW_RUNTIME_API_BODY_LIMIT_BYTES,
    DEFAULT_RUNTIME_API_BODY_LIMIT_BYTES,
    'HGW_RUNTIME_API_BODY_LIMIT_BYTES',
  )
  const databaseStartupRetryInitialMs = timerDelay(
    env.HGW_DATABASE_STARTUP_RETRY_INITIAL_MS,
    DEFAULT_DATABASE_STARTUP_RETRY_INITIAL_MS,
    'HGW_DATABASE_STARTUP_RETRY_INITIAL_MS',
  )
  const databaseStartupRetryMaxMs = timerDelay(
    env.HGW_DATABASE_STARTUP_RETRY_MAX_MS,
    DEFAULT_DATABASE_STARTUP_RETRY_MAX_MS,
    'HGW_DATABASE_STARTUP_RETRY_MAX_MS',
  )
  if (databaseStartupRetryMaxMs < databaseStartupRetryInitialMs) {
    throw new Error('HGW_DATABASE_STARTUP_RETRY_MAX_MS must be at least HGW_DATABASE_STARTUP_RETRY_INITIAL_MS')
  }
  const archiveRetentionDays = positiveSafeInteger(
    env.HGW_ARCHIVE_RETENTION_DAYS,
    30,
    'HGW_ARCHIVE_RETENTION_DAYS',
  )
  const instancePortBase = Number(env.HGW_INSTANCE_PORT_BASE ?? 42000)
  if (!Number.isSafeInteger(instancePortBase) || instancePortBase < 1024 || instancePortBase > 65535) {
    throw new Error('HGW_INSTANCE_PORT_BASE must be an integer between 1024 and 65535')
  }
  const jpushAppKey = env.HGW_JPUSH_APP_KEY?.trim() || undefined
  const jpushMasterSecret = env.HGW_JPUSH_MASTER_SECRET?.trim() || undefined
  if ((jpushAppKey === undefined) !== (jpushMasterSecret === undefined)) {
    throw new Error('HGW_JPUSH_APP_KEY and HGW_JPUSH_MASTER_SECRET must be configured together')
  }
  const upEndpointAllowlist = env.HGW_UP_ENDPOINT_ALLOWLIST
    ?.split(',').map(host => host.trim().toLowerCase()).filter(host => host !== '')
  const pushMaxDevices = positiveSafeInteger(env.HGW_PUSH_MAX_DEVICES, 16, 'HGW_PUSH_MAX_DEVICES')
  const pushDeliveryTimeoutMs = timerDelay(env.HGW_PUSH_DELIVERY_TIMEOUT_MS, 30_000, 'HGW_PUSH_DELIVERY_TIMEOUT_MS')
  const pushDeliveryLeaseMs = timerDelay(env.HGW_PUSH_DELIVERY_LEASE_MS, 120_000, 'HGW_PUSH_DELIVERY_LEASE_MS')
  if (pushDeliveryLeaseMs <= pushDeliveryTimeoutMs) {
    throw new Error('HGW_PUSH_DELIVERY_LEASE_MS must exceed HGW_PUSH_DELIVERY_TIMEOUT_MS')
  }
  const intakePort = portNumber(env.HGW_INTAKE_PORT, port + 1, 'HGW_INTAKE_PORT')
  if (intakePort === port) throw new Error('HGW_INTAKE_PORT must differ from HGW_PORT')
  const principalAssertionTtlMs = positiveSafeInteger(
    env.HGW_PRINCIPAL_ASSERTION_TTL_MS,
    30_000,
    'HGW_PRINCIPAL_ASSERTION_TTL_MS',
  )
  const streamRenewalEnabled = env.HGW_STREAM_PRINCIPAL_RENEWAL_ENABLED ?? 'true'
  if (streamRenewalEnabled !== 'true' && streamRenewalEnabled !== 'false') throw new Error('HGW_STREAM_PRINCIPAL_RENEWAL_ENABLED must be true or false')
  const streamPrincipalRenewal = {
    enabled: streamRenewalEnabled === 'true',
    intervalMs: timerDelay(env.HGW_STREAM_PRINCIPAL_RENEWAL_INTERVAL_MS, 10_000, 'HGW_STREAM_PRINCIPAL_RENEWAL_INTERVAL_MS'),
    requestTimeoutMs: timerDelay(env.HGW_STREAM_PRINCIPAL_RENEWAL_TIMEOUT_MS, 5_000, 'HGW_STREAM_PRINCIPAL_RENEWAL_TIMEOUT_MS'),
    maxBatchSize: positiveSafeInteger(env.HGW_STREAM_PRINCIPAL_RENEWAL_MAX_BATCH, 64, 'HGW_STREAM_PRINCIPAL_RENEWAL_MAX_BATCH'),
  }
  if (streamPrincipalRenewal.maxBatchSize > 1024) throw new Error('HGW_STREAM_PRINCIPAL_RENEWAL_MAX_BATCH must not exceed 1024')
  const upstreamTimeoutMs = timerDelay(
    env.HGW_UPSTREAM_TIMEOUT_MS,
    DEFAULT_UPSTREAM_TIMEOUT_MS,
    'HGW_UPSTREAM_TIMEOUT_MS',
  )
  const keepAliveTimeoutMs = timerDelay(
    env.HGW_KEEPALIVE_TIMEOUT_MS,
    DEFAULT_KEEPALIVE_TIMEOUT_MS,
    'HGW_KEEPALIVE_TIMEOUT_MS',
  )
  const runtimeRequestTimeoutMs = timerDelay(env.HGW_RUNTIME_REQUEST_TIMEOUT_MS, 5000, 'HGW_RUNTIME_REQUEST_TIMEOUT_MS')
  const documentOverviewDeadlineMs = timerDelay(env.HGW_DOCUMENT_OVERVIEW_DEADLINE_MS, 1200, 'HGW_DOCUMENT_OVERVIEW_DEADLINE_MS')
  const runtimeCleanupTimeoutMs = timerDelay(env.HGW_RUNTIME_CLEANUP_TIMEOUT_MS, 30000, 'HGW_RUNTIME_CLEANUP_TIMEOUT_MS')
  if (runtimeCleanupTimeoutMs <= runtimeRequestTimeoutMs) throw new Error('HGW_RUNTIME_CLEANUP_TIMEOUT_MS must exceed HGW_RUNTIME_REQUEST_TIMEOUT_MS')
  const runtimeBrowserReadyTimeoutMs = timerDelay(env.HGW_RUNTIME_BROWSER_READY_TIMEOUT_MS, 15000, 'HGW_RUNTIME_BROWSER_READY_TIMEOUT_MS')
  const runtimeBrowserStreamTimeoutMs = timerDelay(env.HGW_RUNTIME_BROWSER_STREAM_TIMEOUT_MS, 3000, 'HGW_RUNTIME_BROWSER_STREAM_TIMEOUT_MS')
  const runtimeBrowserRpcTimeoutMs = timerDelay(env.HGW_RUNTIME_BROWSER_RPC_TIMEOUT_MS, 30000, 'HGW_RUNTIME_BROWSER_RPC_TIMEOUT_MS')
  const historyMessages = env.HGW_RUNTIME_PREPARED_HISTORY_MESSAGES
  const runtimePreparedHistoryMessages = historyMessages === undefined ? undefined
    : positiveSafeInteger(historyMessages, 1, 'HGW_RUNTIME_PREPARED_HISTORY_MESSAGES')
  const upstreamResponseLimitBytes = positiveSafeInteger(
    env.HGW_UPSTREAM_RESPONSE_LIMIT_BYTES,
    DEFAULT_UPSTREAM_RESPONSE_LIMIT_BYTES,
    'HGW_UPSTREAM_RESPONSE_LIMIT_BYTES',
  )
  const runtimeLogCapBytes = positiveSafeInteger(
    env.HGW_RUNTIME_LOG_CAP_BYTES,
    DEFAULT_RUNTIME_LOG_CAP_BYTES,
    'HGW_RUNTIME_LOG_CAP_BYTES',
  )
  const performanceFlag = env.HGW_PERFORMANCE_ENABLED ?? 'true'
  if (performanceFlag !== 'true' && performanceFlag !== 'false') throw new Error('HGW_PERFORMANCE_ENABLED must be true or false')
  const performanceEnabled = performanceFlag === 'true'
  const browserSample = env.HGW_BROWSER_PERFORMANCE_SAMPLE_PERCENT ?? '1'
  if (!/^(?:0|[1-9][0-9]?|100)$/u.test(browserSample)) {
    throw new Error('HGW_BROWSER_PERFORMANCE_SAMPLE_PERCENT must be an integer from 0 to 100')
  }
  const browserPerformanceSamplePercent = performanceEnabled ? Number(browserSample) : 0
  const performanceOperationSamples = positiveSafeInteger(env.HGW_PERFORMANCE_OPERATION_SAMPLES,256,'HGW_PERFORMANCE_OPERATION_SAMPLES')
  if (performanceOperationSamples>4096) throw new Error('HGW_PERFORMANCE_OPERATION_SAMPLES must not exceed 4096')
  const runtimeCapacity: RuntimeCapacityConfig = {
    maxStarting: positiveSafeInteger(env.HGW_RUNTIME_MAX_STARTING, 2, 'HGW_RUNTIME_MAX_STARTING'),
    maxResident: env.HGW_RUNTIME_MAX_RESIDENT === undefined || env.HGW_RUNTIME_MAX_RESIDENT === '0' ? 0 : positiveSafeInteger(env.HGW_RUNTIME_MAX_RESIDENT, 1, 'HGW_RUNTIME_MAX_RESIDENT'),
    maxQueued: positiveSafeInteger(env.HGW_RUNTIME_MAX_QUEUED, 32, 'HGW_RUNTIME_MAX_QUEUED'),
    maxQueueWaitMs: timerDelay(env.HGW_RUNTIME_QUEUE_WAIT_MS, 30_000, 'HGW_RUNTIME_QUEUE_WAIT_MS'),
  }
  const runtimeCatalog = {
    pageSize: positiveSafeInteger(env.HGW_RUNTIME_CATALOG_PAGE_SIZE, 50, 'HGW_RUNTIME_CATALOG_PAGE_SIZE'),
    maxBytes: positiveSafeInteger(env.HGW_RUNTIME_CATALOG_MAX_BYTES, 131072, 'HGW_RUNTIME_CATALOG_MAX_BYTES'),
  }
  if (runtimeCatalog.pageSize > 200 || runtimeCatalog.maxBytes < 512) {
    throw new Error('Runtime catalog page size must be within 1..200 and its byte budget must be at least 512')
  }
  const recoveryInspection = {
    maxRows: positiveSafeInteger(env.HGW_RECOVERY_INSPECTION_MAX_ROWS, 100000, 'HGW_RECOVERY_INSPECTION_MAX_ROWS'),
    maxBytes: positiveSafeInteger(env.HGW_RECOVERY_INSPECTION_MAX_BYTES, 64 << 20, 'HGW_RECOVERY_INSPECTION_MAX_BYTES'),
    pageSize: positiveSafeInteger(env.HGW_RECOVERY_REVIEW_PAGE_SIZE, 50, 'HGW_RECOVERY_REVIEW_PAGE_SIZE'),
  }
  if (recoveryInspection.pageSize > 200) throw new Error('HGW_RECOVERY_REVIEW_PAGE_SIZE must not exceed 200')
  const nodeAccess = {
    enrollmentTtlMs: timerDelay(env.HGW_NODE_ENROLLMENT_TTL_MS, 600_000, 'HGW_NODE_ENROLLMENT_TTL_MS'),
    leaseMs: timerDelay(env.HGW_NODE_AGENT_LEASE_MS, 30_000, 'HGW_NODE_AGENT_LEASE_MS'),
    heartbeatMs: timerDelay(env.HGW_NODE_AGENT_HEARTBEAT_MS, 5_000, 'HGW_NODE_AGENT_HEARTBEAT_MS'),
    maxInFlight: positiveSafeInteger(env.HGW_NODE_CONTROL_MAX_INFLIGHT, 16, 'HGW_NODE_CONTROL_MAX_INFLIGHT'),
  }
  if (nodeAccess.leaseMs < nodeAccess.heartbeatMs * 3) throw new Error('HGW_NODE_AGENT_LEASE_MS must allow at least three heartbeat intervals')
  if (runtimeCapacity.maxResident !== 0 && runtimeCapacity.maxStarting > runtimeCapacity.maxResident) throw new Error('HGW_RUNTIME_MAX_STARTING must not exceed HGW_RUNTIME_MAX_RESIDENT')
  const resourceBudget: NodeResourceBudgetConfig = {
    sampleMs: timerDelay(env.HGW_RESOURCE_SAMPLE_MS, 500, 'HGW_RESOURCE_SAMPLE_MS'),
    staleMs: timerDelay(env.HGW_RESOURCE_STALE_MS, 2000, 'HGW_RESOURCE_STALE_MS'),
    cpuTarget: positiveSafeInteger(env.HGW_RESOURCE_CPU_TARGET_PERCENT, 85, 'HGW_RESOURCE_CPU_TARGET_PERCENT') / 100,
    eventLoopTargetMs: timerDelay(env.HGW_RESOURCE_EVENT_LOOP_TARGET_MS, 100, 'HGW_RESOURCE_EVENT_LOOP_TARGET_MS'),
    linuxMemoryReserveRatio: positiveSafeInteger(env.HGW_RESOURCE_MEMORY_RESERVE_PERCENT, 10, 'HGW_RESOURCE_MEMORY_RESERVE_PERCENT') / 100,
    maxQueued: positiveSafeInteger(env.HGW_RESOURCE_MAX_QUEUED, 256, 'HGW_RESOURCE_MAX_QUEUED'),
    maxQueuedPerUser: positiveSafeInteger(env.HGW_RESOURCE_MAX_QUEUED_PER_USER, 32, 'HGW_RESOURCE_MAX_QUEUED_PER_USER'),
    maxQueuedPerProject: positiveSafeInteger(env.HGW_RESOURCE_MAX_QUEUED_PER_PROJECT, 64, 'HGW_RESOURCE_MAX_QUEUED_PER_PROJECT'),
    maxQueuedBytes: positiveSafeInteger(env.HGW_RESOURCE_MAX_QUEUED_BYTES, 1024 * 1024, 'HGW_RESOURCE_MAX_QUEUED_BYTES'),
    maxWaitMs: timerDelay(env.HGW_RESOURCE_QUEUE_WAIT_MS, 30_000, 'HGW_RESOURCE_QUEUE_WAIT_MS'),
  }
  if (resourceBudget.cpuTarget > 1 || resourceBudget.linuxMemoryReserveRatio > 1 || resourceBudget.staleMs <= resourceBudget.sampleMs) throw new Error('resource pressure thresholds or freshness interval are invalid')
  if (resourceBudget.maxQueuedPerUser > resourceBudget.maxQueued || resourceBudget.maxQueuedPerProject > resourceBudget.maxQueued) {
    throw new Error('HGW_RESOURCE_MAX_QUEUED_PER_USER and HGW_RESOURCE_MAX_QUEUED_PER_PROJECT must not exceed HGW_RESOURCE_MAX_QUEUED')
  }
  const databaseMaxConnections = positiveSafeInteger(env.HGW_DATABASE_MAX_CONNECTIONS, 20, 'HGW_DATABASE_MAX_CONNECTIONS')
  const databaseMinConnections = (() => {
    const raw = env.HGW_DATABASE_MIN_CONNECTIONS
    if (raw === undefined) return Math.min(4, databaseMaxConnections)
    const resolved = Number(raw)
    if (!Number.isSafeInteger(resolved) || resolved < 0) throw new Error('HGW_DATABASE_MIN_CONNECTIONS must be a non-negative safe integer')
    return resolved
  })()
  if (databaseMinConnections > databaseMaxConnections) throw new Error('HGW_DATABASE_MIN_CONNECTIONS must not exceed HGW_DATABASE_MAX_CONNECTIONS')
  const idleTimeoutMs = positiveSafeInteger(env.HGW_IDLE_TIMEOUT_MS, 30 * 60 * 1000, 'HGW_IDLE_TIMEOUT_MS')
  const readinessTimeoutMs = timerDelay(env.HGW_READINESS_TIMEOUT_MS, 30 * 1000, 'HGW_READINESS_TIMEOUT_MS')
  const drainRuntimesOnShutdown = (() => {
    const value = env.HGW_DRAIN_RUNTIMES_ON_SHUTDOWN ?? 'false'
    if (value !== 'true' && value !== 'false') throw new Error('HGW_DRAIN_RUNTIMES_ON_SHUTDOWN must be true or false')
    return value === 'true'
  })()
  const runtimeDrainTimeoutMs = timerDelay(env.HGW_RUNTIME_DRAIN_TIMEOUT_MS, 60_000, 'HGW_RUNTIME_DRAIN_TIMEOUT_MS')
  const localRuntimeShutdownGraceMs = timerDelay(env.HGW_LOCAL_RUNTIME_SHUTDOWN_GRACE_MS, 15_000, 'HGW_LOCAL_RUNTIME_SHUTDOWN_GRACE_MS')
  if (localRuntimeShutdownGraceMs > 86_400_000) throw new Error('HGW_LOCAL_RUNTIME_SHUTDOWN_GRACE_MS must not exceed 86400000')
  const reconcile = {
    enabled: (() => {
      const value = env.HGW_RECONCILE ?? 'on'
      if (value !== 'on' && value !== 'off') throw new Error('HGW_RECONCILE must be on or off')
      return value === 'on'
    })(),
    warmWindowMs: positiveSafeInteger(env.HGW_RECONCILE_WARM_WINDOW_MS, 7 * 24 * 3600 * 1000, 'HGW_RECONCILE_WARM_WINDOW_MS'),
    backoffBaseMs: positiveSafeInteger(env.HGW_RECONCILE_BACKOFF_BASE_MS, 60_000, 'HGW_RECONCILE_BACKOFF_BASE_MS'),
    backoffMaxMs: positiveSafeInteger(env.HGW_RECONCILE_BACKOFF_MAX_MS, 30 * 60_000, 'HGW_RECONCILE_BACKOFF_MAX_MS'),
    stableMs: positiveSafeInteger(env.HGW_RECONCILE_STABLE_MS, 10 * 60_000, 'HGW_RECONCILE_STABLE_MS'),
  }
  const systemdCommandTimeoutMs = timerDelay(env.HGW_SYSTEMD_COMMAND_TIMEOUT_MS, 120_000, 'HGW_SYSTEMD_COMMAND_TIMEOUT_MS')
  const sessionTtlMs = positiveSafeInteger(env.HGW_SESSION_TTL_MS, 7 * 24 * 3600 * 1000, 'HGW_SESSION_TTL_MS')
  const sessionAbsoluteTtlMs = positiveSafeInteger(
    env.HGW_SESSION_ABS_TTL_MS,
    30 * 24 * 3600 * 1000,
    'HGW_SESSION_ABS_TTL_MS',
  )
  const sessionRenewIntervalMs = (() => {
    const raw = env.HGW_SESSION_RENEW_INTERVAL_MS
    if (raw === undefined) return 30_000
    const resolved = Number(raw)
    if (!Number.isSafeInteger(resolved) || resolved < 0 || resolved > MAX_TIMER_DELAY_MS) {
      throw new Error('HGW_SESSION_RENEW_INTERVAL_MS must be a non-negative safe integer within timer range')
    }
    return resolved
  })()
  if (sessionAbsoluteTtlMs < sessionTtlMs) {
    throw new Error('HGW_SESSION_ABS_TTL_MS must be at least HGW_SESSION_TTL_MS')
  }
  const desktop = {
    grantTtlMs: positiveSafeInteger(
      env.HGW_DESKTOP_GRANT_TTL_MS, DEFAULT_DESKTOP_COORDINATOR_CONFIG.grantTtlMs, 'HGW_DESKTOP_GRANT_TTL_MS'),
    stoppingTtlMs: positiveSafeInteger(
      env.HGW_DESKTOP_STOPPING_TTL_MS, DEFAULT_DESKTOP_COORDINATOR_CONFIG.stoppingTtlMs, 'HGW_DESKTOP_STOPPING_TTL_MS'),
    queueTtlMs: positiveSafeInteger(
      env.HGW_DESKTOP_QUEUE_TTL_MS, DEFAULT_DESKTOP_COORDINATOR_CONFIG.queueTtlMs, 'HGW_DESKTOP_QUEUE_TTL_MS'),
    queueCapacity: positiveSafeInteger(
      env.HGW_DESKTOP_QUEUE_CAPACITY, DEFAULT_DESKTOP_COORDINATOR_CONFIG.queueCapacity, 'HGW_DESKTOP_QUEUE_CAPACITY'),
    idleTtlMs: timerDelay(env.HGW_DESKTOP_IDLE_TTL_MS, DEFAULT_DESKTOP_COORDINATOR_CONFIG.idleTtlMs, 'HGW_DESKTOP_IDLE_TTL_MS'),
  }
  const desktopId = env.HGW_DESKTOP_ID?.trim()
  if (desktopId !== undefined && (desktopId === '' || desktopId.length > 256 || /[\u0000-\u001f\u007f]/u.test(desktopId))) {
    throw new Error('HGW_DESKTOP_ID must be 1–256 characters without control characters')
  }
  if (env.HGW_VERIFICATION_HOSTS !== undefined && !['on', 'off'].includes(env.HGW_VERIFICATION_HOSTS)) {
    throw new Error('HGW_VERIFICATION_HOSTS must be on or off')
  }
  const verificationPackage = env.HGW_VERIFICATION_HOSTS === 'on'
    ? join(releaseRoot ?? dshRepoRoot, 'packages/experimental/tool-verify-host') : undefined
  let windowConfig: GatewayConfig['windowDriver']
  if (env.HGW_CUA_WINDOW !== undefined) {
    if (!desktopId || [env.HGW_DESKTOP_DRIVER_PACKAGE, env.HGW_DESKTOP_DRIVER_COMMAND, env.HGW_DESKTOP_DRIVER_ARGS].some(value => value !== undefined)) {
      throw new Error('HGW_CUA_WINDOW needs HGW_DESKTOP_ID and exclusive use of the desktop driver slot')
    }
    try { windowConfig = windowDriver.parse(JSON.parse(env.HGW_CUA_WINDOW)) }
    catch { throw new Error('Invalid HGW_CUA_WINDOW helper, SHA-256, application pins or preview flag') }
  }
  const driverPath = windowConfig ? 'packages/experimental/cua-window' : 'packages/experimental/computer-use-cua-driver-mcp'
  const releaseDesktopDriverPackage = releaseRoot === undefined
    ? undefined
    : join(releaseRoot, driverPath)
  if (releaseDesktopDriverPackage !== undefined && env.HGW_DESKTOP_DRIVER_PACKAGE !== undefined) {
    requireReleasePath(env.HGW_DESKTOP_DRIVER_PACKAGE, releaseDesktopDriverPackage, 'HGW_DESKTOP_DRIVER_PACKAGE')
  }
  const desktopDriverPackage = releaseDesktopDriverPackage
    ?? normalizedAbsolutePath(env.HGW_DESKTOP_DRIVER_PACKAGE
      ?? join(dshRepoRoot, driverPath))
  if (!hostPath.isAbsolute(desktopDriverPackage)) {
    throw new Error('HGW_DESKTOP_DRIVER_PACKAGE must be an absolute path')
  }
  const desktopDriverCommand = env.HGW_DESKTOP_DRIVER_COMMAND?.trim()
  if (desktopDriverCommand !== undefined && (desktopDriverCommand === '' || /[\u0000-\u001f\u007f]/u.test(desktopDriverCommand))) {
    throw new Error('HGW_DESKTOP_DRIVER_COMMAND must be a non-empty executable name or path without control characters')
  }
  const desktopDriverArgs = env.HGW_DESKTOP_DRIVER_ARGS === undefined ? undefined : parseDesktopDriverArgs(env.HGW_DESKTOP_DRIVER_ARGS)
  if (env.HGW_DESKTOP_PREVIEW !== undefined && !['on', 'off'].includes(env.HGW_DESKTOP_PREVIEW)) {
    throw new Error('HGW_DESKTOP_PREVIEW must be on or off')
  }
  const stewardEnabled = env.HGW_STEWARD === 'on'
  const stewardRoot = normalizedAbsolutePath(env.HGW_STEWARD_ROOT ?? join(homedir(), 'harness-steward'))
  const stewardWorkspacePath = normalizedAbsolutePath(env.HGW_STEWARD_WORKSPACE ?? join(stewardRoot, 'workspace'))
  const stewardSourcePath = env.HGW_STEWARD_SOURCE === undefined || env.HGW_STEWARD_SOURCE === ''
    ? '' : projectDirectoryPath(env.HGW_STEWARD_SOURCE, 'HGW_STEWARD_SOURCE')
  const projectReservedRoots = resolveProjectReservations(
    projectReservationPaths(env.HGW_PROJECT_RESERVED_ROOTS), stewardSourcePath,
    [stewardRoot, stewardWorkspacePath, projectsRoot, userProjectsRoot],
    launcher === 'systemd' ? configuredProjectPathRoots : [],
  )
  const stewardReadRoots = env.HGW_STEWARD_READ_ROOTS === undefined ? [] : parseStewardReadRoots(env.HGW_STEWARD_READ_ROOTS)
  const stewardReaderFile = env.HGW_STEWARD_READ_DATABASE_URL_FILE?.trim()
  if (stewardReaderFile !== undefined && (!hostPath.isAbsolute(stewardReaderFile)
    || [...workspaceRoots, ...stewardReadRoots, stewardRoot, releaseRoot === undefined ? dshRepoRoot : hostPath.dirname(releaseRoot)]
      .some(root => pathsOverlap(root, stewardReaderFile)))) {
    throw new Error('HGW_STEWARD_READ_DATABASE_URL_FILE must be absolute and outside Runtime workspace and read roots')
  }
  const releaseStewardToolsPackage = releaseRoot === undefined
    ? undefined
    : join(releaseRoot, 'plugins/dsh-steward-tools')
  if (releaseStewardToolsPackage !== undefined && env.HGW_STEWARD_TOOLS_PACKAGE !== undefined) {
    requireReleasePath(env.HGW_STEWARD_TOOLS_PACKAGE, releaseStewardToolsPackage, 'HGW_STEWARD_TOOLS_PACKAGE')
  }
  const stewardRuntimeUser = env.HGW_STEWARD_RUNTIME_USER ?? projectRuntimeUser
  if (stewardEnabled) {
    if (!hostPath.isAbsolute(stewardRoot) || stewardRoot === '/') {
      throw new Error('HGW_STEWARD_ROOT must be an absolute path')
    }
    if (!strictlyNestedPath(stewardRoot, stewardWorkspacePath)) {
      throw new Error('HGW_STEWARD_WORKSPACE must be a strict descendant of HGW_STEWARD_ROOT')
    }
    if (pathsOverlap(stewardRoot, usersRoot) || pathsOverlap(stewardRoot, projectRuntimesRoot)
      || pathsOverlap(stewardRoot, userProjectsRoot) || pathsOverlap(stewardRoot, projectsRoot)
      || pathsOverlap(stewardRoot, gatewayDir) || pathsOverlap(stewardRoot, principalKeyDir)
      || pathsOverlap(stewardRoot, runtimeCredentialDir)) {
      throw new Error('HGW_STEWARD_ROOT overlaps a reserved Gateway directory')
    }
    if (!SYSTEMD_ACCOUNT_RE.test(stewardRuntimeUser) || stewardRuntimeUser === 'root') {
      throw new Error('HGW_STEWARD_RUNTIME_USER is not a valid systemd account')
    }
    // ensureSteward seeds `name·nodeName` through normalizeProjectName; a
    // combination that can never normalize must fail here, not at first boot.
    const seedName = `${env.HGW_STEWARD_PROJECT_NAME ?? '维护中枢'}·${env.HGW_COMPUTE_NODE_NAME ?? 'local'}`.trim()
    if (seedName === '' || seedName === '.' || seedName === '..' || seedName.length > 120
      || /[\\/\u0000-\u001f\u007f]/u.test(seedName)) {
      throw new Error('HGW_STEWARD_PROJECT_NAME and HGW_COMPUTE_NODE_NAME must combine into one valid project name')
    }
  }
  const memoryMax = systemdMemoryValue(env.HGW_MEMORY_MAX ?? '1G', 'HGW_MEMORY_MAX')
  const cpuQuota = systemdCpuValue(env.HGW_CPU_QUOTA ?? '100%', 'HGW_CPU_QUOTA')
  const systemdUnitDir = env.HGW_SYSTEMD_UNIT_DIR ?? '/etc/systemd/system'
  if (launcher === 'systemd' && (!systemdUnitDir.startsWith('/') || /[\u0000-\u001f\u007f:]/u.test(systemdUnitDir))) {
    throw new Error('HGW_SYSTEMD_UNIT_DIR must be an absolute path without control or colon characters')
  }
  const systemdProjectSupervisor = env.HGW_SYSTEMD_PROJECT_SUPERVISOR ?? DEFAULT_SYSTEMD_PROJECT_SUPERVISOR
  if (launcher === 'systemd' && (systemdProjectSupervisor === '/' || !posix.isAbsolute(systemdProjectSupervisor)
    || posix.normalize(systemdProjectSupervisor) !== systemdProjectSupervisor || systemdProjectSupervisor.endsWith('/')
    || /[\u0000-\u001f\u007f:%]/u.test(systemdProjectSupervisor))) {
    throw new Error('HGW_SYSTEMD_PROJECT_SUPERVISOR must be a canonical absolute executable path')
  }
  const progressModel = env.HGW_PROGRESS_MODEL
  if (progressModel !== undefined && !/^\S+\/\S+$/u.test(progressModel)) {
    throw new Error('HGW_PROGRESS_MODEL must be a route id in provider/model form')
  }
  const progress: ProgressConfig = {
    enabled: env.HGW_PROGRESS !== 'off',
    ...(progressModel === undefined ? {} : { model: progressModel }),
    minActivity: positiveSafeInteger(
      env.HGW_PROGRESS_MIN_ACTIVITY, DEFAULT_PROGRESS_CONFIG.minActivity, 'HGW_PROGRESS_MIN_ACTIVITY'),
    idleMs: timerDelay(env.HGW_PROGRESS_IDLE_MS, DEFAULT_PROGRESS_CONFIG.idleMs, 'HGW_PROGRESS_IDLE_MS'),
    intervalMs: timerDelay(
      env.HGW_PROGRESS_INTERVAL_MS, DEFAULT_PROGRESS_CONFIG.intervalMs, 'HGW_PROGRESS_INTERVAL_MS'),
    materialWindowDays: positiveSafeInteger(
      env.HGW_PROGRESS_MATERIAL_WINDOW_DAYS, DEFAULT_PROGRESS_CONFIG.materialWindowDays, 'HGW_PROGRESS_MATERIAL_WINDOW_DAYS'),
    maxMaterialRows: positiveSafeInteger(
      env.HGW_PROGRESS_MAX_MATERIAL_ROWS, DEFAULT_PROGRESS_CONFIG.maxMaterialRows, 'HGW_PROGRESS_MAX_MATERIAL_ROWS'),
    maxAssistantRows: positiveSafeInteger(
      env.HGW_PROGRESS_MAX_ASSISTANT_ROWS, DEFAULT_PROGRESS_CONFIG.maxAssistantRows, 'HGW_PROGRESS_MAX_ASSISTANT_ROWS'),
    maxItemsPerSection: positiveSafeInteger(
      env.HGW_PROGRESS_MAX_ITEMS, DEFAULT_PROGRESS_CONFIG.maxItemsPerSection, 'HGW_PROGRESS_MAX_ITEMS'),
    maxOutputTokens: positiveSafeInteger(
      env.HGW_PROGRESS_MAX_OUTPUT_TOKENS, DEFAULT_PROGRESS_CONFIG.maxOutputTokens, 'HGW_PROGRESS_MAX_OUTPUT_TOKENS'),
    requestTimeoutMs: timerDelay(
      env.HGW_PROGRESS_TIMEOUT_MS, DEFAULT_PROGRESS_CONFIG.requestTimeoutMs, 'HGW_PROGRESS_TIMEOUT_MS'),
    maxResponseBytes: positiveSafeInteger(
      env.HGW_PROGRESS_RESPONSE_LIMIT_BYTES, DEFAULT_PROGRESS_CONFIG.maxResponseBytes, 'HGW_PROGRESS_RESPONSE_LIMIT_BYTES'),
    usageReplayBatchSize: positiveSafeInteger(
      env.HGW_PROGRESS_USAGE_REPLAY_BATCH, DEFAULT_PROGRESS_CONFIG.usageReplayBatchSize, 'HGW_PROGRESS_USAGE_REPLAY_BATCH'),
    leaseMs: timerDelay(env.HGW_PROGRESS_LEASE_MS, DEFAULT_PROGRESS_CONFIG.leaseMs, 'HGW_PROGRESS_LEASE_MS'),
    sweepMaxProjects: positiveSafeInteger(
      env.HGW_PROGRESS_SWEEP_MAX, DEFAULT_PROGRESS_CONFIG.sweepMaxProjects, 'HGW_PROGRESS_SWEEP_MAX'),
    sweepMs: timerDelay(env.HGW_PROGRESS_SWEEP_MS, DEFAULT_PROGRESS_CONFIG.sweepMs, 'HGW_PROGRESS_SWEEP_MS'),
  }
  return {
    projectPluginMarketIndexes: approvedProjectUrls(env.HGW_PLUGIN_MARKET_INDEXES, 'index'),
    ...env.HGW_PLUGIN_INSTALL_SOURCES === undefined ? {} : { pluginInstallSources: env.HGW_PLUGIN_INSTALL_SOURCES },
    trustedProjectWebProxyOrigins: approvedProjectUrls(env.HGW_TRUSTED_PROJECT_WEB_PROXY_ORIGINS, 'proxy'),
    releaseRoot,
    releaseId: releaseRoot === undefined ? undefined : basename(releaseRoot),
    port,
    ...(projectNameKeyFile === undefined ? {} : { projectNameKeyFile }),
    ...(nodeContent === undefined ? {} : { nodeContent }),
    organizationSlug: env.HGW_ORGANIZATION_SLUG ?? 'default',
    ...(env.HGW_INSTANCE_NAME?.trim() ? { instanceName: env.HGW_INSTANCE_NAME.trim() } : {}),
    computeNodeName: env.HGW_COMPUTE_NODE_NAME ?? 'local',
    intakePort,
    usageTimeZone: env.HGW_USAGE_TIME_ZONE ?? 'Asia/Shanghai',
    publicOrigins,
    trustedProxies,
    usersRoot,
    projectRuntimesRoot,
    // The steward root joins the masked project path roots so ordinary
    // project units cannot see the maintenance workspace while the
    // privileged steward unit passes the same containment validation.
    projectPathRoots: stewardEnabled ? [...configuredProjectPathRoots, stewardRoot] : configuredProjectPathRoots,
    projectReservedRoots,
    userProjectsRoot,
    projectsRoot,
    projectRuntimeUser,
    principalKeyDir,
    principalAssertionTtlMs,
    streamPrincipalRenewal,
    upstreamTimeoutMs,
    artifactRefreshMs: timerDelay(env.HGW_ARTIFACT_REFRESH_MS, 5000, 'HGW_ARTIFACT_REFRESH_MS'),
    runtimeRequestTimeoutMs,
    modelDiscoveryTimeoutMs: timerDelay(env.HGW_MODEL_DISCOVERY_TIMEOUT_MS, 30_000, 'HGW_MODEL_DISCOVERY_TIMEOUT_MS'),
    documentOverviewDeadlineMs,
    runtimeCleanupTimeoutMs,
    runtimeBrowserReadyTimeoutMs,
    runtimeBrowserStreamTimeoutMs,
    runtimeBrowserRpcTimeoutMs,
    runtimePreparedHistoryMessages,
    keepAliveTimeoutMs,
    upstreamResponseLimitBytes,
    runtimeLogCapBytes,
    runtimeApiBodyLimitBytes,
    archiveRetentionDays,
    databaseStartupRetryInitialMs,
    databaseStartupRetryMaxMs,
    accessInvalidationPollMs: timerDelay(env.HGW_ACCESS_INVALIDATION_POLL_MS, 1_000, 'HGW_ACCESS_INVALIDATION_POLL_MS'),
    accessInvalidationHealthyPollMs: timerDelay(env.HGW_ACCESS_INVALIDATION_HEALTHY_POLL_MS, 15_000, 'HGW_ACCESS_INVALIDATION_HEALTHY_POLL_MS'),
    runtimeTokenCacheMs: timerDelay(env.HGW_RUNTIME_TOKEN_CACHE_MS, 2_000, 'HGW_RUNTIME_TOKEN_CACHE_MS'),
    nodeServiceIdentityCacheMs: timerDelay(env.HGW_NODE_SERVICE_IDENTITY_CACHE_MS, 5_000, 'HGW_NODE_SERVICE_IDENTITY_CACHE_MS'),
    runtimeAssetCacheMaxBytes: (() => {
      const raw = env.HGW_RUNTIME_ASSET_CACHE_MAX_BYTES
      if (raw === undefined) return 32 * 1024 * 1024
      const resolved = Number(raw)
      if (!Number.isSafeInteger(resolved) || resolved < 0) throw new Error('HGW_RUNTIME_ASSET_CACHE_MAX_BYTES must be a non-negative safe integer')
      return resolved
    })(),
    runtimePrepareWaitMs: (() => {
      const raw = env.HGW_RUNTIME_PREPARE_WAIT_MS
      if (raw === undefined) return 1_500
      const resolved = Number(raw)
      if (!Number.isSafeInteger(resolved) || resolved < 0 || resolved > 2_147_483_647) {
        throw new Error('HGW_RUNTIME_PREPARE_WAIT_MS must be a non-negative safe integer within timer range')
      }
      return resolved
    })(),
    executionWatchHeartbeatMs: timerDelay(env.HGW_EXECUTION_WATCH_HEARTBEAT_MS, DEFAULT_EXECUTION_WATCH_HEARTBEAT_MS, 'HGW_EXECUTION_WATCH_HEARTBEAT_MS'),
    runtimeCredentialDir,
    organizationModelCredentialKeyFile,
    webhookSecretKeyFile,
    tunnelCredentialKeyFile,
    tunnelStateDir,
    tunnelStartupTimeoutMs,
    tunnelCloseTimeoutMs,
    tunnelProbeIntervalMs,
    ...(cloudflaredBin === undefined ? {} : { cloudflaredBin }),
    bootstrapAdminPasswordFile,
    backupDir: env.HGW_BACKUP_DIR ?? join(stateRoot, 'backups'),
    remoteDesktopDir: env.HGW_REMOTE_DESKTOP_DIR ?? join(stateRoot, 'remote-desktop'),
    remoteDesktopEnabled: (() => {
      const value = env.HGW_REMOTE_DESKTOP ?? 'on'
      if (value !== 'on' && value !== 'off') throw new Error('HGW_REMOTE_DESKTOP must be on or off')
      return value === 'on'
    })(),
    browserProfiles: (() => {
      const enabledRaw = env.HGW_BROWSER_PROFILES ?? 'on'
      if (enabledRaw !== 'on' && enabledRaw !== 'off') throw new Error('HGW_BROWSER_PROFILES must be on or off')
      const temporaryIdleSeconds = positiveSafeInteger(env.HGW_TEMPORARY_BROWSER_IDLE_SECONDS, 300, 'HGW_TEMPORARY_BROWSER_IDLE_SECONDS')
      if (temporaryIdleSeconds < 60 || temporaryIdleSeconds > 86400) throw new Error('HGW_TEMPORARY_BROWSER_IDLE_SECONDS must be between 60 and 86400')
      const chromePath = env.HGW_BROWSER_CHROME_PATH?.trim()
      const camoucatPath = env.HGW_BROWSER_CAMOUCAT_PATH?.trim()
      const camoucatDockerDir = env.HGW_BROWSER_CAMOUCAT_DOCKER_DIR?.trim()
      const fpChromiumPath = env.HGW_BROWSER_FINGERPRINT_CHROMIUM_PATH?.trim()
      const backendRaw = (env.HGW_BROWSER_VNC_BACKEND ?? 'auto').trim()
      if (backendRaw !== 'auto' && backendRaw !== 'xvfb_native' && backendRaw !== 'docker_xvfb' && backendRaw !== 'native_headed') {
        throw new Error('HGW_BROWSER_VNC_BACKEND must be auto, xvfb_native, docker_xvfb, or native_headed')
      }
      const vncDockerImage = env.HGW_BROWSER_VNC_DOCKER_IMAGE?.trim() || 'coharness-browser-xvfb:poc'
      const nativeVncHost = env.HGW_BROWSER_NATIVE_VNC_HOST?.trim()
      const nativeVncPortRaw = env.HGW_BROWSER_NATIVE_VNC_PORT?.trim()
      const nativeVncPort = nativeVncPortRaw ? positiveSafeInteger(nativeVncPortRaw, 5900, 'HGW_BROWSER_NATIVE_VNC_PORT') : undefined
      const nativeVncPassword = env.HGW_BROWSER_NATIVE_VNC_PASSWORD?.trim()
      const mountRoots = (env.HGW_BROWSER_HOST_MOUNT_ROOTS ?? '')
        .split(process.platform === 'win32' ? ';' : ':')
        .map(s => s.trim())
        .filter(Boolean)
        .map(p => resolve(p))
      return {
        enabled: enabledRaw === 'on',
        temporaryIdleSeconds,
        profilesRoot: resolve(env.HGW_BROWSER_PROFILES_ROOT?.trim() || join(stateRoot, 'browser-profiles')),
        ...(chromePath ? { chromeExecutablePath: resolve(chromePath) } : {}),
        ...(camoucatPath ? { camoucatExecutablePath: resolve(camoucatPath) } : {}),
        ...(camoucatDockerDir ? { camoucatDockerDir: resolve(camoucatDockerDir) } : {}),
        ...(fpChromiumPath ? { fingerprintChromiumExecutablePath: resolve(fpChromiumPath) } : {}),
        vncDisplayBackend: backendRaw,
        vncDockerImage,
        ...(nativeVncHost ? { nativeVncHost } : {}),
        ...(nativeVncPort !== undefined ? { nativeVncPort } : {}),
        ...(nativeVncPassword ? { nativeVncPassword } : {}),
        hostMountAllowedRoots: mountRoots,
      }
    })(),
    projectQuestionsEnabled: (() => {
      const value = env.HGW_PROJECT_QUESTIONS ?? 'on'
      if (value !== 'on' && value !== 'off') throw new Error('HGW_PROJECT_QUESTIONS must be on or off')
      return value === 'on'
    })(),
    nodeConfigFile: resolve(env.HGW_NODE_CONFIG_FILE ?? join(stateRoot, 'node-config.json')),
    ...(env.HGW_DATABASE_URL_FILE === undefined || env.HGW_DATABASE_URL_FILE.trim() === '' ? {} : { databaseUrlFile: resolve(env.HGW_DATABASE_URL_FILE) }),
    configurationRevision,
    ...(env.HGW_MANAGED_DATA_APPROVAL_FILE === undefined ? {} : { managedDataApprovalFile: resolve(env.HGW_MANAGED_DATA_APPROVAL_FILE) }),
    pgDumpCommand: env.HGW_PGDUMP_COMMAND === undefined ? ['pg_dump'] : parseCommandLine(env.HGW_PGDUMP_COMMAND, 'HGW_PGDUMP_COMMAND'),
    pgRestoreCommand: env.HGW_PGRESTORE_COMMAND === undefined ? ['pg_restore'] : parseCommandLine(env.HGW_PGRESTORE_COMMAND, 'HGW_PGRESTORE_COMMAND'),
    ...(env.HGW_PSQL_COMMAND === undefined ? {} : { psqlCommand: parseCommandLine(env.HGW_PSQL_COMMAND, 'HGW_PSQL_COMMAND') }),
    pgConnectionCommand: env.HGW_PG_CONNECTION_COMMAND === undefined ? defaultPgConnectionCommand()
      : parseCommandLine(env.HGW_PG_CONNECTION_COMMAND, 'HGW_PG_CONNECTION_COMMAND'),
    pgConnectionTimeoutMs: timerDelay(env.HGW_PG_CONNECTION_TIMEOUT_MS, 30_000, 'HGW_PG_CONNECTION_TIMEOUT_MS'),
    nodeHeartbeatMs: timerDelay(env.HGW_NODE_HEARTBEAT_MS, 5_000, 'HGW_NODE_HEARTBEAT_MS'),
    nodeStaleMs: timerDelay(env.HGW_NODE_STALE_MS, 30_000, 'HGW_NODE_STALE_MS'),
    deployMigrationsDir: env.HGW_DEPLOY_MIGRATIONS_DIR ?? join(gatewayRoot, 'deploy/postgres/migrations'),
    stateRoot,
    nodeConnectionFile: resolve(env.HGW_NODE_CONNECTION_FILE ?? join(stateRoot, 'node-connection.json')),
    dshCommand,
    dshRepoRoot,
    instancePortBase,
    runtimeCapacity,
    draftHistory: {
      revisions: positiveSafeInteger(env.HGW_DRAFT_HISTORY_REVISIONS,defaultDraftHistoryLimits.revisions,'HGW_DRAFT_HISTORY_REVISIONS'),
      bytes: positiveSafeInteger(env.HGW_DRAFT_HISTORY_BYTES,defaultDraftHistoryLimits.bytes,'HGW_DRAFT_HISTORY_BYTES'),
    },
    runtimeCatalog,
    recoveryInspection,
    nodeAccess,
    nodeChannel: loadNodeChannelConfig(env),
    nodeService: loadNodeServiceConfig(env),
    deploymentContextRefreshMs: timerDelay(env.HGW_DEPLOYMENT_CONTEXT_REFRESH_MS, 30_000, 'HGW_DEPLOYMENT_CONTEXT_REFRESH_MS'),
    resourceBudget,
    performanceEnabled, performanceOperationSamples, browserPerformanceSamplePercent,
    performanceEventLoopResolutionMs: timerDelay(env.HGW_PERFORMANCE_EVENT_LOOP_RESOLUTION_MS, 20, 'HGW_PERFORMANCE_EVENT_LOOP_RESOLUTION_MS'),
    databaseMaxConnections,
    databaseMaxCheckoutQueue: positiveSafeInteger(env.HGW_DATABASE_MAX_CHECKOUT_QUEUE, 256, 'HGW_DATABASE_MAX_CHECKOUT_QUEUE'),
    databaseConnectionTimeoutMs: timerDelay(env.HGW_DATABASE_CONNECTION_TIMEOUT_MS, 5_000, 'HGW_DATABASE_CONNECTION_TIMEOUT_MS'),
    databaseMinConnections,
    databaseAdmissionMaxConnections: positiveSafeInteger(env.HGW_DATABASE_ADMISSION_MAX_CONNECTIONS, 4, 'HGW_DATABASE_ADMISSION_MAX_CONNECTIONS'),
    databaseControlMaxConnections: positiveSafeInteger(env.HGW_DATABASE_CONTROL_MAX_CONNECTIONS, 6, 'HGW_DATABASE_CONTROL_MAX_CONNECTIONS'),
    databaseControlMaxCheckoutQueue: positiveSafeInteger(env.HGW_DATABASE_CONTROL_MAX_CHECKOUT_QUEUE, 32, 'HGW_DATABASE_CONTROL_MAX_CHECKOUT_QUEUE'),
    idleTimeoutMs,
    readinessTimeoutMs,
    drainRuntimesOnShutdown,
    runtimeDrainTimeoutMs,
    localRuntimeShutdownGraceMs,
    reconcile,
    sessionTtlMs,
    sessionAbsoluteTtlMs,
    sessionRenewIntervalMs,
    loginAdmission: {
      maxActive: positiveSafeInteger(env.HGW_LOGIN_MAX_ACTIVE, 4, 'HGW_LOGIN_MAX_ACTIVE'),
      maxQueued: positiveSafeInteger(env.HGW_LOGIN_MAX_QUEUED, 32, 'HGW_LOGIN_MAX_QUEUED'),
    },
    secureCookies: publicOrigins.some(o => o.startsWith('https://')),
    launcher,
    ...(officeFontMetadataCacheDirectory === undefined ? {} : {
      officeFontMetadataCacheDirectory: normalizedAbsolutePath(officeFontMetadataCacheDirectory),
    }),
    memoryMax,
    cpuQuota,
    gatewayDir,
    systemdUnitDir,
    systemdCommandTimeoutMs,
    systemdProjectSupervisor,
    guardPatch,
    modelGovernancePackage: releaseModelGovernancePackage
      ?? env.HGW_MODEL_GOVERNANCE_PACKAGE
      ?? join(dshRepoRoot, 'plugins/dsh-model-governance'),
    defaultEnvFile: env.HGW_DEFAULT_ENV_FILE ?? '',
    fcmProjectId: env.HGW_FCM_PROJECT_ID?.trim() || undefined,
    fcmServiceAccountFile: env.HGW_FCM_SERVICE_ACCOUNT_FILE?.trim() || undefined,
    jpushAppKey,
    jpushMasterSecret,
    upEndpointAllowlist: upEndpointAllowlist !== undefined && upEndpointAllowlist.length > 0
      ? upEndpointAllowlist : undefined,
    pushMaxDevices,
    pushDeliveryTimeoutMs,
    pushDeliveryLeaseMs,
    desktop,
    desktopId,
    verificationPackage,
    windowDriver: windowConfig,
    desktopDriverPackage,
    desktopDriverCommand,
    desktopDriverArgs,
    desktopPreview: env.HGW_DESKTOP_PREVIEW === 'on',
    steward: {
      enabled: stewardEnabled,
      ...(env.HGW_STEWARD_RESCUE_URLS === undefined && env.HGW_STEWARD_RESCUE_CONSOLE_URL === undefined
        ? {} : { rescueUrls: parseStewardRescueUrls(env.HGW_STEWARD_RESCUE_URLS, env.HGW_STEWARD_RESCUE_CONSOLE_URL) }),
      ...stewardReaderFile === undefined ? {} : { readerDatabaseUrlFile: stewardReaderFile },
      projectName: env.HGW_STEWARD_PROJECT_NAME ?? '维护中枢',
      root: stewardRoot,
      workspacePath: stewardWorkspacePath,
      sourcePath: stewardSourcePath,
      prepareTimeoutMs: timerDelay(env.HGW_STEWARD_PREPARE_TIMEOUT_MS, 60_000, 'HGW_STEWARD_PREPARE_TIMEOUT_MS'),
      prepareKillGraceMs: timerDelay(env.HGW_STEWARD_PREPARE_KILL_GRACE_MS, 1000, 'HGW_STEWARD_PREPARE_KILL_GRACE_MS'),
      toolsPackage: releaseStewardToolsPackage
        ?? env.HGW_STEWARD_TOOLS_PACKAGE
        ?? join(dshRepoRoot, 'plugins/dsh-steward-tools'),
      readRoots: stewardReadRoots,
      runtimeUser: stewardRuntimeUser,
    },
    progress,
  }
}
