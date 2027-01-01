import { AsyncLocalStorage } from 'node:async_hooks'
import { GatewayNodeConnection } from './node-connection.ts'
import { PostgresDeploymentTopology } from './deployment-topology.ts'
import { createBrowserDocumentHandler } from './browser-documents.ts'
import { nodeConfigurationAuthority } from './postgres/node-configuration-authority.ts'
import { PostgresNodeAccessService } from './postgres/node-access-service.ts'
import { NodeAccessError } from './node-access.ts'
import { GatewayNodeChannels } from './node-channel.ts'
import { GatewayNodeServices } from './node-service.ts'
import { GatewayNodeServiceProxy } from './node-service-proxy.ts'
import { createGatewayForwardAuthority } from './forwarded-principal.ts'
import { NodeResourceBudget } from './node-resource-budget.ts'
import { NodeResourcePressure } from './node-resource-pressure.ts'
import { acquireGatewayControl } from './gateway-kernel-lease.ts'
import { GatewayModelBudget } from './gateway-model-budget.ts'
import { nodeControlPaths } from './node-control-paths.ts'
import { loadManagedNodeEnvironment, NodeConfigurationStore } from './node-config-store.ts'
import { DesktopAccess } from './desktop-access.ts'
import { MemoryAccess } from './memory-access.ts'
import { PluginAccess } from './plugin-access.ts'
import { pluginStartProtection } from './plugin-start-guard.ts'
import { PostgresPluginState } from './plugin-state.ts'
import { PostgresPluginInventory } from './plugin-inventory.ts'
import { VerificationHosts } from './postgres/verification-host-service.ts'
import { SshAccess } from './ssh-access.ts'
import { StewardAccess } from './steward-access.ts'
import { TerminalAccess } from './terminal-access.ts'
import { GatewayTunnelAccess } from './tunnel-access.ts'
import { PostgresTunnelAccessStore, TunnelCredentialCipher } from './postgres/tunnel-access-service.ts'
import { GatewayPluginManagement } from './plugin-management.ts'
import { GatewayTerminalManagement } from './terminal-management.ts'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { DOCUMENT_STORE_UNAVAILABLE_CODE, UserDocError } from '@deepseek-ai/dsh-userdoc'
import { prepareStewardWorktree } from './steward-worktree.ts'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { privateFileState } from './node-private-file.ts'
import { createAdminApiHandler } from './admin-api.ts'
import { PostgresAccountPreferencesService } from './postgres/account-preferences-service.ts'
import { closeModelGovernanceRefresh, scheduleModelGovernanceRefresh } from './apply-model-governance.ts'
import { loadConfig } from './config.ts'
import { InstanceManager, runtimeTargetOf, RuntimeLeaseUnavailableError, RuntimeStartBlockedError } from './instances.ts'
import type { RuntimeSubject, RuntimeTarget } from './instances.ts'
import { selectLauncher } from './launcher.ts'
import { PostgresAuditService } from './postgres/audit-service.ts'
import { PostgresAuthService } from './postgres/auth-service.ts'
import { PostgresRuntimeCatalog } from './postgres/runtime-catalog.ts'
import { PostgresResourceDiagnostics } from './postgres/resource-diagnostics.ts'
import { PostgresRuntimeAssetAdmission } from './runtime-asset-admission.ts'
import { RuntimeAssets } from './runtime-assets.ts'
import { PostgresComputerAccess } from './computer-access.ts'
import { PostgresRuntimeManagement } from './runtime-management.ts'
import { GatewayRuntimeRouter, LocalRuntimeAdapter } from './runtime-router.ts'
import type { RuntimeNodeId } from './runtime-catalog.ts'
import { PostgresCollaborationService } from './postgres/collaboration-service.ts'
import { FileDownloads } from './file-downloads.ts'
import { ExternalUsers } from './external-users.ts'
import { ArtifactShares } from './artifact-shares.ts'
import { PostgresSessionShareService } from './session-shares.ts'
import { CollaborationReadCache } from './collaboration-read-cache.ts'
import { PostgresProgressService } from './postgres/progress-service.ts'
import { PostgresProgressUsage } from './postgres/progress-usage.ts'
import {
  createPostgresPool, PostgresCheckoutQueueFullError, ResourceCheckoutTimeout,
  databaseControlUrl, databaseAdmissionUrl,
  databaseUrlFromFile,
  errorCodeForDiagnostics,
  poolAdmissionSnapshot,
  runMigrations,
  withDatabaseStartupRetry,
} from './postgres/database.ts'
import { PostgresConversationStore } from './postgres/conversation-repository.ts'
import { DesktopCoordinator } from './desktop-coordinator.ts'
import { NodeArchiveRouter } from './node-archive-router.ts'
import { ArchiveFileStaging } from './archive-file-staging.ts'
import { createArchiveRuntimeReader } from './archive-runtime-reader.ts'
import { PostgresDesktopCoordinatorRepository } from './postgres/desktop-coordinator-repository.ts'
import { PostgresInstanceRepository } from './postgres/instance-repository.ts'
import { PostgresModelGovernanceService } from './postgres/model-governance-service.ts'
import {
  loadOrganizationModelCredentialKey,
  OrganizationModelCredentialCipher,
} from './organization-model-credentials.ts'
import { PostgresProjectService } from './postgres/project-service.ts'
import { StewardQueryService } from './postgres/steward-query.ts'
import { resolvePostgresRuntimeContext } from './postgres/runtime-context.ts'
import type { PostgresRuntimeContext } from './postgres/runtime-context.ts'
import { PostgresSshTargetService } from './postgres/ssh-target-service.ts'
import {
  GatewayWindowError, GatewayWriteEpochError, PostgresMaintenanceService, type WriteGateVerdict,
} from './postgres/maintenance-service.ts'
import { GatewayWriteGate } from './gateway-write-gate.ts'
import { PostgresBackupService } from './postgres/backup-service.ts'
import { RemoteDesktopService, RemoteDesktopServiceError } from './remote-desktop-service.ts'
import { GatewayDesktopBroker } from './remote-desktop-broker.ts'
import { BrowserProfileService } from './browser-profiles.ts'
import { detectChromeVersion, ManagedBrowserDaemon } from './browser-profile-daemon.ts'
import { GatewayBrowserStreamBroker } from './browser-profile-broker.ts'
import { createBrowserProfileController } from './browser-profile-api.ts'
import { remoteDesktopAdministration } from './postgres/remote-desktop-administration.ts'
import { createDeploymentCommands } from './deployment-commands.ts'
import { PostgresDeploymentBackups } from './postgres/deployment-backups.ts'
import { migrationPlan } from './postgres/database.ts'
import { PostgresUserService } from './postgres/user-service.ts'
import { PostgresWebhookDeliveryService } from './postgres/webhook-delivery-service.ts'
import { PostgresWebhookEndpointService, WebhookSecretCipher } from './postgres/webhook-endpoint-service.ts'
import { GatewayWebhookIntake } from './webhook-intake.ts'
import { loadPrincipalKeys, PRINCIPAL_HEADER } from './principal.ts'
import { createProxyHandlers } from './proxy.ts'
import { NodePrincipalDirectory } from './postgres/node-principal-directory.ts'
import { PostgresAccessMonitor, scopeAccessMonitor } from './access-invalidation.ts'
import { createPostgresPushService } from './push-notifications.ts'
import { createRuntimeApiHandler, runtimeBearerToken } from './runtime-api.ts'
import { isRuntimeDesktopDetachRequest, isRuntimeResourceCompletionRequest, isRuntimeStreamControlRequest } from './runtime-request-path.ts'
import { isRuntimeShutdownStorageRequest, type RuntimeDrain, type RuntimeDrainReport } from './runtime-shutdown.ts'
import { GovernanceRebuildAdmission } from './governance-rebuild-admission.ts'
import { GovernanceRebuildGateway } from './governance-rebuild-gateway.ts'
import { PrimaryProjectNames } from './primary-project-names.ts'
import { NodeContentDocuments } from './node-content-documents.ts'
import { NodeDocumentAuthority } from './node-content-documents-authority.ts'
import { NodeContentMigrationAdmin } from './node-content-migration-admin.ts'
import { NodeContentSourceRetirement } from './node-content-source-retirement.ts'
import { NodeContentPublication } from './node-content-publication.ts'
import { nodeCorePublicationChecks } from './node-content-core-publication.ts'
import { createNodePluginProofs } from './node-content-plugin-proofs.ts'
import { NativePeerProjectSnapshots } from './peer-native-project-snapshots.ts'
import { PeerPersonalFiles } from './peer-backup-personal-files.ts'
import { NodeProjectFiles } from './node-content-files.ts'
import { GatewayExecutionIdentity } from './execution-identity.ts'
import { NodeProjectMetadata } from './node-content-projects.ts'
import { NodeContentConnection } from './node-content-connection.ts'
import { PeerBackupRelay } from './peer-backup-relay.ts'
import { createPeerBackupGateway } from './peer-backup-gateway.ts'
import { PeerProjectFileGate } from './peer-backup-file-gate.ts'
import { projectNodeDrafts } from './project-node-drafts.ts'
import { NodePrivateSqliteHost } from './node-private-sqlite-host.ts'
import { PersonalNodeIndex } from './personal-index.ts'
import { LocalNodeDrafts } from './node-drafts.ts'
import { workbenchRows } from './workbench-rows.ts'
import { createGatewayWorkbenchCatalogHandler } from './workbench.ts'
import { PostgresWorkspaceCatalog } from './workspace-catalog.ts'
import {
  createDocumentTransferCapabilitiesHandler,
  createDocumentTransferDirectoriesHandler,
  createDocumentTransferDirectoryCreateHandler,
  createDocumentTransferCommitHandler,
  createDocumentTransferPlanHandler,
  createDocumentTransferListHandler,
  createGatewayDocumentTransferListHandler,
  createGatewayDocumentTransferUploadHandler,
  createGatewayDocumentScopeHandler,
  createGatewayDocumentAdminHandler,
  createDocumentTransferHandler, parseDocumentScopeKey,
} from './document-transfer.ts'
import { createDocumentCatalogHandlers } from './document-catalog.ts'
import { LocalDocumentBroker } from './documents-local.ts'
import { PostgresDocumentCatalogService } from './postgres/document-catalog-service.ts'
import { PostgresDocumentLocations } from './postgres/document-locations.ts'
import { runtimeDirectoryGrants } from './runtime-directory-grants.ts'
import { createGatewayServer, scopeCookie, type GatewayAccessInvalidation, type GatewayDeps } from './server.ts'
import { randomUUID } from 'node:crypto'
import { ReleaseAssets } from './release-assets.ts'
import { installedRelease, managedRelease, requireMigrationDirectory } from './release-admission.ts'
import { verifyFixedContent, verifyFixedGovernance } from './release-schema-check.ts'
import { readCoHarnessRelease } from './coharness-release.ts'
import { releaseComboReader } from './release-combos.ts'
import { GatewayPerformanceObserver } from './performance-observer.ts'
import { createUsageIntakeServer } from './usage-intake.ts'
import { BOOTSTRAP_ADMIN_USERNAME, removeBootstrapAdminPassword, writeBootstrapAdminPassword } from './bootstrap-admin.ts'
import type { GatewayModelGovernanceService } from './services.ts'


