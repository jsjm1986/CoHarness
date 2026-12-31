/** Gateway broker for copying document snapshots between authorized personal and project scopes. */

import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename } from 'node:path'
import { Readable } from 'node:stream'
import { decodeUserDocIdentity, type UserDocIdentity } from '@deepseek-ai/dsh-userdoc'
import { USERDOC_IDENTITY_HEADER } from '@deepseek-ai/dsh-host-userdoc-http'
import type { UserRow } from './auth.ts'
import type { GatewayPrincipalClaims, GatewayPrincipalSigner } from './principal.ts'
import { PRINCIPAL_HEADER } from './principal.ts'
import type {
  GatewayAuditService,
  GatewayCollaborationService,
  GatewayInstanceService,
  GatewayProjectService,
  GatewayUserService,
} from './services.ts'
import { RuntimeLeaseUnavailableError, type ProjectRuntime, type RuntimeTarget, type RuntimeEndpoint } from './instances.ts'
import type { RuntimeCredentialSubject } from './runtime-api.ts'
import type { PostgresDocumentCatalogService } from './postgres/document-catalog-service.ts'
import { RuntimeCatalogError, type RuntimeId, type RuntimeNodeId } from './runtime-catalog.ts'
import { readResponseJson, ResponseBodyTooLargeError } from './response-budget.ts'

/** Authenticated document actor; browser copies do not carry execution authority. */
type DocumentTransferPrincipal = Pick<GatewayPrincipalClaims, 'user' | 'scope' | 'organization'>
  & Partial<Pick<GatewayPrincipalClaims, 'runtime'>>
type DocumentTransferSubject = Pick<RuntimeCredentialSubject, 'organizationId' | 'target'>

const MAX_TRANSFER_FILES = 50
const MAX_DOCUMENT_ID_BYTES = 4096
const TRANSFER_PLAN_TTL_MS = 300_000
/** Upper bound for a target's asynchronous checksum/publication phase. */
const TRANSFER_VERIFY_MAX_WAIT_MS = TRANSFER_PLAN_TTL_MS
const DEFAULT_MAX_TRANSFER_PLANS = 10_000
const DEFAULT_MAX_TRANSFER_PLAN_BYTES = 128 * 1024 * 1024
const DEFAULT_MAX_TRANSFER_PLANS_PER_ORGANIZATION = 2_000
const DEFAULT_MAX_TRANSFER_PLAN_BYTES_PER_ORGANIZATION = 32 * 1024 * 1024
const DEFAULT_MAX_TRANSFER_PLANS_PER_ACTOR = 100
const DEFAULT_MAX_TRANSFER_PLAN_BYTES_PER_ACTOR = 8 * 1024 * 1024
const DEFAULT_TRANSFER_RESPONSE_LIMIT_BYTES = 64 * 1024 * 1024
/** Default deadline for metadata operations forwarded to a document runtime. */
const DEFAULT_DOCUMENT_SCOPE_TIMEOUT_MS = 30_000
/** Largest delay accepted by Node's timer-backed AbortSignal helper. */
const MAX_DOCUMENT_TIMEOUT_MS = 2_147_483_647
/** Bound one buffered transfer chunk even when a runtime advertises a bad value. */
const MAX_TRANSFER_CHUNK_BYTES = 64 * 1024 * 1024
/** Public Gateway path for resumable uploads into a non-current scope. */
export const DOCUMENT_TRANSFER_UPLOADS_PATH = '/api/documents/transfer/uploads'

interface TransferPlanRecord {
  readonly organization: string
  readonly actorId: number
  readonly source: DocumentTransferScope
  readonly target: DocumentTransferScope
  readonly targets?: readonly DocumentTransferScope[]
  readonly directory?: string
  readonly documents: readonly DocumentTransferSelection[]
  readonly expiresAt: number
  /** Approximate UTF-8 bytes retained by this plan's durable request fields. */
  readonly bytes: number
}

interface TransferPlanBucket {
  count: number
  bytes: number
}

const transferPlans = new Map<string, TransferPlanRecord>()
const transferPlanOrganizations = new Map<string, TransferPlanBucket>()
const transferPlanActors = new Map<string, TransferPlanBucket>()
let transferPlanBytesTotal = 0
let transferPlanCleanupTimer: ReturnType<typeof setTimeout> | undefined

/** Optional admission limits for process-local transfer-plan retention. */
export interface DocumentTransferPlanLimits {
  /** Maximum plans retained in this Gateway process. */
  readonly maxPlans?: number
  /** Maximum serialized plan bytes retained in this Gateway process. */
  readonly maxBytes?: number
  /** Maximum plans retained for one organization. */
  readonly maxPlansPerOrganization?: number
  /** Maximum serialized plan bytes retained for one organization. */
  readonly maxBytesPerOrganization?: number
  /** Maximum plans retained for one actor within one organization. */
  readonly maxPlansPerActor?: number
  /** Maximum serialized plan bytes retained for one actor within one organization. */
  readonly maxBytesPerActor?: number
}

interface ResolvedDocumentTransferPlanLimits {
  readonly maxPlans: number
  readonly maxBytes: number
  readonly maxPlansPerOrganization: number
  readonly maxBytesPerOrganization: number
  readonly maxPlansPerActor: number
  readonly maxBytesPerActor: number
}

function positivePlanLimit(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new RangeError(`${label} must be a positive safe integer`)
  }
  return resolved
}

function resolvePlanLimits(limits: DocumentTransferPlanLimits | undefined): ResolvedDocumentTransferPlanLimits {
  return {
    maxPlans: positivePlanLimit(limits?.maxPlans, DEFAULT_MAX_TRANSFER_PLANS, 'transfer plan maxPlans'),
    maxBytes: positivePlanLimit(limits?.maxBytes, DEFAULT_MAX_TRANSFER_PLAN_BYTES, 'transfer plan maxBytes'),
    maxPlansPerOrganization: positivePlanLimit(
      limits?.maxPlansPerOrganization,
      DEFAULT_MAX_TRANSFER_PLANS_PER_ORGANIZATION,
      'transfer plan maxPlansPerOrganization',
    ),
    maxBytesPerOrganization: positivePlanLimit(
      limits?.maxBytesPerOrganization,
      DEFAULT_MAX_TRANSFER_PLAN_BYTES_PER_ORGANIZATION,
      'transfer plan maxBytesPerOrganization',
    ),
    maxPlansPerActor: positivePlanLimit(
      limits?.maxPlansPerActor,
      DEFAULT_MAX_TRANSFER_PLANS_PER_ACTOR,
      'transfer plan maxPlansPerActor',
    ),
    maxBytesPerActor: positivePlanLimit(
      limits?.maxBytesPerActor,
      DEFAULT_MAX_TRANSFER_PLAN_BYTES_PER_ACTOR,
      'transfer plan maxBytesPerActor',
    ),
  }
}

function actorPlanKey(organization: string, actorId: number): string {
  return `${organization.length}:${organization}:${String(actorId)}`
}

function adjustPlanBucket(
  buckets: Map<string, TransferPlanBucket>,
  key: string,
  countDelta: number,
  bytesDelta: number,
): void {
  const prior = buckets.get(key)
  const count = (prior?.count ?? 0) + countDelta
  const bytes = (prior?.bytes ?? 0) + bytesDelta
  if (count <= 0 || bytes <= 0) buckets.delete(key)
  else buckets.set(key, { count, bytes })
}

function retainTransferPlan(id: string, plan: TransferPlanRecord): void {
  transferPlans.set(id, plan)
  transferPlanBytesTotal += plan.bytes
  adjustPlanBucket(transferPlanOrganizations, plan.organization, 1, plan.bytes)
  adjustPlanBucket(transferPlanActors, actorPlanKey(plan.organization, plan.actorId), 1, plan.bytes)
}

function releaseTransferPlan(id: string): TransferPlanRecord | undefined {
  const plan = transferPlans.get(id)
  if (plan === undefined) return undefined
  transferPlans.delete(id)
  transferPlanBytesTotal = Math.max(0, transferPlanBytesTotal - plan.bytes)
  adjustPlanBucket(transferPlanOrganizations, plan.organization, -1, -plan.bytes)
  adjustPlanBucket(transferPlanActors, actorPlanKey(plan.organization, plan.actorId), -1, -plan.bytes)
  return plan
}

function pruneTransferPlans(now = Date.now()): void {
  for (const [id, record] of transferPlans) {
    if (record.expiresAt <= now) releaseTransferPlan(id)
  }
}

function scheduleTransferPlanCleanup(): void {
  if (transferPlanCleanupTimer !== undefined) return
  let nextExpiry: number | undefined
  for (const record of transferPlans.values()) {
    nextExpiry = nextExpiry === undefined ? record.expiresAt : Math.min(nextExpiry, record.expiresAt)
  }
  if (nextExpiry === undefined) return
  const delay = Math.max(0, nextExpiry - Date.now())
  transferPlanCleanupTimer = setTimeout(() => {
    transferPlanCleanupTimer = undefined
    pruneTransferPlans()
    scheduleTransferPlanCleanup()
  }, delay)
  transferPlanCleanupTimer.unref?.()
}

/** Versioned scope selector accepted by the document transfer endpoint. */
export type DocumentTransferScope = (
  | { readonly kind: 'personal' }
  | { readonly kind: 'project'; readonly projectId: number }
) & { readonly runtimeId?: RuntimeId; readonly nodeId?: RuntimeNodeId }

/** One source document selected for a snapshot copy. */
export interface DocumentTransferSelection {
  readonly docId: string
}

/** Validated transfer request after JSON decoding. */
export interface DocumentTransferRequest {
  readonly version: 1
  readonly planId?: string
  readonly source: DocumentTransferScope
  readonly target: DocumentTransferScope
  /** Administrator-only fan-out targets; absent for the ordinary one-target form. */
  readonly targets?: readonly DocumentTransferScope[]
  /** Raw Session ID used only when copying for an addressed conversation. */
  readonly targetSessionId?: string
  readonly directory?: string
  readonly documents: readonly DocumentTransferSelection[]
}

/** Safe target metadata returned after one document is copied. */
export interface DocumentTransferTargetRef {
  readonly docId: string
  readonly name: string
  readonly bytes: number
  readonly mediaType: string
  readonly modifiedAt: number
  readonly identity?: UserDocIdentity
}

/** Per-file transfer outcome; a failed item never prevents later items from running. */
export type DocumentTransferItem =
  | {
    readonly status: 'copied'
    /** The bytes exist on the destination, but the catalog or audit receipt could not be confirmed. */
    readonly historyUnconfirmed?: true
    readonly source: { readonly name: string; readonly bytes: number; readonly mediaType: string }
    readonly target: DocumentTransferTargetRef
  }
  | {
    readonly status: 'failed'
    readonly source: { readonly name: string }
    readonly error: { readonly code: string; readonly message: string }
  }

/** Safe source/target label shown to a browser; ids and host paths stay out of this value. */
export interface DocumentTransferScopeSummary {
  readonly kind: 'personal' | 'project'
  readonly label: string
}

/** Versioned transfer response returned to the current runtime and browser client. */
export interface DocumentTransferResponse {
  readonly version: 1
  readonly transferId: string
  readonly source: DocumentTransferScopeSummary
  readonly target: DocumentTransferScopeSummary
  readonly items: readonly DocumentTransferItem[]
  /** Per-target results for an administrator fan-out operation. */
  readonly targets?: readonly {
    readonly transferId: string
    readonly target: DocumentTransferScopeSummary
    readonly items: readonly DocumentTransferItem[]
  }[]
}

/** Safe scope capability returned before a copy is started. */
export interface DocumentTransferCapability {
  readonly scope: DocumentTransferScope
  readonly label: string
  readonly canRead: boolean
  readonly canWrite: boolean
}

/** Versioned capabilities response for the active runtime principal. */
export interface DocumentTransferCapabilities {
  readonly version: 1
  readonly current: DocumentTransferScopeSummary
  readonly targets: readonly DocumentTransferCapability[]
}

/** Stable refusal raised by the broker before or during a transfer. */
export class DocumentTransferError extends Error {
  /** @param code - stable wire code. @param status - HTTP status for the runtime endpoint. */
  constructor(readonly code: string, readonly status: number, message: string) {
    super(message)
    this.name = 'DocumentTransferError'
  }
}

/** Runtime callback shape consumed by `createRuntimeApiHandler`. */
export interface RuntimeDocumentTransferHandler {
  (input: {
    readonly request: IncomingMessage
    readonly subject: DocumentTransferSubject
    readonly principal: DocumentTransferPrincipal
    readonly payload: unknown
    readonly signal: AbortSignal
  }): Promise<DocumentTransferResponse>
}

/** Runtime callback shape for the capability endpoint. */
export interface RuntimeDocumentTransferCapabilitiesHandler {
  (input: {
    readonly subject: DocumentTransferSubject
    readonly principal: DocumentTransferPrincipal
    /** Aborts when the loopback caller disconnects. */
    readonly signal?: AbortSignal
  }): Promise<DocumentTransferCapabilities>
}

/** Runtime callback shape for an authorized alternate-scope listing. */
export interface RuntimeDocumentTransferListHandler {
  (input: {
    readonly subject: DocumentTransferSubject
    readonly principal: DocumentTransferPrincipal
    readonly payload: unknown
    /** Aborts when the loopback caller disconnects. */
    readonly signal?: AbortSignal
  }): Promise<DocumentTransferListResponse>
}

