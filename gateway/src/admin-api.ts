import { z } from 'zod'
import { GatewayInputError } from './input-error.ts'
import { createAdministratorResponse, AdministratorReadUnavailableError, type AdministratorResponse, type AdministratorResponseHeaders } from './admin-response.ts'
import { sendCompressed } from './http-compression.ts'
import { NodeMigrationConflict } from './node-content-migration-admin.ts'
import { nodeMigrationPublishSchema, nodeMigrationTargetSchema, nodeRetirementOpenSchema, nodeRetirementFinalizeSchema } from './node-content-migration-protocol.ts'
import { NodeContentUnavailable } from './node-content-store.ts'
import { nodeUuidSchema } from './node-access.ts'
import { parseConversationSessionIdentity } from './session-identity.ts'
import { parseConversationArchiveId, type ConversationArchiveId } from './archive-identity.ts'
import { auditSummary } from './audit-summary.ts'
import { RuntimeStartBlockedError, RuntimeStopError, RuntimeGenerationConflictError, type RuntimeTarget } from './instances.ts'
import { RuntimeManagementError } from './runtime-management.ts'
import { reviewedRuntimeGeneration, runtimeManagementApi } from './runtime-management-api.ts'
import { RUNTIME_SHUTDOWN_OUTCOME_HEADER } from './runtime-shutdown.ts'
import { RuntimeCatalogError, type RuntimeId, type RuntimeNodeId } from './runtime-catalog.ts'
import { RuntimeCapacityError } from './runtime-capacity.ts'
import { RuntimeAccountError } from './launcher.ts'
import { LocalRuntimeOwnerEvidenceMissingError, LocalRuntimeRebootRequiredError } from './local-runtime-control.ts'
import { NodeResourceBudgetError } from './node-resource-budget.ts'
import { PostgresCheckoutQueueFullError } from './postgres/database.ts'
import type { AuditFamily } from './audit.ts'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { applyGrantsToUser, GrantRestartError } from './apply-grants.ts'
import {
  applyModelGovernanceToProject,
  applyModelGovernanceToUser,
  refreshModelGovernance,
  scheduleModelGovernanceRefresh,
} from './apply-model-governance.ts'
import type { UserRow } from './auth.ts'
import { SessionShareError } from './session-shares.ts'
import { BrowserProfileError } from './browser-profiles.ts'
import { handleAdminBrowserProfiles } from './browser-profile-api.ts'
import { CollaborationDeniedError } from './collaboration.ts'
import { ORGANIZATION_PROVIDER_PATTERN } from './model-governance.ts'
import { ModelDiscoveryTimeout, withModelDiscoveryRequest } from './model-discovery-request.ts'
import { gatewayClientAddress } from './login-source.ts'
import type {
  ModelRegistrationEvent,
  ModelRegistrationFilter,
  ModelProviderAuthMode,
  ModelProviderProtocol,
  ModelProviderStatus,
  ModelRow,
  ModelSettingsPathOp,
  RuntimeModelPolicy,
} from './model-governance.ts'
import { listProjectDirectories } from './project-directories.ts'
import type { GrantMode } from './projects.ts'
import type { GatewayDeps, GatewayHandlers } from './server.ts'
import type { GatewayDocumentAdminHandler } from './document-transfer.ts'
import { DocumentCatalogError, type DocumentCatalogAdminFilter } from './postgres/document-catalog-service.ts'
import {
  ConversationArchiveError,
  type ConversationArchiveAdminFilter,
  type ConversationArchiveState,
} from './postgres/conversation-archive-service.ts'
import { DesktopCoordinationError } from './desktop-coordinator.ts'
import { PluginManagementError } from './plugin-management.ts'
import { PluginStateError } from './plugin-state.ts'
import { TerminalManagementError } from './terminal-management.ts'
import { WebhookReceiptError } from './postgres/webhook-delivery-service.ts'
import { WebhookEndpointError } from './postgres/webhook-endpoint-service.ts'
import { WebhookIntakeError } from './webhook-intake.ts'
import { RemoteDesktopServiceError } from './remote-desktop-service.ts'
import { inspectDesktopEnvironment } from '@deepseek-ai/dsh-native-command'
import { SshTargetError } from './postgres/ssh-target-service.ts'
import { NodeConfigurationError } from './node-config-store.ts'
import { NodeAccessError } from './node-access.ts'
import { DeploymentTopologyError } from './deployment-topology.ts'
import { NodeServiceError } from './node-service-stream.ts'
import { NodeChannelError } from './node-channel-protocol.ts'
import { MaintenanceError } from './postgres/maintenance-service.ts'
import { BackupError } from './postgres/backup-service.ts'
import { DeploymentCommandError } from './deployment-commands.ts'
import { TunnelAccessError } from './tunnel-access.ts'
import { permissionLane, ResourceAccessError, resourcePolicyOwner } from './resource-access.ts'
import { stewardPolicyOwner } from './steward-access.ts'
import { canManageSteward, independentDiagnostics } from './steward-diagnostics.ts'
import { rescueApproval } from './steward-credentials.ts'
import { readResponseJson, ResponseBodyTooLargeError } from './response-budget.ts'

const DEPLOYMENT_OVERVIEW_SECTIONS = [
  'deployment',
  'backups',
  'tunnel',
  'nodeConfiguration',
  'nodeConnection',
  'runtimeAllocationPolicy',
  'nodeAccess',
] as const

type DeploymentOverviewSectionKey = typeof DEPLOYMENT_OVERVIEW_SECTIONS[number]
type DeploymentOverviewSlice =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly code?: string }

const DEPLOYMENT_OVERVIEW_SECTION_SET = new Set<string>(DEPLOYMENT_OVERVIEW_SECTIONS)

/** Resolve optional Admin coordinates without borrowing the target owner's personal authority. */
async function selectedAdminRuntime(deps: GatewayDeps, actor: UserRow, req: IncomingMessage, target: RuntimeTarget, bodyId?: unknown): Promise<RuntimeTarget> {
  const queryId = new URL(req.url ?? '/', 'http://admin').searchParams.get('dshRuntime')
  const id = bodyId ?? queryId
  if (id === null || id === undefined) return target
  if (typeof id !== 'string' || bodyId !== undefined && queryId !== null && bodyId !== queryId) throw new RuntimeCatalogError(400, 'runtime-catalog/target-mismatch')
  if (deps.runtimeCatalog?.resolveForAdministrator === undefined) throw new RuntimeCatalogError(503, 'runtime-catalog/unavailable')
  const environment = await deps.runtimeCatalog.resolveForAdministrator(actor, id)
  if (environment.owner.kind !== (target.kind === 'user' ? 'personal' : 'project') || environment.owner.id !== target.id) {
    throw new RuntimeCatalogError(400, 'runtime-catalog/target-mismatch')
  }
  if (deps.nodeServiceIdentity !== undefined && environment.node.id !== deps.nodeServiceIdentity.nodeId) throw new RuntimeCatalogError(503, 'runtime-catalog/remote-unavailable')
  return { ...target, runtimeId: environment.id }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers?: AdministratorResponseHeaders): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

function sendError(res: ServerResponse, status: number, error: string, code?: string): void {
  sendJson(res, status, { error, ...(code === undefined ? {} : { code }) })
}

function sendNoContent(res: ServerResponse): void {
  res.writeHead(204)
  res.end()
}

function parseObject(body: string): Record<string, unknown> {
  let value: unknown
  try { value = JSON.parse(body) } catch { throw new GatewayInputError('invalid json') }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new GatewayInputError('invalid json')
  return value as Record<string, unknown>
}

function stopAdminRuntime(deps: GatewayDeps, actor: UserRow, target: RuntimeTarget, body: string, action: 'stop' | 'restart') {
  const input = body.trim() === '' ? {} : parseObject(body)
  if (Object.keys(input).length === 0) {
    return deps.instances.stop(target.kind === 'user' && target.runtimeId === undefined ? target.id : target, 'manual', actor.id)
  }
  const generation = reviewedRuntimeGeneration(input)
  if (target.runtimeId === undefined) throw new RuntimeManagementError(400, 'runtime-management/invalid-request')
  return deps.instances.withStopped(target, async (_lease, receipt) => receipt, actor.id, generation, action === 'restart' ? 'restart' : 'control')
}

async function stopDisabledUserRuntimes(deps: GatewayDeps, userId: number): Promise<void> {
  const targets = deps.instances.targetsForOwner === undefined ? [userId] : await deps.instances.targetsForOwner(userId)
  const settled = await Promise.allSettled(targets.map(runtime => deps.instances.stop(runtime)))
  const failures: unknown[] = []
  for (const result of settled) {
    if (result.status === 'rejected') failures.push(result.reason)
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'user disable failed to stop every Runtime')
}

function str(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key]
  return typeof value === 'string' ? value : undefined
}

function parseModelRow(raw: unknown, mode: 'upsert' | 'edit'): ModelRow {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new GatewayInputError('model row required')
  const input = raw as Record<string, unknown>
  const provider = str(input, 'provider')
  const model = str(input, 'model')
  const displayName = str(input, 'displayName')
  if (provider === undefined || model === undefined || displayName === undefined) {
    throw new GatewayInputError('provider, model and displayName required')
  }
  const bool = (key: string, fallback: boolean): boolean => {
    const value = input[key]
    if (mode === 'upsert' && value === undefined) return fallback
    if (typeof value !== 'boolean') throw new GatewayInputError(`${key} must be boolean`)
    return value
  }
  const integer = (key: string): number => {
    const value = input[key]
    if (mode === 'upsert' && value === undefined) return 0
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new GatewayInputError(`${key} must be a non-negative safe integer`)
    }
    return value
  }
  if (input.kind !== undefined && input.kind !== 'image-generation') throw new GatewayInputError('kind must be image-generation when present')
  return {
    provider, model, displayName, ...input.kind === undefined ? {} : { kind: input.kind }, enabled: bool('enabled', true), adminAllowed: bool('adminAllowed', true),
    userAllowed: bool('userAllowed', false), inputMicrosPerMillion: integer('inputMicrosPerMillion'),
    outputMicrosPerMillion: integer('outputMicrosPerMillion'), cacheReadMicrosPerMillion: integer('cacheReadMicrosPerMillion'),
    cacheWriteMicrosPerMillion: integer('cacheWriteMicrosPerMillion'),
  }
}

function backupSelection(body: string): string {
  const id = str(parseObject(body), 'id')
  if (id === undefined) throw new BackupError(400, 'backup-id-required')
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id)) throw new BackupError(400, 'invalid-backup-id')
  return id
}

/** A required query id is valid only as a positive safe integer. */
function positiveId(raw: string | null): number | null {
  if (raw === null || !/^\d+$/u.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function isCodedError(error: unknown): error is Error & { code: string } {
  return error instanceof Error && 'code' in error && typeof (error as { code: unknown }).code === 'string'
}

const ADMIN_USAGE_SUMMARY_CONCURRENCY = 8
const AUDIT_FAMILIES: ReadonlySet<string> = new Set(['admin', 'auth', 'model', 'steward', 'api', 'other'])

async function mapInBatches<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  const results: Array<R | undefined> = []
  for (let start = 0; start < values.length; start += concurrency) {
    const batch = values.slice(start, start + concurrency)
    const settled = await Promise.allSettled(batch.map(mapper))
    const failure = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failure !== undefined) throw failure.reason
    for (const [offset, result] of settled.entries()) {
      if (result.status === 'fulfilled') results[start + offset] = result.value
    }
  }
  return results as R[]
}

function mapError(error: unknown): { status: number; error: string; code?: string } {
  if (error instanceof AdministratorReadUnavailableError) return { status: 503, error: error.message, code: 'admin-authorization-unavailable' }
  if (error instanceof RuntimeAccountError) return { status: error.status, error: error.message, code: error.code }
  const supervisionError = error instanceof RuntimeStopError ? error.cause : error
  if (supervisionError instanceof LocalRuntimeRebootRequiredError || supervisionError instanceof LocalRuntimeOwnerEvidenceMissingError) {
    return { status: 503, error: supervisionError.message, code: supervisionError.code }
  }
  if (error instanceof RuntimeCatalogError) return { status: error.status, error: error.code, code: error.code }
  if (error instanceof RuntimeGenerationConflictError) return { status: 409, error: error.message, code: error.code }
  if (error instanceof RuntimeManagementError) return { status: error.status, error: error.code, code: error.code }
  if (error instanceof PostgresCheckoutQueueFullError) return { status: 503,
    error: 'The database is at capacity. Reload the current state before trying again.', code: error.code }
  if (error instanceof RuntimeStopError) return { status: 503, error: 'runtime-stop-failed' }
  if (error instanceof RuntimeStartBlockedError) return { status: error.code === 'INSTANCE_STOPPED' ? 409 : 503, error: error.message, code: error.code }
  if (error instanceof RuntimeCapacityError) return { status: 503,
    error: 'The server is at its Runtime capacity. Try again after another Runtime is released.', code: error.code }
  if (error instanceof NodeResourceBudgetError) return { status: error.status, error: error.message, code: `resource-${error.reason}` }
  if (error instanceof WebhookReceiptError) return { status: error.status, error: error.message }
  if (error instanceof WebhookEndpointError) return { status: error.status, error: error.message }
  if (error instanceof WebhookIntakeError) return { status: error.status, error: error.message }
  if (error instanceof RemoteDesktopServiceError) return { status: error.status, error: error.message }
  if (error instanceof BrowserProfileError) return { status: error.status, error: error.message, code: error.code }
  if (error instanceof SshTargetError) return { status: error.status, error: error.message }
  if (error instanceof NodeConfigurationError) return { status: error.status, error: error.message }
  if (error instanceof NodeContentUnavailable) return { status: error.status, error: error.code }
  if (error instanceof NodeAccessError) return { status: error.status, error: error.code }
  if (error instanceof DeploymentTopologyError || error instanceof NodeServiceError) return { status: error.status, error: error.code }
  if (error instanceof NodeChannelError) return { status: error.status, error: error.code }
  if (error instanceof MaintenanceError) return { status: error.status, error: error.message }
  if (error instanceof BackupError) return { status: error.status, error: error.message }
  if (error instanceof DeploymentCommandError) return { status: 500, error: 'deployment-command-failed' }
  if (error instanceof TunnelAccessError) return { status: error.status, error: error.message }
  if (error instanceof NodeMigrationConflict) return {status:409,error:error.code}
  if (error instanceof PluginManagementError) return { status: error.status, error: error.message }
  if (error instanceof PluginStateError) return { status: error.status === 500 ? 500 : error.status, error: error.message }
  if (error instanceof TerminalManagementError) return { status: error.status, error: error.message }
  if (error instanceof ResourceAccessError) return { status: error.status, error: error.message }
  if (error instanceof DocumentCatalogError) return { status: error.status, error: error.code }
  if (error instanceof ConversationArchiveError) return { status: error.status, error: error.code }
  if (error instanceof Error && error.message === 'cannot-remove-last-admin') {
    return { status: 409, error: 'cannot-remove-last-admin' }
  }
  if (error instanceof Error && error.message === 'cannot-delete-self') {
    return { status: 409, error: 'cannot-delete-self' }
  }
  if (error instanceof CollaborationDeniedError && (error.code === 'visibility-locked' || error.code === 'steward-reserved')) {
    return { status: 409, error: error.code }
  }
  if (error instanceof CollaborationDeniedError && error.code === 'forbidden') {
    return { status: 403, error: error.code }
  }
  if (error instanceof DesktopCoordinationError) {
    const status = error.code === 'not-found' ? 404 : error.code === 'forbidden' ? 403
      : error.code === 'queue-full' ? 429 : 409
    return { status, error: `desktop-${error.code}` }
  }
  if (error instanceof Error && (error.message === 'owner-protected' || error.message === 'owner-must-be-rw')) {
    return { status: 409, error: error.message }
  }
  if (error instanceof GatewayInputError) return { status: 400, error: error.message }
  if (error instanceof Error && error.message.startsWith('duplicate ')) {
    return { status: 409, error: error.message }
  }
  if (error instanceof Error && error.message === 'project-path-overlap') {
    return { status: 409, error: error.message }
  }
  if (error instanceof Error && error.message === 'settings-conflict') {
    return { status: 409, error: error.message }
  }
  if (error instanceof Error && error.message === 'archive-idempotency-key-reused') {
    return { status: 409, error: error.message }
  }
  if (isCodedError(error) && error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
    return { status: 409, error: 'duplicate' }
  }
  return { status: 500, error: 'internal error' }
}