const effectiveEnvironment = await loadManagedNodeEnvironment(process.env)
/** Consumed nonces of accepted forwarded assertions: nonce → expiresAt. */
const cfg = loadConfig(effectiveEnvironment)
const programRoot = join(import.meta.dirname, '../..')
const fixedRelease = managedRelease(programRoot)
if (fixedRelease) {
  if (cfg.releaseRoot !== programRoot) throw new Error('Managed Gateway requires the verified installation root')
  requireMigrationDirectory(programRoot, cfg.deployMigrationsDir)
  installedRelease(programRoot, process.env.HGW_RELEASE_AUTHORITY)
}
const activeRelease = readCoHarnessRelease(cfg.releaseRoot, cfg.releaseId)
const releaseObservation = activeRelease === undefined ? undefined : { bootId: randomUUID(), value: activeRelease }
if (cfg.releaseId !== undefined) console.log(`[gateway] release ${cfg.releaseId}`)
const databaseUrl = await databaseUrlFromFile(effectiveEnvironment)
const controlDatabaseUrl = databaseControlUrl(databaseUrl, effectiveEnvironment.HGW_DATABASE_CONTROL_TUNNEL_PORT)
const admissionTunnelPort = effectiveEnvironment.HGW_DATABASE_ADMISSION_TUNNEL_PORT
const admissionDatabaseUrl = databaseAdmissionUrl(databaseUrl, admissionTunnelPort, effectiveEnvironment.HGW_DATABASE_CONTROL_TUNNEL_PORT)
const resourceCheckout = new AsyncLocalStorage<number>()
const pool = createPostgresPool(databaseUrl, {
  resourceCheckout,
  max: cfg.databaseMaxConnections,
  min: cfg.databaseMinConnections,
  maxCheckoutQueue: cfg.databaseMaxCheckoutQueue,
  connectionTimeoutMillis: cfg.databaseConnectionTimeoutMs,
})
const controlMinConnections = Math.min(2, cfg.databaseControlMaxConnections)
const controlPool = createPostgresPool(controlDatabaseUrl, {
  resourceCheckout,
  max: cfg.databaseControlMaxConnections,
  min: controlMinConnections,
  maxCheckoutQueue: cfg.databaseControlMaxCheckoutQueue,
  connectionTimeoutMillis: cfg.databaseConnectionTimeoutMs,
  application_name: `hgw-control:${cfg.computeNodeName}`,
})
const accessListenerPool = createPostgresPool(controlDatabaseUrl, {
  max: 1, maxCheckoutQueue: 1,
  connectionTimeoutMillis: cfg.databaseConnectionTimeoutMs,
  application_name: `hgw-access:${cfg.computeNodeName}`,
})
const admissionMinConnections = Math.min(2, cfg.databaseAdmissionMaxConnections)
const admissionPool = admissionTunnelPort === undefined ? pool : createPostgresPool(admissionDatabaseUrl, {
  max: cfg.databaseAdmissionMaxConnections,
  min: admissionMinConnections,
  maxCheckoutQueue: cfg.databaseMaxCheckoutQueue,
  connectionTimeoutMillis: cfg.databaseConnectionTimeoutMs,
  application_name: `hgw-admission:${cfg.computeNodeName}`,
})
const gatewayPools = new Set([pool, controlPool, accessListenerPool, admissionPool])
let poolClosure: Promise<void> | undefined
function closeGatewayPools(): Promise<void> {
  return poolClosure ??= (async () => {
    const outcomes = await Promise.allSettled([...gatewayPools].map(source => source.end()))
    const failures = outcomes.flatMap<unknown>(result => result.status === 'rejected' ? [result.reason] : [])
    if (failures.length > 0) throw new AggregateError(failures, 'Gateway PostgreSQL pools did not close')
  })()
}
let startupComplete = false
const startupDatabaseConsumers: Array<() => unknown> = []
await using startupDatabase = {
  async [Symbol.asyncDispose]() {
    if (startupComplete) return
    for (const close of startupDatabaseConsumers.reverse()) {
      await Promise.resolve().then(close).catch((error: unknown) => {
        console.error('[gateway] startup resource cleanup failed', errorCodeForDiagnostics(error))
      })
    }
    await closeGatewayPools().catch((error: unknown) => {
      console.error('[gateway] startup database cleanup failed', errorCodeForDiagnostics(error))
    })
  },
}
if (cfg.databaseMinConnections > 0) {
  void Promise.all(Array.from({ length: cfg.databaseMinConnections },
    async () => { (await pool.connect()).release() }))
    .catch((error: unknown) => { console.error('[gateway] PostgreSQL pool warm-up failed:', error) })
}
if (controlMinConnections > 0) {
  void Promise.all(Array.from({ length: controlMinConnections },
    async () => { (await controlPool.connect()).release() }))
    .catch((error: unknown) => { console.error('[gateway] PostgreSQL control pool warm-up failed:', error) })
}
const startupAbort = new AbortController()
const onStartupSignal = (): void => { startupAbort.abort() }
process.once('SIGINT', onStartupSignal)
process.once('SIGTERM', onStartupSignal)
const context = await (async () => {
  try {
    return await withDatabaseStartupRetry(async () => {
      if (fixedRelease) {
        const approved = installedRelease(programRoot, process.env.HGW_RELEASE_AUTHORITY)
        const business = await verifyFixedGovernance(pool, programRoot, approved, cfg.organizationSlug, cfg.computeNodeName)
        for (const endpoint of new Set([controlPool, admissionPool])) {
          if (endpoint !== pool) await verifyFixedGovernance(endpoint, programRoot, approved, cfg.organizationSlug, cfg.computeNodeName)
        }
        await verifyFixedContent(programRoot, approved, cfg.nodeContent)
        return business
      }
      await runMigrations(pool, join(import.meta.dirname, '../deploy/postgres/migrations'))
      const business = await resolvePostgresRuntimeContext(pool, cfg.organizationSlug, cfg.computeNodeName)
      if (admissionPool !== pool) {
        const admission = await resolvePostgresRuntimeContext(admissionPool, cfg.organizationSlug, cfg.computeNodeName)
        if (admission.organizationId !== business.organizationId || admission.nodeId !== business.nodeId) {
          throw new Error('The admission forward must reach the governance database of this computer.')
        }
      }
      return business
    }, {
      initialDelayMs: cfg.databaseStartupRetryInitialMs,
      maxDelayMs: cfg.databaseStartupRetryMaxMs,
      signal: startupAbort.signal,
      onRetry: (error, delayMs) => {
        console.error(
          `[gateway] PostgreSQL unavailable during startup (${errorCodeForDiagnostics(error)}); retrying in ${String(delayMs)}ms`,
        )
      },
    })
  } catch (error) {
    await closeGatewayPools().catch(() => { /* preserve the startup failure or signal outcome */ })
    if (startupAbort.signal.aborted) process.exit(0)
    // Do not rethrow into a supervisor restart loop: the release parks with a
    // degraded health surface so operators get one logged failure plus a
    // reachable diagnostic endpoint instead of unbounded respawns.
    const reason = error instanceof Error ? error.message : String(error)
    console.error(`[gateway] startup failed permanently; parking with degraded health: ${reason}`)
    const { createServer } = await import('node:http')
    const degraded = createServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: false,
        release: cfg.releaseId,
        configurationRevision: cfg.configurationRevision,
        startupFailed: true,
        detail: reason.slice(0, 300),
      }))
    })
    degraded.on('error', (listenError: unknown) => {
      console.error(`[gateway] degraded health listener failed: ${String(listenError)}`)
    })
    degraded.listen(cfg.port, '127.0.0.1', () => {
      console.error(`[gateway] degraded health listener on http://127.0.0.1:${String(cfg.port)}`)
    })
    // The startup signal handlers only abort the aborted startup attempt;
    // a parked process still answers termination requests.
    const leaveParked = (): void => process.exit(0)
    process.once('SIGINT', leaveParked)
    process.once('SIGTERM', leaveParked)
    // A referenced interval keeps the event loop alive even when the port
    // cannot be bound; a pending promise alone does not hold a process open.
    setInterval(() => {}, 3_600_000)
    // Never resolves: keeps the narrowed PostgresRuntimeContext type while
    // the process stays parked.
    return await new Promise<PostgresRuntimeContext>(() => { /* parked */ })
  } finally {
    process.removeListener('SIGINT', onStartupSignal)
    process.removeListener('SIGTERM', onStartupSignal)
  }
})()
const maintenance = new PostgresMaintenanceService(context, cfg.nodeStaleMs)
const gatewayLockDirectory = join(nodeControlPaths(cfg.stateRoot).gatewayModels, context.nodeId)
const gatewayControl = await acquireGatewayControl(gatewayLockDirectory)
startupDatabaseConsumers.push(() => gatewayControl.release())
const controlContext = { ...context, pool: controlPool }
const controlMaintenance = new PostgresMaintenanceService(controlContext, cfg.nodeStaleMs)
// Every cached dependency belongs to the data generation observed before loading it.
const baselineWriteEpoch = await controlMaintenance.currentWriteEpoch()
const governanceRebuildAdmission = await GovernanceRebuildAdmission.open(context, baselineWriteEpoch)
async function assertCurrentDataEpoch(): Promise<void> {
  if (await controlMaintenance.currentWriteEpoch() !== baselineWriteEpoch) {
    throw new GatewayWriteEpochError()
  }
}
const auth = new PostgresAuthService(context, cfg)
const users = new PostgresUserService(context, cfg)
const userPreferences = new PostgresAccountPreferencesService(context, cfg)
const contentVolume = new NodeContentConnection(cfg, context)
const nodeProjects = new NodeProjectMetadata(context, contentVolume)
const nodeFiles = new NodeProjectFiles(cfg,context,contentVolume,createNodePluginProofs(effectiveEnvironment.HGW_NODE_PLUGIN_PROOFS_FILE,cfg.runtimeRequestTimeoutMs))
const executionIdentity = new GatewayExecutionIdentity(context.pool,context.nodeId,contentVolume,cfg.desktop.idleTtlMs)
const projects = new PostgresProjectService(context, cfg, context.nodeId, {metadata:nodeProjects,
  ...(cfg.nodeContent ? {requirePhysical:true,publication:()=>publication,ready:()=>contentVolume.ready()} : {})})