/** Safe metadata returned for one authorized alternate scope. */
export interface DocumentTransferListResponse {
  readonly version: 1
  readonly scope: DocumentTransferScopeSummary
  readonly documents: readonly DocumentTransferTargetRef[]
  /** Limits advertised by the selected runtime, when available. */
  readonly limits?: {
    readonly maxFileBytes: number | null
    readonly maxFilesPerMessage: number
    readonly maxMessageBytes: number
    readonly maxInlineTextBytes: number
    readonly upload: {
      readonly protocol: 'resumable-v1'
      readonly chunkBytes: number
      readonly sessionTtlMs: number
      readonly resumable: true
    }
  }
  readonly directoryId?: string
  readonly parentDirectoryId?: string
  readonly directories?: readonly { readonly directoryId: string; readonly name: string }[]
  readonly totalDirectories?: number
  readonly totalDocuments?: number
  readonly nextCursor?: string
}

/** Public Gateway callback for the browser-facing alternate-scope listing. */
export interface GatewayDocumentTransferListHandler {
  (input: {
    readonly user: UserRow
    readonly payload: unknown
    readonly signal: AbortSignal
  }): Promise<DocumentTransferListResponse>
}

/** Public Gateway callback for a target-scope resumable upload request. */
export interface GatewayDocumentTransferUploadHandler {
  (input: {
    /** Authenticated browser account. */
    readonly user: UserRow
    /** Original request stream; chunk bodies are forwarded without buffering. */
    readonly request: IncomingMessage
    /** Public upload pathname, validated by the Gateway server. */
    readonly pathname: string
    /** Target scope parsed from the public query string. */
    readonly scope: DocumentTransferScope
    /** Aborts when the browser disconnects. */
    readonly signal: AbortSignal
  }): Promise<Response>
}

/** Operations exposed by the authenticated full-scope document broker. */
export type GatewayDocumentScopeOperation = 'list' | 'directories' | 'content' | 'trash' | 'restore' | 'purge' | 'folders' | 'move' | 'delete' | 'overview' | 'history'

/** Public Gateway callback for browsing or mutating one authorized scope. */
export interface GatewayDocumentScopeHandler {
  (input: {
    readonly user: UserRow
    readonly request: IncomingMessage
    /** Live client response; a locally served content stream is written into it directly. */
    readonly response?: ServerResponse
    readonly pathname: string
    readonly operation: GatewayDocumentScopeOperation
    readonly scope: DocumentTransferScope
    readonly signal: AbortSignal
  }): Promise<Response | undefined>
}

/** Administrator lifecycle operation forwarded to the catalog row's runtime. */
export interface GatewayDocumentAdminHandler {
  (input: {
    readonly user: UserRow
    readonly scope: DocumentTransferScope
    readonly personalOwnerId?: number
    readonly docId: string
    readonly identity?: { readonly incarnationId: string; readonly revision: number }
    readonly trashId?: string
    readonly action: 'trash' | 'restore' | 'purge'
    readonly signal: AbortSignal
  }): Promise<Response>
}

/** Runtime callback for target-folder metadata in an authorized scope. */
export interface RuntimeDocumentTransferDirectoriesHandler {
  (input: {
    readonly subject: DocumentTransferSubject
    readonly principal: DocumentTransferPrincipal
    readonly payload: unknown
    /** Aborts when the loopback caller disconnects. */
    readonly signal?: AbortSignal
  }): Promise<{
    readonly version: 1
    readonly scope: DocumentTransferScopeSummary
    readonly directories: readonly { readonly directoryId: string; readonly name: string }[]
  }>
}

/** Runtime callback for creating a folder in a writable target scope. */
export interface RuntimeDocumentTransferDirectoryCreateHandler {
  (input: {
    readonly subject: DocumentTransferSubject
    readonly principal: DocumentTransferPrincipal
    readonly payload: unknown
    /** Aborts when the loopback caller disconnects. */
    readonly signal?: AbortSignal
  }): Promise<{ readonly version: 1; readonly scope: DocumentTransferScopeSummary; readonly directory: { readonly directoryId: string; readonly name: string } }>
}

/** Runtime callback for a metadata-only copy plan. */
export interface RuntimeDocumentTransferPlanHandler {
  (input: {
    readonly subject: DocumentTransferSubject
    readonly principal: DocumentTransferPrincipal
    readonly payload: unknown
    /** Aborts when the loopback caller disconnects. */
    readonly signal?: AbortSignal
  }): Promise<{
    readonly version: 1
    readonly planId: string
    readonly source: DocumentTransferScopeSummary
    readonly target: DocumentTransferScopeSummary
    readonly directory?: string
    readonly documents: readonly DocumentTransferTargetRef[]
    readonly expiresAt: number
    readonly targets?: readonly { readonly target: DocumentTransferScopeSummary; readonly documents: readonly DocumentTransferTargetRef[] }[]
  }>
}

/** Dependencies needed to authorize and stream one cross-scope transfer. */
export interface DocumentTransferDependencies {
  readonly instances: Pick<GatewayInstanceService, 'ensureRunning'> & Partial<Pick<GatewayInstanceService, 'operationRef'>>
  readonly users: Pick<GatewayUserService, 'getById'>
  readonly projects: Pick<GatewayProjectService, 'getById'>
  readonly collaboration: Pick<GatewayCollaborationService, 'projectForUser'>
    & Partial<Pick<GatewayCollaborationService, 'projectsForUser'>>
  readonly principals: GatewayPrincipalSigner
  readonly audit?: Pick<GatewayAuditService, 'write'>
  /** Optional metadata catalog; transfer remains functional during catalog maintenance. */
  readonly catalog?: Pick<PostgresDocumentCatalogService, 'recordCopy'>
  /** Maximum bytes retained from one runtime JSON response. */
  readonly maxResponseBytes?: number
  /** Deadline for one forwarded document metadata operation. */
  readonly upstreamTimeoutMs?: number
  /** Optional process, organization, and actor transfer-plan retention limits. */
  readonly transferPlanLimits?: DocumentTransferPlanLimits
  /**
   * Optional filesystem document broker; when present, scope/upload/admin/list
   * operations run against the scope's document root without starting a runtime.
   */
  readonly local?: import('./documents-local.ts').LocalDocumentBroker
  /** Browser data plane: authenticated, node-addressed document requests without Runtime allocation. */
  readonly browser?: {
    authorize(scope: DocumentTransferScope, action: 'read' | 'write'): Promise<ScopeIdentity>
    url(scope: DocumentTransferScope, path: string): string
    headers(signal: AbortSignal): Promise<Headers>
    validateConversation?(scope: DocumentTransferScope, sessionId: string, signal: AbortSignal): Promise<void>
  }
}

interface ScopeIdentity {
  readonly kind: 'personal' | 'project'
  readonly id: number
  readonly label: string
  readonly projectName?: string
  readonly mode?: 'ro' | 'rw'
  readonly runtimeId?: RuntimeId
  readonly nodeId?: RuntimeNodeId
}

interface RuntimeHandle {
  readonly target: RuntimeTarget
  readonly port: number
  readonly generation: number
  readonly scope: ScopeIdentity
}

/** Hold an instance operation lease across all work that uses a runtime. */
async function withRuntimeLeases<T>(
  deps: Pick<DocumentTransferDependencies, 'instances'>,
  runtimes: readonly RuntimeHandle[],
  operation: () => Promise<T>,
): Promise<T> {
  const releases: Array<() => Promise<void>> = []
  try {
    for (const runtime of runtimes) {
      releases.push(await acquireRuntimeLease(deps, runtime))
    }
    return await operation()
  } finally {
    for (const release of releases.reverse()) await release().catch(() => {})
  }
}

/** Acquire one idempotent runtime lease for a request that may stream. */
async function acquireRuntimeLease(
  deps: Pick<DocumentTransferDependencies, 'instances'>,
  runtime: RuntimeHandle,
): Promise<() => Promise<void>> {
  try {
    await deps.instances.operationRef?.(runtime.target, 1, runtime.generation)
  } catch (error) {
    if (error instanceof RuntimeLeaseUnavailableError) {
      throw new DocumentTransferError(
        'COLLABORATION_UNAVAILABLE',
        503,
        'The document runtime is restarting; retry the operation.',
      )
    }
    throw error
  }
  let released = false
  return async () => {
    if (released) return
    released = true
    await deps.instances.operationRef?.(runtime.target, -1, runtime.generation)
  }
}

/** A streamed response could not confirm release of its runtime operation lease. */
export class DocumentLeaseReleaseError extends Error {
  constructor(cause: unknown) {
    super('document runtime lease release failed', { cause })
    this.name = 'DocumentLeaseReleaseError'
  }
}

async function releaseDocumentLease(release: () => Promise<void>): Promise<void> {
  try { await release() } catch (error: unknown) { throw new DocumentLeaseReleaseError(error) }
}

/** Keep a runtime lease until a returned streaming response reaches EOF/cancel. */
async function leaseResponse(response: Response, release: () => Promise<void>): Promise<Response> {
  if (response.body === null) {
    await releaseDocumentLease(release)
    return response
  }
  let finishing: Promise<void> | undefined
  const finish = (): Promise<void> => finishing ??= releaseDocumentLease(release)
  const reader = response.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          await finish()
          controller.close()
        } else {
          controller.enqueue(next.value)
        }
      } catch (error) {
        try { await finish() } catch (failure: unknown) {
          controller.error(failure)
          return
        }
        controller.error(error)
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {})
      await finish()
    },
  })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function validRelativeId(value: unknown, allowEmpty: boolean): value is string {
  if (typeof value !== 'string' || new TextEncoder().encode(value).byteLength > MAX_DOCUMENT_ID_BYTES
    || (!allowEmpty && value === '')) return false
  if (value === '') return allowEmpty
  return value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..'
    && !segment.includes('\\') && !segment.includes('\u0000'))
}

function scope(value: unknown): DocumentTransferScope {
  const candidate = record(value)
  if (candidate?.runtimeId !== undefined && (typeof candidate.runtimeId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(candidate.runtimeId))) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document Runtime identity.')
  }
  const selected = candidate?.runtimeId === undefined ? {} : { runtimeId: candidate.runtimeId as RuntimeId }
  if (candidate?.nodeId !== undefined) {
    if (typeof candidate.nodeId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(candidate.nodeId)) {
      throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document computer identity.')
    }
    Object.assign(selected, { nodeId: candidate.nodeId as RuntimeNodeId })
  }
  if (candidate?.kind === 'personal') return { kind: 'personal', ...selected }
  if (candidate?.kind === 'project' && positiveInteger(candidate.projectId)) {
    return { kind: 'project', projectId: candidate.projectId, ...selected }
  }
  throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document transfer scope.')
}

/** Validate a folder operation without reading document content or starting a Runtime.
 * @param payload - untrusted versioned folder request.
 * @param create - require a destination folder and name for creation.
 * @returns the validated storage scope and folder fields.
 */
export function parseDocumentDirectoryRequest(payload: unknown, create: boolean): {
  scope: DocumentTransferScope; directory: string; name?: string
} {
  const candidate = record(payload)
  if (candidate?.version !== 1 || (candidate.directory !== undefined && !validRelativeId(candidate.directory, true))
    || create && (typeof candidate.name !== 'string' || candidate.name === '' || candidate.name.length > 255
      || /[\\/\u0000-\u001f\u007f]/u.test(candidate.name))) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document directory request.')
  }
  return { scope: scope(candidate.scope), directory: typeof candidate.directory === 'string' ? candidate.directory : '',
    ...(create ? { name: candidate.name as string } : {}) }
}

/**
 * Decode the scope and exact Runtime selection used by browser document routes.
 * @param value - personal or project scope key from the request query.
 * @param runtimeId - optional allocated Runtime UUID; an omitted selection must resolve unambiguously.
 * @returns validated document scope and optional execution identity.
 */
export function parseDocumentScopeKey(value: unknown, runtimeId?: unknown, nodeId?: unknown): DocumentTransferScope {
  if (value === 'personal') return scope({ kind: 'personal', runtimeId, nodeId })
  if (typeof value === 'string' && /^project:[1-9][0-9]*$/u.test(value)) {
    const projectId = Number(value.slice('project:'.length))
    if (Number.isSafeInteger(projectId) && projectId > 0) return scope({ kind: 'project', projectId, runtimeId, nodeId })
  }
  throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document upload scope.')
}

/** Preserve the current signed Runtime when its owner is the requested document scope. */
function scopeForPrincipal(requested: DocumentTransferScope, principal: DocumentTransferPrincipal): DocumentTransferScope {
  if (requested.nodeId !== undefined || requested.runtimeId !== undefined || principal.runtime?.runtimeId === undefined) return requested
  if (requested.kind === 'personal' ? principal.runtime.kind !== 'user' || principal.runtime.id !== principal.user.id
    : principal.runtime.kind !== 'project' || principal.runtime.id !== requested.projectId) return requested
  return { ...requested, runtimeId: principal.runtime.runtimeId }
}

function requestForPrincipal(value: unknown, principal: DocumentTransferPrincipal): DocumentTransferRequest {
  const request = requestValue(value)
  return { ...request, source: scopeForPrincipal(request.source, principal), target: scopeForPrincipal(request.target, principal),
    ...(request.targets === undefined ? {} : { targets: request.targets.map(target => scopeForPrincipal(target, principal)) }) }
}