/**
 * JSON router for `/admin/api/*`. Other `/admin` paths return false so static hosting can serve them.
 * @param deps - users, projects, audit, instances
 * @returns admin handler that writes 200 JSON, 204, or readable `{ error }` with the owning service's failure status; Runtime admission also supplies `code`, with409 for conflicts and503 for unavailable capacity or authority.
 */
export function createAdminApiHandler(
  deps: GatewayDeps,
  documentAdmin?: GatewayDocumentAdminHandler,
  invalidateAccess?: GatewayHandlers['invalidateAccess'],
): NonNullable<GatewayHandlers['admin']> {
  const clientIp = gatewayClientAddress(deps.cfg.trustedProxies)
  return async (req: IncomingMessage, res: ServerResponse, admin: UserRow, pathname: string, body: string): Promise<boolean> => {
    if (!pathname.startsWith('/admin/api')) return false
    const ip = clientIp(req)
    const reply = createAdministratorResponse(deps.users, admin.id, req.method ?? 'GET',
      (status, value, headers) => sendCompressed(req, res, status, JSON.stringify(value), 'application/json', headers))
    try {
      if (pathname==='/admin/api/deployment/project-content-migrations') {
        res.setHeader('cache-control','no-store')
        if (req.method!=='GET') {await reply.error(405,'method-not-allowed');return true}
        if (!deps.contentMigrations) {await reply.error(503,'node-content/unavailable');return true}
        const cursor=new URL(req.url??pathname,'http://gateway').searchParams.get('after')??'0'
        if (!/^(?:0|[1-9][0-9]*)$/u.test(cursor) || !Number.isSafeInteger(Number(cursor))) {await reply.error(400,'invalid-project-cursor');return true}
        await reply.json(200,await deps.contentMigrations.choices(admin.id,Number(cursor)))
        return true
      }
      const retirement=/^\/admin\/api\/deployment\/project-content-migrations\/([1-9][0-9]*)\/retirement(?:\/(review|finalize))?$/u.exec(pathname)
      if(retirement){
        res.setHeader('cache-control','no-store')
        const id=Number(retirement[1]),action=retirement[2],service=deps.sourceRetirement
        if(!Number.isSafeInteger(id)){await reply.error(400,'invalid-project-id');return true}
        if(!service){await reply.error(503,'node-content/unavailable');return true}
        if(!action && req.method==='GET'){
          const reviews=new URL(req.url??pathname,'http://gateway').searchParams.getAll('review')
          if(reviews.length>1 || reviews.length===1 && !nodeRetirementFinalizeSchema.safeParse({reviewId:reviews[0]}).success){
            await reply.error(400,'invalid-retirement-review');return true
          }
          await reply.json(200,await service.report(admin.id,id,reviews[0]));return true
        }
        if(!action || req.method!=='POST'){await reply.error(405,'method-not-allowed');return true}
        const input=parseObject(body)
        let status
        if(action==='review'){
          const selected=nodeRetirementOpenSchema.safeParse(input)
          if(!selected.success){await reply.error(400,'invalid-retirement-review');return true}
          status=await service.open(admin.id,id,selected.data)
        } else {
          const selected=nodeRetirementFinalizeSchema.safeParse(input)
          if(!selected.success){await reply.error(400,'invalid-retirement-review');return true}
          try {status=await service.finalize(admin.id,id,selected.data.reviewId)}
          catch(error){if(isCodedError(error)&&error.code==='23514'){await reply.error(409,'retirement-evidence-incomplete');return true}throw error}
        }
        await deps.audit.write({userId:admin.id,action:'projects.retirement.'+action,detail:JSON.stringify({projectId:id,reviewId:status.reviewId}),ip})
        await reply.json(200,status);return true
      }
      const migration=/^\/admin\/api\/deployment\/project-content-migrations\/([1-9][0-9]*)(?:\/(prepare|publish))?$/u.exec(pathname)
      if (migration) {
        res.setHeader('cache-control','no-store')
        const id=Number(migration[1]), action=migration[2]
        if (!Number.isSafeInteger(id)) { await reply.error(400,'invalid-project-id');return true }
        if (!deps.contentMigrations) { await reply.error(503,'node-content/unavailable');return true }
        if (!action && req.method==='GET') { await reply.json(200,await deps.contentMigrations.preflight(admin.id,id));return true }
        if (!action || req.method!=='POST') {await reply.error(405,'method-not-allowed');return true}
        const raw=parseObject(body)
        let answer:unknown
        if (action==='prepare') {
          const selected=nodeMigrationTargetSchema.safeParse(raw)
          if (!selected.success) { await reply.error(400,'invalid-migration-target');return true }
          const abort=new AbortController()
          const disconnected=()=>{ if(!res.writableFinished) abort.abort() }
          req.once('aborted',disconnected);res.once('close',disconnected)
          try { answer=await deps.contentMigrations.prepare(admin.id,id,selected.data,abort.signal) }
          finally { req.off('aborted',disconnected);res.off('close',disconnected) }
        } else {
          const selected=nodeMigrationPublishSchema.safeParse(raw)
          if (!selected.success) { await reply.error(400,'invalid-migration-snapshot');return true }
          answer=await deps.contentMigrations.publish(admin.id,id,selected.data)
        }
        await deps.audit.write({userId:admin.id,action:'projects.content.'+action,detail:JSON.stringify({projectId:id}),ip})
        if (!res.destroyed) await reply.json(200,answer)
        return true
      }
      const namePolicyAction = /^\/admin\/api\/deployment\/project-names(?:\/(prepare|activate|reindex))?$/u.exec(pathname)
      if (namePolicyAction !== null) {
        if (deps.projectNames === undefined) { await reply.error(503,'node-content/unavailable'); return true }
        res.setHeader('cache-control','no-store')
        const action = namePolicyAction[1]
        if (action === undefined && req.method === 'GET') {
          await reply.json(200,{policy:await deps.projectNames.status(admin.id)})
          return true
        }
        if (action === undefined || req.method !== 'POST') { await reply.error(405,'method-not-allowed'); return true }
        const input = parseObject(body)
        let result: unknown
        if (action === 'prepare') result = await deps.projectNames.prepare(admin.id,input)
        else if (action === 'activate') result = await deps.projectNames.activate(admin.id,input)
        else if (action === 'reindex' && deps.projects.reindexNames !== undefined) {
          if (typeof input.after !== 'number' || !Number.isSafeInteger(input.after) || input.after < 0) { await reply.error(400,'invalid-project-cursor'); return true }
          result = await deps.projects.reindexNames(admin.id,deps.projectNames.forRequest(req,admin),input.after)
        } else { await reply.error(404,'not-found'); return true }
        await deps.audit.write({userId:admin.id,action:'projects.name-policy.'+action,ip})
        await reply.json(200,result)
        return true
      }
      const promote = /^\/admin\/api\/runtimes\/([0-9a-f-]{36})\/personal-directory\/promote$/u.exec(pathname)
      if (promote !== null && (req.method === 'POST' || req.method === 'GET')) {
        if (deps.personalDirectory === undefined) { await reply.error(503, 'node-content/unavailable'); return true }
        const id = promote[1]! as import('./runtime-catalog.ts').RuntimeId
        if (!nodeUuidSchema.safeParse(id).success) { await reply.error(400, 'runtime-catalog/invalid-id'); return true }
        res.setHeader('cache-control','no-store')
        if(req.method==='GET'){
          if(!deps.personalDirectory.previewPersonal){await reply.error(503,'node-content/unavailable');return true}
          await reply.json(200,await deps.personalDirectory.previewPersonal(admin.id,id));return true
        }
        const input=body.trim()?parseObject(body):{}
        const approval=Object.keys(input).length ? z.object({nodeId:z.uuid(),userId:z.number().int().positive(),
          generation:z.number().int().nonnegative(),revision:z.number().int().nonnegative()}).strict().safeParse(input) : undefined
        if(approval && !approval.success){await reply.error(400,'invalid-personal-directory-approval');return true}
        await deps.personalDirectory.promotePersonal(admin.id,id,approval?.data)
        await deps.audit.write({ userId: admin.id, action:'personal-directory.promote', detail: JSON.stringify({runtimeId:id}), ip })
        res.writeHead(204).end()
        return true
      }
      if (pathname === '/admin/api/deployment/node-content' && req.method === 'GET') {
        res.setHeader('cache-control', 'no-store')
        if (deps.nodeContent === undefined) { await reply.error(503, 'node-content/unavailable'); return true }
        await reply.json(200, await deps.nodeContent.health())
        return true
      }
      const ok = await dispatch(deps, req, res, admin, pathname, body, reply, ip, documentAdmin, invalidateAccess)
      if (!ok) await reply.error(404, 'not found')
    } catch (error) {
      if (res.writableEnded) throw error
      const mapped = mapError(error)
      if (mapped.status === 500 || error instanceof RuntimeStopError
        || error instanceof RemoteDesktopServiceError && error.status === 503
        || error instanceof NodeConfigurationError && error.status === 503
        || error instanceof MaintenanceError && error.status === 503) console.error('[gateway] admin api failed:', error)
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        // Mutating endpoints that throw leave no per-endpoint audit row; record the
        // failed attempt here so administrative denials and errors are never silent.
        try {
          await deps.audit.write({ userId: admin.id, action: 'admin.request', methodPath: `${req.method ?? 'GET'} ${pathname}`, status: mapped.status, ip })
        } catch (auditError) {
          console.error('[gateway] admin api audit write failed:', auditError)
        }
      }
      sendError(res, mapped.status, mapped.error, mapped.code)
    }
    return true
  }
}