const audit = new PostgresAuditService(context)
const governance: GatewayModelGovernanceService = new PostgresModelGovernanceService(
  context,
  new OrganizationModelCredentialCipher(
    loadOrganizationModelCredentialKey(cfg.organizationModelCredentialKeyFile),
  ),
  cfg.usageTimeZone, contentVolume,
)
const collaboration = new PostgresCollaborationService(context, context.nodeId as RuntimeNodeId, contentVolume, nodeProjects)
const documentLocations = new PostgresDocumentLocations(context, cfg.runtimeCatalog, context.nodeId as import('./runtime-catalog.ts').RuntimeNodeId)
const personalDocumentGate=cfg.nodeContent?new PeerProjectFileGate(cfg.stateRoot,'personal-document-handoff'):undefined
const nodeDocuments:NodeContentDocuments = new NodeContentDocuments(new NodeDocumentAuthority(context,documentLocations,contentVolume),input=>localDocuments.inspectPublicationRoot(input),
  personalDocumentGate?{gate:personalDocumentGate,inspect:(user,maxRows,cursor)=>localDocuments.inspectPersonalHistory(user,maxRows,cursor)}:undefined)
const documentCatalog = new PostgresDocumentCatalogService(context, cfg.archiveRetentionDays, context.nodeId as RuntimeNodeId, nodeDocuments)
const documentCatalogHandlers = createDocumentCatalogHandlers(documentCatalog, audit)
const push = createPostgresPushService(context, cfg, contentVolume)
const principalKeys = loadPrincipalKeys(cfg.principalKeyDir, cfg.organizationSlug, cfg.principalAssertionTtlMs)
await maintenance.publishPrincipalKey(principalKeys.publicKeyPem, baselineWriteEpoch)
const instanceRepository = new PostgresInstanceRepository(context, cfg.instancePortBase, nodeProjects, nodeFiles, cfg.runtimeTokenCacheMs)
const authenticateRuntimeControlToken = (token: string) =>
  instanceRepository.authenticateRuntimeControlToken(token, controlPool, baselineWriteEpoch)
const conversations = new PostgresConversationStore(pool, contentVolume, context.nodeId)
// Launcher is local child-process (dev) unless HGW_LAUNCHER=systemd (Linux prod);
// the systemd options factory is only evaluated in the systemd case.
const launcher = selectLauncher(cfg, () => ({
  systemd: {
    usersRoot: cfg.usersRoot,
    projectRuntimesRoot: cfg.projectRuntimesRoot,
    projectPathRoots: cfg.projectPathRoots,
    execStart: cfg.dshCommand,
    projectSupervisor: cfg.systemdProjectSupervisor,
    gatewayDir: cfg.gatewayDir,
    inaccessiblePaths: [
      cfg.runtimeCredentialDir,
      cfg.principalKeyDir,
      cfg.organizationModelCredentialKeyFile,
      cfg.webhookSecretKeyFile,
      cfg.tunnelCredentialKeyFile,
      cfg.bootstrapAdminPasswordFile,
      ...(cfg.steward.readerDatabaseUrlFile === undefined ? [] : [cfg.steward.readerDatabaseUrlFile]),
    ],
    memoryMax: cfg.memoryMax,
    cpuQuota: cfg.cpuQuota,
  },
  credentialDir: cfg.runtimeCredentialDir,
  unitDir: cfg.systemdUnitDir,
  commandTimeoutMs: cfg.systemdCommandTimeoutMs,
  grantsProvider: async (runtime) => {
    if (runtime.kind === 'project') return []
    const user = await users.getById(runtime.ownerId)
    if (user === null) return []
    return (await runtimeDirectoryGrants(user, projects)).map(({ path, mode }) => ({ path, mode }))
  },
}))
const resourceBudget = new NodeResourceBudget(pool, context.organizationId, context.nodeId, cfg.resourceBudget, baselineWriteEpoch)
await resourceBudget.configure()
const gatewayModelBudget = await GatewayModelBudget.open(resourceBudget, gatewayLockDirectory)
startupDatabaseConsumers.push(() => gatewayModelBudget.abandonStartup())
const accessMonitor = new PostgresAccessMonitor(context, cfg.accessInvalidationPollMs, accessListenerPool,
  Math.max(cfg.accessInvalidationPollMs, cfg.accessInvalidationHealthyPollMs), cfg.verificationPackage !== undefined)
startupDatabaseConsumers.push(() => accessMonitor.close())
const localAccessMonitor = scopeAccessMonitor(accessMonitor, context.nodeId as RuntimeNodeId)
const principalDirectory = new NodePrincipalDirectory(context, cfg.runtimeTokenCacheMs)
const forwardAuthority = createGatewayForwardAuthority(principalDirectory,
  { audienceNode: context.nodeId as RuntimeNodeId, organization: cfg.organizationSlug }, cfg.principalAssertionTtlMs)
localAccessMonitor.subscribe((subject) => {
  if (subject.documentCatalog === true || subject.shareId !== undefined || subject.sharePolicy === true || subject.browserProfileId !== undefined) return
  instanceRepository.invalidateRuntimeTokenCache()
})
// Issuer-key entries are keyed by *foreign* nodes: a revocation on another
// node emits that node's id, which the scoped monitor would filter out.
accessMonitor.subscribe((subject) => {
  if (subject.documentCatalog === true || subject.shareId !== undefined || subject.sharePolicy === true || subject.browserProfileId !== undefined) return
  principalDirectory.invalidate()
})
const progress = new PostgresProgressService(context, { nodeContent: contentVolume, collaboration, governance, budget: gatewayModelBudget, accessMonitor: localAccessMonitor,
  usage: new PostgresProgressUsage(context, governance, cfg.progress.usageReplayBatchSize, assertCurrentDataEpoch, contentVolume),
  trackWrite: operation => trackWriter(operation), assertDataEpoch: assertCurrentDataEpoch,
  beforeDispatch: async () => {
    await assertCurrentDataEpoch()
    if (await maintenanceGate() !== 'open') throw new Error('Project progress is paused for maintenance')
  },
}, cfg.progress)
const instances = new InstanceManager(instanceRepository, cfg, launcher, {
  principalPublicKey: principalKeys.publicKeyPem,
  reconnectProbeKey: digest => principalKeys.signer.reconnectProbeKey(digest),
  nodeId: context.nodeId as RuntimeNodeId,
}, resourceBudget, gatewayModelBudget, 'existing')
instances.prepareRecovery = async () => { throw new RuntimeStartBlockedError('unavailable') }
const desktops = new DesktopCoordinator(new PostgresDesktopCoordinatorRepository(context), instances, cfg.desktop, audit)
const archives = new NodeArchiveRouter(context, cfg.archiveRetentionDays,contentVolume,new ArchiveFileStaging(cfg.stateRoot))
archives.setRuntimeReader(createArchiveRuntimeReader({ cfg, users, projects, instances, principals: principalKeys.signer,
  authorizeAdministrator: id => instanceRepository.authorizeAdministrator(id) }))

const nodeConfiguration = new NodeConfigurationStore(context, cfg, effectiveEnvironment, nodeConfigurationAuthority(context))
await nodeConfiguration.initialize()
const backups = new PostgresBackupService(context)
const deploymentCommands = createDeploymentCommands(cfg.pgDumpCommand, cfg.pgRestoreCommand, cfg.psqlCommand,
  { command: cfg.pgConnectionCommand, timeoutMs: cfg.pgConnectionTimeoutMs })

const writeGate = new GatewayWriteGate()
let stoppingWriters = false
const readWriteGate = (authority: PostgresMaintenanceService): Promise<WriteGateVerdict> =>
  writeGate.refresh(() => authority.writeGate(baselineWriteEpoch), () => stoppingWriters)
const refreshMaintenanceGate = (): Promise<WriteGateVerdict> => readWriteGate(maintenance)
const refreshNodeControlGate = (): Promise<WriteGateVerdict> => readWriteGate(controlMaintenance)
const maintenanceGate = async (): Promise<WriteGateVerdict> => {
  if (stoppingWriters) return 'maintenance'
  return writeGate.cached(performance.now()) ?? refreshMaintenanceGate()
}
// Mutating HTTP requests count from gate admission until their handler settles;
// periodic sweeps count for their whole run. Proxied /api requests are
// exempt except for the individual download ledger writes. Client-held
// streams must never block quiesce. The heartbeat
// publishes the total so the applier's quiesce waits for work already past
// the gate, not just for new admissions to stop.
let writersInFlight = 0
const writerWaiters = new Set<() => void>()
const releaseWriter = (): void => {
  writersInFlight -= 1
  if (writersInFlight === 0) {
    for (const resolve of writerWaiters) resolve()
    writerWaiters.clear()
  }
}
const waitForWriters = (): Promise<void> => writersInFlight === 0
  ? Promise.resolve() : new Promise(resolve => { writerWaiters.add(resolve) })