function requestValue(value: unknown): DocumentTransferRequest {
  const candidate = record(value)
  if (candidate?.version !== 1 || !Array.isArray(candidate.documents)
    || candidate.documents.length === 0 || candidate.documents.length > MAX_TRANSFER_FILES) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document transfer request.')
  }
  const source = scope(candidate.source)
  if (candidate.planId !== undefined && (typeof candidate.planId !== 'string' || candidate.planId === '' || candidate.planId.length > 128)) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid transfer plan id.')
  }
  const rawTargets = candidate.targets
  if (rawTargets !== undefined && (!Array.isArray(rawTargets) || rawTargets.length < 2 || rawTargets.length > 20)) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document transfer targets.')
  }
  const targets = rawTargets === undefined ? undefined : rawTargets.map(scope)
  if (targets !== undefined) {
    const keys = targets.map(item => JSON.stringify([item.nodeId, item.kind, item.kind === 'personal' ? null : item.projectId]))
    if (new Set(keys).size !== keys.length) {
      throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Duplicate document transfer target.')
    }
  }
  const target = scope(candidate.target ?? targets?.[0])
  if (targets !== undefined && candidate.target !== undefined && !sameScope(target, targets[0]!)) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'The primary transfer target must match the first target.')
  }
  if (sameScope(source, target)) {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_SAME_SCOPE', 409, 'The source and target scopes must differ.')
  }
  const directory = candidate.directory
  if (directory !== undefined && !validRelativeId(directory, true)) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid target document directory.')
  }
  const seen = new Set<string>()
  const documents = candidate.documents.map((entry) => {
    const item = record(entry)
    if (!validRelativeId(item?.docId, false) || seen.has(item.docId)) {
      throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid or duplicate source document id.')
    }
    seen.add(item.docId)
    return { docId: item.docId }
  })
  const targetSessionId = candidate.targetSessionId
  if (targetSessionId !== undefined && (typeof targetSessionId !== 'string' || targetSessionId.length < 1 || targetSessionId.length > 512 ||
    /[\u0000-\u001f\u007f]/u.test(targetSessionId) || !target.nodeId || !target.runtimeId || targets || candidate.planId)) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'A conversation attachment requires one exact target computer and Runtime.')
  }
  return {
    version: 1, ...(targetSessionId === undefined ? {} : { targetSessionId }),
    ...(typeof candidate.planId === 'string' && candidate.planId !== '' ? { planId: candidate.planId } : {}),
    source,
    target,
    ...(targets === undefined ? {} : { targets }),
    ...(directory === undefined ? {} : { directory }),
    documents,
  }
}

function sameScope(left: DocumentTransferScope, right: DocumentTransferScope): boolean {
  if (left.kind !== right.kind || left.nodeId !== right.nodeId) return false
  if (left.kind === 'personal' || right.kind === 'personal') return true
  return left.projectId === right.projectId
}

function sourceName(docId: string): string {
  const leaf = basename(docId)
  return leaf === '' ? 'document' : leaf
}

function responseError(value: unknown): { code: string; message: string } {
  const body = record(value)
  const error = record(body?.error)
  const rawCode = typeof error?.code === 'string' ? error.code : ''
  const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(rawCode) ? rawCode : 'DOCUMENT_TRANSFER_FAILED'
  const rawMessage = typeof error?.message === 'string' && error.message !== ''
    ? error.message
    : 'Document transfer failed.'
  const message = rawMessage.length <= 240 && !/[\u0000-\u001f\u007f]|[/\\]/u.test(rawMessage)
    ? rawMessage
    : 'Document transfer failed.'
  return { code, message }
}

function responseLimit(deps: Pick<DocumentTransferDependencies, 'maxResponseBytes'>): number {
  return deps.maxResponseBytes ?? DEFAULT_TRANSFER_RESPONSE_LIMIT_BYTES
}

function documentScopeTimeoutMs(
  deps: Pick<DocumentTransferDependencies, 'upstreamTimeoutMs'>,
): number {
  const timeoutMs = deps.upstreamTimeoutMs ?? DEFAULT_DOCUMENT_SCOPE_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_DOCUMENT_TIMEOUT_MS) {
    throw new RangeError(`document upstream timeout must be a positive safe integer no greater than ${MAX_DOCUMENT_TIMEOUT_MS}`)
  }
  return timeoutMs
}

interface DocumentUpstreamSignal {
  readonly signal: AbortSignal
  readonly timeoutSignal: AbortSignal
}

/** Combine caller cancellation with the bounded deadline for one runtime request. */
function documentUpstreamSignal(
  deps: Pick<DocumentTransferDependencies, 'upstreamTimeoutMs'>,
  signal: AbortSignal | undefined,
): DocumentUpstreamSignal {
  const timeoutSignal = AbortSignal.timeout(documentScopeTimeoutMs(deps))
  return {
    timeoutSignal,
    signal: signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]),
  }
}

function documentScopeLogKey(scope: DocumentTransferScope): string {
  return scope.kind === 'personal' ? 'personal' : `project:${String(scope.projectId)}`
}

function documentScopeTimeoutError(
  operation: GatewayDocumentScopeOperation,
  scope: DocumentTransferScope,
  startedAt: number,
): DocumentTransferError {
  console.warn(
    `[gateway] document scope upstream timeout operation=${operation} scope=${documentScopeLogKey(scope)} elapsedMs=${String(Date.now() - startedAt)}`,
  )
  return new DocumentTransferError('DOCUMENT_SCOPE_TIMEOUT', 504, 'Document scope request timed out.')
}

function transferPlanBytes(
  organization: string,
  actorId: number,
  request: Pick<DocumentTransferRequest, 'source' | 'target' | 'targets' | 'directory' | 'documents'>,
): number {
  const encoded = JSON.stringify({
    organization,
    actorId,
    source: request.source,
    target: request.target,
    ...(request.targets === undefined ? {} : { targets: request.targets }),
    ...(request.directory === undefined ? {} : { directory: request.directory }),
    documents: request.documents,
  })
  // Include a small fixed allowance for the Map entry and object bookkeeping;
  // the exact V8 object size is not stable, while the serialized request is a
  // deterministic lower bound on data retained for the plan.
  return Buffer.byteLength(encoded, 'utf8') + 256
}

function assertTransferPlanCapacity(
  organization: string,
  actorId: number,
  bytes: number,
  limits: ResolvedDocumentTransferPlanLimits,
): void {
  if (bytes > limits.maxBytes) {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_PLAN_LIMIT', 503, 'The transfer plan exceeds the process retention budget.')
  }
  const organizationBucket = transferPlanOrganizations.get(organization)
  if ((organizationBucket?.count ?? 0) >= limits.maxPlansPerOrganization
    || (organizationBucket?.bytes ?? 0) + bytes > limits.maxBytesPerOrganization) {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_PLAN_LIMIT', 503, 'This organization has too many transfer plans pending; retry shortly.')
  }
  const actorBucket = transferPlanActors.get(actorPlanKey(organization, actorId))
  if ((actorBucket?.count ?? 0) >= limits.maxPlansPerActor
    || (actorBucket?.bytes ?? 0) + bytes > limits.maxBytesPerActor) {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_PLAN_LIMIT', 503, 'This actor has too many transfer plans pending; retry shortly.')
  }
  if (transferPlans.size >= limits.maxPlans || transferPlanBytesTotal + bytes > limits.maxBytes) {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_PLAN_LIMIT', 503, 'Too many transfer plans are pending; retry shortly.')
  }
}
async function responseJson(response: Response, limit = DEFAULT_TRANSFER_RESPONSE_LIMIT_BYTES): Promise<unknown> {
  return readResponseJson(response, limit)
}

interface StartedSnapshotUpload {
  readonly uploadId: string
  readonly chunkBytes: number
  readonly receivedBytes: number
  readonly state: 'uploading' | 'verifying' | 'complete' | 'failed'
  readonly ref?: unknown
}

/** Wait for a short polling interval without losing request cancellation. */
function waitForTransferPoll(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (error?: unknown): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (error === undefined) resolve()
      else reject(error)
    }
    const onAbort = (): void => finish(signal.reason)
    timer = setTimeout(() => finish(), delayMs)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

/** Start a target upload and release the source body when setup fails. */
async function startSnapshotUpload(
  base: string,
  targetHeaders: (signal: AbortSignal) => Promise<Headers>,
  source: Response,
  name: string,
  directory: string,
  bytes: number,
  fingerprint: string,
  signal: AbortSignal,
  responseLimit: number,
): Promise<StartedSnapshotUpload> {
  try {
    const authHeaders = await targetHeaders(signal)
    authHeaders.set('content-type', 'application/json')
    const started = await fetch(base, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ version: 1, name, directory, bytes, fingerprint }),
      redirect: 'error',
      signal,
    })
    const startedBody = await responseJson(started, responseLimit)
    if (!started.ok) {
      const error = responseError(startedBody)
      throw new DocumentTransferError(error.code, started.status, error.message)
    }
    const startedValue = record(startedBody)
    if (typeof startedValue?.uploadId !== 'string' || !/^[0-9a-f-]{36}$/u.test(startedValue.uploadId)
      || typeof startedValue.chunkBytes !== 'number'
      || !Number.isSafeInteger(startedValue.chunkBytes) || startedValue.chunkBytes <= 0
      || startedValue.chunkBytes > MAX_TRANSFER_CHUNK_BYTES
      || typeof startedValue.receivedBytes !== 'number' || !Number.isSafeInteger(startedValue.receivedBytes)
      || startedValue.receivedBytes < 0 || startedValue.receivedBytes > bytes
      || (startedValue.state !== 'uploading' && startedValue.state !== 'verifying'
        && startedValue.state !== 'complete' && startedValue.state !== 'failed')) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime returned invalid upload session metadata.')
    }
    if (startedValue.state === 'failed') {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime rejected the upload session.')
    }
    return {
      uploadId: startedValue.uploadId,
      chunkBytes: startedValue.chunkBytes,
      receivedBytes: startedValue.receivedBytes,
      state: startedValue.state,
      ...(startedValue.ref === undefined ? {} : { ref: startedValue.ref }),
    }
  } catch (error) {
    // The target can reject setup before it reads the source response. Cancel
    // that body explicitly so its keep-alive socket is reusable and no stream
    // remains attached to the transfer operation.
    await source.body?.cancel().catch(() => {})
    throw error
  }
}

function identityMetadata(value: Record<string, unknown>): { readonly identity?: UserDocIdentity } {
  if (value.identity === undefined) return {}
  const identity = decodeUserDocIdentity(value.identity)
  if (identity === undefined) throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime returned invalid document metadata.')
  return { identity }
}

/** Read the verified document incarnation and revision from an owning node's response.
 * @param response - Authenticated document content response.
 * @returns Identity where the store supports managed versions.
 */
export function contentIdentity(response: Response): UserDocIdentity | undefined {
  const encoded = response.headers.get(USERDOC_IDENTITY_HEADER)
  if (encoded === null) return undefined
  let value: unknown
  try {
    if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) throw new Error('Invalid identity encoding.')
    value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The source runtime returned invalid document identity.')
  }
  const identity = decodeUserDocIdentity(value)
  if (identity === undefined) {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The source runtime returned invalid document identity.')
  }
  return identity
}

function contentName(response: Response, fallback: string): string {
  const header = response.headers.get('content-disposition')
  if (header === null) return fallback
  const encoded = /^attachment; filename\*=UTF-8''(.+)$/u.exec(header)?.[1]
  if (encoded === undefined) throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'Invalid document filename metadata.')
  let name: string
  try { name = decodeURIComponent(encoded) }
  catch { throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'Invalid document filename encoding.') }
  if (name === '' || name.length > 255 || /[\\/\u0000-\u001f\u007f]/u.test(name)) throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'Invalid document filename.')
  return name
}

function targetRef(value: unknown): DocumentTransferTargetRef {
  const candidate = record(value)
  if (!validRelativeId(candidate?.docId, false) || !nonEmptyString(candidate.name)
    || candidate.name.length > 255 || /[\\/\u0000-\u001f\u007f]/u.test(candidate.name)
    || typeof candidate.bytes !== 'number' || !Number.isSafeInteger(candidate.bytes) || candidate.bytes < 0
    || !nonEmptyString(candidate.mediaType) || candidate.mediaType.length > 255 || /[\u0000-\u001f\u007f]/u.test(candidate.mediaType)
    || typeof candidate.modifiedAt !== 'number' || !Number.isFinite(candidate.modifiedAt)) {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime returned invalid document metadata.')
  }
  return {
    docId: candidate.docId,
    name: candidate.name,
    bytes: candidate.bytes,
    mediaType: candidate.mediaType,
    modifiedAt: candidate.modifiedAt,
    ...identityMetadata(candidate),
  }
}

function documentLimits(value: unknown): DocumentTransferListResponse['limits'] {
  if (value === undefined) return undefined
  const row = record(value)
  const upload = record(row?.upload)
  if (row === undefined || upload === undefined
    || (row.maxFileBytes !== null && (!Number.isSafeInteger(row.maxFileBytes) || (row.maxFileBytes as number) < 1))
    || !Number.isSafeInteger(row.maxFilesPerMessage) || (row.maxFilesPerMessage as number) < 1
    || !Number.isSafeInteger(row.maxMessageBytes) || (row.maxMessageBytes as number) < 1
    || !Number.isSafeInteger(row.maxInlineTextBytes) || (row.maxInlineTextBytes as number) < 1
    || upload.protocol !== 'resumable-v1' || !Number.isSafeInteger(upload.chunkBytes) || (upload.chunkBytes as number) < 1
    || !Number.isSafeInteger(upload.sessionTtlMs) || (upload.sessionTtlMs as number) < 1 || upload.resumable !== true) {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned invalid document limits.')
  }
  return {
    maxFileBytes: row.maxFileBytes as number | null,
    maxFilesPerMessage: row.maxFilesPerMessage as number,
    maxMessageBytes: row.maxMessageBytes as number,
    maxInlineTextBytes: row.maxInlineTextBytes as number,
    upload: {
      protocol: 'resumable-v1',
      chunkBytes: upload.chunkBytes as number,
      sessionTtlMs: upload.sessionTtlMs as number,
      resumable: true,
    },
  }
}

