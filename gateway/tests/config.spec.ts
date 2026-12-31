import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, parse, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DATABASE_STARTUP_RETRY_INITIAL_MS,
  DEFAULT_DATABASE_STARTUP_RETRY_MAX_MS,
  DEFAULT_RUNTIME_API_BODY_LIMIT_BYTES,
  MAX_TIMER_DELAY_MS,
  loadConfig,
} from '../src/config.ts'

describe('loadConfig', () => {
  it('binds the separate console address only to its primary node while keeping the discovery map readable by older releases', () => {
    const first = '10000000-0000-4000-8000-000000000001', second = '10000000-0000-4000-8000-000000000002'
    const publicUrl = 'https://primary.example/', fallbackUrl = 'https://backup.example/', consoleUrl = publicUrl + 'console/'
    const nodes = { [first]: { publicUrl, fallbackUrl }, [second]: 'https://other.example/' }
    const env = { HGW_STEWARD_RESCUE_URLS: JSON.stringify(nodes), HGW_STEWARD_RESCUE_CONSOLE_URL: consoleUrl }
    const expected = [[first, { publicUrl, fallbackUrl, consoleUrl }], [second, { publicUrl: nodes[second] }]]
    expect(Array.from(loadConfig(env).steward.rescueUrls!)).toEqual(expected)
    const embedded = { ...nodes, [first]: { publicUrl, fallbackUrl, consoleUrl } }
    expect(Array.from(loadConfig({ ...env, HGW_STEWARD_RESCUE_URLS: JSON.stringify(embedded) }).steward.rescueUrls!)).toEqual(expected)
    for (const value of [fallbackUrl + 'console/', publicUrl, consoleUrl + '?token=secret', 'http://primary.example/console/', 'https://unlisted.example/console/']) {
      expect(() => loadConfig({ ...env, HGW_STEWARD_RESCUE_CONSOLE_URL: value })).toThrow('HGW_STEWARD_RESCUE_CONSOLE_URL')
    }
    expect(() => loadConfig({ HGW_STEWARD_RESCUE_CONSOLE_URL: consoleUrl })).toThrow('HGW_STEWARD_RESCUE_CONSOLE_URL')
    expect(() => loadConfig({ ...env, HGW_STEWARD_RESCUE_URLS: JSON.stringify(embedded),
      HGW_STEWARD_RESCUE_CONSOLE_URL: nodes[second] + 'console/' })).toThrow('one rescue console')
  })

  it('keeps domain resolution delegation scoped to exact operator-approved proxy origins', () => {
    expect(loadConfig({}).trustedProjectWebProxyOrigins).toEqual([])
    expect(loadConfig({ HGW_TRUSTED_PROJECT_WEB_PROXY_ORIGINS: '["https://EDGE.example:3128/", "http://proxy.example"]' })
      .trustedProjectWebProxyOrigins).toEqual(['https://edge.example:3128', 'http://proxy.example'])
    for (const value of ['{}', '["https://edge.example/path"]', '["https://edge.example/?"]',
      '["https://fixture@edge.example"]', '["https://edge.example", "https://edge.example/"]']) {
      expect(() => loadConfig({ HGW_TRUSTED_PROJECT_WEB_PROXY_ORIGINS: value })).toThrow('HGW_TRUSTED_PROJECT_WEB_PROXY_ORIGINS')
    }
  })

  it('takes canonical market index approvals from the operator configuration', () => {
    expect(loadConfig({}).projectPluginMarketIndexes).toEqual([])
    expect(loadConfig({ HGW_PLUGIN_MARKET_INDEXES: '["https://MARKET.example/index.json", "http://mirror.example:8080/"]' })
      .projectPluginMarketIndexes).toEqual(['https://market.example/index.json', 'http://mirror.example:8080/'])
    for (const value of ['{}', '[false]', '["file:///mirror"]', '["https://market.example/#"]',
      '["https://ACCOUNT@market.example/"]', '["https://market.example", "https://market.example/"]']) {
      expect(() => loadConfig({ HGW_PLUGIN_MARKET_INDEXES: value })).toThrow('HGW_PLUGIN_MARKET_INDEXES')
    }
  })

  it('leaves prepared history uncapped by default and validates a node override', () => {
    expect(loadConfig({}).runtimePreparedHistoryMessages).toBeUndefined()
    expect(loadConfig({ HGW_RUNTIME_PREPARED_HISTORY_MESSAGES: '2' }).runtimePreparedHistoryMessages).toBe(2)
    for (const value of ['0', '-1', '1.5', 'invalid', String(Number.MAX_SAFE_INTEGER + 1)]) {
      expect(() => loadConfig({ HGW_RUNTIME_PREPARED_HISTORY_MESSAGES: value })).toThrow('HGW_RUNTIME_PREPARED_HISTORY_MESSAGES')
    }
  })
  it('bounds recovery inspection and review pages independently of backup installation', () => {
    expect(loadConfig({}).recoveryInspection).toEqual({ maxRows: 100000, maxBytes: 64 << 20, pageSize: 50 })
    expect(loadConfig({ HGW_RECOVERY_INSPECTION_MAX_ROWS: '2000', HGW_RECOVERY_INSPECTION_MAX_BYTES: '1048576',
      HGW_RECOVERY_REVIEW_PAGE_SIZE: '100' }).recoveryInspection).toEqual({ maxRows: 2000, maxBytes: 1048576, pageSize: 100 })
    for (const key of ['HGW_RECOVERY_INSPECTION_MAX_ROWS', 'HGW_RECOVERY_INSPECTION_MAX_BYTES', 'HGW_RECOVERY_REVIEW_PAGE_SIZE']) {
      for (const value of ['0', '-1', '1.5', 'invalid']) expect(() => loadConfig({ [key]: value })).toThrow(key)
    }
    expect(() => loadConfig({ HGW_RECOVERY_REVIEW_PAGE_SIZE: '201' })).toThrow('HGW_RECOVERY_REVIEW_PAGE_SIZE')
  })
  it('configures native PostgreSQL connection resolution and bounds wrapper readiness', () => {
    expect(loadConfig({}).pgConnectionCommand[0]).toMatch(/hgw-pg-client(?:\.exe)?$/u)
    expect(loadConfig({}).pgConnectionTimeoutMs).toBe(30000)
    expect(loadConfig({ HGW_PG_CONNECTION_COMMAND: 'custom-resolver --fixed', HGW_PG_CONNECTION_TIMEOUT_MS: '45000' }))
      .toMatchObject({ pgConnectionCommand: ['custom-resolver', '--fixed'], pgConnectionTimeoutMs: 45000 })
    expect(() => loadConfig({ HGW_PG_CONNECTION_COMMAND: '' })).toThrow('HGW_PG_CONNECTION_COMMAND')
    for (const value of ['0', '-1', '1.5', 'invalid', String(MAX_TIMER_DELAY_MS + 1)]) {
      expect(() => loadConfig({ HGW_PG_CONNECTION_TIMEOUT_MS: value })).toThrow('HGW_PG_CONNECTION_TIMEOUT_MS')
    }
  })
  it('refuses a workspace that normalizes to its managed parent', () => {
    expect(() => loadConfig({ HGW_STEWARD: 'on', HGW_STEWARD_ROOT: '/srv/steward/',
      HGW_STEWARD_WORKSPACE: '/srv/steward/child/..' })).toThrow('strict descendant')
    expect(() => loadConfig({ HGW_LAUNCHER: 'systemd', HGW_PROJECT_PATH_ROOTS: '/srv/projects/',
      HGW_PROJECTS_ROOT: '/srv/projects/child/..' })).toThrow('strict descendant')
    expect(() => loadConfig({ HGW_LAUNCHER: 'systemd', HGW_PROJECT_PATH_ROOTS: '/srv/projects/',
      HGW_USER_PROJECTS_ROOT: '/srv/projects/child/..' })).toThrow('strict descendant')
  })
  it('shares font metadata only among local runtimes and accepts an explicit opt-out', () => {
    const cfg = loadConfig({})
    expect(cfg.officeFontMetadataCacheDirectory).toBe(resolve(cfg.stateRoot, 'cache', 'office-font-metadata'))
    expect(loadConfig({ HGW_OFFICE_FONT_METADATA_CACHE_DIR: '/private/fonts/cache' }).officeFontMetadataCacheDirectory)
      .toBe('/private/fonts/cache')
    expect(loadConfig({ HGW_OFFICE_FONT_METADATA_CACHE_DIR: 'off' }).officeFontMetadataCacheDirectory).toBeUndefined()
    const systemd = { HGW_LAUNCHER: 'systemd', HGW_PROJECT_PATH_ROOTS: '/srv/projects' }
    expect(loadConfig(systemd).officeFontMetadataCacheDirectory).toBeUndefined()
    expect(() => loadConfig({ ...systemd, HGW_OFFICE_FONT_METADATA_CACHE_DIR: '/private/fonts/cache' }))
      .toThrow('HGW_OFFICE_FONT_METADATA_CACHE_DIR requires HGW_LAUNCHER=local')
    for (const path of ['', 'relative/cache', '/cache\0invalid']) {
      expect(() => loadConfig({ HGW_OFFICE_FONT_METADATA_CACHE_DIR: path })).toThrow('HGW_OFFICE_FONT_METADATA_CACHE_DIR')
    }
  })

  it('defaults shutdown runtime retention on and accepts an explicit drain opt-in', () => {
    expect(loadConfig({}).drainRuntimesOnShutdown).toBe(false)
    expect(loadConfig({ HGW_DRAIN_RUNTIMES_ON_SHUTDOWN: 'true' }).drainRuntimesOnShutdown).toBe(true)
    expect(loadConfig({ HGW_DRAIN_RUNTIMES_ON_SHUTDOWN: 'false' }).drainRuntimesOnShutdown).toBe(false)
    expect(() => loadConfig({ HGW_DRAIN_RUNTIMES_ON_SHUTDOWN: 'yes' })).toThrow('HGW_DRAIN_RUNTIMES_ON_SHUTDOWN')
    expect(loadConfig({}).runtimeDrainTimeoutMs).toBe(60_000)
    expect(loadConfig({ HGW_RUNTIME_DRAIN_TIMEOUT_MS: '90000' }).runtimeDrainTimeoutMs).toBe(90_000)
    for (const value of ['0', '1.5', '2147483648']) {
      expect(() => loadConfig({ HGW_RUNTIME_DRAIN_TIMEOUT_MS: value })).toThrow('HGW_RUNTIME_DRAIN_TIMEOUT_MS')
    }
    expect(loadConfig({}).localRuntimeShutdownGraceMs).toBe(15_000)
    expect(loadConfig({ HGW_LOCAL_RUNTIME_SHUTDOWN_GRACE_MS: '12000' }).localRuntimeShutdownGraceMs).toBe(12_000)
    expect(() => loadConfig({ HGW_LOCAL_RUNTIME_SHUTDOWN_GRACE_MS: '86400001' })).toThrow('HGW_LOCAL_RUNTIME_SHUTDOWN_GRACE_MS')
  })

  it('defaults runtime reconciliation on with bounded warmup and failure backoff', () => {
    expect(loadConfig({}).reconcile).toEqual({ enabled: true, warmWindowMs: 604800000, backoffBaseMs: 60000, backoffMaxMs: 1800000, stableMs: 600000 })
    expect(loadConfig({ HGW_RECONCILE: 'off' }).reconcile.enabled).toBe(false)
    expect(() => loadConfig({ HGW_RECONCILE: 'never' })).toThrow('HGW_RECONCILE')
    expect(loadConfig({ HGW_RECONCILE_WARM_WINDOW_MS: '86400000', HGW_RECONCILE_BACKOFF_BASE_MS: '5000', HGW_RECONCILE_BACKOFF_MAX_MS: '120000', HGW_RECONCILE_STABLE_MS: '30000' }).reconcile)
      .toEqual({ enabled: true, warmWindowMs: 86400000, backoffBaseMs: 5000, backoffMaxMs: 120000, stableMs: 30000 })
    expect(() => loadConfig({ HGW_RECONCILE_WARM_WINDOW_MS: '0' })).toThrow('HGW_RECONCILE_WARM_WINDOW_MS')
    expect(() => loadConfig({ HGW_RECONCILE_BACKOFF_BASE_MS: '-1' })).toThrow('HGW_RECONCILE_BACKOFF_BASE_MS')
  })

  it('validates bounded private event principal renewal settings', () => {
    expect(loadConfig({}).streamPrincipalRenewal).toEqual({ enabled: true, intervalMs: 10000, requestTimeoutMs: 5000, maxBatchSize: 64 })
    expect(loadConfig({ HGW_STREAM_PRINCIPAL_RENEWAL_ENABLED: 'false' }).streamPrincipalRenewal.enabled).toBe(false)
    expect(() => loadConfig({ HGW_STREAM_PRINCIPAL_RENEWAL_ENABLED: 'yes' })).toThrow('HGW_STREAM_PRINCIPAL_RENEWAL_ENABLED')
    for (const key of ['HGW_STREAM_PRINCIPAL_RENEWAL_INTERVAL_MS', 'HGW_STREAM_PRINCIPAL_RENEWAL_TIMEOUT_MS', 'HGW_STREAM_PRINCIPAL_RENEWAL_MAX_BATCH']) {
      for (const value of ['0', '-1', '1.5', 'invalid', '9007199254740992']) expect(() => loadConfig({ [key]: value })).toThrow(key)
    }
    expect(() => loadConfig({ HGW_STREAM_PRINCIPAL_RENEWAL_MAX_BATCH: '1025' })).toThrow('HGW_STREAM_PRINCIPAL_RENEWAL_MAX_BATCH')
    expect(() => loadConfig({ HGW_STREAM_PRINCIPAL_RENEWAL_TIMEOUT_MS: String(MAX_TIMER_DELAY_MS + 1) })).toThrow('HGW_STREAM_PRINCIPAL_RENEWAL_TIMEOUT_MS')
  })

  it('retains local browser recovery deadlines and validates node-specific overrides', () => {
    expect(loadConfig({})).toMatchObject({ runtimeBrowserReadyTimeoutMs: 15000, runtimeBrowserStreamTimeoutMs: 3000, runtimeBrowserRpcTimeoutMs: 30000 })
    expect(loadConfig({ HGW_RUNTIME_BROWSER_READY_TIMEOUT_MS: '120000', HGW_RUNTIME_BROWSER_STREAM_TIMEOUT_MS: '60000', HGW_RUNTIME_BROWSER_RPC_TIMEOUT_MS: '120000' }))
      .toMatchObject({ runtimeBrowserReadyTimeoutMs: 120000, runtimeBrowserStreamTimeoutMs: 60000, runtimeBrowserRpcTimeoutMs: 120000 })
    for (const key of ['HGW_RUNTIME_BROWSER_READY_TIMEOUT_MS', 'HGW_RUNTIME_BROWSER_STREAM_TIMEOUT_MS', 'HGW_RUNTIME_BROWSER_RPC_TIMEOUT_MS']) {
      for (const value of ['0', '-1', '1.5', 'invalid', String(MAX_TIMER_DELAY_MS + 1)]) expect(() => loadConfig({ [key]: value })).toThrow(key)
    }
  })
  it('retains local Runtime request deadlines and validates slower resource-accounting transport', () => {
    expect(loadConfig({})).toMatchObject({ runtimeRequestTimeoutMs: 5000, runtimeCleanupTimeoutMs: 30000 })
    expect(loadConfig({ HGW_RUNTIME_REQUEST_TIMEOUT_MS: '60000', HGW_RUNTIME_CLEANUP_TIMEOUT_MS: '120000' }))
      .toMatchObject({ runtimeRequestTimeoutMs: 60000, runtimeCleanupTimeoutMs: 120000 })
    for (const key of ['HGW_RUNTIME_REQUEST_TIMEOUT_MS', 'HGW_RUNTIME_CLEANUP_TIMEOUT_MS']) {
      for (const value of ['0', '-1', '1.5', 'invalid', String(MAX_TIMER_DELAY_MS + 1)]) expect(() => loadConfig({ [key]: value })).toThrow(key)
    }
    expect(() => loadConfig({ HGW_RUNTIME_REQUEST_TIMEOUT_MS: '30000' })).toThrow('HGW_RUNTIME_CLEANUP_TIMEOUT_MS')
  })
  it('bounds push delivery work and keeps claim leases longer than the send budget', () => {
    expect(loadConfig({})).toMatchObject({ pushDeliveryTimeoutMs: 30000, pushDeliveryLeaseMs: 120000 })
    expect(loadConfig({ HGW_PUSH_DELIVERY_TIMEOUT_MS: '500', HGW_PUSH_DELIVERY_LEASE_MS: '3000' }))
      .toMatchObject({ pushDeliveryTimeoutMs: 500, pushDeliveryLeaseMs: 3000 })
    for (const key of ['HGW_PUSH_DELIVERY_TIMEOUT_MS', 'HGW_PUSH_DELIVERY_LEASE_MS']) {
      for (const value of ['0', '-1', '1.5', 'invalid', String(MAX_TIMER_DELAY_MS + 1)]) expect(() => loadConfig({ [key]: value })).toThrow(key)
    }
    expect(() => loadConfig({ HGW_PUSH_DELIVERY_TIMEOUT_MS: '1000', HGW_PUSH_DELIVERY_LEASE_MS: '1000' })).toThrow('HGW_PUSH_DELIVERY_LEASE_MS')
  })
  it('canonicalizes a relative state root before deriving private supervisor and credential paths', () => {
    const cfg = loadConfig({ HGW_STATE_ROOT: '../../hgw-config-parser-state' })
    expect(cfg.stateRoot).toBe(resolve('../../hgw-config-parser-state'))
    expect(cfg.runtimeCredentialDir).toBe(join(cfg.stateRoot, 'runtime-credentials'))
  })
  it('validates progress response bytes and usage replay batch configuration', () => {
    expect(loadConfig({}).progress).toMatchObject({ maxResponseBytes: 1048576, usageReplayBatchSize: 64 })
    expect(loadConfig({ HGW_PROGRESS_RESPONSE_LIMIT_BYTES: '4096', HGW_PROGRESS_USAGE_REPLAY_BATCH: '2' }).progress)
      .toMatchObject({ maxResponseBytes: 4096, usageReplayBatchSize: 2 })
    for (const key of ['HGW_PROGRESS_RESPONSE_LIMIT_BYTES', 'HGW_PROGRESS_USAGE_REPLAY_BATCH']) {
      for (const value of ['0', '-1', '1.5', 'invalid', '9007199254740992']) expect(() => loadConfig({ [key]: value })).toThrow(key)
    }
  })
  it('accepts an explicit SQL executor wrapper and rejects an empty command', () => {
    expect(loadConfig({ HGW_PSQL_COMMAND: '/opt/postgres/bin/psql' }).psqlCommand).toEqual(['/opt/postgres/bin/psql'])
    expect(loadConfig({}).psqlCommand).toBeUndefined()
    expect(() => loadConfig({ HGW_PSQL_COMMAND: '' })).toThrow('HGW_PSQL_COMMAND')
  })

  it('validates node-wide Runtime admission and performance settings', () => {
    expect(loadConfig({}).runtimeCapacity).toEqual({ maxStarting: 2, maxResident: 0, maxQueued: 32, maxQueueWaitMs: 30000 })
    expect(loadConfig({ HGW_RUNTIME_MAX_RESIDENT: '0' }).runtimeCapacity.maxResident).toBe(0)
    expect(loadConfig({}).performanceEnabled).toBe(true)
    expect(loadConfig({}).performanceEventLoopResolutionMs).toBe(20)
    expect(loadConfig({ HGW_PERFORMANCE_ENABLED: 'false' }).performanceEnabled).toBe(false)
    expect(loadConfig({}).browserPerformanceSamplePercent).toBe(1)
    expect(loadConfig({ HGW_BROWSER_PERFORMANCE_SAMPLE_PERCENT: '15' }).browserPerformanceSamplePercent).toBe(15)
    expect(loadConfig({ HGW_PERFORMANCE_ENABLED: 'false' }).browserPerformanceSamplePercent).toBe(0)
    expect(() => loadConfig({ HGW_BROWSER_PERFORMANCE_SAMPLE_PERCENT: '101' })).toThrow(/HGW_BROWSER_PERFORMANCE_SAMPLE_PERCENT/)
    for (const key of ['HGW_RUNTIME_MAX_STARTING', 'HGW_RUNTIME_MAX_RESIDENT', 'HGW_RUNTIME_MAX_QUEUED', 'HGW_RUNTIME_QUEUE_WAIT_MS', 'HGW_PERFORMANCE_EVENT_LOOP_RESOLUTION_MS']) {
      for (const value of ['-1', '1.5', 'wat', '9007199254740992']) expect(() => loadConfig({ [key]: value })).toThrow(key)
      if (key !== 'HGW_RUNTIME_MAX_RESIDENT') expect(() => loadConfig({ [key]: '0' })).toThrow(key)
    }
    expect(() => loadConfig({ HGW_RUNTIME_MAX_STARTING: '3', HGW_RUNTIME_MAX_RESIDENT: '2' })).toThrow('HGW_RUNTIME_MAX_STARTING')
    expect(() => loadConfig({ HGW_RUNTIME_QUEUE_WAIT_MS: String(MAX_TIMER_DELAY_MS + 1) })).toThrow('HGW_RUNTIME_QUEUE_WAIT_MS')
    expect(() => loadConfig({ HGW_PERFORMANCE_EVENT_LOOP_RESOLUTION_MS: String(MAX_TIMER_DELAY_MS + 1) })).toThrow('HGW_PERFORMANCE_EVENT_LOOP_RESOLUTION_MS')
    expect(() => loadConfig({ HGW_PERFORMANCE_ENABLED: 'on' })).toThrow('HGW_PERFORMANCE_ENABLED')
    expect(loadConfig({ HGW_RUNTIME_MAX_STARTING: '4', HGW_RUNTIME_MAX_RESIDENT: '12', HGW_RUNTIME_MAX_QUEUED: '9', HGW_RUNTIME_QUEUE_WAIT_MS: '2000' }).runtimeCapacity)
      .toEqual({ maxStarting: 4, maxResident: 12, maxQueued: 9, maxQueueWaitMs: 2000 })
  })

  it('validates production PostgreSQL pool capacity and checkout deadlines', () => {
    expect(loadConfig({})).toMatchObject({ databaseMaxConnections: 20, databaseMinConnections: 4, databaseMaxCheckoutQueue: 256,
      databaseConnectionTimeoutMs: 5000, databaseControlMaxConnections: 6, databaseControlMaxCheckoutQueue: 32,
      sessionRenewIntervalMs: 30_000 })
    expect(loadConfig({ HGW_DATABASE_MAX_CONNECTIONS: '12', HGW_DATABASE_MAX_CHECKOUT_QUEUE: '20', HGW_DATABASE_CONNECTION_TIMEOUT_MS: '750',
      HGW_SESSION_RENEW_INTERVAL_MS: '0' }))
      .toMatchObject({ databaseMaxConnections: 12, databaseMinConnections: 4, databaseMaxCheckoutQueue: 20, databaseConnectionTimeoutMs: 750,
        sessionRenewIntervalMs: 0 })
    expect(loadConfig({ HGW_DATABASE_MAX_CONNECTIONS: '1', HGW_DATABASE_CONTROL_MAX_CONNECTIONS: '3',
      HGW_DATABASE_CONTROL_MAX_CHECKOUT_QUEUE: '8' })).toMatchObject({
      databaseMaxConnections: 1, databaseMinConnections: 1, databaseControlMaxConnections: 3, databaseControlMaxCheckoutQueue: 8,
    })
    for (const key of ['HGW_DATABASE_MAX_CONNECTIONS', 'HGW_DATABASE_MAX_CHECKOUT_QUEUE', 'HGW_DATABASE_CONNECTION_TIMEOUT_MS',
      'HGW_DATABASE_CONTROL_MAX_CONNECTIONS', 'HGW_DATABASE_CONTROL_MAX_CHECKOUT_QUEUE']) {
      for (const value of ['0', '-1', '1.5', 'invalid', '9007199254740992']) expect(() => loadConfig({ [key]: value })).toThrow(key)
    }
    for (const value of ['-1', '1.5', 'invalid', '9007199254740992', String(MAX_TIMER_DELAY_MS + 1)]) {
      expect(() => loadConfig({ HGW_SESSION_RENEW_INTERVAL_MS: value })).toThrow('HGW_SESSION_RENEW_INTERVAL_MS')
    }
    expect(() => loadConfig({ HGW_DATABASE_CONNECTION_TIMEOUT_MS: String(MAX_TIMER_DELAY_MS + 1) })).toThrow('HGW_DATABASE_CONNECTION_TIMEOUT_MS')
  })

  it('provides workable defaults', () => {
    const cfg = loadConfig({})
    expect(cfg.port).toBe(8899)
    expect(cfg.instancePortBase).toBe(42000)
    expect(cfg.publicOrigins).toEqual(['http://127.0.0.1:8899'])
    expect(cfg.secureCookies).toBe(false)
    expect(cfg.trustedProxies).toEqual(['127.0.0.1', '::1'])
    expect(cfg.dshCommand).toContain('{port}')
    expect(cfg.dshCommand).toContain('--no-open')
    expect(cfg.runtimeApiBodyLimitBytes).toBe(DEFAULT_RUNTIME_API_BODY_LIMIT_BYTES)
    expect(cfg.archiveRetentionDays).toBe(30)
    expect(cfg.databaseStartupRetryInitialMs).toBe(DEFAULT_DATABASE_STARTUP_RETRY_INITIAL_MS)
    expect(cfg.databaseStartupRetryMaxMs).toBe(DEFAULT_DATABASE_STARTUP_RETRY_MAX_MS)
    expect(cfg.projectPathRoots).toEqual([])
    expect(cfg.userProjectsRoot).toMatch(/user-projects$/)
    expect(cfg.projectsRoot).toMatch(/harness-projects$/)
    expect(cfg.bootstrapAdminPasswordFile).toMatch(/bootstrap-admin-password$/)
    // The default CLI entry must be an ABSOLUTE path (resolved against
    // dshRepoRoot), because instances spawn with cwd = user home.
    const bin = cfg.dshCommand.find(arg => arg.endsWith('apps/cli/src/bin.ts'))
    expect(bin).toBeDefined()
    expect(isAbsolute(bin as string)).toBe(true)
  })

  it('validates trusted reverse-proxy addresses and accepts an empty list', () => {
    expect(loadConfig({ HGW_TRUSTED_PROXIES: ' 10.0.0.0/8 , ::1 ' }).trustedProxies).toEqual(['10.0.0.0/8', '::1'])
    expect(loadConfig({ HGW_TRUSTED_PROXIES: '' }).trustedProxies).toEqual([])
    expect(() => loadConfig({ HGW_TRUSTED_PROXIES: 'localhost' })).toThrow('HGW_TRUSTED_PROXIES')
  })

  it('resolves the default CLI entry against HGW_DSH_REPO_ROOT', () => {
    const cfg = loadConfig({ HGW_DSH_REPO_ROOT: '/opt/harness' })
    expect(cfg.dshCommand).toContain('/opt/harness/apps/cli/src/bin.ts')
  })

  it('pins every release-owned path to one canonical immutable release', () => {
    const releaseRoot = realpathSync(resolve(import.meta.dirname, '../..'))
    const cfg = loadConfig({ HGW_RELEASE_ROOT: releaseRoot })

    expect(cfg.releaseRoot).toBe(releaseRoot)
    expect(cfg.releaseId).toBe(basename(releaseRoot))
    expect(cfg.dshRepoRoot).toBe(releaseRoot)
    expect(cfg.gatewayDir).toBe(join(releaseRoot, 'gateway'))
    expect(cfg.dshCommand).toEqual([
      process.execPath,
      join(releaseRoot, 'apps/cli/lib/bin.js'),
      'web',
      '--no-open',
      '--port',
      '{port}',
    ])
    expect(cfg.guardPatch).toBe(join(releaseRoot, 'plugins/dsh-directory-guard/cordis.patch.yml'))
    expect(cfg.modelGovernancePackage).toBe(join(releaseRoot, 'plugins/dsh-model-governance'))
  })

  it('rejects independently configured runtime paths in release mode', () => {
    const releaseRoot = realpathSync(resolve(import.meta.dirname, '../..'))

    expect(() => loadConfig({ HGW_RELEASE_ROOT: releaseRoot, HGW_DSH_COMMAND: 'node somewhere-else.js' }))
      .toThrow(/HGW_DSH_COMMAND must be unset/)
    expect(() => loadConfig({ HGW_RELEASE_ROOT: releaseRoot, HGW_DSH_REPO_ROOT: '/tmp' }))
      .toThrow(/HGW_DSH_REPO_ROOT must resolve inside/)
    expect(() => loadConfig({ HGW_RELEASE_ROOT: releaseRoot, HGW_GATEWAY_DIR: '/tmp' }))
      .toThrow(/HGW_GATEWAY_DIR must resolve inside/)
    expect(() => loadConfig({ HGW_RELEASE_ROOT: releaseRoot, HGW_MODEL_GOVERNANCE_PACKAGE: '/tmp' }))
      .toThrow(/HGW_MODEL_GOVERNANCE_PACKAGE must resolve inside/)
    expect(() => loadConfig({ HGW_RELEASE_ROOT: releaseRoot, HGW_DESKTOP_DRIVER_PACKAGE: '/tmp' }))
      .toThrow(/HGW_DESKTOP_DRIVER_PACKAGE must resolve inside/)
  })

  it('derives the managed desktop driver package and validates the identifier', () => {
    const releaseRoot = realpathSync(resolve(import.meta.dirname, '../..'))

    expect(loadConfig({}).desktopId).toBeUndefined()
    expect(loadConfig({}).desktopDriverPackage)
      .toMatch(/packages\/experimental\/computer-use-cua-driver-mcp$/)
    expect(loadConfig({ HGW_RELEASE_ROOT: releaseRoot }).desktopDriverPackage)
      .toBe(join(releaseRoot, 'packages/experimental/computer-use-cua-driver-mcp'))
    expect(loadConfig({ HGW_DESKTOP_ID: 'display-0' }).desktopId).toBe('display-0')

    expect(() => loadConfig({ HGW_DESKTOP_ID: '' })).toThrow(/HGW_DESKTOP_ID/)
    expect(() => loadConfig({ HGW_DESKTOP_ID: ` ${'x'.repeat(257)}` })).toThrow(/HGW_DESKTOP_ID/)
    expect(() => loadConfig({ HGW_DESKTOP_ID: 'seat\u0001one' })).toThrow(/HGW_DESKTOP_ID/)
    expect(() => loadConfig({ HGW_DESKTOP_DRIVER_PACKAGE: 'relative/dir' }))
      .toThrow(/HGW_DESKTOP_DRIVER_PACKAGE must be an absolute path/)
  })

  it('requires an explicit on or off remote-desktop deployment setting', () => {
    expect(loadConfig({}).remoteDesktopEnabled).toBe(true)
    expect(loadConfig({ HGW_REMOTE_DESKTOP: 'on' }).remoteDesktopEnabled).toBe(true)
    expect(loadConfig({ HGW_REMOTE_DESKTOP: 'off' }).remoteDesktopEnabled).toBe(false)
    for (const value of ['', 'false', 'auto']) {
      expect(() => loadConfig({ HGW_REMOTE_DESKTOP: value })).toThrow('HGW_REMOTE_DESKTOP must be on or off')
    }
  })

  it('validates desktop driver process overrides', () => {
    expect(() => loadConfig({ HGW_DESKTOP_DRIVER_COMMAND: '  ' })).toThrow(/HGW_DESKTOP_DRIVER_COMMAND/)
    expect(() => loadConfig({ HGW_DESKTOP_DRIVER_ARGS: 'not-json' })).toThrow(/HGW_DESKTOP_DRIVER_ARGS/)
    expect(() => loadConfig({ HGW_DESKTOP_DRIVER_ARGS: '{"a":1}' })).toThrow(/HGW_DESKTOP_DRIVER_ARGS/)
    expect(() => loadConfig({ HGW_DESKTOP_DRIVER_ARGS: '["mcp",1]' })).toThrow(/HGW_DESKTOP_DRIVER_ARGS/)
    expect(() => loadConfig({ HGW_DESKTOP_DRIVER_ARGS: '[""]' })).toThrow(/HGW_DESKTOP_DRIVER_ARGS/)

    const cfg = loadConfig({
      HGW_DESKTOP_DRIVER_COMMAND: '/opt/cua/bin/cua-driver',
      HGW_DESKTOP_DRIVER_ARGS: '["mcp","--direct"]',
    })
    expect(cfg.desktopDriverCommand).toBe('/opt/cua/bin/cua-driver')
    expect(cfg.desktopDriverArgs).toEqual(['mcp', '--direct'])
  })

  it('rejects a custom runtime command that can open a host-local browser', () => {
    expect(() => loadConfig({ HGW_DSH_COMMAND: 'node runtime.js --port {port}' }))
      .toThrow(/HGW_DSH_COMMAND must include --no-open/)
    expect(loadConfig({ HGW_DSH_COMMAND: 'node runtime.js --no-open --port {port}' }).dshCommand)
      .toEqual(['node', 'runtime.js', '--no-open', '--port', '{port}'])
  })

  it('resolves the tsx loader to an absolute file for the real repo (instances spawn outside it)', () => {
    const cfg = loadConfig({})
    const importIndex = cfg.dshCommand.indexOf('--import')
    const loader = cfg.dshCommand[importIndex + 1] as string
    expect(isAbsolute(loader)).toBe(true)
    expect(loader).toMatch(/tsx.*esm.*\.mjs$/)
  })

  it('derives the directory-guard patch from the repo root, honors overrides, and accepts off', () => {
    expect(loadConfig({ HGW_DSH_REPO_ROOT: '/opt/harness' }).guardPatch)
      .toBe('/opt/harness/plugins/dsh-directory-guard/cordis.patch.yml')
    expect(loadConfig({ HGW_GUARD_PATCH: '/x/guard.yml' }).guardPatch).toBe('/x/guard.yml')
    expect(loadConfig({ HGW_GUARD_PATCH: 'off' }).guardPatch).toBe('')
  })

  it('honors HGW_ environment overrides', () => {
    const cfg = loadConfig({
      HGW_PORT: '9001',
      HGW_ORGANIZATION_SLUG: 'internal',
      HGW_COMPUTE_NODE_NAME: 'mac-mini',
      HGW_PUBLIC_ORIGINS: 'https://harness.example.com,http://127.0.0.1:9001',
      HGW_USERS_ROOT: '/srv/harness/users',
      HGW_USER_PROJECTS_ROOT: '/srv/harness/projects/user-projects',
      HGW_PROJECTS_ROOT: '/srv/harness/projects/admin',
      HGW_IDLE_TIMEOUT_MS: '60000',
      HGW_RUNTIME_API_BODY_LIMIT_BYTES: '8388608',
      HGW_ARCHIVE_RETENTION_DAYS: '45',
      HGW_DATABASE_STARTUP_RETRY_INITIAL_MS: '250',
      HGW_DATABASE_STARTUP_RETRY_MAX_MS: '5000',
      HGW_FCM_PROJECT_ID: '  firebase-project  ',
      HGW_FCM_SERVICE_ACCOUNT_FILE: '  /srv/harness/firebase.json  ',
      HGW_JPUSH_APP_KEY: '  jpush-app-key  ',
      HGW_JPUSH_MASTER_SECRET: '  jpush-master-secret  ',
      HGW_BOOTSTRAP_ADMIN_PASSWORD_FILE: '/srv/harness/gateway-data/bootstrap-admin-password',
    })
    expect(cfg.port).toBe(9001)
    expect(cfg.organizationSlug).toBe('internal')
    expect(cfg.computeNodeName).toBe('mac-mini')
    expect(cfg.publicOrigins).toEqual(['https://harness.example.com', 'http://127.0.0.1:9001'])
    expect(cfg.usersRoot).toBe('/srv/harness/users')
    expect(cfg.userProjectsRoot).toBe('/srv/harness/projects/user-projects')
    expect(cfg.projectsRoot).toBe('/srv/harness/projects/admin')
    expect(cfg.idleTimeoutMs).toBe(60000)
    expect(cfg.runtimeApiBodyLimitBytes).toBe(8 * 1024 * 1024)
    expect(cfg.archiveRetentionDays).toBe(45)
    expect(cfg.databaseStartupRetryInitialMs).toBe(250)
    expect(cfg.databaseStartupRetryMaxMs).toBe(5000)
    expect(cfg.fcmProjectId).toBe('firebase-project')
    expect(cfg.fcmServiceAccountFile).toBe('/srv/harness/firebase.json')
    expect(cfg.jpushAppKey).toBe('jpush-app-key')
    expect(cfg.jpushMasterSecret).toBe('jpush-master-secret')
    expect(cfg.bootstrapAdminPasswordFile).toBe('/srv/harness/gateway-data/bootstrap-admin-password')
    expect(cfg.secureCookies).toBe(true)
  })

  it('requires both JPush credentials when JPush delivery is enabled', () => {
    expect(() => loadConfig({ HGW_JPUSH_APP_KEY: 'app-key' }))
      .toThrow(/HGW_JPUSH_APP_KEY and HGW_JPUSH_MASTER_SECRET/)
    expect(() => loadConfig({ HGW_JPUSH_MASTER_SECRET: 'master-secret' }))
      .toThrow(/HGW_JPUSH_APP_KEY and HGW_JPUSH_MASTER_SECRET/)
  })

  it('rejects a project runtime account that systemd cannot address', () => {
    expect(() => loadConfig({ HGW_PROJECT_RUNTIME_USER: 'Project Runtime' }))
      .toThrow(/HGW_PROJECT_RUNTIME_USER/)
    expect(() => loadConfig({ HGW_PROJECT_RUNTIME_USER: `harness-${'x'.repeat(40)}` }))
      .toThrow(/HGW_PROJECT_RUNTIME_USER/)
    expect(() => loadConfig({ HGW_PROJECT_RUNTIME_USER: 'root' }))
      .toThrow(/HGW_PROJECT_RUNTIME_USER/)
  })

  it('defaults to local and rejects unrecognized launcher settings', () => {
    expect(loadConfig({}).launcher).toBe('local')
    expect(loadConfig({ HGW_LAUNCHER: 'local' }).launcher).toBe('local')
    expect(loadConfig({ HGW_LAUNCHER: 'systemd', HGW_PROJECT_PATH_ROOTS: '/srv/projects' }).launcher).toBe('systemd')
    for (const launcher of ['system', 'systemd ', '']) {
      expect(() => loadConfig({ HGW_LAUNCHER: launcher })).toThrow('HGW_LAUNCHER must be local or systemd')
    }
  })

  it('requires non-overlapping project path roots for the systemd launcher', () => {
    expect(() => loadConfig({ HGW_LAUNCHER: 'systemd' })).toThrow(/HGW_PROJECT_PATH_ROOTS/)
    expect(loadConfig({ HGW_LAUNCHER: 'systemd', HGW_PROJECT_PATH_ROOTS: '/srv/projects,/mnt/projects' })
      .projectPathRoots).toEqual(['/srv/projects', '/mnt/projects'])
    expect(() => loadConfig({ HGW_PROJECT_PATH_ROOTS: '/srv/projects,/srv/projects/team' }))
      .toThrow(/overlapping roots/)
    expect(() => loadConfig({ HGW_PROJECT_PATH_ROOTS: '/' })).toThrow(/filesystem root/)
  })

  it('keeps managed user projects inside a data root and away from reserved paths', () => {
    expect(loadConfig({
      HGW_LAUNCHER: 'systemd', HGW_PROJECT_PATH_ROOTS: '/srv/projects',
      HGW_USER_PROJECTS_ROOT: '/srv/projects/managed/',
    }).userProjectsRoot).toBe('/srv/projects/managed')
    expect(() => loadConfig({ HGW_LAUNCHER: 'systemd', HGW_PROJECT_PATH_ROOTS: '/srv/projects' }))
      .not.toThrow()
    expect(() => loadConfig({ HGW_USER_PROJECTS_ROOT: 'relative/projects' }))
      .toThrow(/HGW_USER_PROJECTS_ROOT/)
    expect(() => loadConfig({
      HGW_LAUNCHER: 'systemd', HGW_PROJECT_PATH_ROOTS: '/srv/projects', HGW_USER_PROJECTS_ROOT: '/srv/projects',
    })).toThrow(/strict descendant/)
    expect(() => loadConfig({
      HGW_USER_PROJECTS_ROOT: '/tmp', HGW_USERS_ROOT: '/tmp/users',
    })).toThrow(/reserved Gateway directory/)
  })

  it('keeps the managed admin project root isolated and away from reserved paths', () => {
    expect(loadConfig({
      HGW_LAUNCHER: 'systemd', HGW_PROJECT_PATH_ROOTS: '/srv/projects',
      HGW_PROJECTS_ROOT: '/srv/projects/admin/',
    }).projectsRoot).toBe('/srv/projects/admin')
    expect(() => loadConfig({ HGW_PROJECTS_ROOT: 'relative/projects' }))
      .toThrow(/HGW_PROJECTS_ROOT/)
    expect(() => loadConfig({
      HGW_LAUNCHER: 'systemd', HGW_PROJECT_PATH_ROOTS: '/srv/projects', HGW_PROJECTS_ROOT: '/srv/projects',
    })).toThrow(/strict descendant/)
    expect(() => loadConfig({
      HGW_PROJECTS_ROOT: '/tmp', HGW_USERS_ROOT: '/tmp/users',
    })).toThrow(/reserved Gateway directory/)
    expect(() => loadConfig({
      HGW_PROJECTS_ROOT: '/srv/projects', HGW_USER_PROJECTS_ROOT: '/srv/projects/managed',
    })).toThrow(/reserved Gateway directory/)
  })

  it('rejects an invalid runtime API body limit', () => {
    expect(() => loadConfig({ HGW_RUNTIME_API_BODY_LIMIT_BYTES: '0' }))
      .toThrow(/positive safe integer/)
    expect(() => loadConfig({ HGW_RUNTIME_API_BODY_LIMIT_BYTES: 'not-a-number' }))
      .toThrow(/positive safe integer/)
  })

  it('rejects an invalid archive retention window', () => {
    expect(() => loadConfig({ HGW_ARCHIVE_RETENTION_DAYS: '0' })).toThrow(/HGW_ARCHIVE_RETENTION_DAYS/)
    expect(() => loadConfig({ HGW_ARCHIVE_RETENTION_DAYS: 'not-a-number' })).toThrow(/HGW_ARCHIVE_RETENTION_DAYS/)
  })

  it('rejects invalid database startup retry windows', () => {
    expect(() => loadConfig({ HGW_DATABASE_STARTUP_RETRY_INITIAL_MS: '0' }))
      .toThrow(/HGW_DATABASE_STARTUP_RETRY_INITIAL_MS/)
    expect(() => loadConfig({ HGW_DATABASE_STARTUP_RETRY_MAX_MS: 'not-a-number' }))
      .toThrow(/HGW_DATABASE_STARTUP_RETRY_MAX_MS/)
    expect(() => loadConfig({
      HGW_DATABASE_STARTUP_RETRY_INITIAL_MS: '5000',
      HGW_DATABASE_STARTUP_RETRY_MAX_MS: '1000',
    })).toThrow(/HGW_DATABASE_STARTUP_RETRY_MAX_MS must be at least/)
  })

  it('rejects timer-backed settings above Node’s maximum delay', () => {
    expect(loadConfig({}).executionWatchHeartbeatMs).toBe(15_000)
    expect(loadConfig({ HGW_EXECUTION_WATCH_HEARTBEAT_MS: '250' }).executionWatchHeartbeatMs).toBe(250)
    expect(() => loadConfig({ HGW_EXECUTION_WATCH_HEARTBEAT_MS: '0' })).toThrow('HGW_EXECUTION_WATCH_HEARTBEAT_MS')
    for (const variable of [
      'HGW_DATABASE_STARTUP_RETRY_INITIAL_MS',
      'HGW_DATABASE_STARTUP_RETRY_MAX_MS',
      'HGW_UPSTREAM_TIMEOUT_MS',
      'HGW_ACCESS_INVALIDATION_POLL_MS',
      'HGW_EXECUTION_WATCH_HEARTBEAT_MS',
      'HGW_READINESS_TIMEOUT_MS',
      'HGW_SYSTEMD_COMMAND_TIMEOUT_MS',
      'HGW_TUNNEL_STARTUP_TIMEOUT_MS',
      'HGW_TUNNEL_CLOSE_TIMEOUT_MS',
      'HGW_TUNNEL_PROBE_INTERVAL_MS',
    ]) {
      expect(() => loadConfig({ [variable]: String(MAX_TIMER_DELAY_MS + 1) }))
        .toThrow(new RegExp(`${variable}.*${String(MAX_TIMER_DELAY_MS)}`))
    }
    expect(loadConfig({ HGW_UPSTREAM_TIMEOUT_MS: String(MAX_TIMER_DELAY_MS) }).upstreamTimeoutMs)
      .toBe(MAX_TIMER_DELAY_MS)
  })

  it('validates connector startup, close and registration polling times before launch', () => {
    expect(loadConfig({})).toMatchObject({ tunnelStartupTimeoutMs: 30000, tunnelCloseTimeoutMs: 5000, tunnelProbeIntervalMs: 25 })
    expect(loadConfig({ HGW_TUNNEL_STARTUP_TIMEOUT_MS: '100', HGW_TUNNEL_CLOSE_TIMEOUT_MS: '50', HGW_TUNNEL_PROBE_INTERVAL_MS: '5' }))
      .toMatchObject({ tunnelStartupTimeoutMs: 100, tunnelCloseTimeoutMs: 50, tunnelProbeIntervalMs: 5 })
    for (const name of ['HGW_TUNNEL_STARTUP_TIMEOUT_MS', 'HGW_TUNNEL_CLOSE_TIMEOUT_MS', 'HGW_TUNNEL_PROBE_INTERVAL_MS']) {
      expect(() => loadConfig({ [name]: '0' })).toThrow(name)
      expect(() => loadConfig({ [name]: 'invalid' })).toThrow(name)
    }
    expect(() => loadConfig({ HGW_TUNNEL_STARTUP_TIMEOUT_MS: '10', HGW_TUNNEL_PROBE_INTERVAL_MS: '20' }))
      .toThrow('HGW_TUNNEL_PROBE_INTERVAL_MS must not exceed')
  })

  it('validates the native systemctl client deadline', () => {
    expect(loadConfig({}).systemdCommandTimeoutMs).toBe(120000)
    expect(loadConfig({ HGW_SYSTEMD_COMMAND_TIMEOUT_MS: '500' }).systemdCommandTimeoutMs).toBe(500)
    for (const value of ['0', '-1', 'invalid']) {
      expect(() => loadConfig({ HGW_SYSTEMD_COMMAND_TIMEOUT_MS: value })).toThrow('HGW_SYSTEMD_COMMAND_TIMEOUT_MS')
    }
  })

  it('keeps the steward space disabled by default and validates it when enabled', () => {
    expect(loadConfig({}).steward.enabled).toBe(false)
    const enabled = loadConfig({ HGW_STEWARD: 'on', HGW_STEWARD_ROOT: '/srv/harness-steward' })
    expect(enabled.steward.enabled).toBe(true)
    expect(enabled.steward.prepareTimeoutMs).toBe(60000)
    expect(enabled.steward.prepareKillGraceMs).toBe(1000)
    expect(loadConfig({ HGW_STEWARD_PREPARE_KILL_GRACE_MS: '2000' }).steward.prepareKillGraceMs).toBe(2000)
    expect(loadConfig({ HGW_STEWARD_PREPARE_TIMEOUT_MS: '120000' }).steward.prepareTimeoutMs).toBe(120000)
    expect(enabled.steward.workspacePath).toBe('/srv/harness-steward/workspace')
    expect(enabled.projectPathRoots).toContain('/srv/harness-steward')
    expect(loadConfig({}).projectPathRoots).not.toContain('/srv/harness-steward')

    expect(() => loadConfig({ HGW_STEWARD: 'on', HGW_STEWARD_ROOT: 'relative/steward' }))
      .toThrow(/HGW_STEWARD_ROOT/)
    expect(() => loadConfig({ HGW_STEWARD: 'on', HGW_STEWARD_ROOT: '/' }))
      .toThrow(/HGW_STEWARD_ROOT/)
    expect(() => loadConfig({
      HGW_STEWARD: 'on', HGW_STEWARD_ROOT: '/srv/steward', HGW_STEWARD_WORKSPACE: '/srv/steward',
    })).toThrow(/HGW_STEWARD_WORKSPACE/)
    expect(() => loadConfig({
      HGW_STEWARD: 'on', HGW_STEWARD_ROOT: '/srv/steward', HGW_USERS_ROOT: '/srv/steward/users',
    })).toThrow(/reserved Gateway directory/)
    expect(() => loadConfig({ HGW_STEWARD: 'on', HGW_STEWARD_RUNTIME_USER: 'root' }))
      .toThrow(/HGW_STEWARD_RUNTIME_USER/)
    expect(() => loadConfig({ HGW_STEWARD: 'on', HGW_STEWARD_RUNTIME_USER: 'not a user' }))
      .toThrow(/HGW_STEWARD_RUNTIME_USER/)
  })

  it.each(['0', '-1', 'invalid', '1.5', '2147483648'])('rejects an invalid steward preparation timer: %s', value => {
    expect(() => loadConfig({ HGW_STEWARD_PREPARE_TIMEOUT_MS: value })).toThrow(/HGW_STEWARD_PREPARE_TIMEOUT_MS/)
    expect(() => loadConfig({ HGW_STEWARD_PREPARE_KILL_GRACE_MS: value })).toThrow(/HGW_STEWARD_PREPARE_KILL_GRACE_MS/)
  })

  it('keeps the Steward Git source independent of the release, workspace and read grants', () => {
    const release = realpathSync(resolve(import.meta.dirname, '../..'))
    const root = resolve('/srv/steward')
    const source = resolve('/srv/development checkout')
    const logs = resolve('/srv/steward-logs')
    const env = {
      HGW_RELEASE_ROOT: release, HGW_STEWARD: 'on', HGW_STEWARD_ROOT: root,
      HGW_STEWARD_READ_ROOTS: JSON.stringify([logs]),
    }
    const plain = loadConfig(env)
    const checkout = loadConfig({ ...env, HGW_STEWARD_SOURCE: source })
    expect(plain.steward.sourcePath).toBe('')
    expect(checkout.steward.sourcePath).toBe(source)
    for (const cfg of [plain, checkout]) {
      expect(cfg.dshRepoRoot).toBe(release)
      expect(cfg.steward.workspacePath).toBe(join(root, 'workspace'))
      expect(cfg.steward.toolsPackage).toBe(join(release, 'plugins/dsh-steward-tools'))
      expect(cfg.steward.readRoots).toEqual([logs])
    }
  })

  it('resolves the same Steward source settings from the checkout and deployed Gateway directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-steward-config-'))
    try {
      const source = join(root, 'development checkout')
      const release = join(root, 'release')
      const gateway = join(release, 'gateway')
      await mkdir(source)
      await mkdir(gateway, { recursive: true })
      const config = pathToFileURL(resolve(import.meta.dirname, '../src/config.ts')).href
      // Each child owns its cwd. Keep the worker's directory unchanged for other fixtures.
      const probe = `
        const { loadConfig } = await import(process.argv[1])
        const { HGW_STEWARD_SOURCE, ...withoutSource } = process.env
        const empty = loadConfig({ ...withoutSource, HGW_STEWARD_SOURCE: '' })
        console.log(JSON.stringify([loadConfig(withoutSource).steward.sourcePath, loadConfig().steward.sourcePath, empty.steward.sourcePath]))
      `
      for (const cwd of [source, gateway]) {
        const { stdout } = await promisify(execFile)(process.execPath, [
          '--import', import.meta.resolve('tsx/esm'), '--input-type=module', '--eval', probe, config,
        ], {
          cwd, timeout: 10000, env: {
            HOME: root, USERPROFILE: root, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
            TSX_TSCONFIG_PATH: resolve(import.meta.dirname, '../tsconfig.run.json'),
            HGW_DSH_REPO_ROOT: release, HGW_GATEWAY_DIR: gateway,
            HGW_STEWARD: 'on', HGW_STEWARD_ROOT: join(root, 'steward'), HGW_STEWARD_SOURCE: source,
          },
        })
        expect(JSON.parse(stdout)).toEqual(['', source, ''])
      }
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('treats an empty Steward source as omitted and rejects ambiguous source locations', () => {
    const root = resolve('/srv/steward')
    const env = { HGW_STEWARD: 'on', HGW_STEWARD_ROOT: root }
    expect(loadConfig({ ...env, HGW_STEWARD_SOURCE: '' }).steward).toEqual(loadConfig(env).steward)
    for (const source of ['   ', '.', '../checkout', 'relative', parse(root).root, join(root, '..', '..'), root + '\n']) {
      expect(() => loadConfig({ ...env, HGW_STEWARD_SOURCE: source })).toThrow('HGW_STEWARD_SOURCE')
    }
  })

  it('rejects invalid project reservations even with Steward disabled', () => {
    const valid = realpathSync(import.meta.dirname)
    const file = join(valid, 'config.spec.ts')
    const load = (value: string) => loadConfig({ HGW_PROJECT_RESERVED_ROOTS: value })
    for (const value of ['', '{', 'false', '{}', '[]', JSON.stringify(Array(65).fill(valid))]) {
      expect(() => load(value)).toThrow('HGW_PROJECT_RESERVED_ROOTS')
    }
    for (const entry of [null, 1, '', 'relative', parse(valid).root, valid + '\n', file, join(file, 'absent')]) {
      expect(() => load(JSON.stringify([valid, entry]))).toThrow('HGW_PROJECT_RESERVED_ROOTS[1]')
    }
    expect(() => load(JSON.stringify(Array(64).fill(valid)))).not.toThrow()
  })

  it('keeps the Steward reader credential file outside Runtime grants', () => {
    const env = { HGW_STEWARD: 'on', HGW_STEWARD_ROOT: '/srv/steward', HGW_STEWARD_READ_ROOTS: '["/srv/steward-logs"]' }
    expect(loadConfig({ ...env, HGW_STEWARD_READ_DATABASE_URL_FILE: '/etc/hgw/steward-reader' }).steward.readerDatabaseUrlFile)
      .toBe('/etc/hgw/steward-reader')
    for (const file of ['relative-url', '/srv/steward/workspace/reader', '/srv/steward-logs/reader']) {
      expect(() => loadConfig({ ...env, HGW_STEWARD_READ_DATABASE_URL_FILE: file })).toThrow(/outside Runtime workspace and read roots/)
    }
  })

  it('parses steward read-only roots and rejects malformed declarations', () => {
    expect(loadConfig({}).steward.readRoots).toEqual([])
    expect(loadConfig({ HGW_STEWARD_READ_ROOTS: '["/srv/releases","/var/log/gateway"]' }).steward.readRoots)
      .toEqual(['/srv/releases', '/var/log/gateway'])

    expect(() => loadConfig({ HGW_STEWARD_READ_ROOTS: 'not json' })).toThrow(/HGW_STEWARD_READ_ROOTS/)
    expect(() => loadConfig({ HGW_STEWARD_READ_ROOTS: '{"/srv":true}' })).toThrow(/HGW_STEWARD_READ_ROOTS/)
    expect(() => loadConfig({ HGW_STEWARD_READ_ROOTS: '["relative/path"]' })).toThrow(/HGW_STEWARD_READ_ROOTS/)
    expect(() => loadConfig({ HGW_STEWARD_READ_ROOTS: '["/srv",7]' })).toThrow(/HGW_STEWARD_READ_ROOTS/)
    expect(() => loadConfig({ HGW_STEWARD_READ_ROOTS: '["/srv/bad\n"]' })).toThrow(/HGW_STEWARD_READ_ROOTS/)
    expect(() => loadConfig({ HGW_STEWARD_READ_ROOTS: JSON.stringify(Array.from({ length: 65 }, () => '/srv')) }))
      .toThrow(/HGW_STEWARD_READ_ROOTS/)
  })

  it('rejects an invalid instance port base', () => {
    expect(() => loadConfig({ HGW_INSTANCE_PORT_BASE: '1023' })).toThrow(/HGW_INSTANCE_PORT_BASE/)
    expect(() => loadConfig({ HGW_INSTANCE_PORT_BASE: '65536' })).toThrow(/HGW_INSTANCE_PORT_BASE/)
    expect(() => loadConfig({ HGW_INSTANCE_PORT_BASE: 'not-a-number' })).toThrow(/HGW_INSTANCE_PORT_BASE/)
  })
})