const trackWriter = <T>(operation: () => Promise<T>): Promise<T> => {
  writersInFlight += 1
  return Promise.resolve()
    .then(operation)
    .finally(releaseWriter)
}
instances.startAdmission = operation => trackWriter(async () => {
  const verdict = await refreshMaintenanceGate()
  if (verdict !== 'open') throw new RuntimeStartBlockedError(verdict)
  return operation()
})
const writerSpan = (): (() => void) => {
  writersInFlight += 1
  return releaseWriter
}
const admitWriter = <T>(operation: () => Promise<T>): Promise<T> => trackWriter(async () => {
  const verdict = await refreshMaintenanceGate()
  if (verdict !== 'open') throw new RuntimeStartBlockedError(verdict)
  return operation()
})
governance.projectionWrite = admitWriter
let heartbeatInFlight: Promise<void> | undefined
let heartbeatVerdict: WriteGateVerdict | undefined
let onOpenHeartbeat: (reopened: boolean) => void = () => {}
// A never-reported node may count as stopped. Publish the enforced gate
// before the first business admission, even when startup is in maintenance.
async function reportGatewayHeartbeat(): Promise<void> {
  const verdict = await refreshNodeControlGate()
  const reportedEpoch = writeGate.epoch
  if (verdict !== 'stale-epoch') {
    await controlMaintenance.heartbeat(reportedEpoch, writersInFlight, baselineWriteEpoch,
      startupComplete ? releaseObservation : undefined)
  }
  heartbeatVerdict = verdict
  writeGate.reportedHeartbeat(verdict, reportedEpoch)
  if (startupComplete && !stoppingWriters && verdict === 'open'
    && writeGate.verdict === 'open' && reportedEpoch === writeGate.epoch) {
    onOpenHeartbeat(writeGate.confirmReopen(reportedEpoch))
  }
}
await reportGatewayHeartbeat()
if (heartbeatVerdict === 'stale-epoch') throw new GatewayWriteEpochError()
const heartbeatTimer = setInterval(() => {
  if (heartbeatInFlight !== undefined) return
  heartbeatInFlight = reportGatewayHeartbeat().catch((error: unknown) => {
    console.error('[gateway] maintenance heartbeat failed:', error)
  }).finally(() => { heartbeatInFlight = undefined })
}, cfg.nodeHeartbeatMs)
heartbeatTimer.unref()
startupDatabaseConsumers.push(() => {
  clearInterval(heartbeatTimer)
  return heartbeatInFlight
})
const webhookDeliveries = new PostgresWebhookDeliveryService(context)
const webhookEndpoints = new PostgresWebhookEndpointService(context,
  new WebhookSecretCipher(loadOrganizationModelCredentialKey(cfg.webhookSecretKeyFile)))
const tunnelAccess = new GatewayTunnelAccess({
  store: new PostgresTunnelAccessStore(context),
  cipher: new TunnelCredentialCipher(loadOrganizationModelCredentialKey(cfg.tunnelCredentialKeyFile)),
  organizationId: context.organizationId,
  nodeId: context.nodeId,
  target: `http://127.0.0.1:${String(cfg.port)}`,
  stateDir: cfg.tunnelStateDir,
  startupTimeoutMs: cfg.tunnelStartupTimeoutMs,
  closeTimeoutMs: cfg.tunnelCloseTimeoutMs,
  probeIntervalMs: cfg.tunnelProbeIntervalMs,
  authorizeAdministrator: actorUserId => instanceRepository.authorizeAdministrator(actorUserId),
  envBinaryPath: cfg.cloudflaredBin,
})
const pluginState = new PostgresPluginState(context, contentVolume, nodeFiles)
const protection = new Context()
pluginState.startGuard = null
try {
  await protection.plugin(pluginStartProtection(pluginState, instances))
} catch (error) {
  console.error('[gateway] Plugin changes and unverified starts blocked. / 插件变更和未验证的启动已暂停。', error)
}
const pluginInventory = new PostgresPluginInventory(context, contentVolume, instances)
const stewardStatementPool = createPostgresPool(databaseUrl, {
  max: 4,
  maxCheckoutQueue: cfg.databaseMaxCheckoutQueue,
  connectionTimeoutMillis: cfg.databaseConnectionTimeoutMs,
  application_name: 'dsh-steward-write',
})
gatewayPools.add(stewardStatementPool)
async function stewardDatabaseReader(file: string | undefined) {
  if (!cfg.steward.enabled) return undefined
  if (file === undefined) {
    console.warn('[gateway] Steward reads and previews require HGW_STEWARD_READ_DATABASE_URL_FILE')
    return undefined
  }
  const handle = await open(file, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW))
  try {
    if (await privateFileState(file, await handle.stat(), 8192) !== 'private') {
      throw new Error('HGW_STEWARD_READ_DATABASE_URL_FILE must be a private regular file')
    }
    const url = (await handle.readFile('utf8')).trim()
    if (url === '') throw new Error('HGW_STEWARD_READ_DATABASE_URL_FILE is empty')
    return createPostgresPool(url, {
      max: 4,
      maxCheckoutQueue: cfg.databaseMaxCheckoutQueue,
      connectionTimeoutMillis: cfg.databaseConnectionTimeoutMs,
      application_name: 'dsh-steward-read',
    })
  } finally { await handle.close() }
}
const stewardReader = await stewardDatabaseReader(cfg.steward.readerDatabaseUrlFile)
if (stewardReader !== undefined) gatewayPools.add(stewardReader)
const stewardQuery = new StewardQueryService(context, cfg.steward.enabled, stewardStatementPool, stewardReader)
const performanceObserver = new GatewayPerformanceObserver({
  enabled: cfg.performanceEnabled,
  eventLoopResolutionMs: cfg.performanceEventLoopResolutionMs,
})
const runtimeCatalog = new PostgresRuntimeCatalog(context, cfg.runtimeCatalog, context.nodeId as RuntimeNodeId)
const nodeAccess = new PostgresNodeAccessService(context, cfg.nodeAccess, cfg.runtimeCatalog, controlPool, baselineWriteEpoch)
const nodeChannels = new GatewayNodeChannels(nodeAccess, cfg.nodeChannel)
const nodeServices = new GatewayNodeServices(nodeAccess, nodeChannels, cfg.nodeService)
const computerAccess = new PostgresComputerAccess(context, cfg.runtimeCatalog, context.nodeId as import('./runtime-catalog.ts').RuntimeNodeId)
const topology = new PostgresDeploymentTopology(context, { legacyForwarding: cfg.nodeService.forwarding,
  refreshAfterMs: cfg.deploymentContextRefreshMs, pageSize: cfg.runtimeCatalog.pageSize, maxBytes: cfg.runtimeCatalog.maxBytes,
  allowedOrigins: cfg.publicOrigins, monitor: accessMonitor })