function uploadUrl(base: string, suffix: string): string {
  const url = new URL(base)
  url.pathname += suffix
  return url.toString()
}

async function uploadSnapshotToRuntime(
  base: string,
  targetHeaders: (signal: AbortSignal) => Promise<Headers>,
  source: Response,
  name: string,
  directory: string,
  bytes: number,
  fingerprint: string,
  signal: AbortSignal,
  responseLimit: number,
  cleanupTimeoutMs: number,
): Promise<DocumentTransferTargetRef> {
  if (source.body === null || !Number.isSafeInteger(bytes) || bytes < 0) {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The source runtime did not provide a usable document body.')
  }
  const startedValue = await startSnapshotUpload(
    base, targetHeaders, source, name, directory, bytes, fingerprint, signal, responseLimit,
  )
  const uploadId = startedValue.uploadId
  if (startedValue.state === 'complete') {
    await source.body.cancel()
    const completed = targetRef(startedValue.ref)
    if (completed.bytes !== bytes) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime returned an unexpected document size.')
    }
    return completed
  }
  const reader = source.body.getReader()
  const finalHash = createHash('sha256')
  const pendingChunks: Buffer[] = []
  let pendingBytes = 0
  let done = false
  let offset = 0
  let index = 0
  if (startedValue.receivedBytes !== bytes
    && startedValue.receivedBytes % startedValue.chunkBytes !== 0) {
    await reader.cancel().catch(() => {})
    throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime returned an invalid upload offset.')
  }
  const takePending = (maximum: number): Buffer => {
    const length = Math.min(maximum, pendingBytes)
    const first = pendingChunks[0]
    if (first !== undefined && first.byteLength === length) {
      pendingChunks.shift()
      pendingBytes -= length
      return first
    }
    const output = Buffer.allocUnsafe(length)
    let written = 0
    let pendingHead = 0
    while (written < length) {
      const chunk = pendingChunks[pendingHead]
      if (chunk === undefined) break
      const count = Math.min(chunk.byteLength, length - written)
      chunk.copy(output, written, 0, count)
      written += count
      pendingBytes -= count
      if (count === chunk.byteLength) pendingHead += 1
      else pendingChunks[pendingHead] = chunk.subarray(count)
    }
    // A partial final chunk can survive every read. Release its consumed predecessors before awaiting upload.
    pendingChunks.splice(0, pendingHead)
    return output
  }
  try {
    while (offset < bytes) {
      while (!done && pendingBytes < startedValue.chunkBytes) {
        const next = await reader.read()
        if (next.done) { done = true; break }
        const chunk = Buffer.from(next.value)
        if (chunk.byteLength > 0) {
          const remaining = bytes - offset - pendingBytes
          if (chunk.byteLength > remaining) {
            throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The source document byte count changed during transfer.')
          }
          pendingChunks.push(chunk)
          pendingBytes += chunk.byteLength
        }
      }
      if (pendingBytes === 0) break
      const chunk = takePending(startedValue.chunkBytes)
      finalHash.update(chunk)
      const chunkHash = createHash('sha256').update(chunk).digest('hex')
      if (offset >= startedValue.receivedBytes) {
        const headers = await targetHeaders(signal)
        headers.set('content-range', `bytes ${String(offset)}-${String(offset + chunk.byteLength - 1)}/${String(bytes)}`)
        headers.set('content-length', String(chunk.byteLength))
        headers.set('x-dsh-chunk-sha256', chunkHash)
        const response = await fetch(uploadUrl(base, `/${encodeURIComponent(uploadId)}/chunks/${String(index)}`), {
          method: 'PUT', headers, body: chunk, signal, duplex: 'half', redirect: 'error',
        } as RequestInit & { duplex: 'half' })
        const body = await responseJson(response, responseLimit)
        if (!response.ok) {
          const error = responseError(body)
          throw new DocumentTransferError(error.code, response.status, error.message)
        }
        const chunkState = record(body)
        if (typeof chunkState?.receivedBytes !== 'number' || !Number.isSafeInteger(chunkState.receivedBytes)
          || chunkState.receivedBytes < offset + chunk.byteLength || chunkState.receivedBytes > bytes
          || (chunkState.state !== undefined && chunkState.state !== 'uploading'
            && chunkState.state !== 'verifying' && chunkState.state !== 'complete')) {
          throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime returned invalid chunk progress.')
        }
      }
      offset += chunk.byteLength
      index += 1
    }
    if (offset !== bytes || pendingBytes !== 0) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The source document byte count changed during transfer.')
    }
    const completeHeaders = await targetHeaders(signal)
    completeHeaders.set('content-type', 'application/json')
    let currentResponse = await fetch(uploadUrl(base, `/${encodeURIComponent(uploadId)}/complete`), {
      method: 'POST', headers: completeHeaders,
      body: JSON.stringify({ version: 1, sha256: finalHash.digest('hex') }), signal, redirect: 'error',
    })
    let currentBody = await responseJson(currentResponse, responseLimit)
    if (!currentResponse.ok) {
      const error = responseError(currentBody)
      throw new DocumentTransferError(error.code, currentResponse.status, error.message)
    }
    const verifyDeadline = Date.now() + TRANSFER_VERIFY_MAX_WAIT_MS
    for (;;) {
      const value = record(currentBody)
      if (value?.state !== 'verifying') break
      const remaining = verifyDeadline - Date.now()
      if (remaining <= 0) {
        throw new DocumentTransferError(
          'DOCUMENT_TRANSFER_VERIFY_TIMEOUT',
          504,
          'The target runtime did not finish verifying the document in time.',
        )
      }
      await waitForTransferPoll(Math.min(100, remaining), signal)
      currentResponse = await fetch(uploadUrl(base, `/${encodeURIComponent(uploadId)}`), {
        headers: await targetHeaders(signal), signal, redirect: 'error',
      })
      currentBody = await responseJson(currentResponse, responseLimit)
      if (!currentResponse.ok) {
        const error = responseError(currentBody)
        throw new DocumentTransferError(error.code, currentResponse.status, error.message)
      }
    }
    const finalValue = record(currentBody)
    if (finalValue?.state !== 'complete') {
      const error = responseError({ error: finalValue?.error })
      throw new DocumentTransferError(error.code, 502, error.message)
    }
    const completed = targetRef(finalValue.ref)
    if (completed.bytes !== bytes) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime returned an unexpected document size.')
    }
    return completed
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    const cleanupSignal = AbortSignal.timeout(cleanupTimeoutMs)
    await targetHeaders(cleanupSignal).then(headers => fetch(uploadUrl(base, `/${encodeURIComponent(uploadId)}`), {
      method: 'DELETE', headers, signal: cleanupSignal, redirect: 'error',
    })).then(response => response.body?.cancel()).catch(() => {
      // Revoked authority or an unavailable runtime leaves the session to its
      // expiry sweep; cancellation must not replace the original copy failure.
    })
    throw error
  } finally {
    reader.releaseLock()
  }
}

function syntheticUser(principal: DocumentTransferPrincipal): UserRow {
  return {
    id: principal.user.id,
    username: principal.user.username,
    displayName: principal.user.displayName,
    role: principal.user.role,
    status: 'active',
    homePath: '',
    mustChangePassword: false,
    autoReviewEligible: false,
  }
}

async function runtimeFor(
  deps: DocumentTransferDependencies,
  identity: ScopeIdentity,
  actor: UserRow,
): Promise<RuntimeHandle> {
  if (identity.kind === 'personal') {
    let user: UserRow | null
    try {
      user = await deps.users.getById(actor.id)
    } catch {
      throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Personal document scope lookup is unavailable.')
    }
    if (user === null) throw new DocumentTransferError('COLLABORATION_FORBIDDEN', 403, 'Personal document scope is unavailable.')
    let running: RuntimeEndpoint
    try {
      running = await deps.instances.ensureRunning({ ...user, ...(identity.runtimeId === undefined ? {} : { runtimeId: identity.runtimeId }) })
    } catch (error) {
      if (error instanceof RuntimeCatalogError && error.code === 'runtime-catalog/ambiguous-target') {
        throw new DocumentTransferError('DOCUMENT_RUNTIME_SELECTION_REQUIRED', 409, 'Select the personal Runtime for this document operation.')
      }
      throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Personal document runtime is unavailable.')
    }
    return {
      target: { kind: 'user', id: actor.id, ...(running.runtimeId === undefined ? {} : { runtimeId: running.runtimeId }) },
      port: running.port,
      generation: running.generation,
      scope: identity,
    }
  }
  let project: Awaited<ReturnType<GatewayProjectService['getById']>>
  try {
    project = await deps.projects.getById(identity.id)
  } catch {
    throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Project document scope lookup is unavailable.')
  }
  if (project === null) throw new DocumentTransferError('COLLABORATION_FORBIDDEN', 403, 'Project document scope is unavailable.')
  let running: RuntimeEndpoint
  try {
    running = await deps.instances.ensureRunning({
      kind: 'project',
      id: project.id,
      name: project.name,
      path: project.path,
      ...(identity.runtimeId === undefined ? {} : { runtimeId: identity.runtimeId }),
    } satisfies ProjectRuntime)
  } catch {
    throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Project document runtime is unavailable.')
  }
  return {
    target: { kind: 'project', id: project.id, ...(running.runtimeId === undefined ? {} : { runtimeId: running.runtimeId }) },
    port: running.port,
    generation: running.generation,
    scope: identity,
  }
}

function headersFor(handle: RuntimeHandle, assertion: string): Headers {
  const authority = `127.0.0.1:${String(handle.port)}`
  return new Headers({
    host: authority,
    origin: `http://${authority}`,
    [PRINCIPAL_HEADER]: assertion,
  })
}

async function transferScope(
  deps: DocumentTransferDependencies,
  actor: UserRow,
  runtime: RuntimeHandle,
  action: 'read' | 'write',
): Promise<GatewayPrincipalClaims['scope']> {
  if (runtime.scope.kind === 'personal') return { kind: 'personal' }
  let membership: Awaited<ReturnType<GatewayCollaborationService['projectForUser']>>
  try {
    membership = await deps.collaboration.projectForUser(runtime.scope.id, actor.id)
  } catch {
    throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Document transfer authorization is unavailable.')
  }
  if (membership === null || (action === 'write' && membership.mode !== 'rw' && !membership.administrator)) {
    throw new DocumentTransferError('COLLABORATION_FORBIDDEN', 403, 'Document transfer access is no longer available.')
  }
  return {
    kind: 'project', projectId: runtime.scope.id, projectName: membership.name,
    mode: action === 'write' ? 'rw' : membership.mode,
  }
}

/** Resolve the current initiating account and any organization-wide copy permission. */
async function currentTransferActor(
  deps: DocumentTransferDependencies,
  actorId: number,
  administratorOnly: boolean,
): Promise<UserRow> {
  let actor: UserRow | null
  try { actor = await deps.users.getById(actorId) } catch {
    throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Document transfer account lookup is unavailable.')
  }
  if (actor === null || actor.status !== 'active') {
    throw new DocumentTransferError('COLLABORATION_FORBIDDEN', 403, 'Document transfer account is no longer available.')
  }
  if (administratorOnly && actor.role !== 'admin') {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_MULTI_TARGET_FORBIDDEN', 403, 'Only organization administrators can copy to multiple project targets.')
  }
  return actor
}

/** Renew one request only after both scopes and the initiating account remain authorized. */
async function transferRequestHeaders(
  deps: DocumentTransferDependencies,
  actorId: number,
  source: RuntimeHandle,
  target: RuntimeHandle,
  destination: 'source' | 'target',
  administratorOnly: boolean,
  signal: AbortSignal,
): Promise<Headers> {
  signal.throwIfAborted()
  const actor = await currentTransferActor(deps, actorId, administratorOnly)
  const [sourceScope, targetScope] = await Promise.all([
    transferScope(deps, actor, source, 'read'),
    transferScope(deps, actor, target, 'write'),
  ])
  signal.throwIfAborted()
  const runtime = destination === 'source' ? source : target
  return headersFor(runtime, deps.principals.issue({
    user: actor,
    scope: destination === 'source' ? sourceScope : targetScope,
    runtime: { ...runtime.target, generation: runtime.generation },
  }))
}

interface AuthorizedScope {
  readonly identity: ScopeIdentity
  readonly runtime: RuntimeHandle
  readonly assertion: string
}

