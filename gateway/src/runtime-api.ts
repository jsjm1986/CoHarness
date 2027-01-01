import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionIdentityError, GatewayExecutionIdentity, watchExecutionAccess } from './execution-identity.ts'
import { ProjectDecisionError } from './project-decisions.ts'
import type { GatewayAccessMonitor } from './access-invalidation.ts'
import { StreamPrincipalRequestError, type StreamPrincipalRenewals, type StreamLeaseRuntime } from './stream-principal-leases.ts'
import { createRuntimeDocumentStoreStream, type RuntimeDocumentStoreHandler } from './runtime-document-store.ts'
import type { GatewayRuntimeHandler } from './server.ts'
import { RESOURCE_ACTIVE_MODEL_CHECK_HEADER, RESOURCE_CHANGE_CURSOR_HEADER, RESOURCE_CHANGE_WAIT_TIMING_HEADER, RESOURCE_GRANT_AGE_HEADER,
  RESOURCE_PHASE_TIMING_HEADER, RESOURCE_PRESSURE_HEADER, isResourceAdmissionRequest, sharedReceiptSchema, sharedReservationSchema } from '@deepseek-ai/dsh-resource-budget/wire'
import { DEFAULT_EXECUTION_WATCH_HEARTBEAT_MS, DEFAULT_UPSTREAM_TIMEOUT_MS } from './config.ts'
import { activeModelStatusOperation, handleRuntimeResourceApi, scopedModelResourceRequest } from './runtime-resource-api.ts'
import { hasOperationTiming, recordResourceQueueDiagnostic, timeOperation, timeResourceBearer } from './operation-timing.ts'
import { NodeResourceBudgetError, type NodeResourceBudget } from './node-resource-budget.ts'
import { sessionLogicalFormatCatalog as sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import {
  SESSION_SURFACE_EVENT_TYPES,
  isSessionSurfaceOp,
} from '@deepseek-ai/dsh-session-format/surface'
import { CollaborationDeniedError } from './collaboration.ts'
import { CollaborationReadCache, type CachedReadableSession } from './collaboration-read-cache.ts'
import { runtimeRemoteDesktop } from './runtime-remote-desktop-api.ts'
import { runtimeThreadMessages, type ThreadMessageServices } from './thread-messages.ts'
import { stewardDiagnostics, type StewardDiagnostics } from './steward-diagnostics.ts'
import { RemoteDesktopServiceError, type RemoteDesktopService } from './remote-desktop-service.ts'
import type { GatewayDesktopBroker } from './remote-desktop-broker.ts'
import { BrowserProfileError } from './browser-profiles.ts'
import { handleRuntimeBrowserProfiles, type GatewayBrowserProfileController } from './browser-profile-api.ts'
import { DesktopCoordinationError, type DesktopCoordinator } from './desktop-coordinator.ts'
import type { RuntimeTarget } from './instances.ts'
import { isRuntimeShutdownStorageRequest } from './runtime-shutdown.ts'
import { isPersonalExecutionWriteRequest, isRuntimeDesktopDetachRequest, isRuntimeResourceCompletionRequest, isRuntimeStreamControlRequest, RUNTIME_MODEL_CREDENTIAL_PATH } from './runtime-request-path.ts'
import { NodeContentUnavailable, type NodeContentBinding } from './node-content-store.ts'
import {
  PRINCIPAL_HEADER,
  type GatewayPrincipalClaims,
  type GatewayPrincipalSigner,
  type GatewaySessionCreationClaims,
  type GatewaySessionCreationHeader,
} from './principal.ts'
import {
  ConversationEvent,
  ConversationDraftReservation,
  ConversationHeader,
  ConversationPage,
  ConversationPageRequest,
  ConversationPageTooLargeError,
  ConversationReadError,
  conversationHistoryIndexFromEvents,
  conversationEventGroupKey,
  draftModelSelectionSchema,
  decodePageCursor,
  encodePageCursor,
  type ConversationListScope,
  type ConversationListSnapshot,
  type ConversationRepository,
  type ConversationRuntimeScope,
  type StoredConversation,
} from './postgres/conversation-repository.ts'
import type { PostgresInstanceRepository } from './postgres/instance-repository.ts'
import type { PostgresCollaborationService } from './postgres/collaboration-service.ts'
import { resolveVerification, type VerificationAccess } from './verification.ts'
import { SshTargetError, type PostgresSshTargetService } from './postgres/ssh-target-service.ts'
import { PluginStateError } from './plugin-state.ts'
import { PeerBackupError } from './peer-backup-repository.ts'
import { StewardQueryError } from './postgres/steward-query.ts'
import { internalUserId, type PostgresRuntimeContext } from './postgres/runtime-context.ts'
import type { GatewayPushService } from './push-notifications.ts'
import type { GatewayModelGovernanceService } from './services.ts'
import type { ConversationArchiveRuntimeSnapshot, ConversationArchiveService } from './postgres/conversation-archive-service.ts'
import {
  DocumentTransferError,
  type RuntimeDocumentTransferHandler,
  type RuntimeDocumentTransferCapabilitiesHandler,
  type RuntimeDocumentTransferDirectoriesHandler,
  type RuntimeDocumentTransferDirectoryCreateHandler,
  type RuntimeDocumentTransferPlanHandler,
  type RuntimeDocumentTransferListHandler,
} from './document-transfer.ts'
import {
  DocumentCatalogError,
  type RuntimeDocumentCatalogAuthorizeHandler,
  type RuntimeDocumentCatalogOverviewHandler,
  type RuntimeDocumentCatalogHistoryHandler,
  type RuntimeDocumentCatalogSyncHandler,
  type RuntimeDocumentCatalogPurgeHandler,
} from './document-catalog.ts'

/** Required storage operations and optional bounded reads exposed by a Runtime repository. */
export type RuntimeConversationRepository = Pick<ConversationRepository, 'append' | 'listScoped' | 'load' | 'removeTree'>
  & Partial<Pick<ConversationRepository,
      'readHeader' | 'readCatalogSnapshot' | 'readFrom' | 'readEvent' | 'readPage' | 'readHistoryIndex' | 'revision' | 'migrate'
      | 'reserveDraft' | 'heartbeatDraftForOwner' | 'releaseDraftForOwner' | 'hasProjectDraftReservation'
      | 'readReservedProjectDraft' | 'saveReservedProjectDraftModel' | 'runtimeProjectDecisions'>>

export interface RuntimeCredentialSubject {
  organizationId: string
  target: RuntimeTarget
  generation: number
  userInternalId?: string
  projectInternalId?: string
  /** Read with the live generation/lease admission; absent for a legacy allocation. */
  contentBinding?: NodeContentBinding
}

type RuntimeSessionHeader = GatewaySessionCreationHeader

const MAX_READABLE_SESSION_IDS = 50_000
const READABLE_SESSION_BATCH_SIZE = 5_000
const MAX_ARCHIVE_SESSION_IDS = 5000
const MAX_ARCHIVE_SEARCH_ROWS = 20_000
const MAX_ARCHIVE_SEARCH_TOTAL_BYTES = 16 * 1024 * 1024
const MAX_ARCHIVE_TEXT_BYTES = 64 * 1024
const EVENT_ENVELOPE_KEYS = new Set([
  'type',
  'seq',
  'time',
  'data',
  'surfaceOp',
  'sourceEventSeqs',
  'ignorable',
])

interface RuntimeApiDependencies {
  /** Current account settings, conversation directory and local durable prompt admission. */
  threadMessages?: ThreadMessageServices
  /** Node-owned VNC endpoint and grant state. */
  remoteDesktop?: RemoteDesktopService
  /** Authenticate managed VNC endpoints with the node's private credentials. */
  remoteDesktopBroker?: GatewayDesktopBroker | undefined
  /** Node-owned Managed Browser Profiles controller (Filtered CDP Proxy & exclusive leases). */
  browserProfiles?: GatewayBrowserProfileController | undefined
  /** Renew only socket registrations owned by this Gateway; absent disables private renewal. */
  renewStreamPrincipals?: (runtime: StreamLeaseRuntime, value: unknown, runtimeCurrent: () => Promise<boolean>) => Promise<StreamPrincipalRenewals>
  /** Fresh exact-bearer and write-epoch authorization reserved for registered stream liveness. */
  authenticateRuntimeControlToken?: (token: string) => Promise<RuntimeCredentialSubject | null>
  /** Initialized organization invalidations; required for documentStore and streamed as hints to managed runtimes. */
  accessMonitor?: GatewayAccessMonitor
  /** Configured liveness interval for execution-watch connections. */
  executionWatchHeartbeatMs?: number
  /** Authority-read deadline; omitted standalone compositions use the default upstream request timeout. */
  executionWatchAuthorizationTimeoutMs?: number
  context: Pick<PostgresRuntimeContext, 'pool' | 'organizationSlug' | 'nodeId'>
  instances: Pick<PostgresInstanceRepository, 'authenticateRuntimeToken'>
    & Partial<Pick<PostgresInstanceRepository, 'authenticateRuntimeCleanupToken' | 'authenticateRuntimeShutdownToken'>>
  /** Node-wide model/process coordinator; managed launches require this service. */
  resourceBudget?: NodeResourceBudget
  /** Maximum local wait for a queued personal model. Zero or absent keeps periodic polling. */
  resourceStatusWaitMs?: number
  /** Shared checkout deadline covering authentication, queue observation and status verification. */
  resourceCheckout?: import('node:async_hooks').AsyncLocalStorage<number>
  /** Node-bound execution and Session witnesses for physically placed projects. */
  nodeContent?: Pick<import('./node-content-store.ts').NodeContentStore, 'read' | 'write'>
  executionIdentity?: GatewayExecutionIdentity
  /** Started Gateway's write epoch for exact personal execution statements. Standalone callers use the regular transactions. */
  executionWriteEpoch?: bigint
  /** Emit phase durations on successful internal resource admission responses. */
  performanceEnabled?: boolean
  /** Bind every Session operation to the authenticated organization and Runtime. */
  conversations: { forRuntime(scope: ConversationRuntimeScope, subject?: RuntimeCredentialSubject): RuntimeConversationRepository }
  collaboration: Pick<
    PostgresCollaborationService,
    'access' | 'claimInteraction' | 'projectForUser' | 'readableSessionIds'
  > & Partial<Pick<PostgresCollaborationService, 'forAuthenticatedRuntime' | 'readableSessionMetadata'>>
  /** Optional revision-fenced read cache shared with visibility and access invalidation hooks. */
  collaborationReadCache?: CollaborationReadCache
  archives?: Pick<ConversationArchiveService, 'syncRuntimeSnapshot' | 'acknowledgeCommand' | 'hasPendingCommands'>
    & Partial<Pick<import('./node-archive-router.ts').NodeArchiveRouter,'forCredential'>>
  /** Runtime-owned metadata publication; absent in standalone fixtures. */
  workspaceCatalog?: Pick<import('./workspace-catalog.ts').PostgresWorkspaceCatalog, 'publish'>
  principals: GatewayPrincipalSigner
  governance: Pick<GatewayModelGovernanceService, 'resolveOrganizationCredential'>
    & Partial<Pick<GatewayModelGovernanceService, 'resolveManagedCredential'>>
    & Partial<Pick<import('./postgres/model-governance-service.ts').PostgresModelGovernanceService, 'resolvePersonalRuntimeCredential' | 'resolveRuntimeCredential'>>
  /** Optional FCM delivery; omitted in keyless/unit-test compositions. */
  push?: Pick<GatewayPushService, 'notifyCompleted'>
  /** Optional cross-scope document broker; absent in standalone test compositions. */
  documentTransfer?: RuntimeDocumentTransferHandler
  /** Optional safe scope-capability projection for document-manager clients. */
  documentTransferCapabilities?: RuntimeDocumentTransferCapabilitiesHandler
  /** Optional authorized alternate-scope document listing. */
  documentTransferList?: RuntimeDocumentTransferListHandler
  documentTransferDirectories?: RuntimeDocumentTransferDirectoriesHandler
  documentTransferDirectoryCreate?: RuntimeDocumentTransferDirectoryCreateHandler
  documentTransferPlan?: RuntimeDocumentTransferPlanHandler
  /** Commit and retry deliberately share the transfer implementation; each rechecks ACLs. */
  documentTransferCommit?: RuntimeDocumentTransferHandler
  documentTransferRetry?: RuntimeDocumentTransferHandler
  /** Optional organization document metadata catalog handlers. */
  documentCatalogSync?: RuntimeDocumentCatalogSyncHandler
  documentCatalogPurge?: RuntimeDocumentCatalogPurgeHandler
  documentCatalogAuthorize?: RuntimeDocumentCatalogAuthorizeHandler
  documentCatalogOverview?: RuntimeDocumentCatalogOverviewHandler
  documentCatalogHistory?: RuntimeDocumentCatalogHistoryHandler
  /** Gateway-owned authenticated streaming document backend. */
  documentStore?: RuntimeDocumentStoreHandler
  /** Optional interactive-desktop coordinator; absent where desktop driving is disabled. */
  desktops?: DesktopCoordinator
  /** Optional registered SSH targets; absent in standalone compositions without managed SSH. */
  sshTargets?: Pick<PostgresSshTargetService, 'resolveForRuntime'>
  /** Additional project-specific qualifications for cross-host tool calls. */
  verification?: VerificationAccess
  /** Optional durable plugin desired-state store; absent in compositions without PostgreSQL. */
  pluginState?: Pick<import('./plugin-state.ts').PostgresPluginState, 'readForSubject' | 'publishForSubject'> & Partial<Pick<import('./plugin-state.ts').PostgresPluginState,'verifyProfileForSubject' | 'observeSelection'>>
  /** Optional durable plugin inventory store; absent in compositions without PostgreSQL. */
  pluginInventory?: Pick<import('./plugin-inventory.ts').PostgresPluginInventory, 'report'>
  /** Recovery configuration is checked again before managed plugin recomposition. */
  recoveryExecution?: { verifySubject(subject: RuntimeCredentialSubject): Promise<void> }
  /** Optional audited SQL channel for the resident steward runtime. */
  stewardQuery?: Pick<import('./postgres/steward-query.ts').StewardQueryService, 'query' | 'stewardTarget'>
  stewardDiagnostics?: StewardDiagnostics
}

function send(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value) ?? ''
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function safeInteger(value: unknown, minimum = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

function boundedOptionalString(value: unknown, maximum: number): value is string | undefined {
  return optionalString(value) && (value === undefined || Buffer.byteLength(value, 'utf8') <= maximum)
}

function jsonSerializable(value: unknown): boolean {
  try {
    return JSON.stringify(value) !== undefined
  } catch {
    return false
  }
}

function sessionHeader(value: unknown): RuntimeSessionHeader {
  const header = record(value)
  if (header === undefined || typeof header.id !== 'string' || header.id === '' || header.id.length > 512
    || !safeInteger(header.version) || !safeInteger(header.createdAt)
    || !boundedOptionalString(header.cwd, 4096) || !boundedOptionalString(header.parentSession, 512)
    || (header.seedLength !== undefined && !safeInteger(header.seedLength))
    || (header.origin !== undefined && header.origin !== 'subagent')
    || (header.delegationDepth !== undefined && !safeInteger(header.delegationDepth))
    || !boundedOptionalString(header.agentPreset, 256)
    || (header.draft !== undefined && typeof header.draft !== 'boolean')
    || (header.sshTarget !== undefined && !safeInteger(header.sshTarget, 1))) {
    throw new Error('invalid session header')
  }
  return value as RuntimeSessionHeader
}

function conversationEvents(value: unknown): ConversationEvent[] {
  if (!Array.isArray(value)) throw new Error('invalid conversation event batch')
  return value.map((candidate) => {
    const event = record(candidate)
    if (event === undefined || !Object.keys(event).every(key => EVENT_ENVELOPE_KEYS.has(key))
      || !Object.hasOwn(event, 'type') || typeof event.type !== 'string' || event.type === ''
      || !Object.hasOwn(event, 'seq') || !safeInteger(event.seq)
      || !Object.hasOwn(event, 'time') || !safeInteger(event.time)
      || !Object.hasOwn(event, 'data') || !jsonSerializable(event.data)
      || (Object.hasOwn(event, 'sourceEventSeqs') && (!Array.isArray(event.sourceEventSeqs)
        || !event.sourceEventSeqs.every(seq => safeInteger(seq))))
      || (Object.hasOwn(event, 'ignorable') && event.ignorable !== true)) {
      throw new Error('invalid conversation event batch')
    }
    const isSurfaceEvent = SESSION_SURFACE_EVENT_TYPES.has(event.type)
    const hasSurfaceOp = Object.hasOwn(event, 'surfaceOp')
    const hasSourceEventSeqs = Object.hasOwn(event, 'sourceEventSeqs')
    // An ignorable record keeps opaque surface metadata for forward
    // compatibility, matching the runtime's adoption rule.
    if ((isSurfaceEvent && (!hasSurfaceOp || !isSessionSurfaceOp(event.surfaceOp)))
      || (!isSurfaceEvent && event.ignorable !== true && (hasSurfaceOp || hasSourceEventSeqs))) {
      throw new Error('invalid conversation event batch')
    }
    return candidate as ConversationEvent
  })
}

/** Reject a stored event range that would silently skip a durable sequence. */
function validateConversationRange(events: readonly ConversationEvent[], fromSeq: number): void {
  let expected = fromSeq
  for (const event of events) {
    if (event.seq !== expected) throw new ConversationReadError('protocol', 'conversation event range is not contiguous')
    expected += 1
  }
}

/** Validate bounded navigation metadata before it crosses the runtime wire. */
function validateHistoryIndex(value: {
  readonly asOfSeq: number
  readonly totalTurns: number
  readonly items: readonly {
    readonly turn: number
    readonly startSeq: number
    readonly endSeq: number
    readonly prompt?: string
    readonly response?: string
  }[]
  readonly truncated: boolean
}, maxItems: number): void {
  if (!safeInteger(value.asOfSeq, -1) || !safeInteger(value.totalTurns)
    || value.items.length > maxItems || value.items.length > value.totalTurns
    || typeof value.truncated !== 'boolean') {
    throw new ConversationReadError('protocol', 'conversation history index metadata is invalid')
  }
  let previousTurn = -1
  let previousEnd = -1
  for (const item of value.items) {
    const previewValid = (text: string | undefined): boolean => text === undefined || Array.from(text).length <= 160
    if (!safeInteger(item.turn) || !safeInteger(item.startSeq) || !safeInteger(item.endSeq)
      || item.startSeq > item.endSeq || item.turn <= previousTurn || item.startSeq <= previousEnd
      || (value.asOfSeq >= 0 && item.endSeq > value.asOfSeq)
      || !previewValid(item.prompt) || !previewValid(item.response)) {
      throw new ConversationReadError('protocol', 'conversation history index item is invalid')
    }
    previousTurn = item.turn
    previousEnd = item.endSeq
  }
}

function completedTurnEndSeqs(events: readonly ConversationEvent[]): number[] {
  return events.filter((event) => {
    if (event.type !== 'turn/end') return false
    const data = record(event.data)
    const reason = record(data?.reason)
    return reason?.kind === 'completed'
  }).map(event => event.seq)
}

function runtimeHeader(header: ConversationHeader): RuntimeSessionHeader {
  return {
    id: header.id,
    version: header.sessionFormatVersion,
    createdAt: header.createdAt,
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
    ...(header.parentSessionId === undefined ? {} : { parentSession: header.parentSessionId }),
    ...(header.seedLength === undefined ? {} : { seedLength: header.seedLength }),
    ...(header.origin === undefined ? {} : { origin: header.origin as 'subagent' }),
    ...(header.delegationDepth === undefined ? {} : { delegationDepth: header.delegationDepth }),
    ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
    ...(header.draft === undefined ? {} : { draft: header.draft }),
    ...(header.sshTargetId === undefined ? {} : { sshTarget: header.sshTargetId }),
  }
}

/**
 * Recompute one session's event body through the Session format catalog. The
 * stream is the same code path the persistence coordinator uses for detached
 * reads, so the committed successor equals what readers already saw lazily.
 */
function migrateSessionBody(header: ConversationHeader, events: readonly ConversationEvent[]): {
  sessionFormatVersion: number
  seedLength: number | null
  agentPreset?: string
  events: ConversationEvent[]
} {
  const emitted: ConversationEvent[] = []
  const stream = sessionFormatCatalog.createStream(
    runtimeHeader(header) as unknown as Parameters<typeof sessionFormatCatalog.createStream>[0],
    header.seedLength ?? 0,
    {
      emitEvent: event => { emitted.push(event as unknown as ConversationEvent) },
      emitRun: () => { throw new Error('stored Session logical migration cannot emit compact runs') },
    },
  )
  for (const event of events) {
    stream.emitEvent(
      event as unknown as Parameters<ReturnType<typeof sessionFormatCatalog.createStream>['emitEvent']>[0],
    )
  }
  const inheritedEventCount = stream.finish()
  const migrated = stream.header
  if (migrated.id !== header.id || migrated.createdAt !== header.createdAt) {
    throw new Error('conversation migration changed the session identity')
  }
  /* A seeded source header keeps its pre-migration `seedLength`; the stream's
   * finish() reports the target-generation cut, which generated events inside
   * the inherited region may have extended. */
  const seedLength = migrated.isSeeded === true ? inheritedEventCount : null
  if (inheritedEventCount > emitted.length) {
    throw new Error('conversation migration disagreed on the inherited event count')
  }
  return {
    sessionFormatVersion: migrated.version,
    seedLength,
    ...(migrated.agentPreset === undefined ? {} : { agentPreset: migrated.agentPreset }),
    events: emitted,
  }
}

function assertionHeader(req: IncomingMessage): string | undefined {
  const value = req.headers[PRINCIPAL_HEADER]
  return typeof value === 'string' ? value : undefined
}

/**
 * Read the Runtime bearer from an internal request.
 * @param req - incoming HTTP request.
 * @returns the bearer, or undefined when the header lacks a nonempty Bearer value.
 */
export function runtimeBearerToken(req: IncomingMessage): string | undefined {
  const value = req.headers.authorization
  if (typeof value !== 'string' || !value.startsWith('Bearer ')) return undefined
  const token = value.slice('Bearer '.length)
  return token === '' ? undefined : token
}

/** Request-local signal disposers; the outer handler drains these on every exit path. */
const requestSignalDisposers = new WeakMap<ServerResponse, Set<() => void>>()

interface RequestEventSource {
  once?: (event: string, listener: () => void) => unknown
  removeListener?: (event: string, listener: () => void) => unknown
}

function disposeRequestSignals(res: ServerResponse): void {
  const disposers = requestSignalDisposers.get(res)
  if (disposers === undefined) return
  for (const dispose of [...disposers]) dispose()
}

/** Abort a broker operation when either side of the loopback request closes. */
function requestSignal(req: IncomingMessage, res: ServerResponse): AbortSignal {
  const controller = new AbortController()
  const requestEvents = req as unknown as RequestEventSource
  const responseEvents = res as unknown as RequestEventSource
  let disposed = false
  const onRequestAbort = (): void => {
    if (!controller.signal.aborted) controller.abort(new Error('runtime request aborted'))
    dispose()
  }
  const onRequestClose = (): void => {
    // A normal request emits `close` after its body has been fully parsed;
    // only an incomplete request indicates a transport disconnect here.
    if (req.complete === false) onRequestAbort()
    else requestEvents.removeListener?.('close', onRequestClose)
  }
  const onResponseClose = (): void => {
    if (!res.writableEnded) onRequestAbort()
    else dispose()
  }
  const onResponseFinish = (): void => { dispose() }
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    requestEvents.removeListener?.('aborted', onRequestAbort)
    requestEvents.removeListener?.('close', onRequestClose)
    responseEvents.removeListener?.('close', onResponseClose)
    responseEvents.removeListener?.('finish', onResponseFinish)
    const disposers = requestSignalDisposers.get(res)
    if (disposers === undefined) return
    disposers.delete(dispose)
    if (disposers.size === 0) requestSignalDisposers.delete(res)
  }
  requestEvents.once?.('aborted', onRequestAbort)
  requestEvents.once?.('close', onRequestClose)
  responseEvents.once?.('close', onResponseClose)
  responseEvents.once?.('finish', onResponseFinish)
  let disposers = requestSignalDisposers.get(res)
  if (disposers === undefined) {
    disposers = new Set()
    requestSignalDisposers.set(res, disposers)
  }
  disposers.add(dispose)
  return controller.signal
}

function assertionFor(
  req: IncomingMessage,
  authority: GatewayPrincipalSigner,
  subject: RuntimeCredentialSubject,
  required: boolean,
  options: { readonly allowDocumentAdmin?: boolean; readonly allowTerminalAdmin?: boolean; readonly allowPluginAdmin?: boolean; readonly allowWebhookDispatch?: boolean } = {},
): GatewayPrincipalClaims | undefined {
  const assertion = assertionHeader(req)
  if (assertion === undefined) {
    if (required) throw new CollaborationDeniedError('forbidden')
    return undefined
  }
  const claims = authority.verify(assertion)
  if (claims.purpose !== undefined
    && !((claims.purpose === 'document-admin' && options.allowDocumentAdmin === true)
      || (claims.purpose === 'terminal-admin' && options.allowTerminalAdmin === true)
      || (claims.purpose === 'plugin-admin' && options.allowPluginAdmin === true)
      || (claims.purpose === 'webhook-dispatch' && options.allowWebhookDispatch === true))) {
    throw new CollaborationDeniedError('forbidden')
  }
  if (claims.runtime.kind !== subject.target.kind || claims.runtime.id !== subject.target.id
    || claims.runtime.generation !== subject.generation || claims.runtime.runtimeId !== subject.target.runtimeId) {
    throw new CollaborationDeniedError('forbidden')
  }
  if (subject.target.kind === 'user') {
    const documentAdmin = (options.allowDocumentAdmin === true && claims.purpose === 'document-admin'
      || options.allowTerminalAdmin === true && claims.purpose === 'terminal-admin'
      || options.allowPluginAdmin === true && claims.purpose === 'plugin-admin') && claims.user.role === 'admin'
    if (claims.scope.kind !== 'personal' || (claims.user.id !== subject.target.id && !documentAdmin)) {
      throw new CollaborationDeniedError('forbidden')
    }
  } else if (claims.scope.kind !== 'project' || claims.scope.projectId !== subject.target.id) {
    throw new CollaborationDeniedError('forbidden')
  }
  return claims
}

function managedCredentialRequest(value: unknown): { ref: string; use?: import('./model-governance.ts').ManagedCredentialUse; describe: boolean } {
  const payload = record(value)
  const ref = payload?.ref
  if (typeof ref !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) throw new Error('invalid managed credential reference')
  const provider = payload?.provider, baseURL = payload?.baseURL
  if (provider === undefined && baseURL === undefined && payload?.describe === undefined) return { ref, describe: false }
  if (typeof provider !== 'string' || provider.length === 0 || provider.length > 200
    || typeof baseURL !== 'string' || baseURL.length === 0 || baseURL.length > 4096
    || payload?.describe !== undefined && typeof payload.describe !== 'boolean') throw new Error('invalid managed credential use')
  return { ref, use: { provider, baseURL }, describe: payload?.describe === true }
}

function sendManagedCredential(res: ServerResponse, value: string | null, describe: boolean): void {
  res.setHeader('cache-control', 'no-store')
  send(res, 200, describe || value === null ? { configured: value !== null } : { configured: true, value })
}

function belongsToRuntime(header: ConversationHeader, subject: RuntimeCredentialSubject): boolean {
  if (header.organizationId !== subject.organizationId) return false
  if (subject.target.kind === 'user') {
    return header.projectId === undefined && header.creatorUserId === subject.userInternalId
  }
  return header.projectId === subject.projectInternalId
}

function catalogScope(subject: RuntimeCredentialSubject): ConversationListScope {
  return {
    organizationId: subject.organizationId,
    runtimeId: subject.target.runtimeId,
    ...(subject.projectInternalId === undefined ? {} : { projectId: subject.projectInternalId }),
    ...(subject.userInternalId === undefined ? {} : { creatorUserId: subject.userInternalId }),
  }
}

function wireSnapshot(item: ConversationListSnapshot, subject: RuntimeCredentialSubject) {
  return { header: runtimeHeader(item.header), revision: revisionFor(subject, item.revision), content: item.content }
}

function revisionFor(subject: RuntimeCredentialSubject, revision: string): string {
  const runtime = subject.target.runtimeId === undefined ? '' : `${subject.target.runtimeId}:`
  return `postgres:${subject.organizationId}:${subject.target.kind}:${String(subject.target.id)}:${runtime}${revision}`
}

function draftScopeKey(
  subject: RuntimeCredentialSubject,
  claims: GatewayPrincipalClaims,
  cwd: string,
  visibility: 'personal' | 'project' | 'private',
  agentPreset: string | undefined,
  sshTarget: number | undefined,
): string {
  const owner = subject.target.kind === 'user'
    ? { kind: 'personal', runtime: subject.target.id, user: claims.user.id }
    : { kind: 'project', runtime: subject.target.id, project: claims.scope.kind === 'project' ? claims.scope.projectId : 0, user: claims.user.id }
  return createHash('sha256').update(JSON.stringify({ owner, runtimeId: subject.target.runtimeId ?? null,
    cwd, visibility, agentPreset: agentPreset ?? '', sshTarget: sshTarget ?? 0 })).digest('hex')
}

/** Authenticated loopback API used by Gateway-backed runtime plugins. */
export function createRuntimeApiHandler(
  deps: RuntimeApiDependencies,
): GatewayRuntimeHandler {
  const execution = deps.executionIdentity ?? new GatewayExecutionIdentity(deps.context.pool, deps.context.nodeId, deps.nodeContent)
  const readCache = deps.collaborationReadCache ?? new CollaborationReadCache()
  const liveAccessRevision = (): bigint | undefined =>
    deps.accessMonitor?.available === true ? deps.accessMonitor.currentRevision?.() : undefined
  const statusWaitMs = (): number => {
    const wait = deps.resourceStatusWaitMs ?? 0
    const deadline = deps.resourceCheckout?.getStore()
    // A long poll needs time for a fresh database checkout after the local wait.
    return deadline !== undefined && deadline - performance.now() < 2 * wait ? 0 : wait
  }
  const authenticate = async (req: IncomingMessage, cleanup: boolean, control = false, fresh = false): Promise<RuntimeCredentialSubject | null> => {
    const token = runtimeBearerToken(req)
    if (token === undefined) return null
    if (control && deps.authenticateRuntimeControlToken !== undefined) return deps.authenticateRuntimeControlToken(token)
    return cleanup && deps.instances.authenticateRuntimeCleanupToken !== undefined
      ? deps.instances.authenticateRuntimeCleanupToken(token) : deps.instances.authenticateRuntimeToken(token, fresh)
  }

  const currentAssertion = async (req: IncomingMessage, subject: RuntimeCredentialSubject, required: boolean,
    options: Parameters<typeof assertionFor>[4] = {}): Promise<GatewayPrincipalClaims | undefined> => {
    const claims = assertionFor(req, deps.principals, subject, required, options)
    if (claims === undefined || claims.purpose === 'document-admin' || claims.purpose === 'terminal-admin' || claims.purpose === 'plugin-admin') return claims
    const allowed = await readCache.checkComputerUse(
      liveAccessRevision(),
      subject.organizationId,
      claims.user.id,
      async () => {
        const current = await deps.context.pool.query(`SELECT 1 FROM harness.users u WHERE u.organization_id=$1 AND u.public_id=$2
          AND harness.computer_use_allowed(u.organization_id,u.id,$3)`, [subject.organizationId, claims.user.id, deps.context.nodeId])
        return current.rowCount === 1
      },
    )
    if (!allowed) throw new CollaborationDeniedError('forbidden')
    return claims
  }

  const sessionScope = (subject: RuntimeCredentialSubject): ConversationRuntimeScope => {
    const runtimeId = subject.target.runtimeId
    if (runtimeId === undefined) throw new ConversationReadError('dependency', 'conversation Runtime identity is unavailable')
    return { organizationId: subject.organizationId, runtimeId }
  }
  const notifyCommitted = (subject: RuntimeCredentialSubject, sessionId: string, events: readonly ConversationEvent[],
    result: 'inserted' | 'duplicate'): void => {
    const push = deps.push
    if (push === undefined) return
    const { runtimeId } = sessionScope(subject)
    for (const seq of completedTurnEndSeqs(events)) {
      const sent = result === 'duplicate'
        ? push.notifyCompleted(runtimeId, sessionId, seq, { kind: 'retry' })
        : push.notifyCompleted(runtimeId, sessionId, seq)
      void sent.catch((error: unknown) => { console.error('[gateway] completed-turn push failed:', error) })
    }
  }
  const collaboration = (subject: RuntimeCredentialSubject) => deps.collaboration.forAuthenticatedRuntime?.(subject) ?? deps.collaboration
  const conversations = (subject: RuntimeCredentialSubject): RuntimeConversationRepository => deps.conversations.forRuntime(sessionScope(subject), subject)

  const stored = async (sessionId: string, subject: RuntimeCredentialSubject): Promise<StoredConversation | undefined> => {
    const value = await conversations(subject).load(sessionId)
    return value !== undefined && belongsToRuntime(value.header, subject) ? value : undefined
  }

  /** Read only the metadata required to authorize a session operation. */
  const storedHeader = async (
    sessionId: string,
    subject: RuntimeCredentialSubject,
    signal?: AbortSignal,
  ): Promise<ConversationHeader | undefined> => {
    const repository = conversations(subject)
    const value = repository.readHeader !== undefined
      ? await repository.readHeader(sessionId, signal)
      : (await repository.load(sessionId))?.header
    return value !== undefined && belongsToRuntime(value, subject) ? value : undefined
  }

  /** The catalog and its revision-only view authorize the same stored row. */
  const sessionMetadata = async (id: string, subject: RuntimeCredentialSubject, signal: AbortSignal) => {
    const repository = conversations(subject)
    if (repository.readCatalogSnapshot !== undefined) {
      const item = await repository.readCatalogSnapshot(catalogScope(subject), id, signal)
      if (item === undefined || item.header.id !== id || !belongsToRuntime(item.header, subject)
        || (subject.userInternalId !== undefined && item.header.creatorUserId !== subject.userInternalId)) return undefined
      return { snapshotVersion: 1, ...wireSnapshot(item, subject) }
    }
    const header = await storedHeader(id, subject, signal)
    if (header === undefined) return undefined
    const revision = repository.revision !== undefined
      ? await repository.revision(id, signal)
      : (await stored(id, subject))?.revision
    if (revision === undefined) return undefined
    return { header: runtimeHeader(header), revision: revisionFor(subject, revision) }
  }

  /** Compatibility page fallback for test/third-party repositories without a seek primitive. */
  const fallbackPage = async (
    sessionId: string,
    subject: RuntimeCredentialSubject,
    request: ConversationPageRequest,
    signal: AbortSignal,
  ): Promise<ConversationPage | undefined> => {
    const value = await stored(sessionId, subject)
    signal.throwIfAborted()
    if (value === undefined) return undefined
    const cursor = request.cursor === undefined ? undefined : decodePageCursor(request.cursor)
    const direction = request.direction
      ?? cursor?.direction
      ?? (request.beforeSeq !== undefined ? 'older' : request.fromSeq !== undefined ? 'newer' : 'older')
    if (direction !== 'older' && direction !== 'newer') {
      throw new ConversationReadError('protocol', 'conversation page direction is invalid')
    }
    if (cursor !== undefined && (cursor.organizationId !== subject.organizationId || cursor.runtimeId !== sessionScope(subject).runtimeId
      || cursor.sessionId !== sessionId || cursor.direction !== direction)) {
      throw new ConversationReadError('protocol', 'conversation page cursor belongs to another request')
    }
    // A moved log is the same transient condition as a revision change inside
    // one page read; the Host retries `dependency`, never `protocol`.
    if (cursor !== undefined && cursor.revision !== value.revision) {
      throw new ConversationReadError('dependency', 'conversation revision changed since the page cursor was issued')
    }
    if (request.cursor !== undefined && (request.beforeSeq !== undefined || request.fromSeq !== undefined)) {
      throw new ConversationReadError('protocol', 'conversation page cursor cannot be combined with a sequence anchor')
    }
    if (direction === 'older' && request.fromSeq !== undefined) {
      throw new ConversationReadError('protocol', 'older conversation pages cannot use fromSeq')
    }
    if (direction === 'newer' && request.beforeSeq !== undefined) {
      throw new ConversationReadError('protocol', 'newer conversation pages cannot use beforeSeq')
    }
    const maxEvents = request.maxEvents ?? 2_000
    const maxBytes = request.maxBytes ?? 512 * 1024
    const maxGroups = request.maxGroups ?? 50
    if (!safeInteger(maxEvents) || maxEvents < 1 || maxEvents > 2_000
      || !safeInteger(maxBytes) || maxBytes < 1 || maxBytes > 512 * 1024
      || !safeInteger(maxGroups) || maxGroups < 1 || maxGroups > 50) {
      throw new ConversationReadError('protocol', 'invalid conversation page limits')
    }
    const tailSeq = value.events.at(-1)?.seq
    const anchor = cursor?.anchor ?? (direction === 'older'
      ? request.beforeSeq ?? (tailSeq === undefined ? 0 : tailSeq + 1)
      : request.fromSeq ?? 0)
    const window = direction === 'older'
      ? value.events.filter(event => event.seq < anchor)
      : value.events.filter(event => event.seq >= anchor)
    const selected: ConversationEvent[] = []
    const groups = new Set<string>()
    let bytes = 0
    const start = direction === 'older' ? window.length - 1 : 0
    const step = direction === 'older' ? -1 : 1
    for (let index = start; index >= 0 && index < window.length; index += step) {
      const event = window[index]!
      const encoded = JSON.stringify(event)
      if (encoded === undefined) throw new ConversationReadError('protocol', 'conversation event is not JSON serializable')
      const size = Buffer.byteLength(encoded, 'utf8')
      if (selected.length === 0 && size > maxBytes) throw new ConversationPageTooLargeError(size, maxBytes)
      const group = conversationEventGroupKey(event)
      if (selected.length >= maxEvents || bytes + size > maxBytes
        || (!groups.has(group) && groups.size >= maxGroups)) break
      selected.push(event)
      groups.add(group)
      bytes += size
    }
    const events = direction === 'older' ? selected.reverse() : selected
    const first = events[0]
    const last = events.at(-1)
    const hasMore = selected.length < window.length
    const nextAnchor = direction === 'older'
      ? (first?.seq ?? anchor)
      : (last?.seq === undefined ? anchor : last.seq + 1)
    return {
      header: value.header,
      events,
      revision: value.revision,
      startSeq: first?.seq ?? null,
      endSeq: last?.seq ?? null,
      hasMore,
      ...(hasMore ? { nextCursor: encodePageCursor({ version: 2, ...sessionScope(subject), sessionId, revision: value.revision, direction, anchor: nextAnchor }) } : {}),
      uncompressedBytes: bytes,
    }
  }

  const createHeader = async (
    req: IncomingMessage,
    subject: RuntimeCredentialSubject,
    header: RuntimeSessionHeader,
    visibility: unknown,
  ): Promise<ConversationHeader> => {
    if (visibility !== undefined && visibility !== 'project' && visibility !== 'private') {
      throw new Error('invalid conversation visibility')
    }
    let creatorUserId = subject.userInternalId
    if (subject.target.kind === 'project') {
      if (header.parentSession === undefined) throw new CollaborationDeniedError('forbidden')
      await currentAssertion(req, subject, false)
      creatorUserId = undefined
    } else {
      await currentAssertion(req, subject, false)
    }
    return {
      id: header.id,
      organizationId: subject.organizationId,
      runtimeId: subject.target.runtimeId,
      ...(creatorUserId === undefined ? {} : { creatorUserId }),
      ...(subject.projectInternalId === undefined ? {} : { projectId: subject.projectInternalId }),
      ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
      ...(subject.target.kind === 'project'
        ? { visibility: (visibility ?? 'project') as 'project' | 'private' }
        : { visibility: 'personal' as const }),
      sessionFormatVersion: header.version,
      createdAt: header.createdAt,
      ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
      ...(header.seedLength === undefined ? {} : { seedLength: header.seedLength }),
      ...(header.origin === undefined ? {} : { origin: header.origin }),
      ...(header.delegationDepth === undefined ? {} : { delegationDepth: header.delegationDepth }),
      ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
      ...(header.draft === undefined ? {} : { draft: header.draft }),
      ...(header.sshTarget === undefined ? {} : { sshTargetId: header.sshTarget }),
    }
  }

  const verifyCreation = (
    authorization: string,
    subject: RuntimeCredentialSubject,
    sessionId: string,
  ): GatewaySessionCreationClaims => {
    const claims = deps.principals.verifySessionCreation(authorization)
    if (subject.target.kind !== 'project' || subject.projectInternalId === undefined
      || claims.organization !== deps.context.organizationSlug
      || claims.runtime.kind !== subject.target.kind || claims.runtime.id !== subject.target.id
      || claims.runtime.generation !== subject.generation || claims.runtime.runtimeId !== subject.target.runtimeId) {
      throw new Error('invalid session creation authorization')
    }
    if (claims.header.id !== sessionId || claims.header.parentSession !== undefined) {
      throw new Error('invalid session creation authorization')
    }
    return claims
  }

  const creationHeader = async (
    authorization: string,
    subject: RuntimeCredentialSubject,
    sessionId: string,
  ): Promise<ConversationHeader> => {
    const claims = verifyCreation(authorization, subject, sessionId)
    const membership = await deps.collaboration.projectForUser(subject.target.id, claims.creatorUserId)
    if (membership === null || membership.mode !== 'rw') throw new CollaborationDeniedError('forbidden')
    const creatorUserId = await internalUserId(
      deps.context.pool,
      subject.organizationId,
      claims.creatorUserId,
    )
    if (creatorUserId === null) throw new CollaborationDeniedError('forbidden')
    return {
      id: claims.header.id,
      organizationId: subject.organizationId,
      runtimeId: subject.target.runtimeId,
      creatorUserId,
      projectId: subject.projectInternalId,
      visibility: claims.visibility,
      sessionFormatVersion: claims.header.version,
      createdAt: claims.header.createdAt,
      ...(claims.header.cwd === undefined ? {} : { cwd: claims.header.cwd }),
      ...(claims.header.seedLength === undefined ? {} : { seedLength: claims.header.seedLength }),
      ...(claims.header.origin === undefined ? {} : { origin: claims.header.origin }),
      ...(claims.header.delegationDepth === undefined
        ? {} : { delegationDepth: claims.header.delegationDepth }),
      ...(claims.header.agentPreset === undefined ? {} : { agentPreset: claims.header.agentPreset }),
      ...(claims.header.draft === undefined ? {} : { draft: claims.header.draft }),
      ...(claims.header.sshTarget === undefined ? {} : { sshTargetId: claims.header.sshTarget }),
    }
  }

  const creationAccess = async (
    authorization: string,
    subject: RuntimeCredentialSubject,
    actor: GatewayPrincipalClaims,
    sessionId: string,
    action: 'read' | 'write' | 'manage' | 'approve',
  ) => {
    const claims = verifyCreation(authorization, subject, sessionId)
    const membership = await deps.collaboration.projectForUser(subject.target.id, actor.user.id)
    if (membership === null) throw new CollaborationDeniedError('not-member')
    const isCreator = actor.user.id === claims.creatorUserId
    const canRead = membership.administrator || claims.visibility === 'project' || isCreator
    const canWrite = membership.mode === 'rw' && canRead
    const canManage = membership.mode === 'rw' && (membership.administrator || isCreator)
    if (!canRead || (action === 'write' && !canWrite) || (action === 'approve' && !canWrite)
      || (action === 'manage' && !canManage)) {
      throw new CollaborationDeniedError('forbidden')
    }
    return {
      sessionId,
      rootSessionId: sessionId,
      projectId: subject.target.id,
      visibility: claims.visibility,
      creatorUserId: claims.creatorUserId,
      mode: membership.mode,
      canRead: true as const,
      canWrite,
      canManage,
    }
  }

  const handler: GatewayRuntimeHandler = async (req, res, pathname, body, executionWrite, controlSubject) => {
    if (!pathname.startsWith('/internal/runtime/')) return false
    try {
      const resourceSubmission = pathname === '/internal/runtime/resources/request'
      const resourceConfirmation = pathname === '/internal/runtime/resources/statuses'
        && req.headers[RESOURCE_ACTIVE_MODEL_CHECK_HEADER] === '1'
      const resourceExchange = resourceSubmission || resourceConfirmation
      const token = runtimeBearerToken(req)
      const epoch = deps.executionWriteEpoch
      const writeFence = token === undefined || epoch === undefined ? undefined : { bearer: token, epoch }
      const fencedRequest = resourceSubmission && deps.resourceBudget !== undefined && executionWrite !== undefined
        && token !== undefined && epoch !== undefined
        && executionWrite.subject.target.kind === 'user' && executionWrite.subject.target.runtimeId !== undefined
        && executionWrite.subject.contentBinding === undefined ? scopedModelResourceRequest(body) : undefined
      const executionBody: unknown = executionWrite === undefined || resourceExchange ? undefined : JSON.parse(body)
      let fencedSubject: RuntimeCredentialSubject | undefined
      let fencedPrincipal: GatewayPrincipalClaims | undefined
      let resourceSubject: RuntimeCredentialSubject | undefined
      let resourceBearerMs: number | undefined
      let attemptedPersonalEntry = false
      if (executionWrite !== undefined) {
        if (pathname === RUNTIME_MODEL_CREDENTIAL_PATH && writeFence !== undefined
          && (deps.governance.resolveRuntimeCredential !== undefined
            || (executionWrite.subject.target.kind === 'user' && deps.governance.resolvePersonalRuntimeCredential !== undefined))) {
          if (!await executionWrite.admit(true)) return true
          const resolveCredential = deps.governance.resolveRuntimeCredential !== undefined
            ? deps.governance.resolveRuntimeCredential.bind(deps.governance)
            : deps.governance.resolvePersonalRuntimeCredential!.bind(deps.governance)
          const { ref, use, describe } = managedCredentialRequest(executionBody)
          const result = await resolveCredential(executionWrite.subject, ref, writeFence, use)
          if (result.status === 'ok') sendManagedCredential(res, result.value, describe)
          else send(res, result.status === 'invalid-runtime-token' ? 401 : 503, { error: result.status })
          return true
        }
        if (resourceConfirmation && token !== undefined && epoch !== undefined && deps.resourceBudget !== undefined) {
          const operation = activeModelStatusOperation(body)
          if (operation !== undefined) {
            const budget = deps.resourceBudget
            const seen = req.headers[RESOURCE_CHANGE_CURSOR_HEADER]
            const waitMs = statusWaitMs()
            let waiting = false
            let changeWaitMs: number | undefined
            if (waitMs > 0 && typeof seen === 'string' && /^[a-f0-9-]{36}\.\d{1,16}$/u.test(seen)) {
              const signal = requestSignal(req, res)
              const startedWaiting = deps.performanceEnabled === true ? performance.now() : undefined
              try { waiting = await timeOperation('resourceChangeWait', () => budget.waitForChange(seen, waitMs, signal)) }
              catch (error) { if (signal.aborted) return true; throw error }
              if (startedWaiting !== undefined) changeWaitMs = performance.now() - startedWaiting
            }
            if (!await executionWrite.admit(true)) return true
            const cursor = budget.changeCursor
            const started = deps.performanceEnabled === true ? performance.now() : undefined
            const confirmed = await budget.checkPersonalModel(executionWrite.subject, operation, { bearer: token, epoch }, waiting)
            if (confirmed !== undefined) {
              if (started !== undefined) {
                res.setHeader(RESOURCE_PHASE_TIMING_HEADER, JSON.stringify([0, Math.round((performance.now() - started) * 100) / 100, 0]))
                if (confirmed.queueMs !== null) res.setHeader(RESOURCE_GRANT_AGE_HEADER, String(Math.round(confirmed.queueMs)))
                if (changeWaitMs !== undefined) res.setHeader(RESOURCE_CHANGE_WAIT_TIMING_HEADER, changeWaitMs.toFixed(2))
              }
              if (confirmed.state === 'queued' && waiting) res.setHeader(RESOURCE_CHANGE_CURSOR_HEADER, cursor)
              if (confirmed.pressure !== null) res.setHeader(RESOURCE_PRESSURE_HEADER, confirmed.pressure)
              if (confirmed.state === 'queued' && hasOperationTiming()) recordResourceQueueDiagnostic(budget.queueDiagnostic())
              res.setHeader('cache-control', 'no-store')
              send(res, 200, [{ state: confirmed.state }])
              return true
            }
          }
        }
        if (resourceSubmission || (resourceConfirmation && executionWrite.fromCandidate)) {
          if (fencedRequest !== undefined) fencedSubject = executionWrite.subject
          else {
            const started = deps.performanceEnabled === true ? performance.now() : undefined
            const verified = executionWrite.fromCandidate ? await timeResourceBearer(() => authenticate(req, false, false, true))
              : executionWrite.subject
            if (verified === null) { send(res, 401, { error: 'invalid-runtime-token' }); return true }
            resourceSubject = verified
            resourceBearerMs = started === undefined ? undefined : performance.now() - started
          }
        }
        const payload = record(executionBody)
        if (pathname === '/internal/runtime/execution/enter' && payload?.currentScopeId === null
          && payload.unverifiedHistory !== true && payload.creationAuthorization === undefined && writeFence !== undefined) {
          if (!await executionWrite.admit(true)) return true
          attemptedPersonalEntry = true
          const entered = await execution.tryEnterPersonalRoot(executionWrite.subject, payload, writeFence)
          if (entered !== undefined) {
            res.setHeader('cache-control', 'no-store')
            send(res, 200, entered)
            return true
          }
        }
        if (payload !== undefined && typeof payload.sessionId === 'string') {
          if (pathname === '/internal/runtime/execution/register-session' && payload.parentSessionId === undefined
            && (payload.isSeeded === undefined || payload.isSeeded === false)) fencedSubject = executionWrite.subject
          if (pathname === '/internal/runtime/execution/authorize' && payload.capability === 'execute' && typeof payload.scopeId === 'string'
            && (payload.unverifiedHistory === undefined || payload.unverifiedHistory === false)) fencedSubject = executionWrite.subject
          if (pathname === '/internal/runtime/execution/input' && payload.kind === 'message' && payload.previousInputId === undefined) {
            const signed = assertionFor(req, deps.principals, executionWrite.subject, true, { allowWebhookDispatch: true })!
            if (signed.purpose === undefined) {
              fencedSubject = executionWrite.subject
              fencedPrincipal = signed
            }
          }
          if (pathname === '/internal/runtime/execution/terminal-authorize') {
            const signed = assertionFor(req, deps.principals, executionWrite.subject, true)!
            if (signed.purpose === undefined && signed.user.id === executionWrite.subject.target.id) {
              fencedSubject = executionWrite.subject
              fencedPrincipal = signed
            }
          }
        }
        if (!await executionWrite.admit(fencedSubject !== undefined)) return true
      }
      const streamControl = isRuntimeStreamControlRequest(pathname, req.method)
      const resourceCompletion = isRuntimeResourceCompletionRequest(pathname, req.method)
      const bearerStarted = deps.performanceEnabled === true
        && (isResourceAdmissionRequest(pathname, req.method) || resourceCompletion)
        ? performance.now() : undefined
      const draftModelWrite = pathname === '/internal/runtime/session/draft/model' && req.method === 'POST'
      const active = fencedSubject ?? resourceSubject ?? (draftModelWrite ? undefined : controlSubject) ?? await authenticate(req,
        resourceCompletion || isRuntimeDesktopDetachRequest(pathname, req.method), streamControl, draftModelWrite || executionWrite?.fromCandidate)
      const bearerMs = resourceBearerMs ?? (bearerStarted === undefined ? undefined : performance.now() - bearerStarted)
      const shutdown = active === null && token !== undefined && isRuntimeShutdownStorageRequest(pathname, req.method)
        ? await deps.instances.authenticateRuntimeShutdownToken?.(token) : undefined
      const subject = active ?? shutdown ?? null
      if (subject === null) {
        send(res, 401, { error: 'invalid-runtime-token' })
        return true
      }
      const bearer = epoch !== undefined && subject.target.kind === 'user' && subject.target.runtimeId !== undefined
        ? token : undefined
      const personalFence = bearer === undefined || epoch === undefined ? undefined : { bearer, epoch }
      if (pathname === '/internal/runtime/personal/completed' && req.method === 'POST') {
        if (subject.target.kind !== 'user' || subject.target.runtimeId === undefined) {
          send(res, 403, { error: 'personal-runtime-required' })
          return true
        }
        const payload = record(JSON.parse(body))
        if (typeof payload?.sessionId !== 'string' || !payload.sessionId || payload.sessionId.length > 256
          || !safeInteger(payload.eventSeq)) {
          send(res, 400, { error: 'invalid-turn-completion' })
          return true
        }
        void deps.push?.notifyCompleted(subject.target.runtimeId, payload.sessionId, payload.eventSeq,
          { kind: 'personal', userId: subject.target.id }).catch((error: unknown) => {
          console.error('[gateway] personal turn notification failed:', error)
        })
        send(res, 200, { accepted: true })
        return true
      }
      if (pathname === '/internal/runtime/workspace/catalog' && req.method === 'POST') {
        if (deps.workspaceCatalog === undefined) { send(res, 503, { error: 'workspace-catalog-unavailable' }); return true }
        const head = await deps.workspaceCatalog.publish(subject, JSON.parse(body))
        if (head === null) { send(res, 409, { error: 'workspace-catalog-base-changed' }); return true }
        if (typeof head === 'string') res.setHeader('x-dsh-workspace-catalog-base', head)
        send(res, 200, { synchronized: true }); return true
      }
      if (req.method === 'POST' && (pathname === '/internal/runtime/shared-resources' || pathname === '/internal/runtime/shared-resources/finish')) {
        res.setHeader('cache-control', 'no-store')
        const budget = deps.resourceBudget
        if (!budget) { send(res, 503, { error: 'resource-unavailable' }); return true }
        if (Buffer.byteLength(body) > budget.config.maxQueuedBytes) { send(res, 413, { error: 'request-too-large' }); return true }
        if (pathname.endsWith('/finish')) {
          const result = sharedReceiptSchema.safeParse(JSON.parse(body))
          if (!result.success) { send(res, 400, { error: 'invalid-reservation' }); return true }
          await budget.finishShared(subject, result.data.id)
          send(res, 200, { released: true })
          return true
        }
        const result = sharedReservationSchema.safeParse(JSON.parse(body))
        if (!result.success) { send(res, 400, { error: 'invalid-reservation' }); return true }
        const request = result.data
        const authorize = () => execution.authorize(subject, {
          sessionId: request.sessionId, scopeId: request.scopeId, capability: 'execute',
        }, personalFence)
        if (request.action === 'queue') {
          await authorize()
          send(res, 200, { id: await budget.reserveShared(subject, request.keys) })
        } else {
          const signal = requestSignal(req, res)
          const status = await budget.observeShared(subject, request.id, request.phase,
            Math.min(request.waitMs, deps.executionWatchHeartbeatMs ?? DEFAULT_EXECUTION_WATCH_HEARTBEAT_MS), signal)
          if (status.held && request.phase !== 'held') await authorize()
          send(res, 200, status)
        }
        return true
      }
      if (pathname.startsWith('/internal/runtime/resources/')) {
        if (deps.resourceBudget === undefined) { send(res, 503, { error: 'resource-unavailable' }); return true }
        const waitMs = statusWaitMs()
        return await handleRuntimeResourceApi({ pool: deps.context.pool, principals: deps.principals,
          execution, budget: deps.resourceBudget, personalFence, fencedRequest, bearerMs,
          waitForQueued: waitMs > 0,
          resourceStatusWaitMs: waitMs,
          waitSignal: () => requestSignal(req, res) }, subject, req, res, pathname, body)
      }
      const url = new URL(req.url ?? '/', 'http://runtime')
      const runtimeCurrent = async (): Promise<boolean> => {
        const current = await authenticate(req, false, true)
        return current !== null && current.organizationId === subject.organizationId
          && current.target.kind === subject.target.kind && current.target.id === subject.target.id
          && current.target.runtimeId === subject.target.runtimeId && current.generation === subject.generation
      }
      if (pathname === '/internal/runtime/thread-messages' && req.method === 'POST') {
        res.setHeader('cache-control', 'no-store')
        if (!deps.threadMessages) { send(res, 503, { error: 'thread-messages-unavailable' }); return true }
        const result = await runtimeThreadMessages(deps.threadMessages, {
          subject, execution, runtimeCurrent, principals: deps.principals, signal: requestSignal(req, res),
          principal: req.headers[PRINCIPAL_HEADER] === undefined ? undefined : async () => (await currentAssertion(req, subject, true))!,
        }, body)
        send(res, result.status, result.value)
        return true
      }
      if (pathname.startsWith('/internal/runtime/remote-desktop/') && deps.remoteDesktop !== undefined) {
        const value = await runtimeRemoteDesktop(deps.remoteDesktop, {
          req, url, body, subject, context: deps.context, signal: () => requestSignal(req, res),
          principal: () => assertionFor(req, deps.principals, subject, true)!, broker: deps.remoteDesktopBroker, runtimeCurrent,
        })
        if (value === undefined) return false
        res.setHeader('cache-control', 'no-store')
        send(res, 200, value)
        return true
      }
      if (pathname === '/internal/runtime/browser-profiles' || pathname.startsWith('/internal/runtime/browser-profiles/')) {
        if (deps.browserProfiles === undefined) {
          send(res, 503, { error: 'browser-profiles-unavailable' })
          return true
        }
        const claims = req.headers[PRINCIPAL_HEADER] === undefined
          ? undefined
          : assertionFor(req, deps.principals, subject, true)
        const value = await handleRuntimeBrowserProfiles(deps.browserProfiles, {
          signal: requestSignal(req, res),
          authorizeExecution: sessionId => execution.authorize(subject, { sessionId, capability: 'execute' }),
          req, url, body, subject, ...(claims === undefined ? {} : { claims }), context: deps.context,
        })
        if (value === undefined) return false
        res.setHeader('cache-control', 'no-store')
        send(res, 200, value)
        return true
      }
      if (pathname === '/internal/runtime/project-questions/pending' && req.method === 'GET') {
        res.setHeader('cache-control', 'no-store')
        if (subject.target.kind !== 'project' || subject.projectInternalId === undefined || subject.target.runtimeId === undefined) {
          throw new CollaborationDeniedError('forbidden')
        }
        const query: { sessionId?: string; decisionId?: string } = {}
        for (const [key, value] of url.searchParams) {
          if ((key !== 'sessionId' && key !== 'decisionId') || key in query
            || !value || value.length > 256 || value.includes('\0')) throw new ProjectDecisionError(400, 'project-decision/invalid')
          query[key] = value
        }
        const repository = conversations(subject)
        if (!repository.runtimeProjectDecisions) { send(res, 503, { error: 'project-decision/unavailable' }); return true }
        send(res, 200, { decisions: await repository.runtimeProjectDecisions(query) }); return true
      }
      if (pathname === '/internal/runtime/stream-principals/renew' && req.method === 'POST') {
        if (deps.renewStreamPrincipals === undefined) { send(res, 503, { error: 'stream-principal-renewal-unavailable' }); return true }
        res.setHeader('cache-control', 'no-store')
        send(res, 200, await deps.renewStreamPrincipals(subject, JSON.parse(body), runtimeCurrent))
        return true
      }
      if (pathname === '/internal/runtime/execution/watch' && req.method === 'GET') {
        if (deps.accessMonitor === undefined) { send(res, 503, { error: 'execution-watch-unavailable' }); return true }
        watchExecutionAccess(deps.accessMonitor, res, deps.executionWatchHeartbeatMs ?? DEFAULT_EXECUTION_WATCH_HEARTBEAT_MS,
          deps.context.nodeId, runtimeCurrent, deps.executionWatchAuthorizationTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
          url.searchParams.getAll('projectQuestions').length === 1 && url.searchParams.get('projectQuestions') === '1'
            && subject.target.kind === 'project' && subject.projectInternalId !== undefined && subject.target.runtimeId !== undefined
            ? { organizationId: subject.organizationId, projectId: subject.target.id, runtimeId: subject.target.runtimeId, generation: subject.generation } : undefined,
          !!deps.verification?.hosts && subject.target.kind === 'project' && subject.projectInternalId !== undefined
            && url.searchParams.getAll('verification').length === 1 && url.searchParams.get('verification') === '1')
        return true
      }
      if (pathname.startsWith('/internal/runtime/execution/') && req.method === 'POST') {
        const value: unknown = executionWrite === undefined ? JSON.parse(body) : executionBody
        const payload = record(value)
        const action = pathname.slice('/internal/runtime/execution/'.length)
        if (payload === undefined || typeof payload.sessionId !== 'string') throw new ExecutionIdentityError(400, 'invalid execution Session')
        if (payload.creationAuthorization !== undefined) {
          if (typeof payload.creationAuthorization !== 'string') throw new ExecutionIdentityError(400, 'invalid execution creation authorization')
          verifyCreation(payload.creationAuthorization, subject, payload.sessionId)
        }
        res.setHeader('cache-control', 'no-store')
        if (action === 'register-session') {
          let header: Pick<ConversationHeader, 'id' | 'parentSessionId' | 'seedLength'> | undefined = subject.target.kind === 'project'
            ? await storedHeader(payload.sessionId, subject, requestSignal(req, res)) : undefined
          if (header === undefined && subject.projectInternalId !== undefined
            && await conversations(subject).hasProjectDraftReservation?.(subject.organizationId, payload.sessionId, subject.projectInternalId) === true) {
            // A live draft reservation binds this Session id to the project before
            // the first append materializes its header; it admits a root unseeded Session only.
            header = { id: payload.sessionId }
          }
          await execution.register(subject, value, header, personalFence)
          send(res, 200, { registered: true })
        } else if (action === 'capture') {
          send(res, 200, await execution.capture(subject, value))
        } else if (action === 'combine') {
          send(res, 200, await execution.combine(subject, value))
        } else if (action === 'selection') {
          await execution.selection(subject, (await currentAssertion(req, subject, true, { allowWebhookDispatch: true }))!, value)
          res.writeHead(204)
          res.end()
        } else if (action === 'input' || action === 'question') {
          if (action === 'input' && personalFence !== undefined && payload.previousInputId === undefined) {
            const signed = fencedPrincipal ?? assertionFor(req, deps.principals, subject, true, { allowWebhookDispatch: true })!
            if (signed.purpose === undefined) {
              send(res, 200, await execution.input(subject, signed, value, personalFence))
              return true
            }
          }
          const principal = (await currentAssertion(req, subject, true,
            action === 'input' ? { allowWebhookDispatch: true } : {}))!
          send(res, 200, action === 'input'
            ? await execution.input(subject, principal, value)
            : await execution.question(subject, principal, value))
        } else if (action === 'enter') {
          send(res, 200, await execution.enter(subject, value, attemptedPersonalEntry ? undefined : personalFence))
        } else if (action === 'inherit' || action === 'relay') {
          if (subject.target.kind === 'project') {
            const header = await storedHeader(payload.sessionId, subject, requestSignal(req, res))
            const sender = action === 'relay' && typeof payload.senderSessionId === 'string'
              ? await storedHeader(payload.senderSessionId, subject, requestSignal(req, res)) : undefined
            const related = action === 'inherit'
              ? header !== undefined && header.parentSessionId === payload.parentSessionId
              : header !== undefined && sender !== undefined
                && (header.parentSessionId === sender.id || sender.parentSessionId === header.id)
            if (!related) {
              throw new ExecutionIdentityError(403, 'execution inheritance differs from persisted lineage')
            }
          }
          send(res, 200, action === 'inherit' ? await execution.inherit(subject, value) : await execution.relay(subject, value))
        } else if (action === 'terminal-authorize') {
          if (personalFence !== undefined) {
            const signed = fencedPrincipal ?? assertionFor(req, deps.principals, subject, true)!
            if (signed.purpose === undefined && signed.user.id === subject.target.id) {
              send(res, 200, await execution.authorizeTerminal(subject, signed, deps.context.nodeId, value, personalFence))
              return true
            }
          }
          send(res, 200, await execution.authorizeTerminal(subject, (await currentAssertion(req, subject, true))!, deps.context.nodeId, value))
        } else if (action === 'terminal-check') {
          send(res, 200, await execution.checkTerminal(subject, deps.context.nodeId, value))
        } else if (action === 'verification-host') {
          send(res, 200, await resolveVerification(deps.verification, execution, subject, value))
        } else if (action === 'desktop-confirmation') {
          send(res, 200, await execution.desktopConfirmation(subject, (await currentAssertion(req, subject, true))!, deps.context.nodeId, value))
        } else if (action === 'desktop-confirm') {
          await execution.confirmDesktop(subject, (await currentAssertion(req, subject, true))!, deps.context.nodeId, value)
          send(res, 200, { saved: true })
        } else if (action === 'desktop-authorize') {
          send(res, 200, await execution.authorizeDesktop(subject, deps.context.nodeId, value))
        } else if (action === 'authorize') {
          send(res, 200, await execution.authorize(subject, value, personalFence))
        } else return false
        return true
      }
      if ((pathname === '/internal/runtime/plugin-management/authorize' || pathname === '/internal/runtime/terminal-management/authorize') && req.method === 'POST') {
        const terminal = pathname === '/internal/runtime/terminal-management/authorize'
        const claims = (await currentAssertion(req, subject, true, { allowTerminalAdmin: terminal, allowPluginAdmin: !terminal }))!
        if (terminal || claims.user.role === 'admin') {
          // Administrators keep unconditional management authority; the
          // elevated purpose stays restricted to them.
          if (claims.user.role !== 'admin' || (terminal ? claims.purpose !== 'terminal-admin' : claims.purpose !== undefined && claims.purpose !== 'plugin-admin')) throw new CollaborationDeniedError('forbidden')
          const current = await deps.context.pool.query(`SELECT u.id FROM harness.users u
            JOIN harness.memberships m ON m.user_id=u.id AND m.organization_id=u.organization_id
            JOIN harness.organizations o ON o.id=u.organization_id AND o.status='active'
            WHERE u.organization_id=$1 AND u.public_id=$2 AND u.deleted_at IS NULL
              AND u.status='active' AND m.status='active' AND m.role='admin'`,
          [subject.organizationId, claims.user.id])
          if (current.rows.length !== 1) throw new CollaborationDeniedError('forbidden')
        } else {
          // A non-administrator manages a profile only under the
          // administrator-granted plugin policy, with an ordinary principal.
          if (claims.purpose !== undefined) throw new CollaborationDeniedError('forbidden')
          const granted = await deps.context.pool.query<{ enabled: boolean | null }>(`SELECT p.enabled FROM harness.users u
            JOIN harness.memberships m ON m.user_id=u.id AND m.organization_id=u.organization_id
            JOIN harness.organizations o ON o.id=u.organization_id AND o.status='active'
            LEFT JOIN harness.plugin_access_policies p ON p.organization_id=u.organization_id AND p.user_id=u.id AND p.node_id=$3
            WHERE u.organization_id=$1 AND u.public_id=$2 AND u.deleted_at IS NULL
              AND u.status='active' AND m.status='active'`,
          [subject.organizationId, claims.user.id, deps.context.nodeId])
          if (granted.rows[0]?.enabled !== true) throw new CollaborationDeniedError('forbidden')
          if (subject.target.kind === 'project') {
            const project = await deps.context.pool.query(`SELECT 1 FROM harness.plugin_access_policies
              WHERE organization_id=$1 AND project_id=$2 AND node_id=$3 AND enabled`, [subject.organizationId, subject.projectInternalId, deps.context.nodeId])
            if (project.rowCount !== 1) throw new CollaborationDeniedError('forbidden')
          }
        }
        res.writeHead(204, { 'cache-control': 'no-store' })
        res.end()
        return true
      }
      if (pathname === '/internal/runtime/steward/diagnostics' && req.method === 'POST') {
        res.setHeader('cache-control', 'no-store')
        const steward = deps.stewardQuery
        if (!steward || !deps.stewardDiagnostics) { send(res, 503, { error: 'steward-unavailable' }); return true }
        const result = await stewardDiagnostics(deps.stewardDiagnostics, {
          subject, execution, runtimeCurrent, nodeId: deps.context.nodeId, stewardTarget: id => steward.stewardTarget(id),
        }, body)
        send(res, result.status, result.value)
        return true
      }
      if (pathname === '/internal/runtime/steward/query' && req.method === 'POST') {
        if (deps.stewardQuery === undefined) { send(res, 503, { error: 'steward-unavailable' }); return true }
        // The runtime token must resolve to the steward project row itself;
        // no assertion or scope shape substitutes for that binding.
        if (subject.target.kind !== 'project' || !(await deps.stewardQuery.stewardTarget(subject.projectInternalId))) {
          throw new CollaborationDeniedError('forbidden')
        }
        const payload = record(JSON.parse(body))
        if (typeof payload?.sql !== 'string' || payload.sql.trim() === '') {
          throw new StewardQueryError(400, 'steward-invalid-statement', 'sql must be a non-empty string')
        }
        const approvalId = typeof payload.approvalId === 'string' && payload.approvalId !== '' ? payload.approvalId : undefined
        const rowLimit = safeInteger(payload.rowLimit, 1) ? Math.min(payload.rowLimit as number, 5_000) : 500
        send(res, 200, await deps.stewardQuery.query(
          { organizationId: subject.organizationId, projectInternalId: subject.projectInternalId!, runtimeId: sessionScope(subject).runtimeId, generation: subject.generation },
          { sql: payload.sql, dryRun: payload.dryRun === true, approvalId, rowLimit },
        ))
        return true
      }
      if (pathname === '/internal/runtime/plugin-state/verify-profile' && req.method === 'POST') {
        await deps.recoveryExecution?.verifySubject(subject)
        if (subject.contentBinding) {
          if (!deps.pluginState?.verifyProfileForSubject) {send(res,503,{error:'plugin-state-unavailable'});return true}
          await deps.pluginState.verifyProfileForSubject(subject)
        }
        res.writeHead(204,{'cache-control':'no-store'});res.end();return true
      }
      if (pathname === '/internal/runtime/plugin-state' && (req.method === 'GET' || req.method === 'POST')) {
        if (deps.pluginState === undefined) { send(res, 503, { error: 'plugin-state-unavailable' }); return true }
        const reply = (status: number, body: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        if (req.method === 'GET') {
          reply(200, await deps.pluginState.readForSubject(subject))
          return true
        }
        const payload = record(JSON.parse(body))
        if (payload === undefined) throw new PluginStateError(400, 'invalid plugin state report')
        if ('selection' in payload) {
          if (Object.keys(payload).length !== 1) throw new PluginStateError(400, 'Invalid plugin selection report')
          if (!deps.pluginState.observeSelection) throw new PluginStateError(409, 'Plugin startup protection is unavailable')
          await deps.pluginState.observeSelection(subject, payload.selection)
          reply(200, { recorded: true })
          return true
        }
        const outcome = await deps.pluginState.publishForSubject(subject, payload.state, payload.baseRevision)
        if (outcome.status === 'conflict') reply(409, outcome.current)
        else reply(200, { revision: outcome.revision })
        return true
      }
      if (pathname === '/internal/runtime/plugin-inventory' && req.method === 'POST') {
        if (deps.pluginInventory === undefined) { send(res, 503, { error: 'plugin-inventory-unavailable' }); return true }
        const payload = record(JSON.parse(body))
        if (payload === undefined) throw new PluginStateError(400, 'invalid plugin inventory report')
        await deps.pluginInventory.report(subject, payload.snapshot)
        res.writeHead(204, { 'cache-control': 'no-store' }); res.end(); return true
      }
      if (pathname === '/internal/runtime/ssh/resolve' && req.method === 'POST') {
        const claims = assertionFor(req, deps.principals, subject, true)!
        if (deps.sshTargets === undefined) { send(res, 503, { error: 'ssh-unavailable' }); return true }
        const payload = record(JSON.parse(body))
        const resolved = await deps.sshTargets.resolveForRuntime({
          targetId: payload?.targetId, actorPublicId: claims.user.id,
          runtime: subject.target,
          projectInternalId: subject.projectInternalId,
        })
        res.setHeader('cache-control', 'no-store')
        send(res, 200, resolved)
        return true
      }
      if (pathname === RUNTIME_MODEL_CREDENTIAL_PATH && req.method === 'POST') {
        const { ref, use, describe } = managedCredentialRequest(JSON.parse(body))
        const value = deps.governance.resolveManagedCredential !== undefined
          ? await deps.governance.resolveManagedCredential(subject.target, ref, use)
          : await deps.governance.resolveOrganizationCredential(subject.target, ref, use)
        sendManagedCredential(res, value, describe)
        return true
      }

      if (pathname === '/internal/runtime/documents/transfer' && req.method === 'POST') {
        const claims = (await currentAssertion(req, subject, true))!
        if (deps.documentTransfer === undefined) {
          send(res, 503, { error: 'document-transfer-unavailable' })
          return true
        }
        const result = await deps.documentTransfer({
          request: req,
          subject,
          principal: claims,
          payload: JSON.parse(body),
          signal: requestSignal(req, res),
        })
        send(res, 200, result)
        return true
      }

      if ((pathname === '/internal/runtime/documents/transfer/commit' || pathname === '/internal/runtime/documents/transfer/retry')
        && req.method === 'POST') {
        const claims = (await currentAssertion(req, subject, true))!
        const handler = pathname.endsWith('/retry') ? deps.documentTransferRetry : deps.documentTransferCommit
        if (handler === undefined) {
          send(res, 503, { error: 'document-transfer-unavailable' })
          return true
        }
        send(res, 200, await handler({
          request: req, subject, principal: claims, payload: JSON.parse(body), signal: requestSignal(req, res),
        }))
        return true
      }

      if (pathname === '/internal/runtime/documents/transfer/plan' && req.method === 'POST') {
        const claims = (await currentAssertion(req, subject, true))!
        if (deps.documentTransferPlan === undefined) {
          send(res, 503, { error: 'document-transfer-unavailable' })
          return true
        }
        send(res, 200, await deps.documentTransferPlan({
          subject, principal: claims, payload: JSON.parse(body), signal: requestSignal(req, res),
        }))
        return true
      }

      if (pathname === '/internal/runtime/documents/transfer/capabilities' && req.method === 'GET') {
        const claims = (await currentAssertion(req, subject, true))!
        if (deps.documentTransferCapabilities === undefined) {
          send(res, 503, { error: 'document-transfer-unavailable' })
          return true
        }
        send(res, 200, await deps.documentTransferCapabilities({
          subject, principal: claims, signal: requestSignal(req, res),
        }))
        return true
      }

      if (pathname === '/internal/runtime/documents/transfer/list' && req.method === 'POST') {
        const claims = (await currentAssertion(req, subject, true))!
        if (deps.documentTransferList === undefined) {
          send(res, 503, { error: 'document-transfer-unavailable' })
          return true
        }
        send(res, 200, await deps.documentTransferList({
          subject,
          principal: claims,
          payload: JSON.parse(body),
          signal: requestSignal(req, res),
        }))
        return true
      }

      if (pathname === '/internal/runtime/documents/transfer/directories' && req.method === 'POST') {
        const claims = (await currentAssertion(req, subject, true))!
        if (deps.documentTransferDirectories === undefined) {
          send(res, 503, { error: 'document-transfer-unavailable' })
          return true
        }
        send(res, 200, await deps.documentTransferDirectories({
          subject, principal: claims, payload: JSON.parse(body), signal: requestSignal(req, res),
        }))
        return true
      }

      if (pathname === '/internal/runtime/documents/transfer/directories/create' && req.method === 'POST') {
        const claims = (await currentAssertion(req, subject, true))!
        if (deps.documentTransferDirectoryCreate === undefined) {
          send(res, 503, { error: 'document-transfer-unavailable' })
          return true
        }
        send(res, 201, await deps.documentTransferDirectoryCreate({
          subject, principal: claims, payload: JSON.parse(body), signal: requestSignal(req, res),
        }))
        return true
      }

      if (pathname === '/internal/runtime/documents/catalog/sync' && req.method === 'POST') {
        const claims = (await currentAssertion(req, subject, true, { allowDocumentAdmin: true }))!
        if (deps.documentCatalogSync === undefined) {
          send(res, 503, { error: 'document-catalog-unavailable' })
          return true
        }
        send(res, 200, await deps.documentCatalogSync({ subject, principal: claims, payload: JSON.parse(body) }))
        return true
      }

      if (pathname === '/internal/runtime/documents/catalog/authorize' && req.method === 'POST') {
        const claims = (await currentAssertion(req, subject, true, { allowDocumentAdmin: true }))!
        if (deps.documentCatalogAuthorize === undefined) {
          send(res, 503, { error: 'document-catalog-unavailable' })
          return true
        }
        send(res, 200, await deps.documentCatalogAuthorize({ subject, principal: claims, payload: JSON.parse(body) }))
        return true
      }

      if (pathname === '/internal/runtime/documents/catalog/purge' && req.method === 'POST') {
        const claims = (await currentAssertion(req, subject, true, { allowDocumentAdmin: true }))!
        if (deps.documentCatalogPurge === undefined) {
          send(res, 503, { error: 'document-catalog-unavailable' })
          return true
        }
        send(res, 200, await deps.documentCatalogPurge({ subject, principal: claims, payload: JSON.parse(body) }))
        return true
      }

      if (pathname === '/internal/runtime/documents/catalog/overview' && req.method === 'GET') {
        const claims = (await currentAssertion(req, subject, true))!
        if (deps.documentCatalogOverview === undefined) {
          send(res, 503, { error: 'document-catalog-unavailable' })
          return true
        }
        const query = new URL(req.url ?? pathname, 'http://runtime').searchParams
        const options: Record<string, unknown> = {}
        for (const key of ['query', 'type', 'sort', 'cursor'] as const) {
          const value = query.get(key)
          if (value !== null) options[key] = value
        }
        const limit = query.get('limit')
        if (limit !== null) options.limit = Number(limit)
        send(res, 200, await deps.documentCatalogOverview({ subject, principal: claims, options }))
        return true
      }

      if (pathname === '/internal/runtime/documents/catalog/history' && req.method === 'GET') {
        const claims = (await currentAssertion(req, subject, true))!
        if (deps.documentCatalogHistory === undefined) {
          send(res, 503, { error: 'document-catalog-unavailable' })
          return true
        }
        send(res, 200, await deps.documentCatalogHistory({ subject, principal: claims }))
        return true
      }

      if (pathname === '/internal/runtime/session/create' && req.method === 'POST') {
        const payload = record(JSON.parse(body))
        const header = sessionHeader(payload?.header)
        if (subject.target.kind !== 'project' || header.parentSession !== undefined
          || (payload?.visibility !== undefined
            && payload.visibility !== 'project' && payload.visibility !== 'private')) {
          throw new Error('invalid session creation request')
        }
        const claims = (await currentAssertion(req, subject, true, { allowWebhookDispatch: true }))!
        if (claims.purpose !== undefined && claims.purpose !== 'webhook-dispatch') {
          throw new CollaborationDeniedError('forbidden')
        }
        const membership = await deps.collaboration.projectForUser(subject.target.id, claims.user.id)
        if (membership === null || membership.mode !== 'rw'
          || await internalUserId(deps.context.pool, subject.organizationId, claims.user.id) === null) {
          throw new CollaborationDeniedError('forbidden')
        }
        send(res, 200, {
          authorization: deps.principals.issueSessionCreation({
            creatorUserId: claims.user.id,
            runtime: { ...subject.target, kind: 'project', generation: subject.generation },
            header,
            visibility: (payload?.visibility ?? 'project') as 'project' | 'private',
          }),
        })
        return true
      }

      if (pathname === '/internal/runtime/session/draft/reserve' && req.method === 'POST') {
        const repository = conversations(subject)
        if (repository.reserveDraft === undefined) {
          send(res, 503, { error: 'draft-reservation-unavailable' })
          return true
        }
        const payload = record(JSON.parse(body))
        if (typeof payload?.draftId !== 'string' || payload.draftId.length === 0 || payload.draftId.length > 256
          || typeof payload.sessionId !== 'string' || payload.sessionId.length === 0 || payload.sessionId.length > 256
          || typeof payload.cwd !== 'string' || payload.cwd.length === 0 || payload.cwd.length > 4096
          || (payload.visibility !== 'personal' && payload.visibility !== 'project' && payload.visibility !== 'private')
          || (payload.agentPreset !== undefined && (typeof payload.agentPreset !== 'string' || payload.agentPreset.length > 256))
          || (payload.sshTarget !== undefined && !safeInteger(payload.sshTarget, 1))) {
          throw new Error('invalid draft reservation request')
        }
        const claims = (await currentAssertion(req, subject, true))!
        const visibility = payload.visibility as 'personal' | 'project' | 'private'
        let userId: string | undefined
        let projectId: string | undefined
        if (subject.target.kind === 'user') {
          if (visibility !== 'personal' || subject.userInternalId === undefined || claims.scope.kind !== 'personal') {
            throw new CollaborationDeniedError('forbidden')
          }
          userId = subject.userInternalId
        } else {
          if (visibility === 'personal' || subject.projectInternalId === undefined || claims.scope.kind !== 'project') {
            throw new CollaborationDeniedError('forbidden')
          }
          const membership = await deps.collaboration.projectForUser(subject.target.id, claims.user.id)
          if (membership === null || membership.mode !== 'rw') throw new CollaborationDeniedError('forbidden')
          userId = await internalUserId(deps.context.pool, subject.organizationId, claims.user.id) ?? undefined
          if (userId === undefined) throw new CollaborationDeniedError('forbidden')
          projectId = subject.projectInternalId
        }
        const sshTarget = payload.sshTarget as number | undefined
        if (subject.target.runtimeId === undefined) throw new CollaborationDeniedError('forbidden')
        const reservation: ConversationDraftReservation = await repository.reserveDraft({
          organizationId: subject.organizationId,
          runtimeId: subject.target.runtimeId,
          scopeKey: draftScopeKey(subject, claims, payload.cwd, visibility, payload.agentPreset as string | undefined, sshTarget),
          draftId: payload.draftId,
          sessionId: payload.sessionId,
          ...(userId === undefined ? {} : { userId }),
          ...(projectId === undefined ? {} : { projectId }),
          cwd: payload.cwd,
          visibility,
          ...(payload.agentPreset === undefined ? {} : { agentPreset: payload.agentPreset }),
          ...(sshTarget === undefined ? {} : { sshTarget }),
        })
        send(res, 200, {
          draftId: reservation.draftId,
          sessionId: reservation.sessionId,
          leaseExpiresAt: reservation.leaseExpiresAt,
          ...(reservation.modelSelection === undefined ? {} : { modelSelection: reservation.modelSelection }),
        })
        return true
      }

      if (draftModelWrite || (pathname === '/internal/runtime/session/draft/recover' && req.method === 'POST')) {
        const payload = record(JSON.parse(body))
        if (typeof payload?.sessionId !== 'string' || payload.sessionId === '' || payload.sessionId.length > 256) {
          throw new Error('invalid draft recovery request')
        }
        const claims = assertionFor(req, deps.principals, subject, true)!
        if (subject.target.kind !== 'project' || subject.projectInternalId === undefined
          || claims.scope.kind !== 'project' || claims.scope.mode !== 'rw') {
          throw new CollaborationDeniedError('forbidden')
        }
        const repository = conversations(subject)
        const userId = await internalUserId(deps.context.pool, subject.organizationId, claims.user.id)
        if (userId === null) throw new CollaborationDeniedError('forbidden')
        if (draftModelWrite) {
          const selection = draftModelSelectionSchema.safeParse(payload.selection)
          if (typeof payload.draftId !== 'string' || payload.draftId === '' || payload.draftId.length > 256 || !selection.success) {
            throw new ExecutionIdentityError(400, 'invalid draft model selection')
          }
          if (repository.saveReservedProjectDraftModel === undefined) {
            send(res, 503, { error: 'draft-reservation-unavailable' })
            return true
          }
          const saved = await repository.saveReservedProjectDraftModel({
            sessionId: payload.sessionId, draftId: payload.draftId, projectId: subject.projectInternalId, userId,
            nodeId: deps.context.nodeId, generation: subject.generation, selection: selection.data,
          })
          if (!saved) throw new CollaborationDeniedError('conversation-not-found')
          send(res, 200, { saved: true })
          return true
        }
        if (repository.readReservedProjectDraft === undefined) {
          send(res, 503, { error: 'draft-reservation-unavailable' })
          return true
        }
        const draft = await repository.readReservedProjectDraft(payload.sessionId, subject.projectInternalId, userId)
        if (draft === undefined) throw new CollaborationDeniedError('conversation-not-found')
        // Qualify publication after the storage read. A former generation or placement cannot recover a draft.
        const [live, membership] = await Promise.all([
          authenticate(req, false, false, true),
          deps.collaboration.projectForUser(subject.target.id, claims.user.id),
        ])
        if (live === null || live.organizationId !== subject.organizationId
          || live.target.runtimeId !== subject.target.runtimeId || live.generation !== subject.generation
          || live.projectInternalId !== subject.projectInternalId || !isDeepStrictEqual(live.contentBinding, subject.contentBinding)) {
          send(res, 401, { error: 'invalid-runtime-token' })
          return true
        }
        if (membership?.mode !== 'rw') throw new CollaborationDeniedError('forbidden')
        assertionFor(req, deps.principals, live, true)
        res.setHeader('cache-control', 'no-store')
        send(res, 200, draft)
        return true
      }

      if ((pathname === '/internal/runtime/session/draft/heartbeat'
        || pathname === '/internal/runtime/session/draft/release') && req.method === 'POST') {
        const repository = conversations(subject)
        if (repository.heartbeatDraftForOwner === undefined
          || repository.releaseDraftForOwner === undefined) {
          send(res, 503, { error: 'draft-reservation-unavailable' })
          return true
        }
        const payload = record(JSON.parse(body))
        if (typeof payload?.draftId !== 'string' || payload.draftId.length === 0
          || typeof payload.sessionId !== 'string' || payload.sessionId.length === 0) {
          throw new Error('invalid draft reservation lifecycle request')
        }
        const claims = (await currentAssertion(req, subject, pathname.endsWith('/heartbeat')))
        let userId: string | undefined
        let projectId: string | undefined
        if (subject.target.kind === 'user') {
          if (subject.userInternalId === undefined
            || (claims !== undefined && claims.scope.kind !== 'personal')) {
            throw new CollaborationDeniedError('forbidden')
          }
          userId = subject.userInternalId
        } else {
          if (subject.projectInternalId === undefined
            || (claims !== undefined && claims.scope.kind !== 'project')) {
            throw new CollaborationDeniedError('forbidden')
          }
          if (claims !== undefined) {
            const membership = await deps.collaboration.projectForUser(subject.target.id, claims.user.id)
            if (membership === null || membership.mode !== 'rw') throw new CollaborationDeniedError('forbidden')
          }
          projectId = subject.projectInternalId
        }
        const input = {
          organizationId: subject.organizationId,
          draftId: payload.draftId,
          sessionId: payload.sessionId,
          ...(userId === undefined ? {} : { userId }),
          ...(projectId === undefined ? {} : { projectId }),
        }
        if (pathname.endsWith('/heartbeat')) {
          const renewed = await repository.heartbeatDraftForOwner(input)
          send(res, 200, { renewed })
        } else {
          await repository.releaseDraftForOwner(input)
          send(res, 200, { released: true })
        }
        return true
      }

      if (pathname === '/internal/runtime/archive/pending' && req.method === 'GET') {
        if (deps.archives === undefined) { send(res, 503, { error: 'conversation-archive-unavailable' }); return true }
        send(res, 200, { pending: await (deps.archives.forCredential?.(subject) ?? deps.archives).hasPendingCommands(subject.target) })
        return true
      }

      if (pathname === '/internal/runtime/archive/snapshot' && req.method === 'POST') {
        if (deps.archives === undefined) {
          send(res, 503, { error: 'conversation-archive-unavailable' })
          return true
        }
        const payload = record(JSON.parse(body))
        const revision = payload?.revision
        const ids = payload?.archivedSessionIds
        const sessions = payload?.sessions
        const searchPayload = payload?.search
        if (!safeInteger(revision) || revision < 0 || !Array.isArray(ids)
          || ids.length > MAX_ARCHIVE_SESSION_IDS
          || new Set(ids).size !== ids.length
          || !ids.every(id => typeof id === 'string' && id !== '' && id.length <= 512)
          || !Array.isArray(sessions) || sessions.length > 5000
          || (searchPayload !== undefined && (!Array.isArray(searchPayload) || searchPayload.length > MAX_ARCHIVE_SEARCH_ROWS))) {
          throw new Error('invalid archive snapshot')
        }
        const sessionIds = new Set<string>()
        let searchBytes = 0
        const snapshot = {
          runtime: subject.target,
          revision,
          archivedSessionIds: ids as string[],
          sessions: sessions.map(value => {
            const item = record(value)
            const header = record(item?.header)
            const workspace = record(item?.workspace)
            if (typeof item?.sessionId !== 'string' || item.sessionId === '' || item.sessionId.length > 512
              || sessionIds.has(item.sessionId) || header === undefined
              || (item.rootSessionId !== undefined && (typeof item.rootSessionId !== 'string' || item.rootSessionId === '' || item.rootSessionId.length > 512))
              || (item.messageCount !== undefined && (!safeInteger(item.messageCount) || item.messageCount > 1_000_000))
              || (item.rootMessageCount !== undefined && !safeInteger(item.rootMessageCount))
              || (item.title !== undefined && !boundedOptionalString(item.title, MAX_ARCHIVE_TEXT_BYTES))
              || (header.createdAt !== undefined && !safeInteger(header.createdAt))
              || !boundedOptionalString(header.cwd, 4096)
              || (header.parentSession !== undefined && (typeof header.parentSession !== 'string' || header.parentSession === '' || header.parentSession.length > 512))
              || !boundedOptionalString(header.agentPreset, 256)
              || (header.draft !== undefined && typeof header.draft !== 'boolean')
              || (workspace !== undefined && (typeof workspace.path !== 'string' || workspace.path === '' || Buffer.byteLength(workspace.path, 'utf8') > 4096
                || typeof workspace.title !== 'string' || workspace.title === '' || Buffer.byteLength(workspace.title, 'utf8') > MAX_ARCHIVE_TEXT_BYTES
                || !safeInteger(workspace.position))) ) {
              throw new Error('invalid archive session snapshot')
            }
            sessionIds.add(item.sessionId)
            return {
              sessionId: item.sessionId,
              ...(typeof item.rootSessionId === 'string' && item.rootSessionId !== '' ? { rootSessionId: item.rootSessionId } : {}),
              header: {
                ...(typeof header.createdAt === 'number' ? { createdAt: header.createdAt } : {}),
                ...(typeof header.cwd === 'string' ? { cwd: header.cwd } : {}),
                ...(typeof header.parentSession === 'string' ? { parentSession: header.parentSession } : {}),
                ...(typeof header.agentPreset === 'string' ? { agentPreset: header.agentPreset } : {}),
                ...(typeof header.draft === 'boolean' ? { draft: header.draft } : {}),
              },
              ...(typeof item.title === 'string' && item.title !== '' ? { title: item.title } : {}),
              ...(safeInteger(item.messageCount) ? { messageCount: item.messageCount } : {}),
              ...(safeInteger(item.rootMessageCount) ? { rootMessageCount: item.rootMessageCount } : {}),
              ...(workspace === undefined ? {} : {
                workspace: {
                  path: workspace.path as string,
                  title: workspace.title as string,
                  position: workspace.position as number,
                },
              }),
            }
          }),
          ...(searchPayload === undefined ? {} : {
            search: searchPayload.map((candidate) => {
              const item = record(candidate)
              if (item === undefined || typeof item.sessionId !== 'string' || !sessionIds.has(item.sessionId)
                || !safeInteger(item.seq) || typeof item.role !== 'string'
                || (item.role !== 'user' && item.role !== 'assistant')
                || typeof item.content !== 'string' || Buffer.byteLength(item.content, 'utf8') > MAX_ARCHIVE_TEXT_BYTES
                || !safeInteger(item.occurredAt)) {
                throw new Error('invalid archive search row')
              }
              searchBytes += Buffer.byteLength(item.content, 'utf8')
              if (searchBytes > MAX_ARCHIVE_SEARCH_TOTAL_BYTES) throw new Error('archive search payload is too large')
              return {
                sessionId: item.sessionId,
                seq: item.seq,
                role: item.role,
                content: item.content,
                occurredAt: item.occurredAt,
              }
            }),
          }),
        } satisfies ConversationArchiveRuntimeSnapshot
        const commands = await (deps.archives.forCredential?.(subject) ?? deps.archives).syncRuntimeSnapshot(snapshot, subject.target)
        send(res, 200, { commands })
        return true
      }

      if (pathname === '/internal/runtime/archive/ack' && req.method === 'POST') {
        if (deps.archives === undefined) {
          send(res, 503, { error: 'conversation-archive-unavailable' })
          return true
        }
        const payload = record(JSON.parse(body))
        if (typeof payload?.commandId !== 'string' || !safeInteger(payload.revision) || payload.revision < 0
          || (payload.error !== undefined && typeof payload.error !== 'string')) {
          throw new Error('invalid archive acknowledgement')
        }
        const acknowledged = await (deps.archives.forCredential?.(subject) ?? deps.archives).acknowledgeCommand(payload.commandId, payload.revision, payload.error as string | undefined, subject.target)
        if (!acknowledged) { send(res, 409, { error: 'archive-command-not-acknowledged' }); return true }
        send(res, 200, { acknowledged: true })
        return true
      }

      if (pathname === '/internal/runtime/session/append' && req.method === 'POST') {
        const repository = conversations(subject)
        const payload = record(JSON.parse(body))
        if (typeof payload?.sessionId !== 'string' || typeof payload.batchId !== 'string') {
          throw new Error('invalid append request')
        }
        const header = payload.header === undefined ? undefined : sessionHeader(payload.header)
        const creationAuthorization = payload.creationAuthorization
        if (shutdown !== null && shutdown !== undefined && (header !== undefined || creationAuthorization !== undefined)) {
          send(res, 409, { error: 'runtime-stop-requires-materialized-session' })
          return true
        }
        if ((creationAuthorization !== undefined && (typeof creationAuthorization !== 'string'
          || creationAuthorization === '')) || (header !== undefined && creationAuthorization !== undefined)
          || (header !== undefined && header.id !== payload.sessionId)) {
          throw new Error('invalid append request')
        }
        if (header === undefined && creationAuthorization === undefined
          && await storedHeader(payload.sessionId, subject, requestSignal(req, res)) === undefined) {
          throw new CollaborationDeniedError('conversation-not-found')
        }
        const materialization = creationAuthorization === undefined
          ? (header === undefined ? undefined : await createHeader(req, subject, header, payload.visibility))
          : await creationHeader(creationAuthorization, subject, payload.sessionId)
        const events = conversationEvents(payload.events)
        const result = await repository.append(
          payload.sessionId,
          payload.batchId,
          events,
          materialization,
        )
        if (materialization !== undefined) readCache.invalidate({ runtimeId: sessionScope(subject).runtimeId })
        notifyCommitted(subject, payload.sessionId, events, result)
        send(res, 200, { result })
        return true
      }

      if (pathname === '/internal/runtime/session/migrate' && req.method === 'POST') {
        const repository = conversations(subject)
        // Repositories without body migration keep the compatibility no-op:
        // the Host treats a missing route as "metadata cannot be republished".
        if (repository.migrate === undefined) return false
        const payload = record(JSON.parse(body))
        if (typeof payload?.sessionId !== 'string' || payload.sessionId === ''
          || typeof payload.sourceRevision !== 'string' || payload.sourceRevision === ''
          || typeof payload.migrationId !== 'string' || payload.migrationId === '') {
          throw new Error('invalid migrate request')
        }
        const target = sessionHeader(payload.targetHeader)
        if (target.id !== payload.sessionId) throw new Error('invalid migrate request')
        if (target.version !== sessionFormatCatalog.currentVersion) {
          throw new ConversationReadError('protocol', 'conversation migration target is not this Gateway\'s current format')
        }
        const signal = requestSignal(req, res)
        const header = await storedHeader(payload.sessionId, subject, signal)
        if (header === undefined) throw new CollaborationDeniedError('conversation-not-found')
        const revisionPrefix = revisionFor(subject, '')
        if (!payload.sourceRevision.startsWith(revisionPrefix)) {
          throw new ConversationReadError('protocol', 'conversation migration source revision is not scoped to this runtime')
        }
        const migrated = await repository.migrate(
          payload.sessionId,
          payload.migrationId,
          payload.sourceRevision.slice(revisionPrefix.length),
          target.version,
          migrateSessionBody,
        )
        send(res, 200, {
          result: migrated.status,
          revision: revisionFor(subject, migrated.revision),
          nextSeq: migrated.nextSeq,
          seedLength: migrated.seedLength,
        })
        return true
      }

      if (pathname === '/internal/runtime/session/load' && req.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const value = await stored(sessionId, subject)
        if (value === undefined) throw new CollaborationDeniedError('conversation-not-found')
        send(res, 200, {
          header: runtimeHeader(value.header),
          events: value.events,
          revision: revisionFor(subject, value.revision),
        })
        return true
      }

      if (pathname === '/internal/runtime/session/read-from' && req.method === 'GET') {
        const repository = conversations(subject)
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const fromSeq = Number(url.searchParams.get('fromSeq'))
        if (!safeInteger(fromSeq)) throw new Error('invalid fromSeq')
        const signal = requestSignal(req, res)
        const header = await storedHeader(sessionId, subject, signal)
        if (header === undefined) throw new CollaborationDeniedError('conversation-not-found')
        const events = repository.readFrom !== undefined
          ? await repository.readFrom(sessionId, fromSeq, signal)
          : (await stored(sessionId, subject))?.events.filter(event => event.seq >= fromSeq) ?? []
        validateConversationRange(events, fromSeq)
        send(res, 200, {
          header: runtimeHeader(header),
          events,
        })
        return true
      }

      if (pathname === '/internal/runtime/session/read-event' && req.method === 'GET') {
        const repository = conversations(subject)
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const seq = Number(url.searchParams.get('seq'))
        if (url.searchParams.getAll('seq').length !== 1 || url.searchParams.get('seq') !== String(seq)
          || !safeInteger(seq)) throw new ConversationReadError('protocol', 'invalid conversation event seq')
        if (repository.readEvent === undefined) throw new ConversationReadError('dependency', 'conversation event read is unavailable')
        const value = await repository.readEvent(sessionId, seq, requestSignal(req, res))
        if (value === undefined || value.header.id !== sessionId || !belongsToRuntime(value.header, subject)) {
          throw new CollaborationDeniedError('conversation-not-found')
        }
        const events = value.event === null ? [] : [value.event]
        validateConversationRange(events, seq)
        send(res, 200, { header: runtimeHeader(value.header), events })
        return true
      }

      if ((pathname === '/internal/runtime/session/meta' || pathname === '/internal/runtime/session/revision') && req.method === 'GET') {
        const value = await sessionMetadata(url.searchParams.get('sessionId') ?? '', subject, requestSignal(req, res))
        if (pathname === '/internal/runtime/session/revision') {
          send(res, 200, { revision: value?.revision ?? null })
        } else {
          if (value === undefined) throw new CollaborationDeniedError('conversation-not-found')
          send(res, 200, value)
        }
        return true
      }

      if (pathname === '/internal/runtime/session/index' && req.method === 'GET') {
        const repository = conversations(subject)
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const rawMaxItems = url.searchParams.get('maxItems')
        const maxItems = rawMaxItems === null ? 2_000 : Number(rawMaxItems)
        if (!safeInteger(maxItems) || maxItems < 1 || maxItems > 2_000) {
          throw new ConversationReadError('protocol', 'invalid conversation history index maxItems')
        }
        const signal = requestSignal(req, res)
        const header = await storedHeader(sessionId, subject, signal)
        if (header === undefined) throw new CollaborationDeniedError('conversation-not-found')
        const indexed = repository.readHistoryIndex === undefined
          ? undefined
          : await repository.readHistoryIndex(sessionId, maxItems, signal)
        if (indexed === undefined) {
          // Compatibility repositories without a bounded index retain their
          // existing complete-read fallback; first-party PostgreSQL never
          // reaches this branch.
          const value = await stored(sessionId, subject)
          if (value === undefined) throw new CollaborationDeniedError('conversation-not-found')
          const fallback = conversationHistoryIndexFromEvents(value.events, value.revision, maxItems)
          send(res, 200, {
            header: runtimeHeader(header),
            revision: revisionFor(subject, fallback.revision),
            asOfSeq: fallback.asOfSeq,
            totalTurns: fallback.totalTurns,
            items: fallback.items,
            truncated: fallback.truncated,
          })
          return true
        }
        if (typeof indexed.revision !== 'string' || indexed.revision === '') {
          throw new ConversationReadError('protocol', 'conversation history index revision is invalid')
        }
        validateHistoryIndex(indexed, maxItems)
        send(res, 200, {
          header: runtimeHeader(header),
          revision: revisionFor(subject, indexed.revision),
          asOfSeq: indexed.asOfSeq,
          totalTurns: indexed.totalTurns,
          items: indexed.items,
          truncated: indexed.truncated,
        })
        return true
      }

      if (pathname === '/internal/runtime/session/page' && req.method === 'GET') {
        const repository = conversations(subject)
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const cursor = url.searchParams.get('cursor') ?? undefined
        const directionParam = url.searchParams.get('direction')
        const direction = directionParam === null ? undefined : directionParam
        if (direction !== undefined && direction !== 'older' && direction !== 'newer') {
          throw new ConversationReadError('protocol', 'invalid conversation page direction')
        }
        const parseOptional = (name: string): number | undefined => {
          const raw = url.searchParams.get(name)
          if (raw === null) return undefined
          const value = Number(raw)
          if (!safeInteger(value)) throw new ConversationReadError('protocol', `invalid conversation page ${name}`)
          return value
        }
        const pageRequest: ConversationPageRequest = {
          ...(cursor === undefined ? {} : { cursor }),
          ...(direction === undefined ? {} : { direction }),
          ...(url.searchParams.has('beforeSeq') ? { beforeSeq: parseOptional('beforeSeq') } : {}),
          ...(url.searchParams.has('fromSeq') ? { fromSeq: parseOptional('fromSeq') } : {}),
          ...(url.searchParams.has('maxBytes') ? { maxBytes: parseOptional('maxBytes') } : {}),
          ...(url.searchParams.has('maxEvents') ? { maxEvents: parseOptional('maxEvents') } : {}),
          ...(url.searchParams.has('maxGroups') ? { maxGroups: parseOptional('maxGroups') } : {}),
        }
        const signal = requestSignal(req, res)
        // Authorize from the indexed header before asking a repository for
        // event rows; the post-read check below covers a concurrent ownership
        // change without exposing a foreign page in the response.
        const header = await storedHeader(sessionId, subject, signal)
        if (header === undefined) throw new CollaborationDeniedError('conversation-not-found')
        const page = repository.readPage !== undefined
          ? await repository.readPage(sessionId, pageRequest, signal)
          : await fallbackPage(sessionId, subject, pageRequest, signal)
        if (page === undefined || !belongsToRuntime(page.header, subject) || page.header.id !== header.id) {
          throw new CollaborationDeniedError('conversation-not-found')
        }
        validateConversationRange(page.events, page.startSeq ?? (pageRequest.fromSeq ?? 0))
        send(res, 200, {
          header: runtimeHeader(page.header),
          events: page.events,
          revision: revisionFor(subject, page.revision),
          startSeq: page.startSeq,
          endSeq: page.endSeq,
          hasMore: page.hasMore,
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
          uncompressedBytes: page.uncompressedBytes,
        })
        return true
      }

      if (pathname === '/internal/runtime/session/remove' && req.method === 'POST') {
        const repository = conversations(subject)
        const payload = record(JSON.parse(body))
        const sessionId = payload?.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') throw new Error('invalid session id')
        if (subject.target.kind !== 'project') {
          send(res, 409, { error: 'personal-session-removal-is-runtime-local' })
          return true
        }
        const claims = subject.target.kind === 'project' ? (await currentAssertion(req, subject, true))! : undefined
        if (await storedHeader(sessionId, subject, requestSignal(req, res)) === undefined) {
          throw new CollaborationDeniedError('conversation-not-found')
        }
        if (claims !== undefined
          && !(await collaboration(subject).access(claims.user.id, sessionScope(subject).runtimeId, sessionId, 'manage')).canManage) {
          throw new CollaborationDeniedError('forbidden')
        }
        await repository.removeTree(subject.organizationId, sessionId)
        readCache.invalidate({ runtimeId: sessionScope(subject).runtimeId })
        send(res, 200, { removed: true })
        return true
      }

      if (pathname === '/internal/runtime/session/list' && req.method === 'GET') {
        const repository = conversations(subject)
        const items = await repository.listScoped(catalogScope(subject))
        send(res, 200, { items: items.map(item => wireSnapshot(item, subject)) })
        return true
      }

      if (pathname === '/internal/runtime/session/repair' && req.method === 'POST') {
        const repository = conversations(subject)
        const payload = record(JSON.parse(body))
        if (typeof payload?.sessionId !== 'string' || typeof payload.batchId !== 'string') {
          throw new Error('invalid repair request')
        }
        if (await storedHeader(payload.sessionId, subject, requestSignal(req, res)) === undefined) {
          throw new CollaborationDeniedError('conversation-not-found')
        }
        const closers = conversationEvents(payload.closers)
        if (closers.length > 0) {
          const result = await repository.append(payload.sessionId, payload.batchId, closers)
          notifyCommitted(subject, payload.sessionId, closers, result)
        }
        send(res, 200, { repaired: true })
        return true
      }

      if (pathname === '/internal/runtime/collaboration/authorize' && req.method === 'POST') {
        const claims = (await currentAssertion(req, subject, true))!
        const payload = record(JSON.parse(body))
        if (typeof payload?.sessionId !== 'string'
          || (payload.action !== 'read' && payload.action !== 'write'
            && payload.action !== 'manage' && payload.action !== 'approve')) {
          throw new Error('invalid authorization request')
        }
        const creationAuthorization = payload.creationAuthorization
        if (creationAuthorization !== undefined
          && (typeof creationAuthorization !== 'string' || creationAuthorization === '')) {
          throw new Error('invalid authorization request')
        }
        const share = claims.share
        if (share !== undefined) {
          if (payload.action === 'manage') throw new CollaborationDeniedError('forbidden')
          if (share.mode === 'ro' && payload.action !== 'read') throw new CollaborationDeniedError('forbidden')
        }
        if (subject.target.kind === 'user') {
          const value = await storedHeader(payload.sessionId, subject, requestSignal(req, res))
          if (value === undefined) throw new CollaborationDeniedError('conversation-not-found')
          const rootSessionId = value.rootSessionId ?? value.id
          if (share !== undefined && value.id !== share.sessionId && rootSessionId !== share.sessionId) {
            throw new CollaborationDeniedError('forbidden')
          }
          send(res, 200, {
            access: {
              sessionId: value.id,
              rootSessionId,
              mode: share === undefined ? 'rw' : share.mode,
              canRead: true,
              canWrite: share === undefined || share.mode === 'rw',
              canManage: share === undefined,
            },
          })
          return true
        }
        try {
          const access = await collaboration(subject).access(claims.user.id, sessionScope(subject).runtimeId, payload.sessionId, payload.action)
          if (share !== undefined && access.sessionId !== share.sessionId && access.rootSessionId !== share.sessionId) {
            throw new CollaborationDeniedError('forbidden')
          }
          send(res, 200, {
            access: share === undefined ? access : {
              ...access,
              mode: share.mode,
              canWrite: share.mode === 'rw' && access.canWrite,
              canManage: false,
            },
          })
        } catch (error: unknown) {
          if (share !== undefined || !(error instanceof CollaborationDeniedError && error.code === 'conversation-not-found')
            || creationAuthorization === undefined) throw error
          send(res, 200, {
            access: await creationAccess(
              creationAuthorization,
              subject,
              claims,
              payload.sessionId,
              payload.action,
            ),
          })
        }
        return true
      }

      if (pathname === '/internal/runtime/collaboration/claim-interaction' && req.method === 'POST') {
        const claims = (await currentAssertion(req, subject, true))!
        const payload = record(JSON.parse(body))
        if (subject.target.kind !== 'project' || typeof payload?.sessionId !== 'string'
          || (payload.kind !== 'approval' && payload.kind !== 'question')
          || typeof payload.interactionId !== 'string' || payload.interactionId === '') {
          throw new Error('invalid interaction claim')
        }
        if (claims.share !== undefined) {
          if (claims.share.mode !== 'rw') throw new CollaborationDeniedError('forbidden')
          const access = await collaboration(subject).access(claims.user.id, sessionScope(subject).runtimeId, payload.sessionId, 'approve')
          if (access.sessionId !== claims.share.sessionId && access.rootSessionId !== claims.share.sessionId) {
            throw new CollaborationDeniedError('forbidden')
          }
        }
        send(res, 200, {
          claimed: await collaboration(subject).claimInteraction(
            claims.user.id,
            sessionScope(subject).runtimeId,
            payload.sessionId,
            payload.kind,
            payload.interactionId,
            payload.outcome,
            typeof payload.callId === 'string' ? payload.callId : undefined,
          ),
        })
        return true
      }

      if (pathname === '/internal/runtime/collaboration/readable-input' && req.method === 'POST') {
        const payload = record(JSON.parse(body))
        if (subject.target.kind !== 'project' || !Array.isArray(payload?.sessionIds) || payload.sessionIds.length > READABLE_SESSION_BATCH_SIZE
          || !payload.sessionIds.every(id => typeof id === 'string' && id !== '' && id.length <= 512)) {
          throw new Error('invalid input reference request')
        }
        const { sessionIds, ...receipt } = payload as { sessionIds: string[] } & Record<string, unknown>
        const author = await execution.referenceInputAuthor(subject, receipt)
        send(res, 200, {
          sessionIds: await collaboration(subject).readableSessionIds(author, sessionScope(subject).runtimeId, subject.target.id, sessionIds, subject),
        })
        return true
      }

      if (pathname === '/internal/runtime/collaboration/readable' && req.method === 'POST') {
        const claims = (await currentAssertion(req, subject, true))!
        const payload = record(JSON.parse(body))
        const share = claims.share
        if ((subject.target.kind !== 'project' && share === undefined) || !Array.isArray(payload?.sessionIds)
          || payload.sessionIds.length > MAX_READABLE_SESSION_IDS
          || !payload.sessionIds.every(id => typeof id === 'string' && id !== '' && id.length <= 512)) {
          throw new Error('invalid readable session request')
        }
        if (share !== undefined) {
          // Single-session share containment: only the shared root Session and its subagent descendants are readable.
          const signal = requestSignal(req, res)
          const allowedIds: string[] = []
          const metadata: Record<string, { visibility: 'project' | 'private'; projectId: number }> = {}
          for (const candidate of payload.sessionIds) {
            if (subject.target.kind === 'user') {
              if (candidate === share.sessionId) {
                allowedIds.push(candidate)
                continue
              }
              const header = await storedHeader(candidate, subject, signal)
              if (header !== undefined && (header.id === share.sessionId || header.rootSessionId === share.sessionId)) {
                allowedIds.push(candidate)
              }
              continue
            }
            try {
              const access = await collaboration(subject).access(claims.user.id, sessionScope(subject).runtimeId, candidate, 'read')
              if (access.sessionId === share.sessionId || access.rootSessionId === share.sessionId) {
                allowedIds.push(candidate)
                metadata[candidate] = { visibility: access.visibility, projectId: access.projectId }
              }
            } catch (error: unknown) {
              if (!(error instanceof CollaborationDeniedError)) throw error
            }
          }
          send(res, 200, {
            sessionIds: allowedIds,
            ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
          })
          return true
        }
        const requested = new Set(payload.sessionIds)
        const authorizations = payload.creationAuthorizations === undefined
          ? []
          : payload.creationAuthorizations
        if (!Array.isArray(authorizations) || authorizations.length > payload.sessionIds.length
          || !authorizations.every((candidate) => {
            const entry = record(candidate)
            return typeof entry?.sessionId === 'string' && requested.has(entry.sessionId)
              && typeof entry.authorization === 'string' && entry.authorization !== ''
          })) {
          throw new Error('invalid readable session request')
        }
        // PostgreSQL's array parameter and query planner stay bounded even
        // when a client has a large local session index. Preserve request
        // order in the response while querying fixed-size chunks.
        const readable = new Set<string>()
        const metadata = new Map<string, { visibility: 'project' | 'private'; projectId: number }>()
        const collab = collaboration(subject)
        const runtimeId = sessionScope(subject).runtimeId
        const readMetadata = collab.readableSessionMetadata
        if (readMetadata !== undefined) {
          // Bypass the cache while creation authorizations are in flight so an
          // unmaterialized Session never stores a transient negative entry.
          const revision = authorizations.length === 0 ? liveAccessRevision() : undefined
          const cached = await readCache.resolveReadableSessions(
            revision,
            { organizationId: subject.organizationId, runtimeId, projectId: subject.target.id, userId: claims.user.id },
            payload.sessionIds,
            async (uncachedIds) => {
              const loaded = new Map<string, CachedReadableSession>()
              for (let offset = 0; offset < uncachedIds.length; offset += READABLE_SESSION_BATCH_SIZE) {
                const batch = uncachedIds.slice(offset, offset + READABLE_SESSION_BATCH_SIZE)
                for (const row of await readMetadata.call(collab, claims.user.id, runtimeId, subject.target.id, batch)) {
                  loaded.set(row.sessionId, { visibility: row.visibility, projectId: row.projectId })
                }
              }
              return loaded
            },
          )
          for (const [sessionId, entry] of cached) {
            readable.add(sessionId)
            metadata.set(sessionId, { visibility: entry.visibility, projectId: entry.projectId })
          }
        } else {
          for (let offset = 0; offset < payload.sessionIds.length; offset += READABLE_SESSION_BATCH_SIZE) {
            const batch = payload.sessionIds.slice(offset, offset + READABLE_SESSION_BATCH_SIZE)
            for (const id of await collab.readableSessionIds(claims.user.id, runtimeId, subject.target.id, batch)) {
              readable.add(id)
            }
          }
        }
        for (const candidate of authorizations) {
          const entry = record(candidate)!
          const sessionId = entry.sessionId as string
          if (await storedHeader(sessionId, subject, requestSignal(req, res)) !== undefined) continue
          try {
            const access = await creationAccess(
              entry.authorization as string,
              subject,
              claims,
              sessionId,
              'read',
            )
            readable.add(sessionId)
            if (access.visibility !== undefined && access.projectId !== undefined) {
              metadata.set(sessionId, { visibility: access.visibility, projectId: access.projectId })
            }
          } catch (error: unknown) {
            if (!(error instanceof CollaborationDeniedError
              && (error.code === 'forbidden' || error.code === 'not-member'))) throw error
          }
        }
        send(res, 200, {
          sessionIds: payload.sessionIds.filter(sessionId => readable.has(sessionId)),
          ...(metadata.size === 0 ? {} : { metadata: Object.fromEntries(metadata) }),
        })
        return true
      }

      if (pathname.startsWith('/internal/runtime/desktop/') && req.method === 'POST') {
        if (deps.desktops === undefined) {
          send(res, 503, { error: 'desktop-coordination-unavailable' })
          return true
        }
        const payload = record(JSON.parse(body))
        const action = pathname.slice('/internal/runtime/desktop/'.length)
        const queued = action === 'acquire' || action === 'status' || action === 'cancel'
        const viewed = action === 'view-start' || action === 'view-end'
        const granted = action === 'heartbeat' || action === 'release' || action === 'confirm-stopped' || action === 'stop' || viewed
        if (!queued && !granted) return false
        const address = queued ? 'requestId' : 'grantId'
        const allowed = ['sessionId', 'desktop', 'ownerSessionIds', 'scopeId', address,
          ...action === 'heartbeat' ? ['active'] : [], ...action === 'view-end' ? ['userId', 'frames'] : []]
        if (payload === undefined || Object.keys(payload).some(key => !allowed.includes(key))
          || typeof payload[address] !== 'string' || payload[address].length === 0 || payload[address].length > 256
          || (payload.active !== undefined && typeof payload.active !== 'boolean')
          || (action === 'view-end' && [payload.userId, payload.frames].some(value => !Number.isSafeInteger(value) || (value as number) < 1))) {
          throw new ExecutionIdentityError(400, 'invalid desktop coordination request')
        }
        const identity = { sessionId: payload.sessionId, desktop: payload.desktop, ownerSessionIds: payload.ownerSessionIds, ...(payload.scopeId === undefined ? {} : { scopeId: payload.scopeId }) }
        const holder = await execution.desktopHolder(subject, identity)
        const resource = { node: deps.context.nodeId, desktop: payload.desktop as string }
        const needsAccess = action === 'acquire' || action === 'status' || action === 'heartbeat'
        // Requesting or waiting for the desktop counts as use; holding it without an operation does not.
        if (needsAccess) await execution.authorizeDesktop(subject, deps.context.nodeId, identity, queued || payload.active === true)
        res.setHeader('cache-control', 'no-store')
        if (queued) {
          const input = { ...resource, requestId: payload.requestId as string, runId: holder.runId }
          if (action === 'acquire') send(res, 200, await deps.desktops.acquire(holder, input))
          else if (action === 'status') send(res, 200, await deps.desktops.status(holder, input))
          else send(res, 200, { cancelled: await deps.desktops.cancel(holder, input) })
        } else {
          const grantId = payload.grantId as string
          if (action === 'heartbeat') send(res, 200, { status: await deps.desktops.heartbeat(holder, grantId, holder.runId, resource) })
          else if (action === 'view-start') {
            const viewer = (await currentAssertion(req, subject, true))!
            if (viewer.share !== undefined) throw new ExecutionIdentityError(403, 'shared sessions cannot view desktop frames')
            const access = await execution.desktopConfirmation(subject, viewer, deps.context.nodeId, { sessionId: holder.runId, desktop: payload.desktop })
            if (!access.eligible || !access.confirmed) throw new ExecutionIdentityError(403, 'desktop frames require a current application')
            await deps.desktops.recordView(holder, grantId, { userId: viewer.user.id, phase: 'start' }, holder.runId)
            send(res, 200, { recorded: true })
          } else if (action === 'view-end') {
            await deps.desktops.recordView(holder, grantId,
              { userId: payload.userId as number, phase: 'end', frames: payload.frames as number }, holder.runId)
            send(res, 200, { recorded: true })
          }
          else if (action === 'stop') {
            await deps.desktops.stop(holder, grantId, holder.runId, resource)
            send(res, 200, { stopping: true })
          } else if (action === 'release') {
            await deps.desktops.release(holder, grantId, holder.runId, resource)
            send(res, 200, { released: true })
          } else {
            await deps.desktops.confirmStopped(holder, grantId, holder.runId, resource)
            send(res, 200, { confirmed: true })
          }
        }
        return true
      }

      return false
    } catch (error) {
      if (executionWrite?.fromCandidate && await authenticate(req, false, false, true) === null) {
        send(res, 401, { error: 'invalid-runtime-token' })
        return true
      }
      if (error instanceof ProjectDecisionError || error instanceof PeerBackupError) {
        send(res, error.status, { error: error.code })
        return true
      }
      if (error instanceof NodeContentUnavailable) {
        send(res, error.status, { error: error.code, message: error.message })
        return true
      }
      if (error instanceof StreamPrincipalRequestError) {
        send(res, 400, { error: error.code })
        return true
      }
      if (error instanceof ExecutionIdentityError) {
        const code = error.status === 403 ? 'execution-forbidden' : error.status === 404 ? 'execution-not-found'
          : error.status === 409 ? 'execution-conflict' : error.status === 503 ? 'execution-writes-unavailable' : 'invalid-execution-request'
        send(res, error.status, { error: error.reason ?? code, message: error.message })
        return true
      }
      if (error instanceof NodeResourceBudgetError) {
        res.setHeader('cache-control', 'no-store')
        send(res, error.status, { error: `resource-${error.reason}` })
        return true
      }
      if (error instanceof DocumentCatalogError) {
        send(res, error.status, { error: error.code, message: error.message })
        return true
      }
      if (error instanceof DocumentTransferError) {
        send(res, error.status, { error: error.code, message: error.message })
        return true
      }
      if (error instanceof ConversationReadError) {
        const status = error.code === 'too-large' ? 413 : error.code === 'protocol' ? 400
          : error.code === 'aborted' ? 499 : error.code === 'timeout' ? 504 : 503
        send(res, status, { error: `conversation-${error.code}`, code: error.code, message: error.message })
        return true
      }
      if (error instanceof CollaborationDeniedError) {
        const status = error.code === 'conversation-not-found' ? 404
          : error.code === 'visibility-locked' ? 409 : 403
        send(res, status, { error: error.code })
        return true
      }
      if (error instanceof RemoteDesktopServiceError) {
        send(res, error.status, { error: error.message })
        return true
      }
      if (error instanceof BrowserProfileError) {
        send(res, error.status, { error: error.code, message: error.message })
        return true
      }
      if (error instanceof DesktopCoordinationError) {
        const status = error.code === 'not-found' ? 404 : error.code === 'forbidden' ? 403
          : error.code === 'queue-full' ? 429 : 409
        send(res, status, { error: `desktop-${error.code}`, code: error.code, message: error.message })
        return true
      }
      if (error instanceof SshTargetError) {
        send(res, error.status, { error: error.message, message: error.message })
        return true
      }
      if (error instanceof PluginStateError) {
        send(res, error.status, { error: error.message })
        return true
      }
      if (error instanceof StewardQueryError) {
        send(res, error.status, { error: error.code, message: error.message })
        return true
      }
      if (error instanceof SyntaxError || (error instanceof Error && error.message.startsWith('invalid '))) {
        send(res, 400, { error: error instanceof Error ? error.message : 'invalid request' })
        return true
      }
      throw error
    } finally {
      // A route may create more than one request signal while checking
      // metadata and ACLs. Dispose all listeners once the route has returned,
      // including error and cancellation paths.
      disposeRequestSignals(res)
    }
  }
  handler.defersPersonalExecutionWrite = (subject, pathname, method, activeModelCheck) => {
    if (deps.executionWriteEpoch === undefined || subject.target.runtimeId === undefined) return false
    if (!isPersonalExecutionWriteRequest(pathname, method, activeModelCheck)) return false
    if (pathname === RUNTIME_MODEL_CREDENTIAL_PATH) {
      if (deps.governance.resolveRuntimeCredential !== undefined) return true
      return subject.target.kind === 'user' && subject.contentBinding === undefined
        && deps.governance.resolvePersonalRuntimeCredential !== undefined
    }
    return subject.target.kind === 'user' && subject.contentBinding === undefined
  }
  if (deps.documentStore === undefined) return handler
  if (deps.accessMonitor === undefined) throw new Error('Runtime document backend requires a document access monitor.')
  return Object.assign(handler, { stream: createRuntimeDocumentStoreStream({
    authenticate: request => authenticate(request, false), execution, serve: deps.documentStore, accessMonitor: deps.accessMonitor,
    principal: async (request, subject, allowDocumentAdmin) => (await currentAssertion(request, subject, true, { allowDocumentAdmin }))!,
  }) })
}