const runtimeAdmission = new PostgresRuntimeAssetAdmission(context, baselineWriteEpoch, cfg.nodeContent === undefined ? undefined : nodeProjects, admissionPool)
const nodeServiceProxy = new GatewayNodeServiceProxy({
  assertNode: id => topology.assertNode(id),
  localNodeId: context.nodeId as RuntimeNodeId,
  resolveForAccount: (actor, id) => runtimeCatalog.resolveForAccount(actor, id),
  resolveForAdministrator: (actor, id) => runtimeCatalog.resolveForAdministrator(actor, id),
  resolvePlacement: (actor, selection) => runtimeRouter.placement(actor, selection),
  resetScopeCookie: () => scopeCookie('personal', cfg),
  authorizeAdministratorNode: (actor, id) => nodeAccess.authorizeAdministratorNode(actor, id),
  authorizeAccountNode: (actor, id) => computerAccess.authorize(actor.id, id),
  ...(cfg.nodeService.preparedReadDelegation === true ? {
    approvePersonalRead: (request: Parameters<typeof runtimeAdmission.approvePersonalRead>[0]) =>
      runtimeAdmission.approvePersonalRead(request, principalKeys.publicKeyPem),
  } : {}),
}, nodeServices, cfg.upstreamTimeoutMs, cfg.nodeService, accessMonitor,
async (target, user, request, personalRead) => {
  // Attach the placement this Gateway already authorized so the destination
  // can adopt it as a checked placement; scope and runtime storage are
  // node-local data the destination resolves itself.
  const environment = target.environment
  const accessRevision = accessMonitor.currentRevision()
  return principalKeys.signer.issueForward({
    issuerNode: context.nodeId, audienceNode: target.nodeId, user,
    selection: { runtimeId: target.runtimeId ?? null, target: target.resolvedTarget ?? null },
    ...(environment === undefined || target.resolvedTarget === undefined
      ? {} : { context: { environment: { id: environment.id, nodeId: environment.node.id, nodeName: environment.node.name },
        ...(personalRead === undefined ? {} : { personalRead }),
      } }),
    request,
    ...(accessRevision === undefined ? {} : { accessRevision: String(accessRevision) }),
  })
})
const runtimeRouter = new GatewayRuntimeRouter(new LocalRuntimeAdapter({ collaboration, instances }), {
  catalog: runtimeCatalog, localNodeId: context.nodeId as RuntimeNodeId,
})
const nodeSqlite=new NodePrivateSqliteHost(cfg.stateRoot,cfg.runtimeRequestTimeoutMs)
const personalIndex = new PersonalNodeIndex(cfg.stateRoot,nodeSqlite)
const workspaceCatalog = new PostgresWorkspaceCatalog(context, context.nodeId as RuntimeNodeId, personalIndex, contentVolume)
const runtimeManagement = new PostgresRuntimeManagement(context, cfg)
const poolUsage = (source: typeof pool) => ({
  total: source.totalCount, idle: source.idleCount, waiting: source.waitingCount,
  maximum: source.options.max ?? null, admission: poolAdmissionSnapshot(source),
})
const releaseAssets = ReleaseAssets.forConfig(cfg)
const hostChromeVersion = detectChromeVersion(cfg.browserProfiles.chromeExecutablePath)
const browserProfileService = new BrowserProfileService(context, {
  ...(hostChromeVersion === undefined ? {} : { hostChromeVersion }),
  temporaryIdleSeconds: cfg.browserProfiles.temporaryIdleSeconds,
  hostMountAllowedRoots: cfg.browserProfiles.hostMountAllowedRoots,
  hostMountForbiddenRoots: [
    cfg.stateRoot,
    cfg.usersRoot,
    cfg.projectsRoot,
    cfg.userProjectsRoot,
    cfg.projectRuntimesRoot,
    cfg.backupDir,
    cfg.gatewayDir,
    cfg.dshRepoRoot,
    ...cfg.projectPathRoots,
  ],
})
const browserProfiles = createBrowserProfileController({
  enabled: cfg.browserProfiles.enabled,
  hostMountAllowedRoots: cfg.browserProfiles.hostMountAllowedRoots,
  nodeId: context.nodeId,
  service: browserProfileService,
  createDaemon: (callbacks) => new ManagedBrowserDaemon({
    profilesRoot: cfg.browserProfiles.profilesRoot,
    ...(cfg.browserProfiles.chromeExecutablePath === undefined ? {} : { chromeExecutablePath: cfg.browserProfiles.chromeExecutablePath }),
    ...(cfg.browserProfiles.camoucatExecutablePath === undefined ? {} : { camoucatExecutablePath: cfg.browserProfiles.camoucatExecutablePath }),
    ...(cfg.browserProfiles.camoucatDockerDir === undefined ? {} : { camoucatDockerDir: cfg.browserProfiles.camoucatDockerDir }),
    ...(cfg.browserProfiles.fingerprintChromiumExecutablePath === undefined ? {} : { fingerprintChromiumExecutablePath: cfg.browserProfiles.fingerprintChromiumExecutablePath }),
    vncDisplayBackend: cfg.browserProfiles.vncDisplayBackend,
    vncDockerImage: cfg.browserProfiles.vncDockerImage,
    ...(cfg.browserProfiles.nativeVncHost === undefined ? {} : { nativeVncHost: cfg.browserProfiles.nativeVncHost }),
    ...(cfg.browserProfiles.nativeVncPort === undefined ? {} : { nativeVncPort: cfg.browserProfiles.nativeVncPort }),
    ...(cfg.browserProfiles.nativeVncPassword === undefined ? {} : { nativeVncPassword: cfg.browserProfiles.nativeVncPassword }),
  }, callbacks),
  createBroker: (daemon, onLeaseChanged) => new GatewayBrowserStreamBroker(browserProfileService, daemon, onLeaseChanged),
})
const remoteDesktop = new RemoteDesktopService(cfg.remoteDesktopDir, remoteDesktopAdministration(context), undefined, context.organizationId)
const managedRemoteDesktop = cfg.remoteDesktopEnabled ? remoteDesktop : undefined
if (cfg.launcher === 'systemd') await managedRemoteDesktop?.prepareRuntimeStore()
const desktopCredentials = new Context()
const loadDesktopCredentials = () => desktopCredentials.plugin(LocalCredentialProvider, {})
let desktopCredentialFiber: ReturnType<typeof loadDesktopCredentials> | undefined
const remoteDesktopBroker = managedRemoteDesktop === undefined ? undefined : new GatewayDesktopBroker(async (ref, signal) => {
  try {
    await (desktopCredentialFiber ??= loadDesktopCredentials())
    return (await desktopCredentials.credentials.resolve(credentialRef(ref), undefined, signal))?.value
  } catch {
    throw new RemoteDesktopServiceError(503, 'remote-desktop-node-credentials-unavailable')
  }
})
const externalUsers = new ExternalUsers(context, cfg)
const artifactShares = new ArtifactShares(context, cfg.upstreamResponseLimitBytes)
const deps: GatewayDeps = {
  ...(activeRelease === undefined ? {} : { activeRelease }),
  revalidateOnComputer:token=>auth.validateOnComputer(token),
  qualifyStreamOnComputer: token => auth.qualifyForStreamOnComputer(token, pool),
  streamPrincipalAuthority: {
    qualifyForStream: token => auth.qualifyForStreamOnComputer(token, controlPool),
    projectForUser: (projectId, userId) => collaboration.projectForUser(projectId, userId, controlPool),
  },
  projectMetadata: nodeProjects,
  projectNames: new PrimaryProjectNames(context, () => topology.read(), cfg.projectNameKeyFile, cfg.upstreamTimeoutMs),
  personalDirectory: workspaceCatalog,
  nodeContent: contentVolume,
  topology,
  nodeConnection: new GatewayNodeConnection(context, cfg, effectiveEnvironment, nodeConfigurationAuthority(context), topology),
  documentLocations,
  documentOverview: documentCatalog,
  computerAccess,
  runtimeManagement,
  runtimeCatalog,
  resourceDiagnostics: new PostgresResourceDiagnostics(context, cfg.runtimeCatalog, cfg.runtimeCleanupTimeoutMs),
  nodeChannels,
  nodeServices,
  nodeServiceProxy,
  nodeServiceIdentity: {
    nodeId: context.nodeId as RuntimeNodeId, organizationId: context.organizationId,
    authorize: (token, input) => cfg.nodeService.preparedReadDelegation
      ? nodeAccess.authorizeServiceIdentity(token, input) : nodeAccess.authorizeChannel(token, input),
  },
  ...forwardAuthority,
  runtimeRouter,
  performance: performanceObserver,
  cfg,
  auth,
  users,
  userPreferences,
  projects,
  audit,
  governance,
  collaboration,
  sessionShares: new PostgresSessionShareService(context),
  externalUsers,
  fileDownloads: new FileDownloads(context, admitWriter),
  artifactShares,
  browserProfiles,
  browserProfileContext: context,
  projectDecisions: collaboration,
  progress,
  documents: documentCatalog,
  archives,
  push,
  instances,
  desktops,
  desktopAccess: new DesktopAccess(context),
  pluginAccess: new PluginAccess(context),
  terminalAccess: new TerminalAccess(context),
  sshAccess: new SshAccess(context),
  stewardAccess: new StewardAccess(context),
  rescueApprovals: principalKeys.signer,
  memoryAccess: new MemoryAccess(context),
  sshTargets: new PostgresSshTargetService(context),
  verificationHosts: new VerificationHosts(context),
  pluginManagement: new GatewayPluginManagement({ users, projects, instances, cfg, pluginState, pluginInventory }, principalKeys.signer, context.nodeId),
  pluginState,
  pluginInventory,
  terminalManagement: new GatewayTerminalManagement({ users, projects, instances, cfg }, principalKeys.signer, context.nodeId),
  webhookDeliveries,
  webhookEndpoints,
  tunnelAccess,
  webhookIntake: new GatewayWebhookIntake({ cfg, users, instances, collaboration },
    webhookEndpoints, webhookDeliveries, principalKeys.signer),
  accessMonitor: localAccessMonitor,
  maintenance,
  nodeConfiguration,
  nodeAccess,
  maintainNodeConnection: (operation, token, input) => {
    if (stoppingWriters) throw new NodeAccessError(503, 'node-access/unavailable')
    return nodeAccess.maintainConnection(operation, token, input, baselineWriteEpoch)
  },
  backups,
  remoteDesktop,
  backupWork: new PostgresDeploymentBackups(context, cfg, databaseUrl, deploymentCommands, effectiveEnvironment),
  migrationPlan: () => migrationPlan(pool, cfg.deployMigrationsDir),
  maintenanceGate,
  leaseControlGate: refreshNodeControlGate,
  governanceRecovery: governanceRebuildAdmission,
  writerSpan,
  releaseAssets,
  resourceCheckout,
  databasePerformance: () => ({
    ...poolUsage(pool), control: poolUsage(controlPool), accessListener: poolUsage(accessListenerPool),
    ...(admissionPool === pool ? {} : { sessionAdmission: poolUsage(admissionPool) }),
  }),
  readiness: async (signal) => {
    signal?.throwIfAborted()
    await accessMonitor.checkControlReadiness()
    await controlMaintenance.checkGatewayReadiness(baselineWriteEpoch, signal)
  },
}

const admitStartupWriter = async (operation: () => Promise<void>): Promise<void> => {
  try {
    await admitWriter(operation)
  } catch (error) {
    if (!(error instanceof RuntimeStartBlockedError) || error.reason !== 'maintenance') throw error
  }
}
let assignmentsPending = true
const initializeAssignments = writeGate.heartbeatTask(admitStartupWriter, {
  due: () => assignmentsPending,
  run: async maintenanceEpoch => {
    const startedAt = performance.now()
    try {
      await instanceRepository.initialize({ writeEpoch: baselineWriteEpoch, maintenanceEpoch })
    } catch (error) {
      if (!(error instanceof GatewayWindowError)) throw error
      writeGate.observe(error.verdict, error.maintenanceEpoch, startedAt)
      return
    }
    assignmentsPending = false
  },
})

await assertCurrentDataEpoch()
await initializeAssignments()
try {
  if (assignmentsPending) throw new RuntimeStartBlockedError('maintenance')
  await admitWriter(() => desktops.initialize())
  await admitWriter(async () => {
    if (await deps.users.count() === 0) {
      const password = randomBytes(12).toString('base64url')
      await writeBootstrapAdminPassword(cfg.bootstrapAdminPasswordFile, password)
      try {
        await deps.users.create({ username: BOOTSTRAP_ADMIN_USERNAME, password, role: 'admin' })
      } catch (error: unknown) {
        await removeBootstrapAdminPassword(cfg.bootstrapAdminPasswordFile).catch(() => {
          // Preserve the user-creation failure; a stale file is surfaced on the
          // next bootstrap attempt instead of hiding the original database error.
        })
        throw error
      }
      console.log(`[gateway] bootstrap admin created — username: admin; password written to owner-only file ${cfg.bootstrapAdminPasswordFile}`)
      console.log('[gateway] 首次登录后会强制修改密码。')
    }
  })
} catch (error) {
  // A maintenance restart serves the control UI without creating accounts.
  if (!(error instanceof RuntimeStartBlockedError) || error.reason !== 'maintenance') throw error
}