/** Resolve one browser-requested scope and issue a principal for its runtime. */
async function authorizedScope(
  deps: DocumentTransferDependencies,
  actor: UserRow,
  requested: DocumentTransferScope,
  action: 'read' | 'write',
): Promise<AuthorizedScope> {
  if (requested.kind === 'personal') {
    const identity: ScopeIdentity = { kind: 'personal', id: actor.id, label: 'Personal documents', runtimeId: requested.runtimeId }
    const runtime = await runtimeFor(deps, identity, actor)
    return {
      identity,
      runtime,
      assertion: deps.principals.issue({
        user: actor,
        scope: { kind: 'personal' },
        runtime: { ...runtime.target, generation: runtime.generation },
      }),
    }
  }

  let membership: Awaited<ReturnType<GatewayCollaborationService['projectForUser']>>
  try {
    membership = await deps.collaboration.projectForUser(requested.projectId, actor.id)
  } catch {
    throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Project document authorization is unavailable.')
  }
  if (membership === null) {
    throw new DocumentTransferError('COLLABORATION_FORBIDDEN', 403, 'You cannot access this project document scope.')
  }
  if (action === 'write' && membership.mode !== 'rw' && !membership.administrator) {
    throw new DocumentTransferError('COLLABORATION_FORBIDDEN', 403, 'You cannot modify this project document scope.')
  }
  const identity: ScopeIdentity = {
    kind: 'project',
    id: requested.projectId,
    label: membership.name,
    projectName: membership.name,
    mode: membership.mode,
    runtimeId: requested.runtimeId,
  }
  const runtime = await runtimeFor(deps, identity, actor)
  return {
    identity,
    runtime,
    assertion: deps.principals.issue({
      user: actor,
      scope: {
        kind: 'project',
        projectId: requested.projectId,
        projectName: membership.name,
        mode: action === 'write' ? 'rw' : membership.mode,
      },
      runtime: { ...runtime.target, generation: runtime.generation },
    }),
  }
}

async function audit(
  deps: DocumentTransferDependencies,
  principal: DocumentTransferPrincipal,
  transferId: string,
  source: ScopeIdentity,
  target: ScopeIdentity,
  item: { docId: string; name: string; status: string; targetDocId?: string; bytes?: number; code?: string },
  nodeOwned:boolean,
): Promise<void> {
  if (deps.audit === undefined) return
  await deps.audit.write({
    userId: principal.user.id,
    action: 'documents.transfer',
    status: item.status === 'copied' ? 201 : 502,
    detail: JSON.stringify({
      version: 1,
      transferId,
      source: { kind: source.kind, id: source.id, nodeId: source.nodeId, ...(nodeOwned ? {} : {documentId:item.docId,name:item.name}) },
      target: {
        kind: target.kind,
        id: target.id, nodeId: target.nodeId,
        ...(nodeOwned || item.targetDocId === undefined ? {} : { documentId: item.targetDocId }),
      },
      status: item.status,
      ...(item.bytes === undefined ? {} : { bytes: item.bytes }),
      ...(item.code === undefined ? {} : { code: item.code }),
    }),
  })
}

async function copyDocuments(
  deps: DocumentTransferDependencies,
  principal: DocumentTransferPrincipal,
  input: DocumentTransferRequest,
  sourceIdentity: ScopeIdentity,
  targetIdentity: ScopeIdentity,
  sourceUrl: string,
  targetBase: string,
  sourceHeadersFor: (signal: AbortSignal) => Promise<Headers>,
  targetHeadersFor: (signal: AbortSignal) => Promise<Headers>,
  signal: AbortSignal,
): Promise<DocumentTransferResponse> {
      const transferId = randomUUID()
      const items: DocumentTransferItem[] = []
      for (const document of input.documents) {
      signal.throwIfAborted()
      const name = sourceName(document.docId)
      let sourceResponse: Response | undefined
      let sourceDocumentIdentity:ReturnType<typeof contentIdentity>
      let item:DocumentTransferItem
      try {
        const contentUrl = new URL(sourceUrl)
        contentUrl.searchParams.set('id', document.docId)
        // The copy needs the declared byte count and identity bytes; asking for
        // identity encoding keeps a compressed runtime response from dropping
        // content-length.
        const sourceHeaders = await sourceHeadersFor(signal)
        sourceHeaders.set('accept-encoding', 'identity')
        sourceResponse = await fetch(contentUrl, {
          method: 'GET',
          headers: sourceHeaders,
          signal,
          redirect: 'error',
        })
        if (!sourceResponse.ok || sourceResponse.body === null) {
          const error = responseError(await responseJson(sourceResponse, responseLimit(deps)))
          const status = sourceResponse.status >= 400 && sourceResponse.status < 500 ? sourceResponse.status : 502
          throw new DocumentTransferError(error.code, status, error.message)
        }
        sourceDocumentIdentity = contentIdentity(sourceResponse)
        const mediaType = (sourceResponse.headers.get('content-type') ?? 'application/octet-stream').split(';', 1)[0] ?? 'application/octet-stream'
        const lengthHeader = sourceResponse.headers.get('content-length')
        const declaredBytes = lengthHeader === null ? undefined : Number(lengthHeader)
        if (declaredBytes === undefined || !Number.isSafeInteger(declaredBytes) || declaredBytes < 0) {
          throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The source runtime did not provide a stable document size.')
        }
        const ref = await uploadSnapshotToRuntime(
          targetBase,
          targetHeadersFor,
          sourceResponse,
          contentName(sourceResponse, name),
          input.directory ?? '',
          declaredBytes,
          createHash('sha256').update(`${transferId}\u0000${document.docId}`).digest('hex'),
          signal,
          responseLimit(deps),
          documentScopeTimeoutMs(deps),
        )
        item={status:'copied',source:{name,bytes:declaredBytes,mediaType},target:ref}
      }catch(error){
        if(signal.aborted)throw signal.reason
        item={status:'failed',source:{name},error:error instanceof DocumentTransferError
          ?{code:error.code,message:error.message}:{code:'DOCUMENT_TRANSFER_FAILED',message:'Document transfer failed.'}}
      } finally {
        if (sourceResponse?.body !== null && sourceResponse?.body !== undefined && !sourceResponse.body.locked) {
          await sourceResponse.body.cancel().catch(() => {})
        }
      }
      let nodeOwned=sourceIdentity.nodeId!==targetIdentity.nodeId
      let receiptFailed=false
      try {
        const recorded=await deps.catalog?.recordCopy({
          actorUserId:principal.user.id,sourceNodeId:input.source.nodeId,targetNodeId:input.target.nodeId,
          source:input.source.kind==='personal'?{kind:'personal',userId:principal.user.id}:{kind:'project',projectId:input.source.projectId},
          targetScope:input.target.kind==='personal'?{kind:'personal',userId:principal.user.id}:{kind:'project',projectId:input.target.projectId},
          sourceDocId:document.docId,sourceName:name,sourceIdentity:sourceDocumentIdentity,operationId:transferId,
          ...(item.status==='failed'?{error:item.error}:{target:{...item.target,directoryId:item.target.docId.split('/').slice(0,-1).join('/')}})
        })
        nodeOwned||=recorded?.nodeOwned===true
      }catch{
        // The byte operation has a final result even if the scope directory cannot acknowledge its history.
        receiptFailed=true
        nodeOwned=true
      }
      try{
        await audit(deps,principal,transferId,sourceIdentity,targetIdentity,{docId:document.docId,name,status:item.status,
          ...(item.status==='copied'?{targetDocId:item.target.docId,bytes:item.source.bytes}:{code:item.error.code})},nodeOwned)
      }catch{
        receiptFailed=true
      }
      items.push(receiptFailed&&item.status==='copied'?{...item,historyUnconfirmed:true}:item)
      }
      return {
        version: 1,
        transferId,
        source: { kind: sourceIdentity.kind, label: sourceIdentity.label },
        target: { kind: targetIdentity.kind, label: targetIdentity.label },
        items,
      }
}

/** Create the authenticated Gateway broker used by runtime document consumers. */
function createSingleDocumentTransferHandler(
  deps: DocumentTransferDependencies,
  administratorOnly: boolean,
): RuntimeDocumentTransferHandler {
  return async ({ subject, principal, payload, signal }) => {
    const input = requestValue(payload)
    if (input.targetSessionId && !deps.browser?.validateConversation) {
      throw new DocumentTransferError('DOCUMENT_ATTACHMENT_TARGET_UNAVAILABLE', 409, 'The selected conversation cannot be verified at this entry.')
    }
    const actor = syntheticUser(principal)
    if (deps.browser !== undefined) {
      const browser = deps.browser
      const [source, target] = await Promise.all([browser.authorize(input.source, 'read'), browser.authorize(input.target, 'write')])
      if (input.targetSessionId) await browser.validateConversation!(input.target, input.targetSessionId, signal)
      if (source.kind === target.kind && source.nodeId === target.nodeId && source.id === target.id) throw new DocumentTransferError('DOCUMENT_TRANSFER_SAME_SCOPE', 409, 'The source and target document roots must differ.')
      const headers = async (authorizationSignal: AbortSignal): Promise<Headers> => {
        authorizationSignal.throwIfAborted()
        if (administratorOnly) await currentTransferActor(deps, principal.user.id, true)
        await Promise.all([browser.authorize(input.source, 'read'), browser.authorize(input.target, 'write')])
        return browser.headers(authorizationSignal)
      }
      return copyDocuments(deps, principal, input, source, target,
        browser.url(input.source, '/api/documents/scope/content'),
        browser.url(input.target, '/api/documents/transfer/uploads'), headers, headers, signal)
    }
    // The signed principal identifies the actor; scope membership checks below
    // authorize arbitrary project pairs without requiring a scope switch first.

    let sourceMembership: Awaited<ReturnType<GatewayCollaborationService['projectForUser']>> = null
    if (input.source.kind === 'project') {
      try {
        sourceMembership = await deps.collaboration.projectForUser(input.source.projectId, actor.id)
      } catch {
        throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Source project authorization is unavailable.')
      }
    }
    if (input.source.kind === 'project' && sourceMembership === null) {
      throw new DocumentTransferError('COLLABORATION_FORBIDDEN', 403, 'You cannot read this project document scope.')
    }
    let targetMembership: Awaited<ReturnType<GatewayCollaborationService['projectForUser']>> = null
    if (input.target.kind === 'project') {
      try {
        targetMembership = await deps.collaboration.projectForUser(input.target.projectId, actor.id)
      } catch {
        throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Target project authorization is unavailable.')
      }
    }
    if (input.target.kind === 'project'
      && (targetMembership === null || (targetMembership.mode !== 'rw' && !targetMembership.administrator))) {
      throw new DocumentTransferError('COLLABORATION_FORBIDDEN', 403, 'You cannot add documents to this project scope.')
    }

    const sourceIdentity: ScopeIdentity = input.source.kind === 'personal'
      ? { kind: 'personal', id: actor.id, label: 'Personal documents', runtimeId: input.source.runtimeId }
      : {
        kind: 'project',
        id: input.source.projectId,
        label: sourceMembership?.name ?? 'Project documents',
        projectName: sourceMembership?.name,
        mode: sourceMembership?.mode,
        runtimeId: input.source.runtimeId,
      }
    const targetIdentity: ScopeIdentity = input.target.kind === 'personal'
      ? { kind: 'personal', id: actor.id, label: 'Personal documents', runtimeId: input.target.runtimeId }
      : {
        kind: 'project',
        id: input.target.projectId,
        label: targetMembership?.name ?? 'Project documents',
        projectName: targetMembership?.name,
        mode: targetMembership?.mode,
        runtimeId: input.target.runtimeId,
      }

    const [sourceRuntime, targetRuntime] = await Promise.all([
      runtimeFor(deps, sourceIdentity, actor),
      runtimeFor(deps, targetIdentity, actor),
    ])
    return withRuntimeLeases(deps, [sourceRuntime, targetRuntime], async () => {
      return copyDocuments(deps, principal, input, sourceIdentity, targetIdentity,
        `http://127.0.0.1:${String(sourceRuntime.port)}/api/documents/content`,
        `http://127.0.0.1:${String(targetRuntime.port)}/api/documents/uploads`,
        authorizationSignal => transferRequestHeaders(deps, actor.id, sourceRuntime, targetRuntime, 'source', administratorOnly, authorizationSignal),
        authorizationSignal => transferRequestHeaders(deps, actor.id, sourceRuntime, targetRuntime, 'target', administratorOnly, authorizationSignal), signal)

    })
  }
}

/** Create the transfer broker, including administrator fan-out targets. */
export function createDocumentTransferHandler(
  deps: DocumentTransferDependencies,
): RuntimeDocumentTransferHandler {
  const single = createSingleDocumentTransferHandler(deps, false)
  const fanout = createSingleDocumentTransferHandler(deps, true)
  return async (input) => {
    const request = requestForPrincipal(input.payload, input.principal)
    if (request.targets === undefined || request.targets.length <= 1) return single({ ...input, payload: request })
    if (input.principal.user.role !== 'admin') {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_MULTI_TARGET_FORBIDDEN', 403, 'Only organization administrators can copy to multiple project targets.')
    }
    const seenTargets = new Set(request.targets.map(target => JSON.stringify([target.nodeId, target.kind, target.kind === 'personal' ? null : target.projectId])))
    if (seenTargets.size !== request.targets.length) {
      throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Duplicate document transfer target.')
    }
    const results: Array<{
      readonly transferId: string
      readonly source: DocumentTransferScopeSummary
      readonly target: DocumentTransferScopeSummary
      readonly items: readonly DocumentTransferItem[]
    }> = []
    for (const target of request.targets) {
      try {
        const result = await fanout({
          ...input,
          payload: {
            version: 1,
            source: request.source,
            target,
            ...(request.directory === undefined ? {} : { directory: request.directory }),
            documents: request.documents,
          },
        })
        results.push({ transferId: result.transferId, source: result.source, target: result.target, items: result.items })
      } catch (error) {
        if (input.signal.aborted) throw input.signal.reason
        if (!(error instanceof DocumentTransferError)) throw error
        const targetLabel = target.kind === 'personal' ? 'Personal documents' : 'Project documents'
        results.push({
          transferId: randomUUID(),
          source: { kind: request.source.kind, label: request.source.kind === 'personal' ? 'Personal documents' : 'Project documents' },
          target: { kind: target.kind, label: targetLabel },
          items: request.documents.map(document => ({
            status: 'failed' as const,
            source: { name: sourceName(document.docId) },
            error: { code: error.code, message: error.message },
          })),
        })
      }
    }
    const first = results[0]
    if (first === undefined) throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'No transfer target was supplied.')
    return {
      version: 1,
      transferId: randomUUID(),
      source: first.source,
      target: first.target,
      items: first.items,
      targets: results,
    }
  }
}