async function dispatch(
  deps: GatewayDeps,
  req: IncomingMessage,
  res: ServerResponse,
  admin: UserRow,
  pathname: string,
  body: string,
  reply: AdministratorResponse,
  ip: string,
  documentAdmin?: GatewayDocumentAdminHandler,
  invalidateAccess?: GatewayHandlers['invalidateAccess'],
): Promise<boolean> {
  const method = req.method ?? 'GET'
  if (pathname === '/admin/api/desktop-environment' && method === 'GET') {
    res.setHeader('cache-control', 'no-store')
    await reply.json(200, await inspectDesktopEnvironment())
    return true
  }
  if (await runtimeManagementApi(deps, req, res, admin, pathname, body, reply, ip)) return true
  if (pathname === '/admin/api/deployment/current-node' && method === 'GET') {
    res.setHeader('cache-control', 'no-store')
    if (deps.nodeServiceIdentity === undefined) { await reply.error(503, 'node-service/unavailable'); return true }
    const deployment = await deps.topology?.adminRead(admin)
    await reply.json(200, { nodeId: deps.nodeServiceIdentity.nodeId, name: deps.cfg.computeNodeName,
      forwardingEnabled: deployment === undefined ? deps.cfg.nodeService.forwarding : deployment.scope === 'organization',
      ...(deployment === undefined ? {} : { deployment }) })
    return true
  }
  if (pathname === '/admin/api/deployment/node-connection') {
    if (deps.nodeConnection === undefined) { await reply.error(503, 'node-connection-unavailable'); return true }
    res.setHeader('cache-control', 'no-store')
    if (method === 'GET') await reply.json(200, await deps.nodeConnection.view(admin))
    else if (method === 'POST') {
      const request = parseObject(body)
      const result = request.action === 'start' ? await deps.nodeConnection.start(admin)
        : request.action === 'save' ? await deps.nodeConnection.save(admin, request.values)
          : undefined
      if (result === undefined) throw new NodeConfigurationError(400, 'node-connection-invalid-request')
      await deps.audit.write({ userId: admin.id, action: `admin.deployment.node-connection.${String(request.action)}`,
        detail: JSON.stringify({ revision: result.revision }), ip })
      await reply.json(200, result)
    } else { res.setHeader('allow', 'GET, POST'); await reply.error(405, 'method-not-allowed') }
    return true
  }
  if (pathname === '/admin/api/deployment/configuration') {
    if (deps.nodeConfiguration === undefined) { await reply.error(503, 'node-configuration-unavailable'); return true }
    if (method === 'GET') { await reply.json(200, await deps.nodeConfiguration.view(admin.id)); return true }
    if (method !== 'POST') return false
    const input = parseObject(body)
    if (typeof input.organizationId !== 'string' || typeof input.nodeId !== 'string'
      || typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 0) throw new NodeConfigurationError(400, 'node-configuration-identity-and-revision-required')
    const identity = { organizationId: input.organizationId, nodeId: input.nodeId }
    let result
    if (input.action === 'save') result = await deps.nodeConfiguration.save(identity, input.revision, input.values, admin.id)
    else if (input.action === 'apply') result = await deps.nodeConfiguration.requestApply(identity, input.revision, admin.id)
    else throw new NodeConfigurationError(400, 'invalid-node-configuration-action')
    await deps.audit.write({ userId: admin.id, action: `admin.deployment.configuration.${input.action}`,
      detail: JSON.stringify({ nodeId: identity.nodeId, revision: result.revision }), ip })
    await reply.json(200, result)
    return true
  }
  if (pathname === '/admin/api/push/overview' && method === 'GET') {
    if (deps.push === undefined) { await reply.error(503, 'push-unavailable'); return true }
    await reply.json(200, await deps.push.adminOverview())
    return true
  }
  if (pathname === '/admin/api/webhook-deliveries' && method === 'GET') {
    if (deps.webhookDeliveries === undefined) { await reply.error(503, 'webhook-deliveries-unavailable'); return true }
    const query = new URL(req.url ?? pathname, 'http://admin').searchParams
    await reply.json(200, await deps.webhookDeliveries.list(admin.id, query.get('endpointId'), query.get('cursor') ?? undefined,
      query.has('limit') ? Number(query.get('limit')) : undefined))
    return true
  }
  if (pathname === '/admin/api/webhook-endpoints' && method === 'GET') {
    if (deps.webhookEndpoints === undefined) { await reply.error(503, 'webhook-endpoints-unavailable'); return true }
    await reply.json(200, { endpoints: await deps.webhookEndpoints.list(admin.id) })
    return true
  }
  if (pathname === '/admin/api/webhook-endpoints' && method === 'POST') {
    if (deps.webhookEndpoints === undefined) { await reply.error(503, 'webhook-endpoints-unavailable'); return true }
    const endpoint = await deps.webhookEndpoints.create(admin.id, parseObject(body))
    await deps.audit.write({ userId: admin.id, action: 'admin.webhook-endpoints.create',
      detail: JSON.stringify({ targetId: endpoint.publicId, name: endpoint.name }), ip })
    await reply.json(200, endpoint)
    return true
  }
  if (pathname === '/admin/api/webhook-endpoints/update' && method === 'POST') {
    if (deps.webhookEndpoints === undefined) { await reply.error(503, 'webhook-endpoints-unavailable'); return true }
    const endpoint = await deps.webhookEndpoints.update(parseObject(body), admin.id)
    await deps.audit.write({ userId: admin.id, action: 'admin.webhook-endpoints.update',
      detail: JSON.stringify({ targetId: endpoint.publicId, revision: endpoint.revision }), ip })
    await reply.json(200, endpoint)
    return true
  }
  if (pathname === '/admin/api/webhook-endpoints/mutate' && method === 'POST') {
    if (deps.webhookEndpoints === undefined) { await reply.error(503, 'webhook-endpoints-unavailable'); return true }
    const input = parseObject(body)
    const endpoint = await deps.webhookEndpoints.mutate(input, admin.id)
    await deps.audit.write({ userId: admin.id, action: 'admin.webhook-endpoints.mutate',
      detail: JSON.stringify({ targetId: input.targetId, action: input.action }), ip })
    await reply.json(200, endpoint === null ? { removed: true } : endpoint)
    return true
  }
  if (pathname === '/admin/api/webhook-deliveries/redispatch' && method === 'POST') {
    if (deps.webhookIntake === undefined) { await reply.error(503, 'webhook-dispatch-unavailable'); return true }
    const input = parseObject(body)
    const receipt = await deps.webhookIntake.redispatch(input.receiptId, admin.id)
    await deps.audit.write({ userId: admin.id, action: 'admin.webhook-deliveries.redispatch',
      detail: JSON.stringify({ receiptId: input.receiptId, redispatchId: receipt.id, state: receipt.state }), ip })
    await reply.json(200, receipt)
    return true
  }

  if (pathname === '/admin/api/deployment/overview' && method === 'GET') {
    res.setHeader('cache-control', 'no-store')
    const raw = new URL(req.url ?? pathname, 'http://admin').searchParams.get('sections')
    const selected = (raw === null || raw.trim() === ''
      ? [...DEPLOYMENT_OVERVIEW_SECTIONS]
      : [...new Set(raw.split(',').map(part => part.trim()).filter(part => part !== ''))]) as DeploymentOverviewSectionKey[]
    if (selected.length === 0 || selected.some(key => !DEPLOYMENT_OVERVIEW_SECTION_SET.has(key))) {
      await reply.error(400, 'invalid-deployment-overview-sections')
      return true
    }
    const readSlice = async (load: () => Promise<unknown>): Promise<DeploymentOverviewSlice> => {
      try { return { ok: true, value: await load() } }
      catch (error) {
        const mapped = mapError(error)
        // Per-slice isolation must not hide the server faults the single-route handler logs.
        if (mapped.status >= 500) console.error('[gateway] deployment overview slice failed:', error)
        return { ok: false, status: mapped.status, error: mapped.error, ...(mapped.code === undefined ? {} : { code: mapped.code }) }
      }
    }
    const unavailable = (error: string): DeploymentOverviewSlice => ({ ok: false, status: 503, error })
    const loaders: Record<DeploymentOverviewSectionKey, () => Promise<DeploymentOverviewSlice>> = {
      deployment: async () => {
        if (deps.maintenance === undefined) return unavailable('deployment-unavailable')
        return readSlice(async () => {
          const [state, plan] = await Promise.all([
            deps.maintenance!.administration(admin.id),
            deps.migrationPlan?.() ?? Promise.resolve(undefined),
          ])
          return { ...state, releaseId: deps.cfg.releaseId, migrations: plan ?? null }
        })
      },
      backups: async () => deps.backups === undefined
        ? unavailable('deployment-unavailable')
        : readSlice(async () => ({ backups: await deps.backups!.list() })),
      tunnel: async () => deps.tunnelAccess === undefined
        ? unavailable('tunnel-unavailable')
        : readSlice(() => deps.tunnelAccess!.view()),
      nodeConfiguration: async () => deps.nodeConfiguration === undefined
        ? unavailable('node-configuration-unavailable')
        : readSlice(() => deps.nodeConfiguration!.view(admin.id)),
      nodeConnection: async () => deps.nodeConnection === undefined
        ? unavailable('node-connection-unavailable')
        : readSlice(() => deps.nodeConnection!.view(admin)),
      runtimeAllocationPolicy: async () => {
        if (admin.role !== 'admin') {
          return { ok: false, status: 403, error: 'runtime-management/forbidden', code: 'runtime-management/forbidden' }
        }
        if (deps.runtimeManagement === undefined) return unavailable('runtime-management/unavailable')
        return readSlice(() => deps.runtimeManagement!.policy(admin, undefined))
      },
      nodeAccess: async () => deps.nodeAccess === undefined
        ? unavailable('node-access/unavailable')
        : readSlice(() => deps.nodeAccess!.list(admin, {})),
    }
    const entries = await Promise.all(selected.map(async key => [key, await loaders[key]()] as const))
    await reply.json(200, { sections: Object.fromEntries(entries) })
    return true
  }

  if (pathname === '/admin/api/deployment' && method === 'GET') {
    if (deps.maintenance === undefined) { await reply.error(503, 'deployment-unavailable'); return true }
    const [state, plan] = await Promise.all([
      deps.maintenance.administration(admin.id),
      deps.migrationPlan?.() ?? Promise.resolve(undefined),
    ])
    await reply.json(200, { ...state, releaseId: deps.cfg.releaseId, migrations: plan ?? null })
    return true
  }
  if (pathname === '/admin/api/tunnel' && method === 'GET') {
    if (deps.tunnelAccess === undefined) { await reply.error(503, 'tunnel-unavailable'); return true }
    await reply.json(200, await deps.tunnelAccess.view())
    return true
  }
  if (pathname === '/admin/api/tunnel/install' && method === 'POST') {
    if (deps.tunnelAccess === undefined) { await reply.error(503, 'tunnel-unavailable'); return true }
    const view = await deps.tunnelAccess.install(admin.id)
    await deps.audit.write({ userId: admin.id, action: 'admin.tunnel.install',
      detail: JSON.stringify({ binary: view.binary?.path ?? null }), ip })
    await reply.json(200, view)
    return true
  }
  if (pathname === '/admin/api/tunnel/actions' && method === 'POST') {
    if (deps.tunnelAccess === undefined) { await reply.error(503, 'tunnel-unavailable'); return true }
    const input = parseObject(body)
    const action = input.action
    let view
    if (action === 'start-quick') view = await deps.tunnelAccess.startQuick(admin.id)
    else if (action === 'start-named') view = await deps.tunnelAccess.startNamed({
      hostname: input.hostname, domain: input.domain, apiToken: input.apiToken,
    }, admin.id)
    else if (action === 'stop') view = await deps.tunnelAccess.stop(admin.id)
    else if (action === 'clear') view = await deps.tunnelAccess.clear(admin.id)
    else throw new TunnelAccessError(400, 'invalid-tunnel-action')
    await deps.audit.write({ userId: admin.id, action: `admin.tunnel.${String(action)}`,
      detail: JSON.stringify({ mode: view.mode, publicUrl: view.publicUrl, hostname: view.hostname }), ip })
    await reply.json(200, view)
    return true
  }

  if (pathname === '/admin/api/deployment/maintenance' && method === 'POST') {
    if (deps.maintenance === undefined) { await reply.error(503, 'deployment-unavailable'); return true }
    const input = parseObject(body)
    const reason = str(input, 'reason')
    let state
    if (input.action === 'enter') state = await deps.maintenance.enterMaintenance(admin.id, reason)
    else if (input.action === 'exit') state = await deps.maintenance.exitMaintenance(admin.id)
    else throw new MaintenanceError(400, 'invalid-maintenance-action')
    await deps.audit.write({ userId: admin.id, action: `admin.deployment.maintenance.${String(input.action)}`,
      detail: JSON.stringify({ reason: reason ?? null }), ip })
    await reply.json(200, state)
    return true
  }
  if (pathname === '/admin/api/deployment/nodes/access' && method === 'GET') {
    res.setHeader('cache-control', 'no-store')
    if (deps.nodeAccess === undefined) { await reply.error(503, 'node-access/unavailable'); return true }
    const query = new URL(req.url ?? pathname, 'http://gateway').searchParams
    const cursor = query.get('cursor'), limit = query.get('limit')
    await reply.json(200, await deps.nodeAccess.list(admin, { ...(cursor === null ? {} : { cursor }), ...(limit === null ? {} : { limit }) }))
    return true
  }
  if (pathname === '/admin/api/deployment/nodes/enrollments' && method === 'POST') {
    res.setHeader('cache-control', 'no-store')
    if (deps.nodeAccess === undefined) { await reply.error(503, 'node-access/unavailable'); return true }
    const result = await deps.nodeAccess.issue(admin, parseObject(body))
    await deps.audit.write({ userId: admin.id, action: 'admin.deployment.nodes.enrollment',
      detail: JSON.stringify({ nodeId: result.nodeId, enrollmentId: result.enrollmentId, revision: result.revision }), ip })
    await reply.json(201, result)
    return true
  }
  const nodeProbe = /^\/admin\/api\/deployment\/nodes\/access\/([^/]+)\/probe$/u.exec(pathname)
  if (nodeProbe !== null && method === 'POST') {
    res.setHeader('cache-control', 'no-store')
    if (deps.nodeChannels === undefined) { await reply.error(503, 'node-channel/unavailable'); return true }
    const cancellation = new AbortController()
    const cancel = () => { if (!res.writableFinished) cancellation.abort() }
    res.once('close', cancel)
    try {
      const info = await deps.nodeChannels.probe(admin, nodeProbe[1]!, cancellation.signal)
      if (!res.destroyed) await reply.json(200, info)
    } catch (error) {
      if (!(error instanceof NodeChannelError && error.code === 'node-channel/cancelled' && res.destroyed)) throw error
    } finally { res.removeListener('close', cancel) }
    return true
  }
  const nodeRemoval = /^\/admin\/api\/deployment\/nodes\/access\/([^/]+)\/removal$/u.exec(pathname)
  if (nodeRemoval !== null && (method === 'GET' || method === 'POST')) {
    res.setHeader('cache-control', 'no-store')
    if (deps.nodeAccess === undefined) { await reply.error(503, 'node-access/unavailable'); return true }
    const nodeId = nodeRemoval[1]!
    if (method === 'GET') await reply.json(200, await deps.nodeAccess.checkRemoval(admin, nodeId))
    else {
      const result = await deps.nodeAccess.remove(admin, nodeId, parseObject(body), ip)
      deps.nodeChannels?.revoke(result.nodeId)
      deps.nodeServices?.revoke(result.nodeId)
      await reply.json(200, result)
    }
    return true
  }
  const nodeAccess = /^\/admin\/api\/deployment\/nodes\/access\/([^/]+)$/u.exec(pathname)
  if (nodeAccess !== null && method === 'POST') {
    res.setHeader('cache-control', 'no-store')
    if (deps.nodeAccess === undefined) { await reply.error(503, 'node-access/unavailable'); return true }
    const input = parseObject(body)
    if (input.action === 'detach' && deps.nodeServices?.pauseIdle === undefined) throw new NodeServiceError(503, 'node-service/unavailable')
    if (input.action === 'detach') await deps.nodeServiceProxy?.closeIdle?.(nodeAccess[1]! as import('./runtime-catalog.ts').RuntimeNodeId)
    const resume = input.action === 'detach' ? deps.nodeServices?.pauseIdle?.(nodeAccess[1]! as import('./runtime-catalog.ts').RuntimeNodeId) : undefined
    let result
    try {
      result = await deps.nodeAccess.mutate(admin, nodeAccess[1]!, input)
      deps.nodeChannels?.revoke(result.nodeId)
      deps.nodeServices?.revoke(result.nodeId)
    } finally { resume?.() }
    await deps.audit.write({ userId: admin.id, action: 'admin.deployment.nodes.access',
      detail: JSON.stringify({ nodeId: result.nodeId, revision: result.revision, action: 'token' in result ? 'issue-enrollment' : result.status }), ip })
    await reply.json(200, result)
    return true
  }
  if (pathname === '/admin/api/deployment/nodes/status' && method === 'POST') {
    if (deps.maintenance === undefined) { await reply.error(503, 'deployment-unavailable'); return true }
    const input = parseObject(body)
    const nodeId = str(input, 'nodeId')
    const status = str(input, 'status')
    if (nodeId === undefined) throw new MaintenanceError(400, 'node-id-required')
    await deps.topology?.assertNode(nodeId)
    const node = await deps.maintenance.setNodeStatus(admin.id, nodeId,
      status === 'draining' ? 'draining' : status === 'offline' ? 'offline' : status === 'active' ? 'active'
        : (() => { throw new MaintenanceError(400, 'invalid-node-status') })())
    await deps.audit.write({ userId: admin.id, action: 'admin.deployment.nodes.status',
      detail: JSON.stringify({ nodeId, status: node.status }), ip })
    await reply.json(200, node)
    return true
  }
  if (pathname === '/admin/api/deployment/restore' && method === 'POST') {
    if (deps.maintenance === undefined) { await reply.error(503, 'deployment-unavailable'); return true }
    const input = parseObject(body)
    const backupId = str(input, 'backupId')
    if (backupId === undefined) throw new MaintenanceError(400, 'backup-id-required')
    const operation = await deps.maintenance.requestRestore(admin.id, backupId)
    await deps.audit.write({ userId: admin.id, action: 'admin.deployment.restore.request',
      detail: JSON.stringify({ backupId, operationId: operation.id, status: operation.status }), ip })
    await reply.json(200, operation)
    return true
  }
  if (pathname === '/admin/api/backups' && method === 'GET') {
    if (deps.backups === undefined) { await reply.error(503, 'deployment-unavailable'); return true }
    await reply.json(200, { backups: await deps.backups.list() })
    return true
  }
  if (pathname === '/admin/api/backups' && method === 'POST') {
    if (deps.backups === undefined || deps.backupWork === undefined) { await reply.error(503, 'deployment-unavailable'); return true }
    const record = await deps.backupWork.create(admin.id)
    await deps.audit.write({ userId: admin.id, action: 'admin.backups.create',
      detail: JSON.stringify({ backupId: record.id, path: record.path, status: record.status }), ip })
    await reply.json(200, record)
    return true
  }
  if (pathname === '/admin/api/backups/verify' && method === 'POST') {
    if (deps.backups === undefined || deps.backupWork === undefined) { await reply.error(503, 'deployment-unavailable'); return true }
    const id = backupSelection(body)
    const record = await deps.backupWork.verify(id, undefined, admin.id)
    await deps.audit.write({ userId: admin.id, action: 'admin.backups.verify',
      detail: JSON.stringify({ backupId: id, status: record.status }), ip })
    await reply.json(200, record)
    return true
  }
  if (pathname === '/admin/api/backups/node-configuration' && method === 'POST') {
    if (deps.backupWork === undefined) { await reply.error(503, 'deployment-unavailable'); return true }
    const id = backupSelection(body)
    const lifetime = new AbortController()
    const close = () => { if (!res.writableFinished) lifetime.abort() }
    const unsubscribe = deps.accessMonitor?.subscribe(async subject => {
      if (subject.documentCatalog === true || subject.shareId !== undefined || subject.sharePolicy === true || subject.browserProfileId !== undefined) return
      if (subject.projectId !== undefined || subject.userId !== undefined && subject.userId !== admin.id) return
      try {
        const current = await deps.users.getById(admin.id)
        if (!current || current.status !== 'active' || current.role !== 'admin' || current.mustChangePassword) {
          lifetime.abort(new CollaborationDeniedError('forbidden'))
        }
      } catch (error) { lifetime.abort(new AdministratorReadUnavailableError(error)) }
    })
    res.once('close', close)
    try {
      if (res.destroyed) return true
      const result = await deps.backupWork.previewNodeConfiguration(id, admin.id, lifetime.signal)
      lifetime.signal.throwIfAborted()
      await reply.readJson(200, result)
    } catch (error) {
      if (!res.destroyed) throw error
    } finally { res.off('close', close); unsubscribe?.() }
    return true
  }

  const write = async (action: string, detail: Record<string, unknown>): Promise<void> =>
    deps.audit.write({ userId: admin.id, action, detail: JSON.stringify(detail), ip })

  const refreshModelPolicies = async (refresh: () => Promise<void> = () => refreshModelGovernance(deps)): Promise<void> => {
    if (deps.governance === undefined) return
    try {
      await refresh()
    } catch (error: unknown) {
      // The governance transaction is already durable. Keep the request
      // successful and hand the file cache to the bounded retry worker; ready
      // runtimes also re-check the durable revision lazily on their next use.
      console.error('[gateway] model policy projection deferred:', error)
      scheduleModelGovernanceRefresh(deps)
    }
  }

  if (pathname === '/admin/api/documents/metrics' && method === 'GET') {
    if (deps.documents === undefined) { await reply.error(503, 'document-catalog-unavailable'); return true }
    await reply.json(200, await deps.documents.adminMetrics(admin.id))
    return true
  }

  if (pathname === '/admin/api/archives/records' && method === 'GET') {
    if (deps.archives === undefined) { await reply.error(503, 'conversation-archive-unavailable'); return true }
    const query = new URL(req.url ?? '/', 'http://admin').searchParams
    const number = (key: string, minimum = 0): number | undefined => {
      const raw = query.get(key)
      if (raw === null || raw === '') return undefined
      const value = Number(raw)
      return Number.isSafeInteger(value) && value >= minimum ? value : undefined
    }
    const state = query.get('state')
    if (state !== null && state !== 'all' && state !== 'archived' && state !== 'trash' && state !== 'purged') {
      await reply.error(400, 'invalid archive state'); return true
    }
    const recordKind = query.get('kind')
    if (recordKind !== null && recordKind !== 'conversation' && recordKind !== 'empty-draft' && recordKind !== 'all') {
      await reply.error(400, 'invalid archive record kind'); return true
    }
    const userId = number('userId', 1)
    const projectId = number('projectId', 1)
    const from = number('from', 0)
    const to = number('to', 0)
    const limit = number('limit', 1)
    const offset = number('offset', 0)
    if ((query.has('userId') && userId === undefined) || (query.has('projectId') && projectId === undefined)
      || (query.has('from') && from === undefined) || (query.has('to') && to === undefined)
      || (query.has('limit') && limit === undefined) || (query.has('offset') && offset === undefined)) {
      await reply.error(400, 'invalid archive filter'); return true
    }
    const filter: ConversationArchiveAdminFilter = {
      ...(state === null ? {} : { state: state as ConversationArchiveState | 'all' }),
      ...(recordKind === null ? {} : { recordKind: recordKind as 'conversation' | 'empty-draft' | 'all' }),
      ...(query.get('q') === null ? {} : { query: query.get('q') ?? '' }),
      ...(userId === undefined ? {} : { userId }), ...(projectId === undefined ? {} : { projectId }),
      ...(from === undefined ? {} : { fromMs: from }), ...(to === undefined ? {} : { toMs: to }),
      ...(limit === undefined ? {} : { limit }), ...(offset === undefined ? {} : { offset }),
    }
    await reply.json(200, await deps.archives.adminList(filter, admin.id))
    await write('admin.archives.list', { filter: { ...filter, query: filter.query === undefined ? undefined : '[provided]' } })
    return true
  }

  if (pathname === '/admin/api/archives/empty-drafts/preview' && method === 'GET') {
    if (deps.archives === undefined || deps.archives.previewEmptyDrafts === undefined) {
      await reply.error(503, 'conversation-archive-unavailable'); return true
    }
    const query = new URL(req.url ?? '/', 'http://admin').searchParams
    const ageRaw = query.get('ageMs')
    const limitRaw = query.get('limit')
    const ageMs = ageRaw === null ? undefined : Number(ageRaw)
    const limit = limitRaw === null ? undefined : Number(limitRaw)
    if ((ageRaw !== null && (ageMs === undefined || !Number.isSafeInteger(ageMs) || ageMs < 0))
      || (limitRaw !== null && (limit === undefined || !Number.isSafeInteger(limit) || limit < 1))) {
      await reply.error(400, 'invalid empty-draft filter'); return true
    }
    const preview = await deps.archives.previewEmptyDrafts({
      ...(ageMs === undefined ? {} : { olderThanMs: ageMs }),
      ...(limit === undefined ? {} : { limit }),
    }, admin.id)
    await reply.json(200, preview)
    await write('admin.archives.empty-drafts.preview', { count: preview.candidates.length, cutoff: preview.cutoff })
    return true
  }

  if (pathname === '/admin/api/archives/empty-drafts/trash' && method === 'POST') {
    if (deps.archives === undefined || deps.archives.trashEmptyDrafts === undefined) {
      await reply.error(503, 'conversation-archive-unavailable'); return true
    }
    const input = parseObject(body)
    const rawSessions = input.sessions
    const sessions = Array.isArray(rawSessions) ? rawSessions.map(parseConversationSessionIdentity) : []
    const cutoff = input.cutoff
    if (!Array.isArray(rawSessions) || sessions.length === 0 || sessions.length > 200
      || sessions.some(session => session === undefined)
      || new Set(sessions.map(session => JSON.stringify(session))).size !== sessions.length
      || (cutoff !== undefined
        && (typeof cutoff !== 'number' || !Number.isSafeInteger(cutoff) || cutoff < 0 || cutoff > Date.now()))) {
      await reply.error(400, 'invalid empty-draft batch'); return true
    }
    const trashed = await deps.archives.trashEmptyDrafts(sessions as NonNullable<typeof sessions[number]>[], admin.id, cutoff as number | undefined)
    await write('admin.archives.empty-drafts.trash', { requested: sessions.length, trashed: trashed.length })
    await reply.json(200, { trashed })
    return true
  }

  const archiveStatusPath = /^\/admin\/api\/archives\/records\/([^/]+)\/status$/.exec(pathname)
  if (archiveStatusPath !== null && method === 'GET') {
    if (deps.archives === undefined) { await reply.error(503, 'conversation-archive-unavailable'); return true }
    const archiveId = parseConversationArchiveId(archiveStatusPath[1])
    if (archiveId === undefined) { await reply.error(400, 'invalid archive identity'); return true }
    const record = await deps.archives.status(archiveId, admin.id)
    if (record === null) { await reply.error(404, 'archive not found'); return true }
    await reply.json(200, record)
    return true
  }

  const archivePath = /^\/admin\/api\/archives\/records\/([^/]+)$/.exec(pathname)
  const archiveExportPath = /^\/admin\/api\/archives\/records\/([^/]+)\/export$/.exec(pathname)
  if (archiveExportPath !== null && method === 'GET') {
    if (deps.archives === undefined) { await reply.error(503, 'conversation-archive-unavailable'); return true }
    const archiveId = parseConversationArchiveId(archiveExportPath[1])
    if (archiveId === undefined) { await reply.error(400, 'invalid archive identity'); return true }
    const detail = deps.archives.exportDetail === undefined
      ? await deps.archives.detail(archiveId, 0, 100_000, admin.id)
      : await deps.archives.exportDetail(archiveId, admin.id)
    if (detail === null) { await reply.error(404, 'archive not found'); return true }
    await reply.json(200, detail, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${archiveId}.json"`,
    })
    await write('admin.archives.export', { archiveId, rootSessionId: detail.record.rootSessionId })
    return true
  }
  if (archivePath !== null && method === 'GET') {
    if (deps.archives === undefined) { await reply.error(503, 'conversation-archive-unavailable'); return true }
    const archiveId = parseConversationArchiveId(archivePath[1])
    if (archiveId === undefined) { await reply.error(400, 'invalid archive identity'); return true }
    const params = new URL(req.url ?? '/', 'http://admin').searchParams
    const fromSeq = params.get('fromSeq')
    const limit = params.get('limit')
    const parsedFrom = fromSeq === null ? 0 : Number(fromSeq)
    const parsedLimit = limit === null ? 200 : Number(limit)
    if (!Number.isSafeInteger(parsedFrom) || parsedFrom < 0 || !Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
      await reply.error(400, 'invalid archive detail pagination'); return true
    }
    const detail = await deps.archives.detail(archiveId, parsedFrom, parsedLimit, admin.id, params.get('cursor') ?? undefined)
    if (detail === null) { await reply.error(404, 'archive not found'); return true }
    await reply.json(200, detail)
    await write('admin.archives.view', { archiveId, rootSessionId: detail.record.rootSessionId })
    return true
  }

  if (pathname === '/admin/api/archives/records/actions' && method === 'POST') {
    if (deps.archives === undefined) { await reply.error(503, 'conversation-archive-unavailable'); return true }
    const input = parseObject(body)
    const action = input.action
    const ids = input.archiveIds
    const idempotencyKey = input.idempotencyKey
    if ((action !== 'restore' && action !== 'trash' && action !== 'purge' && action !== 'settle')
      || !Array.isArray(ids) || ids.length === 0 || ids.length > 50
      || !ids.every(id => typeof id === 'string' && id !== '')
      || (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey === ''))) {
      await reply.error(400, 'invalid archive action'); return true
    }
    const archiveIds = ids.map(parseConversationArchiveId)
    if (archiveIds.some(id => id === undefined) || new Set(archiveIds).size !== archiveIds.length) {
      await reply.error(400, 'invalid archive identity'); return true
    }
    const results: Array<{ archiveId: ConversationArchiveId; ok: boolean; error?: string }> = []
    for (const archiveId of archiveIds as ConversationArchiveId[]) {
      try {
        if (action === 'purge') {
          const accepted = await deps.archives.purge(archiveId, admin.id, idempotencyKey === undefined ? undefined : `${idempotencyKey}:${archiveId}`)
          if (!accepted) throw new Error('archive not found')
        } else if (action === 'settle') {
          const settled = await deps.archives.settle(archiveId, admin.id)
          if (settled === null) throw new Error('archive not found')
        } else {
          const value = await deps.archives.setState(archiveId, action === 'restore' ? 'archived' : 'trash', admin.id,
            idempotencyKey === undefined ? undefined : `${idempotencyKey}:${archiveId}`)
          if (value === null) throw new Error('archive not found')
        }
        results.push({ archiveId, ok: true })
      } catch (error: unknown) {
        results.push({ archiveId, ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    }
    await write(`admin.archives.${action}`, { count: ids.length, succeeded: results.filter(item => item.ok).length })
    await reply.json(200, { action, results })
    return true
  }

  if (pathname === '/admin/api/archives' || pathname.startsWith('/admin/api/archives/')) {
    await reply.error(410, 'archive-api-upgrade-required')
    return true
  }

  if (pathname === '/admin/api/progress/digest-model') {
    if (deps.progress === undefined) { await reply.error(503, 'progress unavailable'); return true }
    if (method === 'GET') { await reply.json(200, await deps.progress.digestModelSettings(admin.id)); return true }
    if (method === 'POST') {
      const parsed = parseObject(body)
      if (parsed.model !== undefined && parsed.model !== null && typeof parsed.model !== 'string') {
        await reply.error(400, 'digest-model-format')
        return true
      }
      const model = parsed.model === undefined || parsed.model === null ? null : parsed.model
      const settings = await deps.progress.setDigestModel(model, admin.id)
      await write('admin.progress.digest-model', { model })
      await reply.json(200, settings)
      return true
    }
    return false
  }
  if (pathname === '/admin/api/plugins/overview' && method === 'GET') {
    if (deps.pluginManagement === undefined) { await reply.error(503, 'plugin-management-unavailable'); return true }
    await reply.json(200, await deps.pluginManagement.overview(admin))
    return true
  }
  if (pathname === '/admin/api/plugins/inventory' && method === 'GET') {
    if (deps.pluginManagement === undefined) { await reply.error(503, 'plugin-management-unavailable'); return true }
    await reply.json(200, await deps.pluginManagement.inventory(admin))
    return true
  }
  if (pathname === '/admin/api/plugins/target' && method === 'GET') {
    if (deps.pluginManagement === undefined) { await reply.error(503, 'plugin-management-unavailable'); return true }
    const query = new URL(req.url ?? pathname, 'http://admin').searchParams
    await reply.json(200, await deps.pluginManagement.target(admin, { kind: query.get('kind'), id: Number(query.get('id')),
      ...(query.has('dshRuntime') ? { runtimeId: query.get('dshRuntime') } : {}) }))
    return true
  }
  if (pathname === '/admin/api/plugins/invoke' && method === 'POST') {
    if (deps.pluginManagement === undefined) { await reply.error(503, 'plugin-management-unavailable'); return true }
    const input = parseObject(body), lifetime = new AbortController()
    const closed = (): void => { if (!res.writableFinished) lifetime.abort() }
    req.once('aborted', closed); res.once('close', closed)
    const iterator = deps.pluginManagement.invoke(admin, input, lifetime.signal)
    try {
      const first = await iterator.next()
      res.writeHead(200, { 'content-type': input.endpoint === 'pluginManager/installBundleStream' ? 'application/x-ndjson' : 'application/json', 'cache-control': 'no-store' })
      await pipeline(Readable.from((async function* () {
        if (!first.done) yield first.value
        yield* iterator
      })()), res, { signal: lifetime.signal })
      await write('admin.plugins.request', { target: input.target, nodeId: input.nodeId, generation: input.generation, endpoint: input.endpoint, rpcId: input.rpcId })
    } catch (error) {
      if (!res.headersSent) throw error
      res.destroy(error instanceof Error ? error : new Error('Plugin management response interrupted'))
    } finally {
      lifetime.abort(); req.removeListener('aborted', closed); res.removeListener('close', closed)
      await iterator.return(undefined)
    }
    return true
  }

  if (pathname === '/admin/api/plugins/state' && (method === 'GET' || method === 'POST')) {
    if (deps.pluginManagement === undefined) { await reply.error(503, 'plugin-management-unavailable'); return true }
    if (method === 'GET') {
      const query = new URL(req.url ?? pathname, 'http://admin').searchParams
      await reply.json(200, await deps.pluginManagement.state(admin, { kind: query.get('kind'), id: Number(query.get('id')),
        ...(query.has('dshRuntime') ? { runtimeId: query.get('dshRuntime') } : {}) }))
    } else {
      const input = parseObject(body)
      const view = await deps.pluginManagement.saveState(admin, input)
      await write('admin.plugins.state', { target: input.target, revision: view.revision })
      await reply.json(200, view)
    }
    return true
  }

  if (pathname === '/admin/api/terminals' && method === 'GET') {
    if (deps.terminalManagement === undefined) { await reply.error(503, 'terminal-management-unavailable'); return true }
    const query = new URL(req.url ?? pathname, 'http://admin').searchParams
    const target = await selectedAdminRuntime(deps, admin, req, resourcePolicyOwner(query.get('kind'), Number(query.get('id')), 'terminal'))
    await reply.json(200, await deps.terminalManagement.list(admin, target))
    return true
  }
  if (pathname === '/admin/api/terminals/close' && method === 'POST') {
    if (deps.terminalManagement === undefined) { await reply.error(503, 'terminal-management-unavailable'); return true }
    const input = parseObject(body), target = await selectedAdminRuntime(deps, admin, req,
      resourcePolicyOwner(input.kind, input.targetId, 'terminal'), input.runtimeId)
    const entry = { nodeId: input.nodeId, generation: input.generation, ownerId: input.ownerId, id: input.id }
    await deps.terminalManagement.close(admin, target, entry)
    await write('admin.terminals.close', { target, ...entry })
    await reply.json(200, { closed: true })
    return true
  }

  if (pathname === '/admin/api/steward/diagnostics' && method === 'POST') {
    const report = await independentDiagnostics(deps, admin)
    await deps.audit.write({ userId: admin.id, ip, action: 'admin.steward.diagnostics', status: report.status,
      detail: JSON.stringify({ nodeId: deps.nodeServiceIdentity?.nodeId }) })
    await reply.readJson(report.status, report.value)
    return true
  }
  if (pathname === '/admin/api/steward/credentials' && method === 'POST') {
    const approval = await rescueApproval(deps, admin, ip, parseObject(body))
    await reply.readJson(approval.status, approval.value, { 'cache-control': 'no-store' })
    return true
  }
  if (pathname === '/admin/api/steward' && method === 'GET') {
    if (deps.stewardAccess === undefined) { await reply.error(503, 'steward-access-unavailable'); return true }
    const space = await deps.projects.stewardProject?.() ?? null
    const nodeId = deps.nodeServiceIdentity?.nodeId
    const entry = nodeId && deps.cfg.steward.rescueUrls?.get(nodeId)
    const rescue = entry && await canManageSteward(deps, admin, space?.id)
      ? { nodeId, name: deps.cfg.computeNodeName, publicUrl: entry.publicUrl, fallbackUrl: entry.fallbackUrl } : undefined
    await reply.json(200, {
      enabled: deps.cfg.steward.enabled, rescue,
      space: space === null ? null : {
        ...space,
        entryConfigured: nodeId !== undefined && deps.cfg.steward.rescueUrls?.has(nodeId) === true,
      },
      members: await deps.stewardAccess.list(admin.id),
    })
    return true
  }

  const resource = permissionLane(pathname)
  if (resource !== undefined && (method === 'GET' || method === 'POST')) {
    const access = resource === 'terminal' ? deps.terminalAccess : resource === 'ssh' ? deps.sshAccess
      : resource === 'plugin' ? deps.pluginAccess : resource === 'steward' ? deps.stewardAccess
      : resource === 'memory' ? deps.memoryAccess : deps.desktopAccess
    if (access === undefined) { await reply.error(503, `${resource}-access-unavailable`); return true }
    const ownerOf = resource === 'steward' ? stewardPolicyOwner : resourcePolicyOwner
    if (method === 'GET') {
      const query = new URL(req.url ?? pathname, 'http://admin').searchParams
      const owner = ownerOf(query.get('kind'), Number(query.get('id')), resource)
      await reply.json(200, await access.get(owner, admin.id))
    } else {
      const input = parseObject(body)
      const owner = ownerOf(input.kind, input.id, resource)
      const result = await access.set(owner, input.enabled, input.revision, admin.id)
      await write(`admin.${resource}s.permission`, { ...result,
        ...(deps.nodeServiceIdentity === undefined ? {} : { nodeId: deps.nodeServiceIdentity.nodeId }) })
      await reply.json(200, result)
    }
    return true
  }

  if (pathname === '/admin/api/verification-hosts' && (method === 'GET' || method === 'POST')) {
    if (!deps.verificationHosts) { await reply.error(503, 'verification-hosts-unavailable'); return true }
    if (method === 'GET') {
      await reply.json(200, { available: !!deps.cfg.verificationPackage, hosts: await deps.verificationHosts.list(admin.id) })
    } else {
      const input = parseObject(body)
      if (input.action === 'enable' && !deps.cfg.verificationPackage) { await reply.error(409, 'verification-plugin-disabled'); return true }
      const result = await deps.verificationHosts.change(admin.id, input)
      await write(`admin.verification-hosts.${result.action}`, { targetId: result.targetId, revision: result.revision })
      await reply.json(200, result)
    }
    return true
  }
  if (pathname === '/admin/api/ssh-targets' && method === 'GET') {
    if (deps.sshTargets === undefined) { await reply.error(503, 'ssh-targets-unavailable'); return true }
    await reply.json(200, { targets: await deps.sshTargets.list(admin.id) })
    return true
  }

  if (pathname === '/admin/api/ssh-targets' && method === 'POST') {
    if (deps.sshTargets === undefined) { await reply.error(503, 'ssh-targets-unavailable'); return true }
    const target = await deps.sshTargets.create(admin.id, parseObject(body))
    await write('admin.ssh-targets.create', { targetId: target.publicId, name: target.name })
    await reply.json(200, target)
    return true
  }

  if (pathname === '/admin/api/ssh-targets/update' && method === 'POST') {
    if (deps.sshTargets === undefined) { await reply.error(503, 'ssh-targets-unavailable'); return true }
    const target = await deps.sshTargets.update(parseObject(body), admin.id)
    await write('admin.ssh-targets.update', { targetId: target.publicId, name: target.name, revision: target.revision })
    await reply.json(200, target)
    return true
  }

  if (pathname === '/admin/api/ssh-targets/mutate' && method === 'POST') {
    if (deps.sshTargets === undefined) { await reply.error(503, 'ssh-targets-unavailable'); return true }
    const input = parseObject(body)
    const target = await deps.sshTargets.mutate(input, admin.id)
    await write('admin.ssh-targets.mutate', { targetId: input.targetId, action: input.action })
    await reply.json(200, target === null ? { removed: true } : target)
    return true
  }

  if (pathname === '/admin/api/ssh-targets/share' && method === 'POST') {
    if (deps.sshTargets === undefined) { await reply.error(503, 'ssh-targets-unavailable'); return true }
    const input = parseObject(body)
    const target = await deps.sshTargets.shareAsAdministrator(admin.id, input)
    await write('admin.ssh-targets.share', { targetId: input.targetId, projectId: input.projectId, shared: input.shared === true })
    await reply.json(200, target)
    return true
  }

  if (pathname === '/admin/api/remote-desktop/endpoints' && method === 'GET') {
    if (deps.remoteDesktop === undefined) { await reply.error(503, 'remote-desktop-unavailable'); return true }
    await reply.json(200, { endpoints: await deps.remoteDesktop.endpoints(admin.id) })
    return true
  }
  if (pathname === '/admin/api/remote-desktop/endpoints' && method === 'POST') {
    if (deps.remoteDesktop === undefined) { await reply.error(503, 'remote-desktop-unavailable'); return true }
    const rows = await deps.remoteDesktop.saveEndpoints(parseObject(body).endpoints, admin.id)
    await deps.audit.write({ userId: admin.id, action: 'admin.remote-desktop.endpoints.save',
      detail: JSON.stringify({ endpoints: rows.length }), ip })
    await reply.json(200, { endpoints: rows })
    return true
  }
  if (pathname === '/admin/api/remote-desktop/grants' && method === 'GET') {
    if (deps.remoteDesktop === undefined) { await reply.error(503, 'remote-desktop-unavailable'); return true }
    await reply.json(200, { grants: await deps.remoteDesktop.listGrants(admin.id) })
    return true
  }
  if (pathname === '/admin/api/remote-desktop/grants' && method === 'POST') {
    if (deps.remoteDesktop === undefined) { await reply.error(503, 'remote-desktop-unavailable'); return true }
    const input = parseObject(body)
    const row = await deps.remoteDesktop.createGrant(input, admin.id)
    await deps.audit.write({ userId: admin.id, action: 'admin.remote-desktop.grant',
      detail: JSON.stringify({ principal: row.principal, target: row.target, level: row.level }), ip })
    await reply.json(200, { grant: row })
    return true
  }
  if (pathname === '/admin/api/remote-desktop/grants/level' && method === 'POST') {
    if (deps.remoteDesktop === undefined) { await reply.error(503, 'remote-desktop-unavailable'); return true }
    const input = parseObject(body)
    const row = await deps.remoteDesktop.setLevel(input.id, input.level, admin.id)
    await deps.audit.write({ userId: admin.id, action: 'admin.remote-desktop.grant-level',
      detail: JSON.stringify({ id: row.id, level: row.level }), ip })
    await reply.json(200, { grant: row })
    return true
  }
  if (pathname === '/admin/api/remote-desktop/grants/revoke' && method === 'POST') {
    if (deps.remoteDesktop === undefined) { await reply.error(503, 'remote-desktop-unavailable'); return true }
    const input = parseObject(body)
    const row = await deps.remoteDesktop.revoke(input.id, admin.id)
    await deps.audit.write({ userId: admin.id, action: 'admin.remote-desktop.grant-revoke',
      detail: JSON.stringify({ id: row.id }), ip })
    await reply.json(200, { grant: row })
    return true
  }
  if (pathname === '/admin/api/remote-desktop/audit' && method === 'GET') {
    if (deps.remoteDesktop === undefined) { await reply.error(503, 'remote-desktop-unavailable'); return true }
    const query = new URL(req.url ?? pathname, 'http://admin').searchParams
    const limit = Number.parseInt(query.get('limit') ?? '100', 10)
    await reply.json(200, { events: await deps.remoteDesktop.audit(Number.isSafeInteger(limit) ? limit : 100, admin.id) })
    return true
  }
  if (pathname === '/admin/api/desktops' && method === 'GET') {
    if (deps.desktops === undefined) { await reply.error(503, 'desktop-coordination-unavailable'); return true }
    await reply.json(200, { resources: await deps.desktops.listResources() })
    return true
  }

  if (pathname === '/admin/api/desktops/detail' && method === 'GET') {
    if (deps.desktops === undefined) { await reply.error(503, 'desktop-coordination-unavailable'); return true }
    const query = new URL(req.url ?? pathname, 'http://admin').searchParams
    const node = query.get('node')
    const desktop = query.get('desktop')
    if (node === null || node === '' || desktop === null || desktop === '') {
      await reply.error(400, 'invalid desktop detail request'); return true
    }
    const bound = (name: string) => query.get(name) === '0' ? 0 : positiveId(query.get(name))
    const beforeFencing = bound('beforeFencing'), beforePosition = bound('beforePosition')
    const cursor = beforeFencing === null || beforePosition === null ? undefined : { beforeFencing, beforePosition }
    if (cursor === undefined && (query.has('beforeFencing') || query.has('beforePosition'))) {
      await reply.error(400, 'invalid desktop history cursor'); return true
    }
    await reply.json(200, await deps.desktops.snapshot({ node, desktop }, cursor))
    return true
  }

  if (pathname === '/admin/api/desktops/actions' && method === 'POST') {
    if (deps.desktops === undefined) { await reply.error(503, 'desktop-coordination-unavailable'); return true }
    const input = parseObject(body)
    const action = input.action
    if (action === 'revoke') {
      const grantId = input.grantId
      if (typeof grantId !== 'string' || grantId === '') { await reply.error(400, 'invalid desktop revoke'); return true }
      await deps.desktops.revoke(grantId, { userId: admin.id })
      await write('admin.desktops.revoke', { grantId })
      await reply.json(200, { action, ok: true })
      return true
    }
    if (action === 'clear') {
      const node = input.node
      const desktop = input.desktop
      if (typeof node !== 'string' || node === '' || typeof desktop !== 'string' || desktop === '') {
        await reply.error(400, 'invalid desktop clear'); return true
      }
      await deps.desktops.clearUnavailable({ node, desktop }, { userId: admin.id })
      await write('admin.desktops.clear', { node, desktop })
      await reply.json(200, { action, ok: true })
      return true
    }
    await reply.error(400, 'invalid desktop action'); return true
  }

  const personalDocumentMigration = /^\/admin\/api\/documents\/personal\/([1-9][0-9]*)\/migration$/u.exec(pathname)
  if (personalDocumentMigration) {
    const service = deps.documents?.personalHistory
    const node = deps.nodeServiceIdentity?.nodeId
    res.setHeader('cache-control', 'no-store')
    if (!service || !node) {
      await reply.error(503, 'document-migration-unavailable')
      return true
    }
    const params = new URL(req.url ?? '/', 'http://gateway').searchParams
    const selected = params.getAll('dshNode')
    const user = Number(personalDocumentMigration[1])
    if (!Number.isSafeInteger(user) || selected.length !== 1 || selected[0] !== node || params.has('dshRuntime')) {
      await reply.error(409, 'document-migration-target-conflict')
      return true
    }
    if (method === 'GET') {
      if (params.getAll('maxRows').length > 1 || params.getAll('maxBytes').length > 1) {
        await reply.error(400, 'DOCUMENT_MIGRATION_INPUT')
        return true
      }
      const maxRows = Number(params.get('maxRows') ?? 10000)
      const maxBytes = Number(params.get('maxBytes') ?? 32 * 1024 * 1024)
      await reply.json(200, await service.preflight(admin.id, user, { nodeId: node, maxRows, maxBytes }))
    } else if (method === 'POST') {
      const request = parseObject(body)
      if (request.nodeId !== node) {
        await reply.error(409, 'document-migration-target-conflict')
        return true
      }
      await reply.json(200, await service.publish(admin.id, user, request))
    } else {
      await reply.error(405, 'method-not-allowed')
    }
    return true
  }
  if (pathname === '/admin/api/documents' && method === 'GET') {
    if (deps.documents === undefined) { await reply.error(503, 'document-catalog-unavailable'); return true }
    const query = new URL(req.url ?? pathname, 'http://admin').searchParams
    const scopeKind = query.get('scope')
    const state = query.get('state')
    const projectId = query.get('projectId')
    const ownerUserId = query.get('ownerUserId')
    const limit = query.get('limit')
    const offset = query.get('offset')
    const cursor = query.get('cursor')
    const search = query.get('q')
    const positive = (value: string | null): number | undefined => {
      if (value === null || value === '') return undefined
      const number = Number(value)
      return Number.isSafeInteger(number) && number > 0 ? number : undefined
    }
    if (scopeKind !== null && scopeKind !== 'personal' && scopeKind !== 'project') { await reply.error(400, 'invalid scope'); return true }
    if (state !== null && state !== 'active' && state !== 'trash' && state !== 'purged' && state !== 'missing' && state !== 'deleted' && state !== 'all') { await reply.error(400, 'invalid state'); return true }
    const project = positive(projectId); const owner = positive(ownerUserId)
    const requestedLimit = positive(limit)
    const requestedOffset = offset === null ? undefined : Number(offset)
    if (cursor !== null && (cursor === '' || cursor.length > 4096)) { await reply.error(400, 'invalid document cursor'); return true }
    if (search !== null && search.length > 255) { await reply.error(400, 'invalid document search'); return true }
    if ((projectId !== null && project === undefined) || (ownerUserId !== null && owner === undefined)
      || (limit !== null && requestedLimit === undefined)
      || (offset !== null && (requestedOffset === undefined || !Number.isSafeInteger(requestedOffset) || requestedOffset < 0))) {
      await reply.error(400, 'invalid document filter'); return true
    }
    const filter: DocumentCatalogAdminFilter = {
      ...(scopeKind === null ? {} : { scopeKind }), ...(project === undefined ? {} : { projectId: project }),
      ...(owner === undefined ? {} : { ownerUserId: owner }), ...(state === null ? {} : { state }),
      ...(search === null ? {} : { query: search }),
      ...(requestedLimit === undefined ? {} : { limit: requestedLimit }),
      ...(requestedOffset === undefined || Number.isNaN(requestedOffset) ? {} : { offset: requestedOffset }),
      ...(cursor === null ? {} : { cursor }),
    }
    if (deps.documents.adminListPage !== undefined && (cursor !== null || limit !== null)) {
      await reply.json(200, await deps.documents.adminListPage(filter,admin.id))
    } else {
      await reply.json(200, await deps.documents.adminList(filter,admin.id))
    }
    await write('admin.documents.list', {
      filter: { ...filter, query: filter.query === undefined ? undefined : '[provided]' },
    })
    return true
  }

  if (pathname === '/admin/api/documents/actions' && method === 'POST') {
    if (deps.documents === undefined) { await reply.error(503, 'document-catalog-unavailable'); return true }
    const input = parseObject(body)
    const action = input.action
    const ids = input.ids
    if ((action !== 'trash' && action !== 'restore' && action !== 'purge')
      || !Array.isArray(ids) || ids.length === 0 || ids.length > 100
      || !ids.every(id => typeof id === 'string' && /^[0-9a-f-]{36}$/iu.test(id))) {
      await reply.error(400, 'invalid document action'); return true
    }
    const results: Array<{ catalogId: string; ok: boolean; error?: string }> = []
    for (const catalogId of ids as string[]) {
      try {
        const target = deps.documents.target === undefined ? null : await deps.documents.target(catalogId,admin.id)
        if (documentAdmin !== undefined && target === null) throw new Error('document not found')
        if (target !== null && action === 'trash' && target.state === 'purged') {
          throw new DocumentCatalogError('DOCUMENT_NOT_FOUND', 404, 'Document metadata was permanently cleaned.')
        }
        if (target !== null && action === 'restore' && target.state !== 'trash' && target.state !== 'active') {
          throw new DocumentCatalogError('DOCUMENT_RESTORE_CONFLICT', 409, 'Only a trashed document can be restored.')
        }
        if (target !== null && action === 'purge' && target.state !== 'trash' && target.state !== 'purged') {
          throw new DocumentCatalogError('DOCUMENT_RESTORE_CONFLICT', 409, 'Only a trashed document can be permanently cleaned.')
        }
        const alreadyAtTarget = target !== null && ((action === 'trash' && target.state === 'trash')
          || (action === 'restore' && target.state === 'active') || (action === 'purge' && target.state === 'purged'))
        if (documentAdmin !== undefined && target !== null && !alreadyAtTarget) {
          const response = await documentAdmin({
            user: admin,
            scope: target.scope.kind === 'personal' ? { kind: 'personal' } : target.scope,
            ...(target.scope.kind === 'personal' ? { personalOwnerId: target.scope.userId } : {}),
            docId: target.docId,
            ...(target.identity === undefined ? {} : { identity: target.identity }),
            ...(target.trashId === undefined ? {} : { trashId: target.trashId }),
            action,
            signal: new AbortController().signal,
          })
          if (!response.ok) {
            let message = `Document runtime returned HTTP ${String(response.status)}`
            try {
              const value = await readResponseJson(response, deps.cfg.upstreamResponseLimitBytes) as { error?: { message?: unknown } | string }
              const error = value.error
              message = typeof error === 'string' ? error
                : error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : message
            } catch (error) {
              if (error instanceof ResponseBodyTooLargeError) message = 'Document runtime returned an oversized error response'
              // Otherwise retain the status-only diagnostic.
            }
            throw new Error(message)
          }
        }
        if (action === 'trash') {
          if (deps.documents.adminTrash !== undefined) await deps.documents.adminTrash(admin.id, catalogId)
          else await deps.documents.adminDelete(admin.id, catalogId)
        } else if (action === 'restore') {
          if (deps.documents.adminRestore === undefined) throw new Error('document restore unavailable')
          await deps.documents.adminRestore(admin.id, catalogId)
        } else {
          if (deps.documents.adminPurge === undefined) throw new Error('document purge unavailable')
          await deps.documents.adminPurge(admin.id, catalogId)
        }
        results.push({ catalogId, ok: true })
      } catch (error: unknown) {
        results.push({ catalogId, ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    }
    await write(`admin.documents.${action}`, { count: ids.length, succeeded: results.filter(item => item.ok).length })
    await reply.json(200, { action, results })
    return true
  }

  const documentPath = /^\/admin\/api\/documents\/([^/]+)$/.exec(pathname)
  if (documentPath !== null) {
    if (deps.documents === undefined) { await reply.error(503, 'document-catalog-unavailable'); return true }
    const catalogId = decodeURIComponent(documentPath[1] ?? '')
    if (!/^[0-9a-f-]{36}$/iu.test(catalogId)) { await reply.error(400, 'invalid document id'); return true }
    if (method === 'GET') {
      const detail = await deps.documents.detail(catalogId,admin.id)
      if (detail === null) { await reply.error(404, 'document not found'); return true }
      await reply.json(200, detail)
      await write('admin.documents.view', { catalogId })
      return true
    }
    if (method === 'DELETE') {
      if (documentAdmin !== undefined) {
        const target = deps.documents.target === undefined ? null : await deps.documents.target(catalogId,admin.id)
        if (target === null) { await reply.error(404, 'document not found'); return true }
        if (target.state !== 'trash') {
          const response = await documentAdmin({
            user: admin,
            scope: target.scope.kind === 'personal' ? { kind: 'personal' } : target.scope,
            ...(target.scope.kind === 'personal' ? { personalOwnerId: target.scope.userId } : {}),
            docId: target.docId,
            ...(target.identity === undefined ? {} : { identity: target.identity }),
            ...(target.trashId === undefined ? {} : { trashId: target.trashId }),
            action: 'trash',
            signal: new AbortController().signal,
          })
          if (!response.ok) { await reply.error(response.status, 'document runtime unavailable'); return true }
        }
      }
      await deps.documents.adminDelete(admin.id, catalogId)
      await write('admin.documents.delete', { catalogId })
      sendNoContent(res)
      return true
    }
    return false
  }

  const documentOwnership = /^\/admin\/api\/documents\/([^/]+)\/ownership$/.exec(pathname)
  if (documentOwnership !== null) {
    if (deps.documents === undefined) { await reply.error(503, 'document-catalog-unavailable'); return true }
    if (method !== 'POST') return false
    const catalogId = decodeURIComponent(documentOwnership[1] ?? '')
    const ownerUserId = parseObject(body).ownerUserId
    if (!/^[0-9a-f-]{36}$/iu.test(catalogId) || typeof ownerUserId !== 'number'
      || !Number.isSafeInteger(ownerUserId) || ownerUserId <= 0) {
      await reply.error(400, 'invalid ownership request'); return true
    }
    await deps.documents.transferOwnership(admin.id, catalogId, ownerUserId)
    await write('admin.documents.ownership-transfer', { catalogId, ownerUserId })
    sendNoContent(res)
    return true
  }

  const settingsOps = (value: unknown): ModelSettingsPathOp[] => {
    if (!Array.isArray(value) || value.length === 0) throw new GatewayInputError('ops must be a non-empty array')
    return value.map((raw, index) => {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new GatewayInputError(`ops[${String(index)}] must be an object`)
      const op = raw as Record<string, unknown>
      const path = op.path
      if (!Array.isArray(path) || path.some(segment => typeof segment !== 'string' || segment.length === 0)) {
        throw new GatewayInputError(`ops[${String(index)}].path must be a non-empty string array`)
      }
      if (op.op === 'unset') return { op: 'unset', path: [...path] }
      if (op.op === 'set' && Object.hasOwn(op, 'value')) return { op: 'set', path: [...path], value: op.value }
      throw new GatewayInputError(`ops[${String(index)}] must be set or unset`)
    })
  }

  const apply = async (userId: number): Promise<void> => {
    try {
      await applyGrantsToUser(deps, userId, admin.id)
    } catch (error) {
      // Only the audited restart-failure classification is a tolerated
      // partial success; grant-file and audit-write failures keep failing.
      if (error instanceof GrantRestartError) return
      throw error
    }
  }

  if (pathname === '/admin/api/users') {
    if (method === 'GET') { await reply.json(200, await deps.users.list()); return true }
    if (method === 'POST') {
      const input = parseObject(body)
      const username = str(input, 'username')
      const password = str(input, 'password')
      if (username === undefined || password === undefined) { await reply.error(400, 'username and password required'); return true }
      const rawRole = str(input, 'role')
      if (Object.hasOwn(input, 'role') && rawRole !== 'admin' && rawRole !== 'user') {
        await reply.error(400, 'invalid role')
        return true
      }
      const role = rawRole === 'admin' ? 'admin' as const : 'user' as const
      const displayName = str(input, 'displayName')
      const user = await deps.users.create({ username, password, role, displayName }, admin.id)
      await write('admin.users', { username, role })
      await reply.json(200, user)
      return true
    }
    return false
  }

  const userInstance = /^\/admin\/api\/users\/(\d+)\/instance\/(start|stop|restart)$/.exec(pathname)
  if (userInstance !== null) {
    if (method !== 'POST') return false
    const userId = Number(userInstance[1])
    const op = userInstance[2] as 'start' | 'stop' | 'restart'
    const target = await deps.users.getById(userId)
    if (target === null) { await reply.error(404, 'user not found'); return true }
    const address = await selectedAdminRuntime(deps, admin, req, { kind: 'user', id: userId })
    const subject = { ...target, ...(address.runtimeId === undefined ? {} : { runtimeId: address.runtimeId }) }
    const stopped = op === 'start' ? undefined : await stopAdminRuntime(deps, admin, address, body, op)
    if (op !== 'stop') await deps.instances.ensureRunning(subject, 'explicit', admin.id)
    await write(`admin.instances.${op}`, { id: userId, runtimeId: address.runtimeId, ...stopped })
    if (stopped !== undefined) res.setHeader(RUNTIME_SHUTDOWN_OUTCOME_HEADER, stopped.shutdownOutcome)
    sendNoContent(res)
    return true
  }

  const userPassword = /^\/admin\/api\/users\/(\d+)\/password$/.exec(pathname)
  if (userPassword !== null) {
    if (method !== 'POST') return false
    const userId = Number(userPassword[1])
    if (await deps.users.getById(userId) === null) { await reply.error(404, 'user not found'); return true }
    const password = str(parseObject(body), 'password')
    if (password === undefined) { await reply.error(400, 'password required'); return true }
    await deps.users.resetPassword(userId, password, admin.id)
    invalidateAccess?.({ userId })
    await write('admin.users.reset-password', { id: userId })
    sendNoContent(res)
    return true
  }

  const userMemberships = /^\/admin\/api\/users\/(\d+)\/memberships$/.exec(pathname)
  if (userMemberships !== null) {
    if (method !== 'GET') return false
    const userId = Number(userMemberships[1])
    if (await deps.users.getById(userId) === null) { await reply.error(404, 'user not found'); return true }
    if (deps.projects.membershipsFor === undefined) { await reply.error(503, 'membership listing unavailable'); return true }
    await reply.json(200, { memberships: await deps.projects.membershipsFor(userId) })
    return true
  }

  const userIdPath = /^\/admin\/api\/users\/(\d+)$/.exec(pathname)
  if (userIdPath !== null) {
    const userId = Number(userIdPath[1])
    const target = await deps.users.getById(userId)
    if (target === null) { await reply.error(404, 'user not found'); return true }
    if (method === 'GET') {
      const listed = await deps.users.getListedById(userId)
      if (listed === null) { await reply.error(404, 'user not found'); return true }
      await reply.json(200, listed)
      return true
    }
    if (method === 'DELETE') {
      if (userId === admin.id) throw new Error('cannot-delete-self')
      const targets = deps.instances.targetsForOwner === undefined ? [userId]
        : (await deps.instances.targetsForOwner(userId)).map(runtime => runtime.runtimeId === undefined ? userId : runtime)
      targets.sort((left, right) => String(typeof left === 'number' ? left : left.runtimeId).localeCompare(String(typeof right === 'number' ? right : right.runtimeId)))
      const remove = (index: number): Promise<boolean> => index === targets.length ? Promise.resolve(deps.users.remove(userId, admin.id))
        : deps.instances.withStopped(targets[index]!, () => remove(index + 1), admin.id)
      const removed = await remove(0)
      if (!removed) { await reply.error(404, 'user not found'); return true }
      invalidateAccess?.({ userId })
      await write('admin.users.delete', { id: userId, username: target.username })
      sendNoContent(res)
      return true
    }
    if (method !== 'PATCH') return false
    const input = parseObject(body)
    const displayName = str(input, 'displayName')
    const role = str(input, 'role')
    const status = str(input, 'status')
    const autoReviewEligible = input.autoReviewEligible
    if (Object.hasOwn(input, 'autoReviewEligible') && typeof autoReviewEligible !== 'boolean') {
      await reply.error(400, 'invalid autoReviewEligible'); return true
    }
    if (autoReviewEligible !== undefined && deps.users.patch === undefined) {
      await reply.error(503, 'user-eligibility-update-unavailable'); return true
    }
    if (role !== undefined && role !== 'admin' && role !== 'user') { await reply.error(400, 'invalid role'); return true }
    if (status !== undefined && status !== 'active' && status !== 'disabled') { await reply.error(400, 'invalid status'); return true }
    if (deps.users.patch !== undefined) {
      await deps.users.patch(userId, {
        ...(role === undefined ? {} : { role }),
        ...(status === undefined ? {} : { status }),
        ...(displayName === undefined ? {} : { displayName }),
        ...(typeof autoReviewEligible === 'boolean' ? { autoReviewEligible } : {}),
      }, admin.id)
      if (role !== undefined || status !== undefined || autoReviewEligible !== undefined) invalidateAccess?.({ userId })
      if (autoReviewEligible !== undefined) await write('admin.users.auto-review-eligibility', { id: userId, autoReviewEligible })
      if (role !== undefined) {
        await applyGrantsToUser(deps, userId, admin.id)
        if (deps.governance !== undefined) await applyModelGovernanceToUser(deps, userId)
        await write('admin.users.role', { id: userId, role })
      }
      if (status !== undefined) {
        await write('admin.users.status', { id: userId, status })
        if (status === 'disabled') await stopDisabledUserRuntimes(deps, userId)
      }
      if (displayName !== undefined) await write('admin.users.display-name', { id: userId })
    } else {
      // Compatibility with hand-built test/legacy services that have not yet
      // adopted the atomic patch method. Production UserService providers do.
      if (role !== undefined) {
        await deps.users.setRole(userId, role, admin.id)
        invalidateAccess?.({ userId })
        await applyGrantsToUser(deps, userId, admin.id)
        if (deps.governance !== undefined) await applyModelGovernanceToUser(deps, userId)
        await write('admin.users.role', { id: userId, role })
      }
      if (status !== undefined) {
        await deps.users.setStatus(userId, status, admin.id)
        invalidateAccess?.({ userId })
        await write('admin.users.status', { id: userId, status })
        if (status === 'disabled') await stopDisabledUserRuntimes(deps, userId)
      }
      if (displayName !== undefined) {
        await deps.users.setDisplayName(userId, displayName, admin.id)
        await write('admin.users.display-name', { id: userId })
      }
    }
    sendNoContent(res)
    return true
  }

  if (pathname === '/admin/api/models') {
    if (deps.governance === undefined) { await reply.error(503, 'model governance unavailable'); return true }
    if (method === 'GET') { await reply.json(200, await deps.governance.listModels()); return true }
    if (method === 'PUT') {
      const input = parseObject(body)
      const row = input.expected === undefined
        ? parseModelRow(input, 'upsert')
        : { ...parseModelRow(input, 'edit'), expected: parseModelRow(input.expected, 'edit') }
      await deps.governance.upsertModel(row, admin.id)
      await write('admin.models.upsert', { provider: row.provider, model: row.model })
      await refreshModelPolicies()
      sendNoContent(res); return true
    }
    return false
  }

  if (pathname === '/admin/api/model-settings') {
    if (deps.governance === undefined) { await reply.error(503, 'model governance unavailable'); return true }
    if (method === 'GET') {
      await reply.json(200, await deps.governance.describeOrganizationModelSettings())
      return true
    }
    if (method === 'PUT') {
      const input = parseObject(body)
      const expectedRevision = input.expectedRevision
      if (expectedRevision !== undefined && (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
        await reply.error(400, 'expectedRevision must be a non-negative safe integer')
        return true
      }
      const view = await deps.governance.mutateOrganizationModelSettings(
        settingsOps(input.ops),
        expectedRevision as number | undefined,
        admin.id,
      )
      await refreshModelPolicies()
      await write('admin.model-settings.mutate', { opCount: (input.ops as unknown[]).length })
      await reply.json(200, view)
      return true
    }
    return false
  }

  if (pathname === '/admin/api/model-settings/credentials') {
    if (deps.governance === undefined) { await reply.error(503, 'model governance unavailable'); return true }
    const query = new URL(req.url ?? '/', 'http://x').searchParams
    const queryRefs = query.getAll('refs').flatMap(value => value.split(',')).map(value => value.trim()).filter(value => value !== '')
    if (method === 'GET') {
      await reply.json(200, { credentials: await deps.governance.describeOrganizationCredentials([...new Set(queryRefs)]) })
      return true
    }
    const input = parseObject(body)
    const ref = str(input, 'ref') ?? query.get('ref') ?? undefined
    if (ref === undefined) { await reply.error(400, 'ref required'); return true }
    if (method === 'PUT') {
      const value = str(input, 'value')
      if (value === undefined) { await reply.error(400, 'value required'); return true }
      await deps.governance.setOrganizationCredential(ref, value, admin.id)
      await refreshModelPolicies()
      await write('admin.model-settings.credential.set', { ref })
      sendNoContent(res)
      return true
    }
    if (method === 'DELETE') {
      await deps.governance.unsetOrganizationCredential(ref, admin.id)
      await refreshModelPolicies()
      await write('admin.model-settings.credential.unset', { ref })
      sendNoContent(res)
      return true
    }
    return false
  }

  if (pathname === '/admin/api/model-settings/discover') {
    if (deps.governance === undefined || method !== 'POST') return false
    const governance = deps.governance
    const input = parseObject(body)
    const provider = str(input, 'provider')
    const baseURL = str(input, 'baseURL')
    const api = str(input, 'api')
    const apiKey = str(input, 'apiKey')
    try {
      const models = await withModelDiscoveryRequest(req, res, deps.cfg.modelDiscoveryTimeoutMs, signal => governance.discoverOrganizationModels({
        actorUserId: admin.id,
        ...provider === undefined ? {} : { provider },
        ...baseURL === undefined ? {} : { baseURL },
        ...api === undefined ? {} : { api },
        ...apiKey === undefined ? {} : { apiKey },
        signal,
      }))
      await reply.readJson(200, { models })
    } catch (error) {
      if (res.destroyed) return true
      if (!(error instanceof ModelDiscoveryTimeout)) throw error
      await reply.error(504, error.message)
    }
    return true
  }

  if (pathname === '/admin/api/model-providers') {
    if (deps.governance === undefined) { await reply.error(503, 'model governance unavailable'); return true }
    if (method === 'GET') { await reply.json(200, await deps.governance.listProviders()); return true }
    if (method === 'PUT') {
      const input = parseObject(body)
      const provider = str(input, 'provider')
      const displayName = str(input, 'displayName')
      const driver = str(input, 'driver')
      const protocol = str(input, 'protocol')
      const baseURL = str(input, 'baseURL')
      const authMode = str(input, 'authMode')
      const status = str(input, 'status')
      const credential = input.credential
      if (provider === undefined || displayName === undefined || driver !== 'pi-ai'
        || (protocol !== 'openai-completions' && protocol !== 'openai-responses'
          && protocol !== 'anthropic-messages')
        || baseURL === undefined || (authMode !== 'api-key' && authMode !== 'none')
        || (status !== 'draft' && status !== 'enabled' && status !== 'disabled' && status !== 'archived')
        || (credential !== undefined && credential !== null && typeof credential !== 'string')) {
        await reply.error(400, 'valid provider, displayName, driver, protocol, baseURL, authMode and status required')
        return true
      }
      if (!ORGANIZATION_PROVIDER_PATTERN.test(provider)) {
        await reply.error(400, 'organization provider must use an org- prefix and lowercase letters, digits, and single hyphens')
        return true
      }
      // Provider profiles (including their model lists) are written through
      // /admin/api/model-settings; forwarding one here would desynchronize the
      // section from the catalog this route's sibling endpoints maintain.
      if (input.profile !== undefined) {
        await reply.error(400, 'provider profile is managed through /admin/api/model-settings')
        return true
      }
      await deps.governance.upsertProvider({
        provider,
        displayName,
        driver,
        protocol: protocol as ModelProviderProtocol,
        baseURL,
        authMode: authMode as ModelProviderAuthMode,
        status: status as ModelProviderStatus,
        ...credential === undefined ? {} : { credential: credential as string | null },
      }, admin.id)
      await write('admin.model-providers.upsert', { provider, status })
      await refreshModelPolicies()
      sendNoContent(res)
      return true
    }
    return false
  }

  if (pathname === '/admin/api/model-access') {
    if (deps.governance === undefined) { await reply.error(503, 'model governance unavailable'); return true }
    const query = new URL(req.url ?? '/', 'http://x').searchParams
    if (method === 'GET') {
      const userId = positiveId(query.get('userId'))
      if (userId === null) { await reply.error(400, 'invalid userId'); return true }
      const target = await deps.users.getById(userId)
      if (target === null) { await reply.error(404, 'user not found'); return true }
      let effective: RuntimeModelPolicy
      if (target.status === 'active') effective = await deps.governance.policyFor(target)
      else {
        if (deps.governance.configurationRevision === undefined) { await reply.error(503, 'model-policy-revision-unavailable'); return true }
        effective = { version: await deps.governance.configurationRevision(), defaultAllowed: false, models: [], providers: [] }
      }
      await reply.json(200, {
        effective,
        overrides: await deps.governance.userOverrides(userId),
      }); return true
    }
    if (method === 'PUT') {
      const input = parseObject(body); const userId = Number(input.userId); const provider = str(input, 'provider'); const model = str(input, 'model')
      const allowed = input.allowed
      if (!Number.isSafeInteger(userId) || provider === undefined || model === undefined || (allowed !== null && typeof allowed !== 'boolean')) {
        await reply.error(400, 'userId, provider, model and boolean|null allowed required'); return true
      }
      if (await deps.users.getById(userId) === null) { await reply.error(404, 'user not found'); return true }
      await deps.governance.setUserAccess(userId, provider, model, allowed as boolean | null, admin.id)
      await refreshModelPolicies(() => applyModelGovernanceToUser(deps, userId))
      await write('admin.models.user-access', { userId, provider, model, allowed }); sendNoContent(res); return true
    }
    return false
  }

  if (pathname === '/admin/api/project-model-access') {
    if (deps.governance === undefined) { await reply.error(503, 'model governance unavailable'); return true }
    const query = new URL(req.url ?? '/', 'http://x').searchParams
    if (method === 'GET') {
      const projectId = positiveId(query.get('projectId'))
      if (projectId === null) { await reply.error(400, 'invalid projectId'); return true }
      const project = await deps.projects.getById(projectId)
      if (project === null) { await reply.error(404, 'project not found'); return true }
      await reply.json(200, {
        effective: await deps.governance.policyForProject(projectId),
        projectDefaultAllowed: project.modelAccessDefaultAllowed === true,
        overrides: await deps.governance.projectOverrides(projectId),
      })
      return true
    }
    if (method === 'PUT') {
      const input = parseObject(body)
      const projectId = Number(input.projectId)
      const allowed = input.allowed
      if (!Number.isSafeInteger(projectId) || (allowed !== null && typeof allowed !== 'boolean')) {
        await reply.error(400, 'projectId and boolean|null allowed required')
        return true
      }
      if (await deps.projects.getById(projectId) === null) { await reply.error(404, 'project not found'); return true }
      if (input.all === true) {
        if (Object.hasOwn(input, 'provider') || Object.hasOwn(input, 'model')
          || (allowed !== true && allowed !== null)) {
          await reply.error(400, 'all assignment takes only projectId and true|null allowed')
          return true
        }
        await deps.governance.setAllProjectAccess(projectId, allowed, admin.id)
        await refreshModelPolicies(() => applyModelGovernanceToProject(deps, projectId))
        await write('admin.models.project-access-all', { projectId, allowed })
        sendNoContent(res)
        return true
      }
      const provider = str(input, 'provider')
      const model = str(input, 'model')
      if (provider === undefined || model === undefined) {
        await reply.error(400, 'projectId, provider, model and boolean|null allowed required')
        return true
      }
      await deps.governance.setProjectAccess(projectId, provider, model, allowed as boolean | null, admin.id)
      await refreshModelPolicies(() => applyModelGovernanceToProject(deps, projectId))
      await write('admin.models.project-access', { projectId, provider, model, allowed })
      sendNoContent(res)
      return true
    }
    return false
  }

  if (pathname === '/admin/api/quotas') {
    if (deps.governance === undefined) return false
    if (method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://x').searchParams
      const subjectType = query.get('subjectType')
      const subjectId = query.get('subjectId')
      if (subjectType === 'user') {
        if (deps.governance.userQuota === undefined) { await reply.error(503, 'user quota read unavailable'); return true }
        if (subjectId === null) { await reply.error(400, 'user quota subject required'); return true }
        const userId = Number(subjectId)
        if (!Number.isSafeInteger(userId) || userId <= 0 || await deps.users.getById(userId) === null) {
          await reply.error(404, 'user not found'); return true
        }
        await reply.json(200, await deps.governance.userQuota(userId))
        return true
      }
      if (subjectType === 'role') {
        if (deps.governance.roleQuota === undefined) { await reply.error(503, 'role quota read unavailable'); return true }
        if (subjectId !== 'admin' && subjectId !== 'user') { await reply.error(400, 'invalid quota role'); return true }
        await reply.json(200, await deps.governance.roleQuota(subjectId))
        return true
      }
      if (subjectType === 'project') {
        if (subjectId === null) { await reply.error(400, 'project quota subject required'); return true }
        const projectId = positiveId(subjectId)
        if (projectId === null) { await reply.error(400, 'invalid project quota subject'); return true }
        if (await deps.projects.getById(projectId) === null) {
          await reply.error(404, 'project not found'); return true
        }
        await reply.json(200, await deps.governance.projectQuota(projectId))
        return true
      }
      await reply.error(400, 'invalid quota subject'); return true
    }
    if (method !== 'PUT') return false
    const input = parseObject(body); const subjectType = str(input, 'subjectType'); const subjectId = str(input, 'subjectId')
    if ((subjectType !== 'role' && subjectType !== 'user' && subjectType !== 'project') || subjectId === undefined) {
      await reply.error(400, 'invalid quota subject'); return true
    }
    const nullable = (key: string): number | null | 'inherit' => {
      if (!Object.hasOwn(input, key)) throw new GatewayInputError(`${key} required`)
      const value = input[key]
      if (value === 'inherit') return 'inherit'
      if (value === null) return null
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new GatewayInputError(`${key} must be a non-negative safe integer, null, or inherit`)
      }
      return value
    }
    await deps.governance.setQuota(subjectType, subjectId, nullable('tokenLimit'), nullable('companyCostMicrosLimit'), admin.id)
    await write('admin.models.quota', { subjectType, subjectId }); sendNoContent(res); return true
  }

  if (pathname === '/admin/api/usage') {
    if (deps.governance === undefined || method !== 'GET') return false
    const query = new URL(req.url ?? '/', 'http://x').searchParams
    for (const key of query.keys()) {
      if (key !== 'month' && key !== 'projectId' && key !== 'userId') {
        await reply.error(400, `unknown usage query parameter: ${key}`); return true
      }
    }
    const month = query.get('month') ?? undefined
    const requestedProject = query.get('projectId')
    const requested = query.get('userId')
    if (requestedProject !== null && requested !== null) {
      await reply.error(400, 'cannot filter usage by both projectId and userId'); return true
    }
    if (requestedProject !== null) {
      const projectId = positiveId(requestedProject)
      if (projectId === null) { await reply.error(400, 'invalid projectId'); return true }
      if (await deps.projects.getById(projectId) === null) { await reply.error(404, 'project not found'); return true }
      await reply.json(200, await deps.governance.summary({ kind: 'project', id: projectId }, month)); return true
    }
    if (requested !== null) {
      const userId = positiveId(requested)
      if (userId === null) { await reply.error(400, 'invalid userId'); return true }
      if (await deps.users.getById(userId) === null) { await reply.error(404, 'user not found'); return true }
      await reply.json(200, await deps.governance.summary({ kind: 'user', id: userId }, month)); return true
    }
    const summaries = await mapInBatches(await deps.users.list(), ADMIN_USAGE_SUMMARY_CONCURRENCY, async user => ({
      userId: user.id,
      username: user.username,
      ...await deps.governance!.summary({ kind: 'user', id: user.id }, month),
    }))
    await reply.json(200, summaries)
    return true
  }

  if (pathname === '/admin/api/usage/overview') {
    if (deps.governance?.usageOverview === undefined || method !== 'GET') return false
    const month = new URL(req.url ?? '/', 'http://x').searchParams.get('month') ?? undefined
    await reply.json(200, await deps.governance.usageOverview(month))
    return true
  }

  if (pathname === '/admin/api/usage/contributors') {
    if (deps.governance?.usageContributors === undefined || method !== 'GET') return false
    const query = new URL(req.url ?? '/', 'http://x').searchParams
    const rawProject = query.get('projectId')
    let projectId: number | undefined
    if (rawProject !== null) {
      projectId = Number(rawProject)
      if (!Number.isSafeInteger(projectId) || projectId <= 0) throw new GatewayInputError('projectId must be a positive safe integer')
      if (await deps.projects.getById(projectId) === null) { await reply.error(404, 'project not found'); return true }
    }
    const month = query.get('month') ?? undefined
    await reply.json(200, await deps.governance.usageContributors(month, projectId))
    return true
  }

  if (pathname === '/admin/api/usage/health') {
    if (deps.governance?.usageHealth === undefined || method !== 'GET') return false
    const month = new URL(req.url ?? '/', 'http://x').searchParams.get('month') ?? undefined
    await reply.json(200, await deps.governance.usageHealth(month))
    return true
  }

  if (pathname === '/admin/api/model-registrations') {
    if (deps.governance === undefined || method !== 'GET') return false
    const query = new URL(req.url ?? '/', 'http://x').searchParams
    const integer = (name: string): number | undefined => {
      const raw = query.get(name)
      if (raw === null || raw === '') return undefined
      const value = Number(raw)
      if (!Number.isSafeInteger(value) || value < 0) throw new GatewayInputError(`${name} must be a non-negative safe integer`)
      return value
    }
    const userId = integer('userId')
    if (userId !== undefined && userId === 0) throw new GatewayInputError('userId must be a positive safe integer')
    const action = query.get('action') as ModelRegistrationEvent['action'] | null
    const actions: readonly ModelRegistrationEvent['action'][] = [
      'provider-created', 'provider-modified', 'provider-deleted',
      'model-created', 'model-modified', 'model-deleted',
    ]
    if (action !== null && !actions.includes(action)) throw new GatewayInputError('invalid model registration action')
    const from = integer('from')
    const to = integer('to')
    const filter: ModelRegistrationFilter = {
      ...userId === undefined ? {} : { userId },
      ...query.get('provider') === null ? {} : { provider: query.get('provider')! },
      ...query.get('model') === null ? {} : { model: query.get('model')! },
      ...action === null ? {} : { action },
      ...from === undefined ? {} : { fromMs: from },
      ...to === undefined ? {} : { toMs: to },
      offset: integer('offset'), limit: integer('limit'),
    }
    await reply.json(200, await deps.governance.registrationReport(filter))
    return true
  }

  if (pathname === '/admin/api/project-directories') {
    if (method !== 'GET') return false
    const requestedPath = new URL(req.url ?? '/', 'http://x').searchParams.get('path') ?? undefined
    const [projects, users] = await Promise.all([deps.projects.list(), deps.users.list()])
    await reply.json(200, listProjectDirectories(
      deps.cfg,
      requestedPath,
      [...projects.map(project => project.path), ...users.map(user => user.homePath)],
    ))
    return true
  }

  if (pathname === '/admin/api/projects') {
    if (method === 'GET') {
      const source = new URL(req.url ?? '/', 'http://x').searchParams.get('origin')
      if (source !== null && source !== 'admin' && source !== 'user') { await reply.error(400, 'invalid origin'); return true }
      const directory = new URL(req.url ?? '/', 'http://x').searchParams.get('display') === 'directory'
      const projects = directory ? await deps.projects.list('directory') : await deps.projects.list()
      await reply.json(200, source === null ? projects : projects.filter(project => project.origin === source))
      return true
    }
    if (method === 'POST') {
      const input = parseObject(body)
      const name = str(input, 'name')
      const path = str(input, 'path')
      if (name === undefined) { await reply.error(400, 'name required'); return true }
      const project = await deps.projects.create({ name, path, createdBy: admin.id, actorUserId: admin.id }, deps.projectNames?.forRequest(req,admin))
      await write('admin.projects.create', { id: project.id })
      await reply.json(200, project)
      return true
    }
    return false
  }

  const member = /^\/admin\/api\/projects\/(\d+)\/members\/(\d+)$/.exec(pathname)
  if (member !== null) {
    const projectId = Number(member[1])
    const userId = Number(member[2])
    if (await deps.projects.getById(projectId) === null) { await reply.error(404, 'project not found'); return true }
    if (await deps.users.getById(userId) === null) { await reply.error(404, 'user not found'); return true }
    if (method === 'PUT') {
      const mode = str(parseObject(body), 'mode')
      if (mode !== 'ro' && mode !== 'rw') { await reply.error(400, 'invalid mode'); return true }
      await deps.projects.setMember(projectId, userId, mode as GrantMode, admin.id)
      invalidateAccess?.({ userId })
      await write('admin.members.set', { projectId, userId, mode })
      await apply(userId)
      sendNoContent(res)
      return true
    }
    if (method === 'DELETE') {
      await deps.projects.removeMember(projectId, userId, admin.id)
      invalidateAccess?.({ userId })
      await write('admin.members.remove', { projectId, userId })
      await apply(userId)
      sendNoContent(res)
      return true
    }
    return false
  }

  const projectInstance = /^\/admin\/api\/projects\/(\d+)\/instance\/(start|stop|restart)$/.exec(pathname)
  if (projectInstance !== null) {
    if (method !== 'POST') return false
    const projectId = Number(projectInstance[1])
    const op = projectInstance[2] as 'start' | 'stop' | 'restart'
    const project = await deps.projects.getById(projectId)
    if (project === null) { await reply.error(404, 'project not found'); return true }
    const target = { kind: 'project' as const, id: projectId }
    const selected = await selectedAdminRuntime(deps, admin, req, target)
    const stopped = op === 'start' ? undefined : await stopAdminRuntime(deps, admin, selected, body, op)
    if (op !== 'stop') {
      await deps.instances.ensureRunning({ ...selected, kind: 'project', name: project.name, path: project.path, steward: project.kind === 'steward' }, 'explicit', admin.id)
    }
    await write(`admin.project-instances.${op}`, { projectId, ...(selected.runtimeId === undefined ? {} : { runtimeId: selected.runtimeId }), ...stopped })
    if (stopped !== undefined) res.setHeader(RUNTIME_SHUTDOWN_OUTCOME_HEADER, stopped.shutdownOutcome)
    sendNoContent(res)
    return true
  }

  const projectIdPath = /^\/admin\/api\/projects\/(\d+)$/.exec(pathname)
  if (projectIdPath !== null) {
    const projectId = Number(projectIdPath[1])
    const directory = method === 'GET' && new URL(req.url ?? '/', 'http://x').searchParams.get('display') === 'directory'
    const project = directory ? await deps.projects.getById(projectId, 'directory') : await deps.projects.getById(projectId)
    if (project === null) { await reply.error(404, 'project not found'); return true }
    if (method === 'GET') {
      const target = { kind: 'project' as const, id: projectId }
      let runtimeState = 'unavailable'
      let runtimeGeneration = 0
      let assignment: { runtimeId: RuntimeId; nodeId: RuntimeNodeId } | undefined
      try {
        const catalog = deps.runtimeCatalog
        const id = catalog?.resolveForAdministrator === undefined ? undefined
          : project.runtimeId ?? (await deps.instances.resolveTarget?.(target))?.runtimeId
        if (id !== undefined && catalog?.resolveForAdministrator !== undefined) {
          const row = await catalog.resolveForAdministrator(admin, id)
          if (row.id !== id || row.owner.kind !== 'project' || row.owner.id !== projectId
            || (project.nodeId ?? deps.nodeServiceIdentity?.nodeId) !== row.node.id) {
            throw new RuntimeCatalogError(400, 'runtime-catalog/target-mismatch')
          }
          runtimeState = row.observedState
          runtimeGeneration = row.generation
          assignment = { runtimeId: row.id, nodeId: row.node.id }
        } else {
          runtimeState = await deps.instances.stateOf(target)
          runtimeGeneration = await deps.instances.generationOf(target)
        }
      } catch {
        // A project can lack an instance row on this node; configuration
        // summaries remain useful without inventing lifecycle data.
      }
      let projectModelSummary: { providerCount: number; revision: number } | undefined
      if (deps.governance?.listProjectProviders !== undefined && deps.governance.describeProjectModelSettings !== undefined) {
        try {
          const [providers, settings] = await Promise.all([
            deps.governance.listProjectProviders(projectId),
            deps.governance.describeProjectModelSettings(projectId),
          ])
          projectModelSummary = { providerCount: providers.filter(provider => provider.status !== 'archived').length, revision: settings.revision }
        } catch {
          // A project can outlive an optional model-settings provider; leave the
          // summary absent rather than turning the server-resource page into a
          // model-control dependency.
        }
      }
      await reply.json(200, {
        ...project,
        quota: deps.governance === undefined
          ? { source: 'inherit', tokenLimit: null, companyCostMicrosLimit: null }
          : await deps.governance.projectQuota(projectId),
        configurationSummary: {
          themePolicy: project.uiThemePolicy ?? 'follow-user',
          managementSurface: 'user-frontend',
          runtimeState,
          runtimeGeneration,
          ...assignment,
          ...(assignment === undefined && deps.runtimeCatalog?.resolveForAdministrator !== undefined ? { runtimeSelectionUnavailable: true } : {}),
          filesystemManagedIn: '/admin',
          ...(projectModelSummary === undefined ? {} : { projectModels: projectModelSummary }),
        },
      })
      return true
    }
    if (method === 'PATCH') {
      const name = str(parseObject(body), 'name')
      if (name === undefined) { await reply.error(400, 'name required'); return true }
      await deps.projects.rename(projectId, name, admin.id, deps.projectNames?.forRequest(req,admin))
      await write('admin.projects.rename', { id: projectId })
      sendNoContent(res)
      return true
    }
    if (method === 'DELETE') {
      if (project.kind === 'steward') throw new CollaborationDeniedError('steward-reserved')
      const userIds = await deps.instances.withStopped(
        { kind: 'project', id: projectId },
        async () => deps.projects.remove(projectId, admin.id),
        admin.id,
      )
      invalidateAccess?.({ projectId })
      for (const userId of userIds) invalidateAccess?.({ userId })
      await write('admin.projects.delete', { id: projectId })
      for (const userId of userIds) await apply(userId)
      sendNoContent(res)
      return true
    }
    return false
  }

  if (pathname === '/admin/api/file-downloads' && method === 'GET') {
    if (!deps.fileDownloads) { await reply.error(503, 'unavailable'); return true }
    const q = new URL(req.url ?? '/', 'http://gateway').searchParams
    const filter = z.object({
      before: z.string().regex(/^[1-9]\d{0,17}$/u).optional(),
      from: z.iso.datetime().optional(), until: z.iso.datetime().optional(),
      status: z.enum(['started','sent','authorized','denied','failed','interrupted']).optional(),
      q: z.string().max(512).optional(),
    }).safeParse(Object.fromEntries(q))
    if (!filter.success) { await reply.error(400, 'invalid-filter'); return true }
    await reply.json(200, await deps.fileDownloads.list(new URLSearchParams(filter.data)))
    return true
  }

  if (pathname === '/admin/api/external-users') {
    if (!deps.externalUsers) { await reply.error(503, 'unavailable'); return true }
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
    if (method === 'GET') {
      const q = new URL(req.url ?? '/', 'http://x').searchParams
      const viewer = q.get('viewer'), before = q.get('before')
      if (viewer !== null && !uuid.test(viewer) || before !== null && !/^[1-9]\d{0,17}$/u.test(before)) {
        await reply.error(400,'invalid-filter'); return true
      }
      await reply.json(200,await deps.externalUsers.directory(viewer,before,(q.get('q') ?? '').trim().slice(0,40)))
      return true
    }
    if (method !== 'POST') return false
    const { id,enabled } = parseObject(body)
    if (typeof id !== 'string' || !uuid.test(id) || typeof enabled !== 'boolean') { await reply.error(400,'invalid-user'); return true }
    if (!await deps.externalUsers.setEnabled(id,enabled)) { await reply.error(404,'unavailable'); return true }
    await write(enabled ? 'admin.external.enable' : 'admin.external.disable',{ id })
    await reply.json(200,{ id })
    return true
  }

  if (pathname === '/admin/api/session-shares') {
    if (method !== 'GET') return false
    if (deps.sessionShares === undefined) { await reply.error(503, 'session-shares-unavailable'); return true }
    const q = new URL(req.url ?? '/', 'http://x').searchParams
    const includeInactive = q.get('includeInactive') === '1' || q.get('includeInactive') === 'true'
    const rawLimit = q.get('limit')
    const limit = rawLimit === null || rawLimit === '' ? undefined : Number(rawLimit)
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
      await reply.error(400, 'invalid limit')
      return true
    }
    const [policy, shares] = await Promise.all([
      deps.sessionShares.getPolicy(),
      deps.sessionShares.listForAdmin({ includeInactive, ...(limit === undefined ? {} : { limit }) }),
    ])
    const artifacts = await deps.artifactShares?.list(undefined, includeInactive, limit)
    await reply.json(200, { policy, items: shares, artifacts })
    return true
  }

  const artifactRevoke = /^\/admin\/api\/artifact-shares\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/revoke$/u.exec(pathname)
  if (method === 'POST' && artifactRevoke?.[1]) {
    const id = artifactRevoke[1]
    if (!deps.artifactShares || !await deps.artifactShares.revoke(admin, id)) {
      await reply.error(404, 'unavailable'); return true
    }
    await write('admin.artifact.revoke', { id })
    await reply.json(200, { id })
    return true
  }

  if (pathname === '/admin/api/session-shares/policy') {
    if (method !== 'PUT') return false
    if (deps.sessionShares === undefined) { await reply.error(503, 'session-shares-unavailable'); return true }
    const input = parseObject(body)
    const expectedUpdatedAt = input.expectedUpdatedAt
    if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== null && typeof expectedUpdatedAt !== 'string') {
      throw new GatewayInputError('invalid expectedUpdatedAt')
    }
    const boolField = (key: string): boolean | undefined => {
      if (!Object.hasOwn(input, key) || input[key] === undefined) return undefined
      if (typeof input[key] !== 'boolean') throw new GatewayInputError(`invalid ${key}`)
      return input[key]
    }
    const intField = (key: string): number | undefined => {
      if (!Object.hasOwn(input, key) || input[key] === undefined) return undefined
      if (typeof input[key] !== 'number' || !Number.isSafeInteger(input[key])) throw new GatewayInputError(`invalid ${key}`)
      return input[key]
    }
    const enabled = boolField('enabled')
    const allowDownloads = boolField('allowDownloads')
    const allowGuestLinks = boolField('allowGuestLinks')
    const allowPersonalShares = boolField('allowPersonalShares')
    const allowRwShares = boolField('allowRwShares')
    const maxTtlSeconds = intField('maxTtlSeconds')
    const defaultTtlSeconds = intField('defaultTtlSeconds')
    try {
      const policy = await deps.sessionShares.updatePolicy(admin.id, {
        ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
        ...(enabled === undefined ? {} : { enabled }),
        ...(allowDownloads === undefined ? {} : { allowDownloads }),
        ...(allowGuestLinks === undefined ? {} : { allowGuestLinks }),
        ...(allowPersonalShares === undefined ? {} : { allowPersonalShares }),
        ...(allowRwShares === undefined ? {} : { allowRwShares }),
        ...(maxTtlSeconds === undefined ? {} : { maxTtlSeconds }),
        ...(defaultTtlSeconds === undefined ? {} : { defaultTtlSeconds }),
      })
      invalidateAccess?.({ sharePolicy: true })
      await write('admin.session_shares.policy', { policy })
      await reply.json(200, { policy })
      return true
    } catch (error) {
      if (error instanceof SessionShareError) { await reply.error(error.status, error.message, error.code); return true }
      throw error
    }
  }

  const shareRevokeMatch = /^\/admin\/api\/session-shares\/([^/]+)\/revoke$/u.exec(pathname)
  if (shareRevokeMatch !== null) {
    if (method !== 'POST') return false
    if (deps.sessionShares === undefined) { await reply.error(503, 'session-shares-unavailable'); return true }
    const shareId = decodeURIComponent(shareRevokeMatch[1] ?? '')
    try {
      const share = await deps.sessionShares.revokeShare(admin, shareId, 'admin')
      invalidateAccess?.({ shareId: share.id })
      await write('admin.session_shares.revoke', { shareId: share.id, sessionId: share.sessionId, sharerUserId: share.sharerUserId })
      await reply.json(200, { share })
      return true
    } catch (error) {
      if (error instanceof SessionShareError) { await reply.error(error.status, error.message, error.code); return true }
      throw error
    }
  }

  if (pathname === '/admin/api/browser-profiles' || pathname.startsWith('/admin/api/browser-profiles/')) {
    if (deps.browserProfiles === undefined || deps.browserProfileContext === undefined) {
      await reply.error(503, 'browser-profiles-unavailable')
      return true
    }
    const handled = await handleAdminBrowserProfiles(deps.browserProfiles, deps.browserProfileContext, {
      method,
      pathname,
      searchParams: new URL(req.url ?? '/', 'http://x').searchParams,
      body,
      adminPublicUserId: admin.id,
    })
    if (handled === undefined) return false
    if (method !== 'GET') {
      const profileMatch = /^\/admin\/api\/browser-profiles\/([0-9a-f-]+)/iu.exec(pathname)
      if (profileMatch?.[1]) invalidateAccess?.({ browserProfileId: profileMatch[1] })
      await write('admin.browser_profiles.mutate', { method, pathname, status: handled.status })
    }
    await reply.json(handled.status, handled.body)
    return true
  }

  if (pathname === '/admin/api/audit') {
    if (method !== 'GET') return false
    const q = new URL(req.url ?? '/', 'http://x').searchParams
    const num = (key: string): number | undefined => {
      const raw = q.get(key)
      if (raw === null || raw === '') return undefined
      const n = Number(raw)
      if (!Number.isFinite(n)) throw new GatewayInputError('invalid audit filter')
      return n
    }
    const text = (key: string): string | undefined => {
      const raw = q.get(key)
      return raw === null || raw.trim() === '' ? undefined : raw.trim()
    }
    const family = text('family')
    if (family !== undefined && !AUDIT_FAMILIES.has(family)) throw new GatewayInputError('invalid audit family')
    const outcome = text('outcome')
    if (outcome !== undefined && outcome !== 'success' && outcome !== 'failure') throw new GatewayInputError('invalid audit outcome')
    const filter = {
      userId: num('userId'),
      actor: text('actor'),
      action: text('action'),
      actionPrefix: text('actionPrefix'),
      queryText: text('q'),
      family: family as AuditFamily | undefined,
      outcome: outcome as 'success' | 'failure' | undefined,
      fromMs: num('from') ?? num('fromMs'),
      toMs: num('to') ?? num('toMs'),
      limit: num('limit'),
      offset: num('offset'),
    }
    if (filter.userId !== undefined && (!Number.isInteger(filter.userId) || filter.userId <= 0)) {
      throw new GatewayInputError('invalid audit userId')
    }
    if ([filter.limit, filter.offset].some(value => value !== undefined && !Number.isSafeInteger(value))) {
      throw new GatewayInputError('invalid audit pagination')
    }
    if (filter.fromMs !== undefined && filter.toMs !== undefined && filter.fromMs > filter.toMs) {
      throw new GatewayInputError('invalid audit time range')
    }
    const [rows, total] = await Promise.all([deps.audit.query(filter), deps.audit.count?.(filter)])
    const entries = rows.map(r => ({
      id: r.id, ts: r.ts, userId: r.userId, username: r.username ?? null, displayName: r.displayName ?? null,
      action: r.action, methodPath: r.methodPath, status: r.status, ip: r.ip,
      ...auditSummary(r),
    }))
    await reply.json(200, entries, total === undefined ? undefined : { 'x-total-count': String(total) })
    return true
  }

  return false
}