const personalExecutionStopGate = (): WriteGateVerdict => stoppingWriters ? 'maintenance' : 'open'
const proxyHandlers = createProxyHandlers(deps, principalKeys.signer, runtimeAdmission, personalExecutionStopGate)
const runtimeAssets = new RuntimeAssets({
  cfg, localNodeId: context.nodeId as RuntimeNodeId, admission: runtimeAdmission,
  instances, monitor: accessMonitor, signer: principalKeys.signer,
  releaseCombo: cfg.runtimeAssetCacheMaxBytes === 0 ? undefined : releaseComboReader(cfg.releaseRoot),
  forward: (req, res, actor, placement, generation, delivery) => nodeServiceProxy.asset(req, res, actor, placement, generation, delivery),
})
await accessMonitor.synchronize()
// Browser document operations run against each scope's filesystem root so a
// panel read never starts a runtime; chat/agent work still launches one.
const recoveryFileGate=cfg.nodeContent && effectiveEnvironment.HGW_PEER_BACKUP_CONFIG_FILE ? new PeerProjectFileGate(cfg.stateRoot) : undefined
const localDocuments:LocalDocumentBroker = new LocalDocumentBroker({
  projectFileAdmission:recoveryFileGate,personalFileAdmission:personalDocumentGate,
  cfg,
  nodeId: context.nodeId as RuntimeNodeId,
  computerAccess: deps.computerAccess,
  users,
  projects,
  collaboration,
  organizationId: context.organizationId,
  catalog: documentCatalogHandlers,
  accessMonitor: localAccessMonitor,
  writes: {
    retain: trackWriter,
    admit: async (operation) => {
      try {
        await admitWriter(operation)
      } catch (error) {
        if (error instanceof RuntimeStartBlockedError) {
          throw new UserDocError('Document storage is unavailable during maintenance or after a database restore.',
            DOCUMENT_STORE_UNAVAILABLE_CODE, { cause: error })
        }
        throw error
      }
    },
  },
})
const documentAdmin = createGatewayDocumentAdminHandler({
  instances: deps.instances,
  users,
  projects,
  collaboration,
  principals: principalKeys.signer,
  audit,
  maxResponseBytes: cfg.upstreamResponseLimitBytes,
  local: localDocuments,
})
const localDrafts = new LocalNodeDrafts(cfg.stateRoot,nodeSqlite,cfg.draftHistory)
const draftStore = projectNodeDrafts(context, localDrafts, contentVolume,cfg.draftHistory)
const publication:NodeContentPublication = new NodeContentPublication({
  ...nodeCorePublicationChecks({conversations,collaboration,execution:executionIdentity,progress,plugins:pluginState,files:nodeFiles}),
  workspace:input=>workspaceCatalog.verifyNodeContent(input),
  documents:input=>nodeDocuments.verifyNodeContent(input),
  drafts:input=>draftStore.verifyNodeContent(input),
  archive:input=>archives.verifyNodeContent(input,'archive'),
  search:input=>archives.verifyNodeContent(input,'search'),
})
deps.contentMigrations = new NodeContentMigrationAdmin(context,()=>contentVolume.ready(),instances,publication)
deps.sourceRetirement = new NodeContentSourceRetirement(context,()=>contentVolume.ready())
const peerBackupRelay = new PeerBackupRelay(nodeServices, cfg.nodeService, cfg.upstreamTimeoutMs, accessMonitor)
const peerFileSource=effectiveEnvironment.HGW_PEER_PROJECT_SNAPSHOTS_FILE
const peerFiles=peerFileSource?new NativePeerProjectSnapshots(peerFileSource,cfg.runtimeRequestTimeoutMs,context,contentVolume,nodeFiles,
  input=>localDocuments.snapshotProjectDocumentRoots({organizationId:context.organizationId,nodeId:context.nodeId,projectPublicId:input.projectId,
    rootId:input.rootId,origin:input.origin,projectPath:input.workspace,cursor:input.cursor})):undefined
const governanceRebuild = governanceRebuildAdmission === undefined ? undefined : new GovernanceRebuildGateway({
  context, config: cfg, limits: cfg.recoveryInspection, pageSize: cfg.recoveryInspection.pageSize, volume: contentVolume,
  assertStopped: target => instances.assertRuntimeQuiescent(target),
  prepareProfile: target => instances.prepareRecoveryProfile(target),
})
if (governanceRebuild !== undefined) {
  instanceRepository.resolveLocalPaths = target => governanceRebuild.adapter.localPaths(target)
  users.resolveLocalHomes = ids => governanceRebuild.data.accountHomes(ids)
  runtimeManagement.resolveLocalHomes = ids => governanceRebuild.data.accountHomes(ids)
}
const peerBackups = await createPeerBackupGateway({ context, stateRoot: cfg.stateRoot, invalidate: id => peerBackupRelay.invalidate(id), configFile: effectiveEnvironment.HGW_PEER_BACKUP_CONFIG_FILE,
  config: cfg, prepareProfile: target => instances.prepareRecoveryProfile(target),
  ...(effectiveEnvironment.HGW_PEER_PERSONAL_SNAPSHOTS_FILE ? { personalFiles:new PeerPersonalFiles(context.pool,
    effectiveEnvironment.HGW_PEER_PERSONAL_SNAPSHOTS_FILE,cfg.runtimeRequestTimeoutMs,target=>instances.storageOf(target),
    (owner,root,cursor,rows)=>localDocuments.snapshotPersonalDocumentRoots(owner,root,cursor,rows)) } : {}),
  nodeContent: contentVolume, files:peerFiles, forward: peerBackupRelay.forward,
  recovery:recoveryFileGate?{config:cfg,volume:contentVolume,instances,fileGate:recoveryFileGate,
    prepareProfile: target => instances.prepareRecoveryProfile(target)}:undefined,
  reservedRoots: [cfg.stateRoot, cfg.usersRoot, cfg.projectsRoot, cfg.userProjectsRoot, cfg.projectRuntimesRoot, cfg.backupDir, ...cfg.projectPathRoots] })