/** Create a commit wrapper that consumes a metadata-only plan token. */
export function createDocumentTransferCommitHandler(
  deps: DocumentTransferDependencies,
): RuntimeDocumentTransferHandler {
  const transfer = createDocumentTransferHandler(deps)
  return async (input) => {
    const request = requestForPrincipal(input.payload, input.principal)
    if (request.planId === undefined) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_PLAN_REQUIRED', 400, 'A transfer plan is required before commit.')
    }
    const plan = transferPlans.get(request.planId)
    const expired = plan !== undefined && plan.expiresAt <= Date.now()
    if (plan === undefined || expired
      || plan.actorId !== input.principal.user.id
      || plan.organization !== input.principal.organization) {
      if (expired) {
        releaseTransferPlan(request.planId)
        scheduleTransferPlanCleanup()
      }
      throw new DocumentTransferError('DOCUMENT_TRANSFER_PLAN_EXPIRED', 409, 'The transfer plan has expired or belongs to another actor.')
    }
    if (JSON.stringify(plan.source) !== JSON.stringify(request.source)
      || JSON.stringify(plan.target) !== JSON.stringify(request.target)
      || JSON.stringify(plan.targets) !== JSON.stringify(request.targets)
      || plan.directory !== request.directory
      || JSON.stringify(plan.documents) !== JSON.stringify(request.documents)) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_PLAN_MISMATCH', 409, 'The transfer request does not match its plan.')
    }
    releaseTransferPlan(request.planId)
    scheduleTransferPlanCleanup()
    return transfer({ ...input, payload: { ...request, planId: undefined } })
  }
}

/** Create the safe scope-capability projection used by document-manager clients. */
export function createDocumentTransferCapabilitiesHandler(
  deps: Pick<DocumentTransferDependencies, 'collaboration'>,
): RuntimeDocumentTransferCapabilitiesHandler {
  return async ({ subject, principal }) => {
    const current = subject.target.kind === 'user'
      ? { kind: 'personal' as const, label: 'Personal documents' }
      : {
        kind: 'project' as const,
        label: principal.scope.kind === 'project' ? principal.scope.projectName : 'Project documents',
      }
    if (deps.collaboration.projectsForUser === undefined) {
      return {
        version: 1,
        current,
        targets: subject.target.kind === 'user'
          ? []
          : [{ scope: { kind: 'personal' }, label: 'Personal documents', canRead: true, canWrite: true }],
      }
    }
    let projects: Awaited<ReturnType<GatewayCollaborationService['projectsForUser']>>
    try {
      projects = await deps.collaboration.projectsForUser(principal.user.id)
    } catch {
      throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Document scope capabilities are unavailable.')
    }
    const projectTargets = projects.filter(project => subject.target.kind !== 'project' || project.projectId !== subject.target.id).map(project => ({
      scope: { kind: 'project' as const, projectId: project.projectId },
      label: project.name,
      canRead: true,
      canWrite: project.mode === 'rw' || principal.user.role === 'admin',
    }))
    // Include the active scope as a candidate. The client removes same-scope
    // choices after it knows the source document, while keeping this entry is
    // necessary for project-to-current-project and project-to-personal copies
    // launched from the all-scope overview.
    const currentTarget: DocumentTransferCapability = subject.target.kind === 'user'
      ? { scope: { kind: 'personal' }, label: 'Personal documents', canRead: true, canWrite: true }
      : {
        scope: { kind: 'project', projectId: subject.target.id },
        label: current.label,
        canRead: true,
        canWrite: principal.user.role === 'admin'
          || (principal.scope.kind === 'project' && principal.scope.mode === 'rw'),
      }
    const targets: DocumentTransferCapability[] = subject.target.kind === 'user'
      ? [currentTarget, ...projectTargets]
      : [currentTarget, { scope: { kind: 'personal' as const }, label: 'Personal documents', canRead: true, canWrite: true }, ...projectTargets]
    return {
      version: 1,
      current,
      targets,
    }
  }
}

/** Create the Gateway list operation for one authorized alternate scope. */
async function listDocumentsForActor(
  deps: DocumentTransferDependencies,
  actor: UserRow,
  payload: unknown,
  signal?: AbortSignal,
): Promise<DocumentTransferListResponse> {
  signal?.throwIfAborted()
  const candidate = record(payload)
  if (candidate?.version !== 1) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document scope listing request.')
  }
  const requested = scope(candidate.scope)
  if (candidate.directory !== undefined && !validRelativeId(candidate.directory, true)) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document scope directory.')
  }
  if (candidate.cursor !== undefined && (typeof candidate.cursor !== 'string' || candidate.cursor.length === 0 || candidate.cursor.length > 4096)) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document scope cursor.')
  }
  if (candidate.limit !== undefined && (!Number.isSafeInteger(candidate.limit) || (candidate.limit as number) < 1 || (candidate.limit as number) > 100)) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document scope page size.')
  }
  if (candidate.documentsOnly !== undefined && typeof candidate.documentsOnly !== 'boolean') {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid directory listing mode.')
  }
  if (candidate.query !== undefined && (typeof candidate.query !== 'string' || candidate.query.length > 255)) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document scope search.')
  }
  if (candidate.type !== undefined && !['all', 'image', 'pdf', 'text', 'other'].includes(candidate.type as string)) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document scope type.')
  }
  if (candidate.sort !== undefined && !['date-desc', 'date-asc', 'name-asc', 'name-desc', 'size-desc', 'size-asc'].includes(candidate.sort as string)) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document scope sort.')
  }
  if (candidate.state !== undefined && candidate.state !== 'active' && candidate.state !== 'trash') {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document scope state.')
  }
  if (deps.browser !== undefined) {
    const identity = await deps.browser.authorize(requested, 'read')
    const url = new URL(deps.browser.url(requested, '/api/documents/scope'))
    for (const key of ['directory', 'cursor', 'limit', 'type', 'sort', 'state', 'documentsOnly'] as const) {
      if (candidate[key] !== undefined) url.searchParams.set(key, String(candidate[key]))
    }
    if (typeof candidate.query === 'string') url.searchParams.set('q', candidate.query)
    const upstream = documentUpstreamSignal(deps, signal)
    const response = await fetch(url, { headers: await deps.browser.headers(upstream.signal), signal: upstream.signal, redirect: 'error' })
    return projectScopeListing(identity, response.status, await responseJson(response, responseLimit(deps)))
  }
  if (deps.local !== undefined) {
    const parameters = new URLSearchParams()
    if (typeof candidate.directory === 'string') parameters.set('directory', candidate.directory)
    if (typeof candidate.cursor === 'string') parameters.set('cursor', candidate.cursor)
    if (typeof candidate.limit === 'number') parameters.set('limit', String(candidate.limit))
    if (candidate.documentsOnly === true) parameters.set('documentsOnly', 'true')
    if (typeof candidate.query === 'string' && candidate.query !== '') parameters.set('q', candidate.query)
    if (typeof candidate.type === 'string' && candidate.type !== 'all') parameters.set('type', candidate.type)
    if (typeof candidate.sort === 'string' && candidate.sort !== 'date-desc') parameters.set('sort', candidate.sort)
    if (typeof candidate.state === 'string' && candidate.state !== 'active') parameters.set('state', candidate.state)
    const listed = await deps.local.listDocuments(actor, requested, parameters, signal)
    return projectScopeListing(listed.identity, listed.status, listed.body)
  }
  const authorized = await authorizedScope(deps, actor, requested, 'read')
  return withRuntimeLeases(deps, [authorized.runtime], async () => {
    const runtimeUrl = new URL(`http://127.0.0.1:${String(authorized.runtime.port)}/api/documents`)
    if (typeof candidate.directory === 'string') runtimeUrl.searchParams.set('directory', candidate.directory)
    if (typeof candidate.cursor === 'string') runtimeUrl.searchParams.set('cursor', candidate.cursor)
    if (typeof candidate.limit === 'number') runtimeUrl.searchParams.set('limit', String(candidate.limit))
    if (candidate.documentsOnly === true) runtimeUrl.searchParams.set('documentsOnly', 'true')
    if (typeof candidate.query === 'string' && candidate.query !== '') runtimeUrl.searchParams.set('q', candidate.query)
    if (typeof candidate.type === 'string' && candidate.type !== 'all') runtimeUrl.searchParams.set('type', candidate.type)
    if (typeof candidate.sort === 'string') runtimeUrl.searchParams.set('sort', candidate.sort)
    if (typeof candidate.state === 'string' && candidate.state !== 'active') runtimeUrl.searchParams.set('state', candidate.state)
    const startedAt = Date.now()
    const upstream = documentUpstreamSignal(deps, signal)
    let response: Response
    try {
      response = await fetch(runtimeUrl.toString(), {
        method: 'GET',
        headers: headersFor(authorized.runtime, authorized.assertion),
        redirect: 'error',
        signal: upstream.signal,
      })
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (upstream.timeoutSignal.aborted) throw documentScopeTimeoutError('list', requested, startedAt)
      throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Document scope listing is unavailable.')
    }
    let body: unknown
    try {
      body = await responseJson(response, responseLimit(deps))
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (upstream.timeoutSignal.aborted) throw documentScopeTimeoutError('list', requested, startedAt)
      if (error instanceof ResponseBodyTooLargeError) {
        throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime response is too large.')
      }
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned invalid listing JSON.')
    }
    return projectScopeListing(authorized.identity, response.status, body)
  })
}