instances.prepareRecovery = async runtime => await governanceRebuild?.execution.beforeStart(runtime) ?? peerBackups.beforeRuntimeStart(runtime)
const collaborationReadCache = new CollaborationReadCache()
const unsubscribeReadCache = localAccessMonitor.subscribe((subject) => {
  if (subject.browserProfileId !== undefined) {
    void browserProfiles.invalidateProfile(subject.browserProfileId).catch(error => console.warn('[browser-profiles] invalidation failed', error))
    return
  }
  void browserProfiles.recheckAccess().catch(error => console.warn('[browser-profiles] access check failed', error))
  if (subject.shareId !== undefined || subject.sharePolicy === true) return
  collaborationReadCache.invalidate(subject)
})
const invalidateAccess: GatewayAccessInvalidation = (subject) => {
  if (subject.browserProfileId !== undefined) {
    void browserProfiles.invalidateProfile(subject.browserProfileId).catch(error => console.warn('[browser-profiles] invalidation failed', error))
    return
  }
  if (subject.shareId === undefined && subject.sharePolicy !== true) collaborationReadCache.invalidate(subject)
  proxyHandlers.invalidateAccess(subject)
  nodeServiceProxy.invalidate(subject)
}
const directoryRows = workbenchRows(context, workspaceCatalog, collaboration, cfg.runtimeCatalog, contentVolume)
const server = createGatewayServer(deps, {
  governanceRecovery: governanceRebuild,
  peerBackups,
  workbenchRows: directoryRows,
  nodeDrafts: draftStore,
  browserDocuments: createBrowserDocumentHandler({ locations: documentLocations, organizationId: context.organizationId,
    overview: documentCatalog, overviewConcurrency: cfg.nodeService.maxConnections, overviewDeadlineMs: cfg.documentOverviewDeadlineMs,
    overviewTimeoutMs: cfg.upstreamTimeoutMs, overviewAccessMonitor: accessMonitor,
    origin: cfg.publicOrigins[0]!, responseLimit: cfg.upstreamResponseLimitBytes,
    transfer: { instances: deps.instances, users, projects, collaboration, principals: principalKeys.signer, audit, catalog: documentCatalog,
      maxResponseBytes: cfg.upstreamResponseLimitBytes, upstreamTimeoutMs: cfg.upstreamTimeoutMs } }),
  ...proxyHandlers,
  invalidateAccess,
  invalidateCollaborationReadCache: (scope) => { collaborationReadCache.invalidate(scope) },
  runtimeAssets,
  workbenchCatalog: createGatewayWorkbenchCatalogHandler({
    workspaceCatalog,
    instances,
    collaboration,
    principals: principalKeys.signer,
    maxResponseBytes: cfg.upstreamResponseLimitBytes,
    upstreamTimeoutMs: cfg.upstreamTimeoutMs,
  }),
  runtimeAuthorize: async (req) => {
    const token = runtimeBearerToken(req)
    if (token === undefined) return false
    const pathname = new URL(req.url ?? '/', 'http://local').pathname
    if (isRuntimeStreamControlRequest(pathname, req.method)) {
      return await authenticateRuntimeControlToken(token) ?? false
    }
    if (isRuntimeResourceCompletionRequest(pathname, req.method) || isRuntimeDesktopDetachRequest(pathname, req.method)) {
      return await instanceRepository.authenticateRuntimeCleanupToken(token) ?? false
    }
    try {
      const subject = await instanceRepository.authenticateRuntimeToken(token)
      if (subject !== null) return subject
      return isRuntimeShutdownStorageRequest(pathname, req.method)
        && await instanceRepository.authenticateRuntimeShutdownToken(token) !== null ? 'shutdown-storage' : false
    } catch (error) {
      if (resourceCheckout.getStore() !== undefined && (error instanceof ResourceCheckoutTimeout
        || error instanceof PostgresCheckoutQueueFullError)) throw error
      return false
    }
  },
  runtimePersonalExecutionStopGate: personalExecutionStopGate,
  runtimePersonalExecutionCandidate: req => {
    const token = runtimeBearerToken(req)
    return token === undefined ? null : instanceRepository.personalExecutionCandidate(token)
  },
  runtimeModelCredentialCandidate: req => {
    const token = runtimeBearerToken(req)
    return token === undefined ? null : instanceRepository.modelCredentialCandidate(token)
  },
  runtimeShutdownStorageWriteGate: async () => (await maintenance.writeGate(baselineWriteEpoch)).verdict,
  runtimeResourceCompletionWriteGate: async () => {
    const verdict = await maintenanceGate()
    if (verdict !== 'maintenance') return verdict
    const gate = await controlMaintenance.writeGate(baselineWriteEpoch)
    return gate.verdict === 'maintenance' ? 'open' : gate.verdict
  },
  documentTransferList: createGatewayDocumentTransferListHandler({
    instances: deps.instances,
    users,
    projects,
    collaboration,
    principals: principalKeys.signer,
    audit,
    maxResponseBytes: cfg.upstreamResponseLimitBytes,
    local: localDocuments,
  }),
  documentTransferUpload: createGatewayDocumentTransferUploadHandler({
    instances: deps.instances,
    users,
    projects,
    collaboration,
    principals: principalKeys.signer,
    audit,
    maxResponseBytes: cfg.upstreamResponseLimitBytes,
    local: localDocuments,
  }),
  documentScope: createGatewayDocumentScopeHandler({
    instances: deps.instances,
    users,
    projects,
    collaboration,
    principals: principalKeys.signer,
    audit,
    maxResponseBytes: cfg.upstreamResponseLimitBytes,
    upstreamTimeoutMs: cfg.upstreamTimeoutMs,
    local: localDocuments,
  }),
  admin: createAdminApiHandler(deps, documentAdmin, invalidateAccess),
  runtime: createRuntimeApiHandler({
    threadMessages: {
      waiting: new Map(),
      users, settings: userPreferences, router: runtimeRouter, catalog: runtimeCatalog,
      workspace: workspaceCatalog, collaboration, rows: directoryRows, instances,
      maxResponseBytes: cfg.upstreamResponseLimitBytes, upstreamTimeoutMs: cfg.upstreamTimeoutMs,
    },
    remoteDesktop: managedRemoteDesktop,
    remoteDesktopBroker,
    browserProfiles,
    executionIdentity,
    executionWriteEpoch: baselineWriteEpoch,
    resourceCheckout,
    resourceStatusWaitMs: cfg.resourceBudget.sampleMs,
    performanceEnabled: cfg.performanceEnabled,
    nodeContent: contentVolume,
    workspaceCatalog,
    renewStreamPrincipals: proxyHandlers.streamPrincipals?.renew.bind(proxyHandlers.streamPrincipals),
    authenticateRuntimeControlToken,
    documentStore: invocation => localDocuments.serveRuntimeStore(invocation),
    accessMonitor: localAccessMonitor,
    executionWatchHeartbeatMs: cfg.executionWatchHeartbeatMs,
    executionWatchAuthorizationTimeoutMs: cfg.upstreamTimeoutMs,
    context,
    instances: instanceRepository,
    resourceBudget,
    conversations,
    collaboration,
    collaborationReadCache,
    archives,
    principals: principalKeys.signer,
    governance,
    pluginState: deps.pluginState,
    pluginInventory: deps.pluginInventory,
    recoveryExecution: { verifySubject: async subject => {
      const runtimeId = subject.target.runtimeId
      if (governanceRebuild !== undefined && runtimeId !== undefined && await governanceRebuild.adapter.selectHold(runtimeId) !== undefined) {
        await governanceRebuild.execution.verifySubject(subject)
      } else await peerBackups.verifyRuntimeSubject(subject)
    } },
    stewardQuery,
    stewardDiagnostics: deps.pluginManagement && {
      users, management: deps.pluginManagement, nodeSample: () => resourceBudget.queueDiagnostic(),
    },
    push,
    documentTransfer: createDocumentTransferHandler({
      instances: deps.instances,
      users,
      projects,
      collaboration,
      principals: principalKeys.signer,
      audit,
      maxResponseBytes: cfg.upstreamResponseLimitBytes,
      catalog: documentCatalog,
    }),
    documentTransferCommit: createDocumentTransferCommitHandler({
      instances: deps.instances,
      users,
      projects,
      collaboration,
      principals: principalKeys.signer,
      audit,
      maxResponseBytes: cfg.upstreamResponseLimitBytes,
      catalog: documentCatalog,
    }),
    documentTransferRetry: createDocumentTransferHandler({
      instances: deps.instances,
      users,
      projects,
      collaboration,
      principals: principalKeys.signer,
      audit,
      maxResponseBytes: cfg.upstreamResponseLimitBytes,
      catalog: documentCatalog,
    }),
    documentTransferPlan: createDocumentTransferPlanHandler({
      instances: deps.instances,
      users,
      projects,
      collaboration,
      principals: principalKeys.signer,
      audit,
      maxResponseBytes: cfg.upstreamResponseLimitBytes,
      catalog: documentCatalog,
    }),
    documentTransferCapabilities: createDocumentTransferCapabilitiesHandler({ collaboration }),
    documentTransferList: createDocumentTransferListHandler({
      instances: deps.instances,
      users,
      projects,
      collaboration,
      principals: principalKeys.signer,
      audit,
      maxResponseBytes: cfg.upstreamResponseLimitBytes,
      local: localDocuments,
    }),
    documentTransferDirectories: createDocumentTransferDirectoriesHandler({
      instances: deps.instances,
      users,
      projects,
      collaboration,
      principals: principalKeys.signer,
      audit,
      maxResponseBytes: cfg.upstreamResponseLimitBytes,
    }),
    documentTransferDirectoryCreate: createDocumentTransferDirectoryCreateHandler({
      instances: deps.instances,
      users,
      projects,
      collaboration,
      principals: principalKeys.signer,
      audit,
      maxResponseBytes: cfg.upstreamResponseLimitBytes,
    }),
    documentCatalogSync: input => localDocuments.reconcileRuntimeCatalog(input),
    documentCatalogAuthorize: documentCatalogHandlers.authorize,
    documentCatalogPurge: input => localDocuments.reconcileRuntimeCatalog(input, true),
    documentCatalogOverview: documentCatalogHandlers.overview,
    documentCatalogHistory: documentCatalogHandlers.history,
    desktops,
    sshTargets: deps.sshTargets,
    verification: cfg.verificationPackage ? { hosts: deps.verificationHosts, audit } : undefined,
  }),
})
// Retain accepted work across release changes; incompatible survivors refuse
// new forwarding until an administrator completes a safe restart.
{
  const { compatible, pending } = await instances.inspectUpgradeSurvivors()
  if (pending > 0) console.warn(`[gateway] ${pending} Runtime survivor(s) await a safe upgrade; ${compatible} compatible survivor(s) retained`)
}
// Bind loopback only: the gateway is reached through the TLS entry (Cloudflare
// tunnel / Nginx) that connects to 127.0.0.1, never directly over the LAN.
const intake = createUsageIntakeServer(governance, audit, {
  open: async () => (await maintenanceGate()) === 'open',
  track: trackWriter,
}, performanceObserver)
function bindGatewayListener(listener: Server, port: number): Promise<unknown> {
  startupDatabaseConsumers.push(async () => {
    if (!listener.listening) return
    listener.closeAllConnections()
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  })
  const bound = once(listener, 'listening')
  listener.listen(port, '127.0.0.1')
  return bound
}
const bindingListeners = [bindGatewayListener(server, cfg.port), bindGatewayListener(intake, cfg.intakePort)]
startupDatabaseConsumers.push(async () => {
  proxyHandlers.close()
  await nodeServiceProxy.close()
  await Promise.all([nodeChannels.close(), nodeServices.close()])
})
const boundListeners = await Promise.allSettled(bindingListeners)
const failedListener = boundListeners.find(result => result.status === 'rejected')
if (failedListener?.status === 'rejected') throw failedListener.reason
console.log(`[gateway] listening on http://127.0.0.1:${cfg.port}`)
console.log(`[gateway] usage intake listening on http://127.0.0.1:${cfg.intakePort}`)

// The tunnel must re-launch after a restart while its desired flag stays
// 'running'; resume runs after the listener is up so the target port is serving.
void tunnelAccess.resume()

interface SingleFlightTask {
  run: () => void
  wait: () => Promise<void>
}

/** Keep periodic maintenance from overlapping itself during a slow database sweep. */
function singleFlightTask(label: string, operation: () => Promise<void>): SingleFlightTask {
  let inFlight: Promise<void> | undefined
  const run = (): void => {
    if (inFlight !== undefined) return
    const current = Promise.resolve()
      .then(operation)
      .catch(error => { console.error(`[gateway] ${label} failed:`, error) })
      .finally(() => {
        if (inFlight === current) inFlight = undefined
      })
    inFlight = current
  }
  return {
    run,
    wait: () => inFlight ?? Promise.resolve(),
  }
}

// Periodic writers fence with HTTP writers: the gate keeps a sweep from
// starting under maintenance, and the in-flight count keeps a running sweep
// on the quiesce ledger until it drains.
const admitPeriodicWriter = (operation: () => Promise<void>): Promise<void> => trackWriter(async () => {
  if (await maintenanceGate() !== 'open' || stoppingWriters || writeGate.verdict !== 'open') return
  await operation()
})
const fencedTask = (label: string, operation: () => Promise<void>): SingleFlightTask =>
  singleFlightTask(label, () => admitPeriodicWriter(operation))

const governanceRebuildLifetime = new AbortController()
const governanceRebuildTask = governanceRebuild === undefined ? undefined : singleFlightTask('governance recovery inspection',
  () => trackWriter(async () => {
    governanceRebuildLifetime.signal.throwIfAborted()
    const recovery = await governanceRebuildAdmission!.admission()
    if (recovery.state === 'released' && await maintenanceGate() !== 'open') return
    await assertCurrentDataEpoch()
    await governanceRebuild.advance(governanceRebuildLifetime.signal)
  }))
const governanceRebuildTimer = governanceRebuildTask === undefined ? undefined
  : setInterval(governanceRebuildTask.run, cfg.deploymentContextRefreshMs)
governanceRebuildTimer?.unref()
governanceRebuildTask?.run()

const samplingWindow = () => stoppingWriters ? undefined : writeGate.confirmedOpenEpoch
const resourcePressure = new NodeResourcePressure(cfg.resourceBudget,
  sample => trackWriter(async () => {
    if (sample.maintenanceEpoch === samplingWindow()) await resourceBudget.observe(sample)
  }),
  error => { console.error('[gateway] resource pressure sample failed:', error) },
  samplingWindow)
resourcePressure.start()

/**
 * Keep the project for qualification and audit references. The computer's
 * supervisor owns the independent service, even during Gateway maintenance.
 */
const stewardPreparation = new AbortController()
// Reconstructed governance requires administrator review of the existing Runtime.
// Check eligibility before borrowing a business connection and again after admission.
const stewardReady = (): boolean => !assignmentsPending && governanceRebuildAdmission === undefined
  && cfg.steward.enabled && projects.ensureSteward !== undefined
const ensureStewardSpace = async (): Promise<void> => {
  await prepareStewardWorktree(cfg.steward, stewardPreparation.signal)
  stewardPreparation.signal.throwIfAborted()
  await projects.ensureSteward({ name: cfg.steward.projectName, path: cfg.steward.workspacePath })
}
const stewardEnsure = writeGate.heartbeatTask(admitStartupWriter,
  writeGate.oncePerWindow(ensureStewardSpace, stewardReady))
const scheduleSteward = (): void => {
  void stewardEnsure().catch(error => { console.error('[gateway] steward space failed:', error) })
}
scheduleSteward()

const reaperTask = fencedTask('idle reaper', async () => {
  await deps.instances.reapIdle()
})
const reconcileTask = fencedTask('runtime reconcile', async () => {
  const summary = await deps.instances.reconcile()
  if (summary.failed + summary.warmed + summary.deferred > 0) console.log('[gateway] reconcile:', summary)
})
const archiveRetentionTask = fencedTask('archive retention sweep', async () => {
  await archives.purgeDue()
})
const publicationLifetime = new AbortController()
const publicationTask = fencedTask('published file sync', () => artifactShares.sync(async (account,source,path,method) => {
  const user = await users.getById(account)
  if (!user || user.status !== 'active' || user.mustChangePassword) return new Response(null,{ status:403 })
  const signal = AbortSignal.any([publicationLifetime.signal,AbortSignal.timeout(cfg.upstreamTimeoutMs)])
  if ('docId' in source.file) {
    return localDocuments.publication(user,parseDocumentScopeKey(source.scope,undefined,context.nodeId),source.file.docId,method,signal)
  }
  const route = await runtimeRouter.resolve(user,{ runtimeId:source.runtimeId!,target:source.scope,scopeCookie:undefined })
  const ready = await instances.liveEndpoint(runtimeTargetOf(route.context.runtime))
  if (!ready) return new Response(null,{ status:503 })
  const origin = 'http://127.0.0.1:' + ready.port
  const principal = principalKeys.signer.issue({ now:Date.now(),user,scope:route.context.scope,
    runtime:{ ...ready.target,generation:ready.generation } })
  return fetch(origin + path,{ method,redirect:'error',headers:{ origin,[PRINCIPAL_HEADER]:principal },signal })
},publicationLifetime.signal))
const documentRetentionTask = fencedTask('document retention sweep', async () => {
  await documentCatalog.purgeDue?.()
  await artifactShares.purgeExpired()
  await externalUsers.purgeExpired()
})
const desktopSweepTask = fencedTask('desktop grant sweep', async () => {
  await desktops.sweep()
})
onOpenHeartbeat = reopened => {
  if (assignmentsPending) {
    void initializeAssignments().then(scheduleSteward).catch(error => { console.error('[gateway] startup assignments failed:', error) })
  } else scheduleSteward()
  if (!reopened) return
  if (server.listening) scheduleModelGovernanceRefresh(deps)
  desktopSweepTask.run()
}
const browserProfileSweepTask = fencedTask('browser profile idle sweep', async () => {
  await browserProfiles.sweepIdleLeases()
})
const progressSweepTask = fencedTask('project progress digest', async () => {
  await progress.sweep()
})
const reaper = setInterval(reaperTask.run, 60_000)
// The first sweep runs shortly after listeners so post-restart warmups start
// before the steady-state cadence.
let reconcileSweep: ReturnType<typeof setInterval> | undefined
if (cfg.reconcile.enabled) {
  setTimeout(reconcileTask.run, 15_000).unref()
  reconcileSweep = setInterval(reconcileTask.run, 60_000)
}
const archiveRetentionSweep = setInterval(archiveRetentionTask.run, 60 * 60_000)
const publicationSweep = setInterval(publicationTask.run,cfg.artifactRefreshMs).unref()
const documentRetentionSweep = setInterval(documentRetentionTask.run, 60 * 60_000)
const desktopSweep = setInterval(desktopSweepTask.run, Math.max(1_000, cfg.desktop.grantTtlMs / 2))
const browserProfileSweep = setInterval(browserProfileSweepTask.run, 60_000)
const progressSweep = setInterval(progressSweepTask.run, cfg.progress.sweepMs)
reaper.unref()
reconcileSweep?.unref()
archiveRetentionSweep.unref()
documentRetentionSweep.unref()
desktopSweep.unref()
browserProfileSweep.unref()
progressSweep.unref()

const CONNECTION_DRAIN_MS = 3000
const SHUTDOWN_TIMEOUT_MS = 10_000

function closeListeningServer(target: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { target.closeAllConnections() }, CONNECTION_DRAIN_MS)
    timer.unref()
    target.close(error => {
      clearTimeout(timer)
      if (error === undefined) resolve()
      else reject(error)
    })
  })
}

let shuttingDown = false

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  stoppingWriters = true
  instances.beginShutdown()
  stewardPreparation.abort(new Error('Gateway is stopping steward workspace preparation'))
  governanceRebuildLifetime.abort(new Error('Gateway is stopping governance recovery inspection'))
  clearInterval(governanceRebuildTimer)
  clearInterval(heartbeatTimer)
  let drain: RuntimeDrain | undefined
  let drainReportWrite: Promise<void> | undefined
  let deadlineExpired = false
  const reportRuntimeDrain = (report: RuntimeDrainReport): Promise<void> => drainReportWrite ??= new Promise((resolve, reject) => {
    process.stdout.write(`[gateway] Runtime drain ${JSON.stringify(report)}\n`, error => {
      if (error) reject(error)
      else resolve()
    })
  })
  const armDeadline = (timeoutMs: number): ReturnType<typeof setTimeout> => setTimeout(() => {
    deadlineExpired = true
    console.error(`[gateway] forced shutdown after ${String(timeoutMs)}ms (${signal})`)
    if (!cfg.drainRuntimesOnShutdown) process.exit(1)
    const pending = drainReportWrite ?? reportRuntimeDrain(drain?.expire()
      ?? { inventory: 'pending', deadlineExceeded: true, succeeded: false, runtimes: [] })
    // The drain deadline fences work immediately. Leave the report a bounded
    // interval to flush when stdout is a pipe.
    const reportDeadline = setTimeout(() => { process.exit(1) }, SHUTDOWN_TIMEOUT_MS)
    const exit = () => { clearTimeout(reportDeadline); process.exit(1) }
    void pending.then(exit, exit)
  }, timeoutMs)
  let forced = armDeadline(SHUTDOWN_TIMEOUT_MS)
  clearInterval(reaper)
  clearInterval(archiveRetentionSweep)
  clearInterval(documentRetentionSweep)
  clearInterval(publicationSweep)
  publicationLifetime.abort()
  clearInterval(desktopSweep)
  clearInterval(browserProfileSweep)
  clearInterval(progressSweep)
  const failures: unknown[] = []
  const settle = async (operations: readonly (() => unknown)[]): Promise<void> => {
    const results = await Promise.allSettled(operations.map(operation => Promise.resolve().then(operation)))
    for (const result of results) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
  }
  await settle([() => closeModelGovernanceRefresh(deps), () => governanceRebuildTask?.wait(), () => peerBackups.close()])
  await settle([
    () => peerBackupRelay.close(),
    () => runtimeAssets.close(),
    () => releaseAssets?.close(),
    () => nodeServiceProxy?.close(),
    () => progress.close(), () => gatewayModelBudget.close(), () => resourcePressure.dispose(), () => tunnelAccess.shutdown(),
  ])
  await settle([
    () => reaperTask.wait(),
    () => archiveRetentionTask.wait(),
    () => documentRetentionTask.wait(),
    () => publicationTask.wait(),
    () => desktopSweepTask.wait(),
    () => browserProfileSweepTask.wait(),
    () => progressSweepTask.wait(),
  ])
  await settle([() => unsubscribeReadCache(), () => proxyHandlers.close()])
  await settle([() => remoteDesktopBroker?.dispose(), () => browserProfiles.dispose()])
  await settle([() => desktopCredentialFiber?.dispose()])
  await settle([async () => {
    if (deadlineExpired) return
    if (!cfg.drainRuntimesOnShutdown) {
      await instances.stopAll(true)
      return
    }
    const operation = instances.drainForShutdown()
    drain = operation
    clearTimeout(forced)
    forced = armDeadline(cfg.runtimeDrainTimeoutMs)
    try {
      const report = await operation.completion
      await reportRuntimeDrain(report)
      if (!report.succeeded) throw new Error('Runtime drain did not confirm every Session checkpoint and process stop')
    } finally {
      clearTimeout(forced)
      forced = armDeadline(SHUTDOWN_TIMEOUT_MS)
    }
  }])
  await settle([() => nodeChannels.close(), () => nodeServices.close()])
  await settle([() => localDocuments.dispose(), () => topology.dispose()])
  await settle([() => accessMonitor.close()])
  await settle([() => closeListeningServer(server), () => closeListeningServer(intake)])
  await settle([() => waitForWriters()])
  await settle([() => protection.fiber.dispose()])
  await settle([() => localDrafts.close(), () => personalIndex.close()])
  await settle([() => heartbeatInFlight])
  await settle([() => closeGatewayPools(), () => contentVolume.close()])
  await settle([() => performanceObserver.dispose()])
  await settle([() => gatewayControl.release()])
  clearTimeout(forced)
  if (failures.length > 0) console.error('[gateway] shutdown failed:', new AggregateError(failures, 'Gateway shutdown failed'))
  process.exit(failures.length > 0 || deadlineExpired ? 1 : 0)
}
process.once('SIGINT', () => { void shutdown('SIGINT') })
process.once('SIGTERM', () => { void shutdown('SIGTERM') })
startupComplete = true
startupDatabaseConsumers.length = 0
scheduleModelGovernanceRefresh(deps)