/** Validate one upstream scope listing and project it into the broker response. */
function projectScopeListing(
  identity: Pick<ScopeIdentity, 'kind' | 'label'>,
  status: number,
  body: unknown,
): DocumentTransferListResponse {
    if (status < 200 || status > 299) {
      const error = responseError(body)
      const mapped = status >= 400 && status < 500 ? status : 503
      throw new DocumentTransferError(error.code, mapped, error.message)
    }
    const value = record(body)
    if (!Array.isArray(value?.documents)) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned an invalid listing.')
    }
    const documents = value.documents.map(targetRef)
    const directories = value.directories === undefined ? undefined : Array.isArray(value.directories)
      ? value.directories.map((entry) => {
        const item = record(entry)
        if (!validRelativeId(item?.directoryId, true) || !nonEmptyString(item.name) || item.name.length > 255
          || /[\\/\u0000-\u001f\u007f]/u.test(item.name)) {
          throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned invalid directory metadata.')
        }
        return { directoryId: item.directoryId, name: item.name }
      })
      : (() => { throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned invalid directories.') })()
    const directoryId = value.directoryId === undefined ? undefined : value.directoryId
    const parentDirectoryId = value.parentDirectoryId === undefined ? undefined : value.parentDirectoryId
    if ((directoryId !== undefined && !validRelativeId(directoryId, true))
      || (parentDirectoryId !== undefined && !validRelativeId(parentDirectoryId, true))) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned invalid directory metadata.')
    }
    const limits = value.limits === undefined ? undefined : documentLimits(value.limits)
    const totalDirectories = value.totalDirectories
    if (totalDirectories !== undefined && (typeof totalDirectories !== 'number'
      || !Number.isSafeInteger(totalDirectories) || totalDirectories < (directories?.length ?? 0))) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned an invalid folder count.')
    }
    const totalDocuments = value.totalDocuments === undefined ? undefined
      : Number.isSafeInteger(value.totalDocuments) && (value.totalDocuments as number) >= documents.length
        ? value.totalDocuments as number
        : (() => { throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned invalid paging metadata.') })()
    const nextCursor = value.nextCursor === undefined ? undefined
      : typeof value.nextCursor === 'string' && value.nextCursor !== '' && value.nextCursor.length <= 4096
        ? value.nextCursor
        : (() => { throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned an invalid cursor.') })()
    return {
      version: 1,
      scope: { kind: identity.kind, label: identity.label },
      documents,
      ...(limits === undefined ? {} : { limits }),
      ...(directoryId === undefined ? {} : { directoryId }),
      ...(parentDirectoryId === undefined ? {} : { parentDirectoryId }),
      ...(directories === undefined ? {} : { directories }),
      ...(totalDirectories === undefined ? {} : { totalDirectories }),
      ...(totalDocuments === undefined ? {} : { totalDocuments }),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    }
}

/** Create the authenticated Gateway broker used by runtime document consumers. */
export function createDocumentTransferListHandler(
  deps: DocumentTransferDependencies,
): RuntimeDocumentTransferListHandler {
  return ({ principal, payload, signal }) => {
    const candidate = record(payload)
    return listDocumentsForActor(deps, syntheticUser(principal), candidate?.version !== 1 ? payload
      : { ...candidate, scope: scopeForPrincipal(scope(candidate.scope), principal) }, signal)
  }
}

/** Create the same broker for the public Gateway document route. */
export function createGatewayDocumentTransferListHandler(
  deps: DocumentTransferDependencies,
): GatewayDocumentTransferListHandler {
  return ({ user, payload, signal }) => listDocumentsForActor(deps, user, payload, signal)
}

export function safeUploadSession(value: unknown): Record<string, unknown> {
  const candidate = record(value)
  const validState = candidate?.state === 'uploading' || candidate?.state === 'verifying'
    || candidate?.state === 'complete' || candidate?.state === 'failed'
  if (candidate === undefined || typeof candidate.uploadId !== 'string' || !/^[0-9a-f-]{36}$/u.test(candidate.uploadId)
    || typeof candidate.name !== 'string' || candidate.name === '' || candidate.name.length > 4096
    || /[\\/\u0000-\u001f\u007f]/u.test(candidate.name)
    || !validRelativeId(candidate.directoryId, true)
    || typeof candidate.bytes !== 'number' || !Number.isSafeInteger(candidate.bytes) || candidate.bytes < 0
    || typeof candidate.fingerprint !== 'string' || candidate.fingerprint === '' || candidate.fingerprint.length > 512
    || typeof candidate.chunkBytes !== 'number' || !Number.isSafeInteger(candidate.chunkBytes) || candidate.chunkBytes <= 0
    || candidate.chunkBytes > MAX_TRANSFER_CHUNK_BYTES
    || typeof candidate.receivedBytes !== 'number' || !Number.isSafeInteger(candidate.receivedBytes)
    || candidate.receivedBytes < 0 || candidate.receivedBytes > candidate.bytes
    || typeof candidate.expiresAt !== 'number' || !Number.isFinite(candidate.expiresAt)
    || !validState) {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime returned invalid upload metadata.')
  }
  const result: Record<string, unknown> = {
    uploadId: candidate.uploadId,
    name: candidate.name,
    directoryId: candidate.directoryId,
    bytes: candidate.bytes,
    fingerprint: candidate.fingerprint,
    chunkBytes: candidate.chunkBytes,
    receivedBytes: candidate.receivedBytes,
    expiresAt: candidate.expiresAt,
    state: candidate.state,
  }
  if (candidate.ref !== undefined) {
    const ref = record(candidate.ref)
    if (ref === undefined || !validRelativeId(ref.docId, false) || typeof ref.name !== 'string' || ref.name === ''
      || ref.name.length > 255 || /[\\/\u0000-\u001f\u007f]/u.test(ref.name)
      || typeof ref.bytes !== 'number' || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0
      || typeof ref.mediaType !== 'string' || ref.mediaType === '' || ref.mediaType.length > 200
      || typeof ref.modifiedAt !== 'number' || !Number.isFinite(ref.modifiedAt)) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime returned invalid document metadata.')
    }
    result.ref = {
      docId: ref.docId,
      name: ref.name,
      bytes: ref.bytes,
      mediaType: ref.mediaType,
      modifiedAt: ref.modifiedAt,
      ...identityMetadata(ref),
      path: '',
    }
  }
  if (candidate.error !== undefined) {
    const error = record(candidate.error)
    if (error === undefined || typeof error.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/u.test(error.code)
      || typeof error.message !== 'string' || error.message.length > 240
      || /[\u0000-\u001f\u007f]|[/\\]/u.test(error.message)) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime returned invalid upload error metadata.')
    }
    result.error = { code: error.code, message: error.message }
  }
  if (result.state === 'complete' && result.ref === undefined) {
    throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime completed an upload without a document reference.')
  }
  return result
}

export function runtimeUploadPath(pathname: string): string {
  const suffix = pathname.slice(DOCUMENT_TRANSFER_UPLOADS_PATH.length)
  if (suffix !== '' && !/^\/[0-9a-f-]{36}(?:\/complete|\/chunks\/[0-9]+)?$/u.test(suffix)) {
    throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document upload path.')
  }
  return `/api/documents/uploads${suffix}`
}

function uploadHeaders(request: IncomingMessage, runtime: RuntimeHandle, assertion: string): Headers {
  const headers = headersFor(runtime, assertion)
  for (const name of ['content-type', 'content-length', 'content-range', 'x-dsh-chunk-sha256']) {
    const value = request.headers[name]
    if (typeof value === 'string') headers.set(name, value)
  }
  return headers
}

/** Drain bytes the upstream stopped reading so the browser connection cannot strand them. */
function drainForwardedRequest(request: IncomingMessage, hasBody: boolean): void {
  if (hasBody && request.complete !== true && !request.destroyed) request.resume()
}

export function uploadErrorEnvelope(value: unknown): Record<string, unknown> {
  const error = responseError(value)
  return { error: { code: error.code, message: error.message } }
}

/** Create the Gateway broker for resumable uploads into an authorized target scope. */
export function createGatewayDocumentTransferUploadHandler(
  deps: DocumentTransferDependencies,
): GatewayDocumentTransferUploadHandler {
  return async ({ user, request, pathname, scope: requested, signal }) => {
    if (deps.local !== undefined) {
      return deps.local.serveUpload({ user, request, pathname, scope: requested, signal })
    }
    const targetPath = runtimeUploadPath(pathname)
    const authorized = await authorizedScope(deps, user, requested, 'write')
    return withRuntimeLeases(deps, [authorized.runtime], async () => {
      const method = request.method ?? 'GET'
      const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'DELETE'
      try {
        let response: Response
        try {
          response = await fetch(`http://127.0.0.1:${String(authorized.runtime.port)}${targetPath}`, {
            method,
            headers: uploadHeaders(request, authorized.runtime, authorized.assertion),
            ...(hasBody ? {
              body: Readable.toWeb(request) as ReadableStream<Uint8Array>,
              duplex: 'half' as const,
            } : {}),
            redirect: 'error',
            signal,
          } as RequestInit & { duplex?: 'half' })
        } catch (error) {
          if (signal.aborted) throw signal.reason
          throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Target document runtime is unavailable.')
        }
        if (response.status === 204) return new Response(null, { status: 204 })
        let body: unknown
        try {
          body = await responseJson(response, responseLimit(deps))
        } catch (error) {
          if (error instanceof ResponseBodyTooLargeError) {
            throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime response is too large.')
          }
          throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime returned invalid upload JSON.')
        }
        if (!response.ok) {
          return new Response(JSON.stringify(uploadErrorEnvelope(body)), {
            status: response.status,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        }
        return new Response(JSON.stringify(safeUploadSession(body)), {
          status: response.status,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      } finally {
        drainForwardedRequest(request, hasBody)
      }
    })
  }
}

/** Public prefix for full-scope document operations. */
export const DOCUMENT_SCOPE_PATH = '/api/documents/scope'

export function scopeRuntimePath(operation: GatewayDocumentScopeOperation): string {
  switch (operation) {
    case 'list': return '/api/documents'
    case 'directories': return '/api/documents/directories'
    case 'content': return '/api/documents/content'
    case 'trash': return '/api/documents/trash'
    case 'restore': return '/api/documents/restore'
    case 'purge': return '/api/documents/purge'
    case 'folders': return '/api/documents/folders'
    case 'move': return '/api/documents/move'
    case 'delete': return '/api/documents/trash'
    case 'overview': return '/api/documents/overview'
    case 'history': return '/api/documents/history'
    default:
      return assertNeverScopeOperation(operation)
  }
}

function assertNeverScopeOperation(value: never): never {
  throw new Error(`unexpected document scope operation: ${String(value)}`)
}

export function publicDocumentBody(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => publicDocumentBody(item))
  if (value === null || typeof value !== 'object') return value
  const row = value as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(row)) {
    if (key === 'path' || key === 'trashPath') {
      result[key] = ''
      continue
    }
    result[key] = publicDocumentBody(item)
  }
  return result
}

function responseWithSafeJson(response: Response, body: unknown): Response {
  return new Response(JSON.stringify(publicDocumentBody(body)), {
    status: response.status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function inlinePreviewMedia(mediaType: string): boolean {
  return mediaType.startsWith('image/') || mediaType === 'application/pdf'
    || mediaType.startsWith('text/') || mediaType === 'application/json'
    || mediaType === 'application/xml' || mediaType === 'application/x-yaml'
    || mediaType === 'application/javascript' || mediaType.endsWith('+json') || mediaType.endsWith('+xml')
}

/**
 * Create a Gateway broker for complete operations in a selected document scope.
 * Every request is authorized independently; the runtime never receives a
 * browser-visible URL or an unverified path.
 */
export function createGatewayDocumentScopeHandler(
  deps: DocumentTransferDependencies,
): GatewayDocumentScopeHandler {
  return async ({ user, request, response: clientResponse, operation, scope: requested, signal }) => {
    signal.throwIfAborted()
    if (deps.local !== undefined) {
      return deps.local.serveScope({ user, request, response: clientResponse, operation, scope: requested, signal })
    }
    const read = operation === 'list' || operation === 'directories' || operation === 'content'
      || (operation === 'trash' && (request.method ?? 'GET') === 'GET')
    const authorized = await authorizedScope(deps, user, requested, read ? 'read' : 'write')
    signal.throwIfAborted()
    const releaseLease = await acquireRuntimeLease(deps, authorized.runtime)
    let handedOff = false
    const incoming = new URL(request.url ?? '/', 'http://gateway')
    incoming.searchParams.delete('scope')
    const target = new URL(scopeRuntimePath(operation), `http://127.0.0.1:${String(authorized.runtime.port)}`)
    for (const [key, value] of incoming.searchParams) target.searchParams.append(key, value)
    const headers = headersFor(authorized.runtime, authorized.assertion)
    const method = request.method ?? 'GET'
    const forwardMethod = operation === 'delete' && method === 'DELETE' ? 'POST' : method
    const hasBody = forwardMethod !== 'GET' && forwardMethod !== 'HEAD' && forwardMethod !== 'DELETE'
    const startedAt = Date.now()
    // Content responses are handed off as streams and may legitimately outlive
    // the metadata deadline; all JSON document operations get the bounded
    // Gateway timeout so a stalled runtime cannot leave the browser loading
    // forever.
    const configuredTimeoutMs = documentScopeTimeoutMs(deps)
    const timeoutSignal = operation === 'content' ? undefined : AbortSignal.timeout(configuredTimeoutMs)
    const upstreamSignal = timeoutSignal === undefined ? signal : AbortSignal.any([signal, timeoutSignal])
    let response: Response
    try {
      signal.throwIfAborted()
      try {
        response = await fetch(target, {
          method: forwardMethod,
          headers,
          ...(hasBody ? { body: Readable.toWeb(request) as ReadableStream<Uint8Array>, duplex: 'half' as const } : {}),
          redirect: 'error',
          signal: upstreamSignal,
        } as RequestInit & { duplex?: 'half' })
      } catch {
        if (signal.aborted) throw signal.reason
        if (timeoutSignal?.aborted === true) throw documentScopeTimeoutError(operation, requested, startedAt)
        throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Document scope is temporarily unavailable.')
      }
      if (operation === 'content' && response.ok) {
        const mediaType = (response.headers.get('content-type') ?? '').split(';', 1)[0] ?? ''
        const inline = incoming.searchParams.get('inline') === '1' && inlinePreviewMedia(mediaType)
        if (incoming.searchParams.get('inline') === '1' && !inline) {
          await response.body?.cancel()
          return new Response(null, { status: 415, headers: { 'cache-control': 'no-store' } })
        }
        const frameAncestors = inline && mediaType === 'application/pdf' ? "'self'" : "'none'"
        const contentDisposition = response.headers.get('content-disposition')
        const outputHeaders = new Headers(response.headers)
        outputHeaders.set('cache-control', 'private, no-store')
        outputHeaders.set('x-content-type-options', 'nosniff')
        outputHeaders.set('content-security-policy', `default-src 'none'; img-src 'self' data:; frame-ancestors ${frameAncestors}; sandbox`)
        if (inline) outputHeaders.set('content-disposition', 'inline')
        else if (contentDisposition === null) outputHeaders.set('content-disposition', 'attachment')
        handedOff = true
        return leaseResponse(new Response(response.body, { status: response.status, headers: outputHeaders }), releaseLease)
      }
      if (response.status === 204) return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
      let body: unknown
      try {
        body = await responseJson(response, responseLimit(deps))
      } catch (error) {
        if (signal.aborted) throw signal.reason
        if (timeoutSignal?.aborted === true) throw documentScopeTimeoutError(operation, requested, startedAt)
        if (error instanceof ResponseBodyTooLargeError) {
          throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime response is too large.')
        }
        // A malformed runtime body may contain a private path or other
        // implementation detail. Never pass it through the browser broker.
        throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The target runtime returned invalid document metadata.')
      }
      return responseWithSafeJson(response, body)
    } finally {
      drainForwardedRequest(request, hasBody)
      if (!handedOff) await releaseDocumentLease(releaseLease)
    }
  }
}

async function authorizedAdministratorScope(
  deps: DocumentTransferDependencies,
  actor: UserRow,
  requested: DocumentTransferScope,
  personalOwnerId: number | undefined,
): Promise<AuthorizedScope> {
  if (actor.role !== 'admin') {
    throw new DocumentTransferError('DOCUMENT_ADMIN_FORBIDDEN', 403, 'Only organization administrators can manage document lifecycle.')
  }
  if (requested.kind !== 'personal' || personalOwnerId === undefined || personalOwnerId === actor.id) {
    return authorizedScope(deps, actor, requested, 'write')
  }
  const owner = await deps.users.getById(personalOwnerId)
  if (owner === null) throw new DocumentTransferError('COLLABORATION_FORBIDDEN', 403, 'Personal document scope is unavailable.')
  const identity: ScopeIdentity = { kind: 'personal', id: owner.id, label: 'Personal documents', runtimeId: requested.runtimeId }
  const runtime = await runtimeFor(deps, identity, owner)
  return {
    identity,
    runtime,
    assertion: deps.principals.issue({
      user: actor,
      scope: { kind: 'personal' },
      runtime: { ...runtime.target, generation: runtime.generation },
      purpose: 'document-admin',
    }),
  }
}

/** Create a Gateway broker for administrator document recovery actions. */
export function createGatewayDocumentAdminHandler(
  deps: DocumentTransferDependencies,
): GatewayDocumentAdminHandler {
  return async ({ user, scope: requested, personalOwnerId, docId, identity, trashId, action, signal }) => {
    if (deps.local !== undefined) {
      return deps.local.serveAdmin({ user, scope: requested, personalOwnerId, docId, identity, trashId, action, signal })
    }
    const authorized = await authorizedAdministratorScope(deps, user, requested, personalOwnerId)
    const release = await acquireRuntimeLease(deps, authorized.runtime)
    let handedOff = false
    try {
      const path = action === 'trash' ? '/api/documents/trash'
        : action === 'restore' ? '/api/documents/restore' : '/api/documents/purge'
      const target = new URL(path, `http://127.0.0.1:${String(authorized.runtime.port)}`)
      target.searchParams.set('id', docId)
      if (identity !== undefined) {
        target.searchParams.set('incarnationId', identity.incarnationId)
        target.searchParams.set('revision', String(identity.revision))
      }
      if (trashId !== undefined) target.searchParams.set('trashId', trashId)
      const method = action === 'purge' ? 'DELETE' : 'POST'
      const startedAt = Date.now()
      const upstream = documentUpstreamSignal(deps, signal)
      let response: Response
      try {
        response = await fetch(target, {
          method,
          headers: headersFor(authorized.runtime, authorized.assertion),
          redirect: 'error',
          signal: upstream.signal,
        })
      } catch (error) {
        if (signal.aborted) throw signal.reason
        if (upstream.timeoutSignal.aborted) throw documentScopeTimeoutError(action, requested, startedAt)
        throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Document runtime is unavailable.')
      }
      if (response.status === 204) {
        await release().catch(() => {})
        handedOff = true
        return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
      }
      let body: unknown
      try { body = await responseJson(response, responseLimit(deps)) } catch (error) {
        if (signal.aborted) throw signal.reason
        if (upstream.timeoutSignal.aborted) throw documentScopeTimeoutError(action, requested, startedAt)
        if (error instanceof ResponseBodyTooLargeError) throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The runtime response is too large.')
        throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The runtime returned invalid document metadata.')
      }
      const result = responseWithSafeJson(response, body)
      await release().catch(() => {})
      handedOff = true
      return result
    } finally {
      if (!handedOff) await release().catch(() => {})
    }
  }
}

/** Create a safe target-folder listing for one authorized alternate scope. */
export function createDocumentTransferDirectoriesHandler(
  deps: DocumentTransferDependencies,
): RuntimeDocumentTransferDirectoriesHandler {
  return async ({ principal, payload, signal }) => {
    const candidate = record(payload)
    if (candidate?.version !== 1) throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid document directory request.')
    const requested = scopeForPrincipal(scope(candidate.scope), principal)
    const actor = syntheticUser(principal)
    const listing = async (): Promise<{ readonly status: number; readonly body: unknown; readonly identity: Pick<ScopeIdentity, 'kind' | 'label'> }> => {
      if (deps.local !== undefined) return deps.local.listDirectories(actor, requested, signal)
      const authorized = await authorizedScope(deps, actor, requested, 'read')
      return withRuntimeLeases(deps, [authorized.runtime], async () => {
        const startedAt = Date.now()
        const upstream = documentUpstreamSignal(deps, signal)
        let response: Response
        try {
          response = await fetch(`http://127.0.0.1:${String(authorized.runtime.port)}/api/documents/directories`, {
            method: 'GET', headers: headersFor(authorized.runtime, authorized.assertion),
            signal: upstream.signal,
          })
        } catch (error) {
          if (signal?.aborted) throw signal.reason
          if (upstream.timeoutSignal.aborted) throw documentScopeTimeoutError('directories', requested, startedAt)
          throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Document directory listing is unavailable.')
        }
        let body: unknown
        try {
          body = await responseJson(response, responseLimit(deps))
        } catch (error) {
          if (signal?.aborted) throw signal.reason
          if (upstream.timeoutSignal.aborted) throw documentScopeTimeoutError('directories', requested, startedAt)
          if (error instanceof ResponseBodyTooLargeError) {
            throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime response is too large.')
          }
          throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned invalid directory JSON.')
        }
        return { status: response.status, body, identity: authorized.identity }
      })
    }
    const listed = await listing()
    if (listed.status < 200 || listed.status > 299) {
      throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Document directory listing is unavailable.')
    }
    const value = record(listed.body)
    if (!Array.isArray(value?.directories) || value.directories.length > 2000) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned an invalid directory listing.')
    }
    const directories = value.directories.map(entry => {
      const item = record(entry)
      if (!validRelativeId(item?.directoryId, true) || !nonEmptyString(item?.name) || item.name.length > 255
        || /[\\/\u0000-\u001f\u007f]/u.test(item.name)) {
        throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned invalid directory metadata.')
      }
      return { directoryId: item.directoryId, name: item.name }
    })
    return { version: 1, scope: { kind: listed.identity.kind, label: listed.identity.label }, directories }
  }
}

/** Create one folder after checking target project write authority. */
export function createDocumentTransferDirectoryCreateHandler(
  deps: DocumentTransferDependencies,
): RuntimeDocumentTransferDirectoryCreateHandler {
  return async ({ principal, payload, signal }) => {
    const candidate = record(payload)
    if (candidate?.version !== 1 || typeof candidate.name !== 'string' || candidate.name === ''
      || candidate.name.length > 255 || !validRelativeId(candidate.directory, true)) {
      throw new DocumentTransferError('INVALID_DOCUMENT_TRANSFER', 400, 'Invalid target document directory.')
    }
    const requested = scopeForPrincipal(scope(candidate.scope), principal)
    const actor = syntheticUser(principal)
    const directory = candidate.directory as string
    const name = candidate.name as string
    const created = deps.local !== undefined
      ? await deps.local.createDirectory(actor, requested, directory, name, signal)
      : await (async (): Promise<{ readonly status: number; readonly body: unknown; readonly identity: Pick<ScopeIdentity, 'kind' | 'label'> }> => {
        const authorized = await authorizedScope(deps, actor, requested, 'write')
        return withRuntimeLeases(deps, [authorized.runtime], async () => {
          const startedAt = Date.now()
          const upstream = documentUpstreamSignal(deps, signal)
          let response: Response
          try {
            response = await fetch(`http://127.0.0.1:${String(authorized.runtime.port)}/api/documents/folders?directory=${encodeURIComponent(directory)}&name=${encodeURIComponent(name)}`, {
              method: 'POST', headers: headersFor(authorized.runtime, authorized.assertion),
              signal: upstream.signal,
            })
          } catch (error) {
            if (signal?.aborted) throw signal.reason
            if (upstream.timeoutSignal.aborted) throw documentScopeTimeoutError('folders', requested, startedAt)
            throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Target folder creation is unavailable.')
          }
          let body: unknown
          try {
            body = await responseJson(response, responseLimit(deps))
          } catch (error) {
            if (signal?.aborted) throw signal.reason
            if (upstream.timeoutSignal.aborted) throw documentScopeTimeoutError('folders', requested, startedAt)
            if (error instanceof ResponseBodyTooLargeError) {
              throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime response is too large.')
            }
            throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned invalid folder JSON.')
          }
          return { status: response.status, body, identity: authorized.identity }
        })
      })()
    if (created.status < 200 || created.status > 299) {
      const error = responseError(created.body)
      throw new DocumentTransferError(error.code, created.status, error.message)
    }
    const row = record(created.body)
    if (!validRelativeId(row?.directoryId, false) || !nonEmptyString(row.name)) {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The document runtime returned invalid folder metadata.')
    }
    return { version: 1, scope: { kind: created.identity.kind, label: created.identity.label }, directory: { directoryId: row.directoryId, name: row.name } }
  }
}

/** Build a short-lived metadata-only plan; commit rechecks every permission. */
export function createDocumentTransferPlanHandler(
  deps: DocumentTransferDependencies,
): RuntimeDocumentTransferPlanHandler {
  const list = createDocumentTransferListHandler(deps)
  const limits = resolvePlanLimits(deps.transferPlanLimits)
  return async ({ subject, principal, payload, signal }) => {
    const input = requestForPrincipal(payload, principal)
    if (input.targets !== undefined && input.targets.length > 1 && principal.user.role !== 'admin') {
      throw new DocumentTransferError('DOCUMENT_TRANSFER_MULTI_TARGET_FORBIDDEN', 403, 'Only organization administrators can create multi-target plans.')
    }
    const targetScopes = input.targets ?? [input.target]
    const targetSummaries: DocumentTransferScopeSummary[] = []
    for (const target of targetScopes) {
      if (deps.browser !== undefined) {
        const identity = await deps.browser.authorize(target, 'write')
        targetSummaries.push({ kind: identity.kind, label: identity.label })
        continue
      }
      if (target.kind === 'personal') {
        targetSummaries.push({ kind: 'personal', label: 'Personal documents' })
        continue
      }
      let membership: Awaited<ReturnType<GatewayCollaborationService['projectForUser']>>
      try { membership = await deps.collaboration.projectForUser(target.projectId, principal.user.id) } catch {
        throw new DocumentTransferError('COLLABORATION_UNAVAILABLE', 503, 'Target project authorization is unavailable.')
      }
      if (membership === null || (membership.mode !== 'rw' && !membership.administrator)) {
        throw new DocumentTransferError('COLLABORATION_FORBIDDEN', 403, 'You cannot add documents to this project scope.')
      }
      targetSummaries.push({ kind: 'project', label: membership.name })
    }
    const sourceDirectories = new Map<string, Set<string>>()
    for (const { docId } of input.documents) {
      const directory = docId.split('/').slice(0, -1).join('/')
      const wanted = sourceDirectories.get(directory) ?? new Set<string>()
      wanted.add(docId)
      sourceDirectories.set(directory, wanted)
    }
    const found = new Map<string, DocumentTransferTargetRef>()
    let sourceSummary: DocumentTransferScopeSummary | undefined
    if (deps.browser !== undefined) {
      const browser = deps.browser
      const identity = await browser.authorize(input.source, 'read')
      sourceSummary = { kind: identity.kind, label: identity.label }
      for (const document of input.documents) {
        const upstream = documentUpstreamSignal(deps, signal)
        const url = new URL(browser.url(input.source, '/api/documents/scope/content'))
        url.searchParams.set('id', document.docId)
        const response = await fetch(url, { method: 'HEAD', headers: await browser.headers(upstream.signal), signal: upstream.signal, redirect: 'error' })
        if (!response.ok) throw new DocumentTransferError(response.status === 404 ? 'DOCUMENT_NOT_FOUND' : 'DOCUMENT_TRANSFER_FAILED', response.status, 'Source document metadata is unavailable.')
        const length = response.headers.get('content-length'), modified = response.headers.get('last-modified')
        if (length === null || !/^(0|[1-9][0-9]*)$/u.test(length) || modified === null) throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'Source document metadata is incomplete.')
        found.set(document.docId, targetRef({ docId: document.docId, name: contentName(response, sourceName(document.docId)),
          bytes: Number(length), mediaType: (response.headers.get('content-type') ?? 'application/octet-stream').split(';', 1)[0],
          modifiedAt: Date.parse(modified), identity: contentIdentity(response) }))
      }
    } else {
      let pages = 0
      for (const [directory, remaining] of sourceDirectories) {
        let cursor: string | undefined
        const seenCursors = new Set<string>()
        do {
          if (pages >= 500 || (cursor !== undefined && seenCursors.has(cursor))) {
            throw new DocumentTransferError('DOCUMENT_TRANSFER_FAILED', 502, 'The source runtime returned a repeating document cursor.')
          }
          if (cursor !== undefined) seenCursors.add(cursor)
          pages += 1
          const listed = await list({
            subject,
            principal,
            signal,
            payload: {
              version: 1,
              scope: input.source,
              directory,
              documentsOnly: true,
              limit: 100,
              ...(cursor === undefined ? {} : { cursor }),
            },
          })
          sourceSummary = listed.scope
          for (const document of listed.documents) {
            if (remaining.delete(document.docId)) found.set(document.docId, document)
          }
          cursor = listed.nextCursor
        } while (cursor !== undefined && remaining.size > 0)
        if (remaining.size > 0) {
          throw new DocumentTransferError('DOCUMENT_NOT_FOUND', 404, 'One or more source documents are unavailable.')
        }
      }
    }
    const documents = input.documents.map(document => found.get(document.docId)!)
    const now = Date.now()
    pruneTransferPlans(now)
    const bytes = transferPlanBytes(principal.organization, principal.user.id, input)
    assertTransferPlanCapacity(principal.organization, principal.user.id, bytes, limits)
    const planId = randomUUID()
    const expiresAt = now + TRANSFER_PLAN_TTL_MS
    retainTransferPlan(planId, {
      organization: principal.organization,
      actorId: principal.user.id,
      source: input.source,
      target: input.target,
      ...(input.targets === undefined ? {} : { targets: input.targets }),
      ...(input.directory === undefined ? {} : { directory: input.directory }),
      documents: input.documents,
      expiresAt,
      bytes,
    })
    scheduleTransferPlanCleanup()
    return {
      version: 1,
      planId,
      source: sourceSummary!,
      target: targetSummaries[0]!,
      ...(input.directory === undefined ? {} : { directory: input.directory }),
      documents,
      expiresAt,
      ...(targetSummaries.length <= 1 ? {} : { targets: targetSummaries.map(target => ({ target, documents })) }),
    }
  }
}
