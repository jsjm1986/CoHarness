/** Gateway PostgreSQL session persistence provider. @module @deepseek-ai/dsh-session-persistence-gateway */

import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-collaboration'
import type {
  GatewayRequestPrincipal,
  GatewayRuntimeRequestInit,
} from '@deepseek-ai/dsh-gateway-runtime'
import {
  DEFAULT_GATEWAY_RESPONSE_MAX_BYTES,
  GatewayResponseTooLargeError,
  readGatewayResponseJson,
} from '@deepseek-ai/dsh-gateway-runtime'
import {
  GatewaySessionCreationAuthorization,
  type GatewaySessionCreationAuthorization as SessionCreationAuthorization,
} from '@deepseek-ai/dsh-gateway-runtime'
import { isSessionSurfaceOp } from '@deepseek-ai/dsh-session-format/surface'
import {
  isSurfaceEligibleType,
  KNOWN_SESSION_EVENT_TYPES,
  SESSION_FORMAT_VERSION,
  SessionDraftId,
  SessionId,
  SessionLogOffset,
  type Session,
  type SessionEvent,
  type SessionHeader,
  type SessionLogOffset as SessionLogOffsetType,
  type SessionPreparation,
} from '@deepseek-ai/dsh-session'
import SessionPersistence, {
  assertVersion,
  DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  DEFAULT_MAX_PENDING_EVENTS_PER_SESSION,
  DEFAULT_WRITE_BATCH_MAX_DELAY_MS,
  DEFAULT_SESSION_HISTORY_INDEX_MAX_ITEMS,
  MAX_WRITE_BATCH_DELAY_MS,
  mountPersistenceProvider,
  PersistenceCoordinator,
  SessionPersistenceRevision,
  type ReservedProjectDraft,
  type SessionDraftModelSelection,
  type SessionDraftReservation,
  type SessionDraftReservationRequest,
  type SessionContentMetadata,
  type PersistenceBackend,
  type SessionEventSuffix,
  type SessionInspection,
  type SessionLocation,
  type SessionHandleInspection,
  type SessionStorageMetadata,
  type SessionPersistenceSnapshot,
  type SessionHistoryIndex,
  type SessionHistoryIndexItem,
  type SessionPersistenceRevision as PersistenceRevision,
  SessionPersistenceNotFoundError,
  SessionPersistenceReadError,
  SessionPersistenceReadCursor,
  type SessionPersistencePage,
  type SessionPersistencePageRequest,
  type StoredPrefix,
  type StoredSuffix,
  validateStoredEvents,
} from '@deepseek-ai/dsh-session-persistence'

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const MAX_TIMER_DELAY_MS = 2_147_483_647
const GATEWAY_SESSION_RESPONSE_MAX_BYTES = DEFAULT_GATEWAY_RESPONSE_MAX_BYTES
/** Reserve one quarter of the 64 MiB Gateway request ceiling for JSON envelope overhead. */
export const DEFAULT_GATEWAY_MAX_PENDING_BYTES = Math.floor(GATEWAY_SESSION_RESPONSE_MAX_BYTES * 0.75)
/** One page has a 512 KiB event budget; retain bounded envelope headroom on the wire. */
const GATEWAY_SESSION_PAGE_RESPONSE_MAX_BYTES = 1024 * 1024
const MIGRATED_PAGE_CURSOR_PREFIX = 'migrated:'
const EVENT_ENVELOPE_KEYS = new Set([
  'type',
  'seq',
  'time',
  'data',
  'surfaceOp',
  'sourceEventSeqs',
  'ignorable',
])

interface PendingSessionCreation {
  visibility: 'project' | 'private'
  header: GatewayWireHeader
  principal: GatewayRequestPrincipal
  authorization?: Promise<SessionCreationAuthorization>
  unregister: () => void
}

interface DraftReservationState {
  request: SessionDraftReservationRequest
}

/** Provider tunables for coordinator caching, write coalescing, and loopback requests. */
export interface Config {
  /** Maximum number of cold prepared sessions retained for a later resume. */
  preparedSessionCacheSize?: number
  /** Maximum delay before one live event batch is flushed. */
  writeBatchMaxDelayMs?: number
  /** Maximum events retained in one live session's pending write queue. */
  maxPendingEvents?: number
  /** Maximum UTF-8 JSON bytes retained in one live session's pending write queue. */
  maxPendingBytes?: number
  /** Deadline for one internal Gateway HTTP request. */
  requestTimeoutMs?: number
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readDraftModelSelection(value: unknown): SessionDraftModelSelection | undefined {
  if (value === undefined) return undefined
  const selection = record(value)
  if (typeof selection?.provider !== 'string' || selection.provider === ''
    || typeof selection.model !== 'string' || selection.model === ''
    || (selection.reasoningEffort !== undefined && (typeof selection.reasoningEffort !== 'string' || selection.reasoningEffort === ''))) {
    throw new SessionPersistenceReadError('protocol', 'Gateway returned an invalid project draft model selection')
  }
  return { provider: selection.provider, model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }) }
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function safeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

function jsonSerializable(value: unknown): boolean {
  try {
    const encoded: unknown = JSON.stringify(value)
    return typeof encoded === 'string'
  } catch {
    return false
  }
}

/** Preserve a stable persistence category across fetch and response decoding. */
function classifyGatewayReadError(
  error: unknown,
  callerSignal?: AbortSignal,
  effectiveSignal?: AbortSignal,
): SessionPersistenceReadError {
  if (error instanceof SessionPersistenceReadError) return error
  if (callerSignal?.aborted) {
    return new SessionPersistenceReadError('aborted', 'Gateway session persistence request was cancelled', { cause: error })
  }
  if (effectiveSignal?.aborted) {
    return new SessionPersistenceReadError('timeout', 'Gateway session persistence request timed out', { cause: error })
  }
  if (error instanceof GatewayResponseTooLargeError) {
    return new SessionPersistenceReadError('too-large', 'Gateway session persistence response exceeds its byte limit', { cause: error })
  }
  if (error instanceof SyntaxError) {
    // The parser detail is an implementation diagnostic (and may include a
    // proxy body); keep it out of the durable turn failure shown to users.
    return new SessionPersistenceReadError('protocol', 'Gateway session persistence returned invalid JSON')
  }
  const code = typeof error === 'object' && error !== null
    ? (error as { code?: unknown }).code
    : undefined
  if (code === 'ETIMEDOUT' || code === '57014' || (error instanceof Error && error.name === 'TimeoutError')) {
    return new SessionPersistenceReadError('timeout', 'Gateway session persistence request timed out', { cause: error })
  }
  return new SessionPersistenceReadError('dependency', 'Gateway session persistence is temporarily unavailable', { cause: error })
}

function throwGatewayResponseError(response: Response, value: unknown): never {
  const recordValue = record(value)
  const code = recordValue?.code
  const refused = (category: SessionPersistenceReadError['code'], message: string): SessionPersistenceReadError =>
    Object.assign(new SessionPersistenceReadError(category, message), { status: response.status })
  if (response.status >= 500 || code === 'internal' || code === 'runtime-internal') {
    throw refused('dependency', 'Gateway session persistence is temporarily unavailable')
  }
  if (response.status === 401 || response.status === 403 || code === 'forbidden') {
    throw refused('dependency', 'Gateway session persistence rejected this operation')
  }
  if (code === 'too-large' || code === 'aborted' || code === 'timeout'
    || code === 'dependency' || code === 'protocol') {
    const detail = recordValue?.message
    throw refused(
      code,
      typeof detail === 'string' ? detail : `Gateway session persistence request failed (${code})`,
    )
  }
  throw refused('dependency', 'Gateway session persistence request was rejected')
}

/** Convert response-shape validation failures into the public protocol category. */
function protocolReadError(error: unknown, fallback: string): SessionPersistenceReadError {
  if (error instanceof SessionPersistenceReadError) return error
  return new SessionPersistenceReadError(
    'protocol',
    error instanceof Error && error.message !== '' ? error.message : fallback,
    { cause: error },
  )
}

/**
 * The session header as the Gateway stores and returns it. The wire keeps the
 * exact inherited cut as `seedLength` (the Gateway schema is the authority);
 * the Host header exposes only `isSeeded` and carries the integer beside it
 * as storage metadata.
 */
interface GatewayWireHeader extends Omit<SessionHeader, 'isSeeded'> {
  readonly seedLength?: number
}

/** Project Host storage metadata onto the Gateway wire header. */
function wireHeader(storage: SessionStorageMetadata): GatewayWireHeader {
  const { isSeeded, ...header } = storage.meta
  return { ...header, ...(isSeeded ? { seedLength: storage.inheritedEventCount } : {}) }
}

/** Storage metadata for a live Session's creation: header plus its exact inherited cut. */
function storageOf(session: Session): SessionStorageMetadata {
  return { meta: session.header, inheritedEventCount: session.inheritedEventCount }
}

/** Storage metadata for a Service Definition `create`: seeded only when the caller supplies the cut. */
function storageForCreate(meta: SessionHeader, inheritedEventCount: SessionLogOffsetType | undefined): SessionStorageMetadata {
  return { meta, inheritedEventCount: SessionLogOffset(inheritedEventCount ?? 0) }
}

function headerFrom(value: unknown): SessionHeader {
  return storageFrom(value).meta
}

function storageFrom(value: unknown): SessionStorageMetadata {
  const header = record(value)
  if (typeof header?.id !== 'string' || header.id === '' || !safeInteger(header.version)
    || !nonNegativeInteger(header.createdAt) || !optionalString(header.cwd)
    || !optionalString(header.parentSession)
    || (header.seedLength !== undefined && !nonNegativeInteger(header.seedLength))
    || (header.origin !== undefined && header.origin !== 'subagent')
    || (header.delegationDepth !== undefined && !nonNegativeInteger(header.delegationDepth))
    || !optionalString(header.agentPreset)
    || (header.draft !== undefined && typeof header.draft !== 'boolean')
    || (header.sshTarget !== undefined && !(safeInteger(header.sshTarget) && header.sshTarget > 0))) {
    throw new Error('Gateway returned an invalid session header')
  }
  return {
    meta: {
      id: SessionId(header.id),
      // The physical generation version stays visible until adoption migrates it.
      version: header.version as SessionHeader['version'],
      createdAt: header.createdAt,
      ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
      ...(header.parentSession === undefined ? {} : { parentSession: SessionId(header.parentSession) }),
      isSeeded: header.seedLength !== undefined,
      ...(header.origin === undefined ? {} : { origin: header.origin }),
      ...(header.delegationDepth === undefined ? {} : { delegationDepth: header.delegationDepth }),
      ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
      ...(header.draft === undefined ? {} : { draft: header.draft }),
      ...(header.sshTarget === undefined ? {} : { sshTarget: header.sshTarget }),
    },
    inheritedEventCount: SessionLogOffset(header.seedLength ?? 0),
  }
}

function snapshotHeader(value: Record<string, unknown> | undefined, id?: SessionId): SessionPersistenceSnapshot {
  if (typeof value?.revision !== 'string' || value.revision === '') {
    throw new SessionPersistenceReadError('protocol', 'Gateway returned an invalid session revision')
  }
  let header: SessionHeader
  try {
    header = headerFrom(value.header)
  } catch (error: unknown) {
    throw protocolReadError(error, 'Gateway returned an invalid session header')
  }
  if (id !== undefined && header.id !== id) {
    throw new SessionPersistenceReadError('protocol', 'Gateway returned metadata for another session')
  }
  return { header, revision: SessionPersistenceRevision(value.revision) }
}

function contentMetadataFrom(value: unknown): SessionContentMetadata | undefined {
  if (value === undefined) return undefined
  const content = record(value)
  const visibleContentSeq = content?.visibleContentSeq
  const lastPromptAt = content?.lastPromptAt
  if (typeof content?.blank !== 'boolean'
    || (visibleContentSeq !== null && !nonNegativeInteger(visibleContentSeq))
    || (lastPromptAt !== null && !nonNegativeInteger(lastPromptAt))) {
    throw new SessionPersistenceReadError('protocol', 'Gateway returned invalid session content metadata')
  }
  return {
    blank: content.blank,
    visibleContentSeq: visibleContentSeq === null ? null : visibleContentSeq,
    lastPromptAt: lastPromptAt === null ? null : lastPromptAt,
  }
}

/**
 * Validate one wire event list. Legacy-generation events predate the surface
 * protocol, so `legacy` relaxes only the `surfaceOp`/`sourceEventSeqs`
 * consistency rule; the coordinator's migration stamps the markers before
 * strict current-generation adoption sees the events.
 */
function eventsFrom(value: unknown, legacy = false): SessionEvent[] {
  if (!Array.isArray(value)) throw new Error('Gateway returned an invalid session event list')
  return value.map((candidate) => {
    const event = record(candidate)
    if (event === undefined || !Object.keys(event).every(key => EVENT_ENVELOPE_KEYS.has(key))
      || !Object.hasOwn(event, 'type') || typeof event.type !== 'string' || event.type === ''
      || !Object.hasOwn(event, 'seq') || !nonNegativeInteger(event.seq)
      || !Object.hasOwn(event, 'time') || !nonNegativeInteger(event.time)
      || !Object.hasOwn(event, 'data') || !jsonSerializable(event.data)
      || (Object.hasOwn(event, 'sourceEventSeqs') && (!Array.isArray(event.sourceEventSeqs)
        || !event.sourceEventSeqs.every(nonNegativeInteger)))
      || (Object.hasOwn(event, 'ignorable') && event.ignorable !== true)) {
      throw new Error('Gateway returned an invalid session event list')
    }
    const isSurfaceEvent = isSurfaceEligibleType(event.type) || event.type === 'steering/message'
    const hasSurfaceOp = Object.hasOwn(event, 'surfaceOp')
    const hasSourceEventSeqs = Object.hasOwn(event, 'sourceEventSeqs')
    // An unknown ignorable record keeps opaque surface metadata, matching the
    // runtime's adoption rule.
    const opaqueMetadata = !KNOWN_SESSION_EVENT_TYPES.has(event.type) && event.ignorable === true
    if (!legacy && ((isSurfaceEvent && (!hasSurfaceOp || !isSessionSurfaceOp(event.surfaceOp)))
      || (!isSurfaceEvent && !opaqueMetadata && (hasSurfaceOp || hasSourceEventSeqs)))) {
      throw new Error('Gateway returned an invalid session event list')
    }
    return candidate as SessionEvent
  })
}

function historyIndexFrom(value: unknown, maxItems: number): SessionHistoryIndex {
  const root = record(value)
  if (typeof root?.revision !== 'string' || root.revision === ''
    || !safeInteger(root.asOfSeq) || root.asOfSeq < -1
    || !nonNegativeInteger(root.totalTurns) || typeof root.truncated !== 'boolean'
    || !Array.isArray(root.items) || root.items.length > maxItems
    || root.items.length > root.totalTurns) {
    throw new SessionPersistenceReadError('protocol', 'Gateway returned an invalid history index')
  }
  const items: SessionHistoryIndexItem[] = root.items.map((candidate) => {
    const item = record(candidate)
    const prompt = item?.prompt
    const response = item?.response
    const turn = item?.turn
    const startSeq = item?.startSeq
    const endSeq = item?.endSeq
    const textValid = (text: unknown): text is string | undefined => text === undefined
      || (typeof text === 'string' && Array.from(text).length <= 160)
    if (!nonNegativeInteger(turn) || !nonNegativeInteger(startSeq)
      || !nonNegativeInteger(endSeq) || startSeq > endSeq
      || !textValid(prompt) || !textValid(response)) {
      throw new SessionPersistenceReadError('protocol', 'Gateway returned an invalid history index item')
    }
    return {
      turn,
      startSeq,
      endSeq,
      ...(prompt === undefined ? {} : { prompt }),
      ...(response === undefined ? {} : { response }),
    }
  })
  return {
    revision: SessionPersistenceRevision(root.revision),
    asOfSeq: root.asOfSeq,
    totalTurns: root.totalTurns,
    items,
    truncated: root.truncated,
  }
}

function deterministicBatchId(kind: 'append' | 'repair' | 'migrate', sessionId: SessionId, value: unknown): string {
  const bytes = createHash('sha256')
    .update(kind)
    .update('\0')
    .update(sessionId)
    .update('\0')
    .update(JSON.stringify(value))
    .digest()
    .subarray(0, 16)
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x50, 6)
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8)
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Reserved Gateway Session writes accepted by the project decision transaction. */
function isProjectDecisionEvent(event: { type: string; data: unknown }): boolean {
  if (event.type === 'project-question/opened') return true
  const source = record(record(event.data)?.source)
  return event.type === 'user/message' && source?.kind === 'user-question-reply' && record(source.projectDecision) !== undefined
}

/** Gateway-backed session persistence using `PersistenceCoordinator` for lifecycle orchestration. */
export class GatewaySessionPersistence extends SessionPersistence implements PersistenceBackend<never> {
  override readonly supportsRawArtifacts = false
  override readonly name = 'session-persistence-gateway'
  /** The Gateway recomputes and commits body migrations server-side. */
  readonly supportsBodyMigration = true

  static inject = ['sessions', 'gatewayRuntime']
  static Config: z<Config> = z.object({
    preparedSessionCacheSize: z.number().step(1).min(1).default(DEFAULT_PREPARED_SESSION_CACHE_SIZE),
    writeBatchMaxDelayMs: z.number().step(1).min(1).max(MAX_WRITE_BATCH_DELAY_MS)
      .default(DEFAULT_WRITE_BATCH_MAX_DELAY_MS),
    maxPendingEvents: z.number().step(1).min(1).default(DEFAULT_MAX_PENDING_EVENTS_PER_SESSION),
    maxPendingBytes: z.number().step(1).min(1).max(DEFAULT_GATEWAY_MAX_PENDING_BYTES)
      .default(DEFAULT_GATEWAY_MAX_PENDING_BYTES),
    requestTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_REQUEST_TIMEOUT_MS),
  })

  private readonly coordinator: PersistenceCoordinator<never>
  private readonly creations = new Map<SessionId, PendingSessionCreation>()
  private readonly drafts = new Map<SessionId, DraftReservationState>()
  private readonly requestTimeoutMs: number
  private readonly creationLifetime = new AbortController()
  private readonly creationTasks = new Set<Promise<unknown>>()

  constructor(ctx: Context, config: Config = {}, private readonly resources = ctx) {
    super(ctx)
    const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > MAX_TIMER_DELAY_MS) {
      throw new RangeError(`session-persistence-gateway requestTimeoutMs must be a positive safe integer no greater than ${String(MAX_TIMER_DELAY_MS)}`)
    }
    this.requestTimeoutMs = requestTimeoutMs
    const maxPendingBytes = config.maxPendingBytes ?? DEFAULT_GATEWAY_MAX_PENDING_BYTES
    if (!Number.isSafeInteger(maxPendingBytes) || maxPendingBytes < 1 || maxPendingBytes > DEFAULT_GATEWAY_MAX_PENDING_BYTES) {
      throw new RangeError(`session-persistence-gateway maxPendingBytes must be within 1..${String(DEFAULT_GATEWAY_MAX_PENDING_BYTES)}`)
    }
    resources.on('session/created', (session) => { this.rememberCreation(storageOf(session)) })
    this.coordinator = new PersistenceCoordinator(resources, this, {
      preparedSessionCacheSize: config.preparedSessionCacheSize ?? DEFAULT_PREPARED_SESSION_CACHE_SIZE,
      writeBatchMaxDelayMs: config.writeBatchMaxDelayMs ?? DEFAULT_WRITE_BATCH_MAX_DELAY_MS,
      maxPendingEvents: config.maxPendingEvents ?? DEFAULT_MAX_PENDING_EVENTS_PER_SESSION,
      maxPendingBytes,
    })
    resources.on('session/disposed', (session) => {
      if (this.creationLifetime.signal.aborted) return
      this.trackCreationTask(resources.sessions.flush(session).then(
        async () => {
          this.forgetCreation(session.id)
          await this.releaseDraftBestEffort(session.id)
        },
        () => {
          // The coordinator reports the failed retirement; retain creation identity for its retry.
        },
      ))
    })
  }

  /** PostgreSQL owns no independent local artifact per session. */
  override locate(_meta: SessionHeader): SessionLocation | undefined {
    return undefined
  }

  override materializeDetached(id: SessionId): Promise<void> {
    return this.coordinator.materializeDetached(id)
  }

  override discardDetached(id: SessionId): Promise<void> {
    return this.coordinator.discardDetached(id)
  }

  protected override pendingStorage(id: SessionId): SessionStorageMetadata | undefined {
    return this.coordinator.pendingStorage(id)
  }

  override listPending(): readonly SessionStorageMetadata[] {
    return this.coordinator.listPending()
  }

  override isPending(id: SessionId): boolean {
    return this.coordinator.isPending(id)
  }

  override liveStorage(id: SessionId): Promise<SessionStorageMetadata | undefined> {
    return this.coordinator.liveStorage(id)
  }

  override createStored(meta: SessionHeader, inheritedEventCount?: SessionLogOffsetType): Promise<void> {
    const creation = this.rememberCreation(storageForCreate(meta, inheritedEventCount))
    return this.coordinator.create(meta, inheritedEventCount).catch((error: unknown) => {
      if (creation !== undefined) this.forgetCreation(meta.id, creation)
      throw error
    })
  }

  /* jscpd:ignore-start -- each persistence provider repeats the narrow Service Definition adapter. */
  override append(id: SessionId, events: readonly SessionEvent[]): Promise<void> {
    return this.coordinator.append(id, events)
  }

  /**
   * Commit the opening or adopted message of a project question through the existing Session writer.
   * @param session - exact attached Session that reserved its next sequence.
   * @param event - unopened candidate containing the original call or the Gateway's reply.
   * @param signal - cancellation of the project question writer.
   * @returns the content database's acceptance of the original question or reply version.
   */
  confirmProjectEvent(session: Session, event: SessionEvent, signal?: AbortSignal): Promise<void> {
    const agent = this.ctx.get('agents')?.get(session.id)
    if (this.ctx.gatewayRuntime.identity.kind !== 'project' || agent?.session !== session
      || !this.ctx.get('agents')?.roots().includes(agent) || session.header.parentSession !== undefined
      || !isProjectDecisionEvent(event)) {
      throw new Error('project decision publication requires its original live root and tagged event')
    }
    return this.coordinator.confirmPublication(session, event, signal)
  }

  /** Ask the authenticated Gateway to remove a root conversation tree on behalf of the current principal, who must manage it. */
  override async remove(id: SessionId, signal?: AbortSignal): Promise<void> {
    await this.request('/internal/runtime/session/remove', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: id }),
      principal: true,
    }, signal)
  }

  override async reserveDraft(request: SessionDraftReservationRequest): Promise<SessionDraftReservation | undefined> {
    const visibility = request.visibility
      ?? (this.ctx.get('collaboration')?.currentCreation()?.visibility
        ?? (this.ctx.gatewayRuntime.requireCurrent().claims.scope.kind === 'personal' ? 'personal' : 'project'))
    const value = record(await this.request('/internal/runtime/session/draft/reserve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        draftId: request.draftId,
        sessionId: request.sessionId,
        cwd: request.cwd,
        visibility,
        ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
        ...(request.sshTarget === undefined ? {} : { sshTarget: request.sshTarget }),
      }),
      principal: true,
    }))
    if (typeof value?.sessionId !== 'string' || value.sessionId === ''
      || !nonNegativeInteger(value.leaseExpiresAt)) {
      throw new Error('Gateway returned an invalid draft reservation')
    }
    const canonical = {
      ...request,
      sessionId: SessionId(value.sessionId),
      visibility,
    }
    this.drafts.set(canonical.sessionId, { request: canonical })
    const modelSelection = readDraftModelSelection(value.modelSelection)
    return { sessionId: canonical.sessionId, leaseExpiresAt: value.leaseExpiresAt,
      ...(modelSelection === undefined ? {} : { modelSelection }) }
  }

  override async reservedProjectDraft(id: SessionId, signal?: AbortSignal): Promise<ReservedProjectDraft | undefined> {
    if (this.ctx.gatewayRuntime.identity.kind !== 'project') return undefined
    const response = await this.optional('/internal/runtime/session/draft/recover', signal, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: id }),
      principal: true,
    })
    if (response === undefined) return undefined
    const value = record(response)
    if (value?.sessionId !== id || typeof value.draftId !== 'string' || value.draftId === ''
      || typeof value.cwd !== 'string' || value.cwd === '' || (value.visibility !== 'project' && value.visibility !== 'private')
      || (value.agentPreset !== undefined && typeof value.agentPreset !== 'string')
      || (value.sshTarget !== undefined && (!safeInteger(value.sshTarget) || value.sshTarget < 1))) {
      throw new SessionPersistenceReadError('protocol', 'Gateway returned invalid project draft metadata')
    }
    const request: ReservedProjectDraft['request'] = {
      sessionId: id, draftId: SessionDraftId(value.draftId), cwd: value.cwd, visibility: value.visibility,
      ...(value.agentPreset === undefined ? {} : { agentPreset: value.agentPreset }),
      ...(value.sshTarget === undefined ? {} : { sshTarget: value.sshTarget }),
    }
    const modelSelection = readDraftModelSelection(value.modelSelection)
    return { request, ...(modelSelection === undefined ? {} : { modelSelection }),
      adopt: () => { if (!this.drafts.has(id)) this.drafts.set(id, { request }) } }
  }

  override async saveDraftModelSelection(id: SessionId, selection: SessionDraftModelSelection): Promise<void> {
    const draft = this.drafts.get(id)
    if (draft === undefined || this.ctx.gatewayRuntime.identity.kind !== 'project' || this.coordinator.isMaterialized(id)) return
    const result = record(await this.request('/internal/runtime/session/draft/model', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: id, draftId: draft.request.draftId, selection }),
      principal: true,
    }))
    if (result?.saved !== true) throw new SessionPersistenceReadError('protocol', 'Gateway did not acknowledge the project draft model selection')
  }

  override async heartbeatDraft(request: SessionDraftReservationRequest): Promise<void> {
    const state = this.drafts.get(request.sessionId)
    if (state === undefined) return
    await this.request('/internal/runtime/session/draft/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draftId: state.request.draftId, sessionId: request.sessionId }),
      principal: true,
    })
  }

  override async releaseDraft(request: SessionDraftReservationRequest): Promise<void> {
    const state = this.drafts.get(request.sessionId)
    if (state === undefined) return
    try {
      await this.request('/internal/runtime/session/draft/release', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ draftId: state.request.draftId, sessionId: request.sessionId }),
      })
    } finally {
      this.drafts.delete(request.sessionId)
    }
  }

  override prepare(id: SessionId, signal?: AbortSignal): Promise<SessionPreparation> {
    return this.coordinator.prepare(id, signal)
  }

  override load(id: SessionId): Promise<SessionInspection> {
    return this.coordinator.load(id)
  }

  protected override inspectStored(id: SessionId, signal?: AbortSignal): Promise<SessionHandleInspection> {
    return this.coordinator.inspectForHandle(id, signal)
  }

  override inspect(id: SessionId, signal?: AbortSignal): Promise<SessionInspection> {
    return this.coordinator.inspect(id, signal)
  }

  override readFrom(id: SessionId, fromSeq: SessionLogOffsetType, signal?: AbortSignal): Promise<SessionEventSuffix> {
    return this.coordinator.readFrom(id, fromSeq, signal)
  }

  /** @inheritdoc */
  override async readCommittedEvent(id: SessionId, seq: SessionLogOffsetType, signal?: AbortSignal): Promise<SessionEvent | undefined> {
    SessionLogOffset(seq)
    const value = await this.optional(
      `/internal/runtime/session/read-event?sessionId=${encodeURIComponent(id)}&seq=${String(seq)}`,
      signal,
    )
    if (value === undefined) throw new SessionPersistenceNotFoundError(id)
    const body = record(value)
    if (body === undefined) throw new SessionPersistenceReadError('protocol', 'Gateway returned an invalid committed session event response')
    const { storage, events } = this.storedEvents(body, id)
    if ((storage.meta.version as number) !== SESSION_FORMAT_VERSION) return super.readCommittedEvent(id, seq, signal)
    const [event] = events
    if (event === undefined) return undefined
    if (events.length !== 1 || event.seq !== Number(seq)
      || (!KNOWN_SESSION_EVENT_TYPES.has(event.type) && event.ignorable !== true)) {
      throw new SessionPersistenceReadError('protocol', 'Gateway returned an invalid committed session event')
    }
    return event
  }

  /** Read one session header through the indexed Gateway metadata endpoint. */
  override async readHeader(id: SessionId, signal?: AbortSignal): Promise<SessionHeader | undefined> {
    const value = await this.optional(`/internal/runtime/session/meta?sessionId=${encodeURIComponent(id)}`, signal)
    return value === undefined ? undefined : snapshotHeader(record(value), id).header
  }

  protected override async storedSnapshot(id: SessionId, signal?: AbortSignal): Promise<SessionPersistenceSnapshot | undefined> {
    const response = await this.optional(`/internal/runtime/session/meta?sessionId=${encodeURIComponent(id)}`, signal)
    if (response === undefined) return undefined
    const value = record(response)
    const snapshot = snapshotHeader(value, id)
    if (value?.snapshotVersion === 1 && Object.hasOwn(value, 'content')) {
      const content = contentMetadataFrom(value.content === null ? undefined : value.content)
      return content === undefined ? snapshot : { ...snapshot, content }
    }
    // Older Gateways return exactly a header and revision; their catalog still owns the complete entry.
    if (value !== undefined && Object.keys(value).length === 2) return super.storedSnapshot(id, signal)
    throw new SessionPersistenceReadError('protocol', 'Gateway returned an invalid session snapshot version or content')
  }

  /** Read one revision without loading the session event log. */
  override readRevision(id: SessionId, signal?: AbortSignal): Promise<PersistenceRevision | undefined> {
    return this.readStoredRevision(id, signal)
  }

  /** Use the same Runtime-scoped revision check as a cold handle reusing its committed prefix. */
  override readAccessRevision(id: SessionId, signal?: AbortSignal): Promise<PersistenceRevision | undefined> {
    return this.readStoredRevision(id, signal)
  }

  /** Read the bounded turn navigation index from the authenticated Gateway. */
  override async readHistoryIndex(
    id: SessionId,
    maxItems = DEFAULT_SESSION_HISTORY_INDEX_MAX_ITEMS,
    signal?: AbortSignal,
  ): Promise<SessionHistoryIndex | undefined> {
    if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > DEFAULT_SESSION_HISTORY_INDEX_MAX_ITEMS) {
      throw new SessionPersistenceReadError('protocol', 'session history index maxItems is invalid')
    }
    const value = await this.optional(
      `/internal/runtime/session/index?sessionId=${encodeURIComponent(id)}&maxItems=${String(maxItems)}`,
      signal,
    )
    if (value === undefined) return undefined
    return historyIndexFrom(value, maxItems)
  }

  /** Read a bounded page from the Gateway's indexed event range endpoint. */
  override async readPage(
    id: SessionId,
    request: SessionPersistencePageRequest = {},
    signal?: AbortSignal,
  ): Promise<SessionPersistencePage> {
    const cursor = request.cursor
    if (cursor?.startsWith(MIGRATED_PAGE_CURSOR_PREFIX)) {
      const header = await this.readHeader(id, signal)
      if (header === undefined) throw new SessionPersistenceNotFoundError(id)
      if ((header.version as number) >= SESSION_FORMAT_VERSION) {
        assertVersion(header)
        throw new SessionPersistenceReadError('dependency', 'legacy page cursor must restart after migration')
      }
      return this.migratedPage(id, {
        ...request,
        cursor: SessionPersistenceReadCursor(cursor.slice(MIGRATED_PAGE_CURSOR_PREFIX.length)),
      }, signal)
    }
    return this.readIndexedPage(id, request, signal)
  }

  private async migratedPage(id: SessionId, request: SessionPersistencePageRequest,
    signal?: AbortSignal): Promise<SessionPersistencePage> {
    const page = await super.readPage(id, request, signal)
    return page.nextCursor === undefined ? page : {
      ...page,
      nextCursor: SessionPersistenceReadCursor(MIGRATED_PAGE_CURSOR_PREFIX + page.nextCursor),
    }
  }

  private async readIndexedPage(
    id: SessionId,
    request: SessionPersistencePageRequest,
    signal?: AbortSignal,
    migrationError?: SessionPersistenceReadError,
  ): Promise<SessionPersistencePage> {
    const query = new URLSearchParams({ sessionId: id })
    if (request.cursor !== undefined) query.set('cursor', request.cursor)
    if (request.beforeSeq !== undefined) query.set('beforeSeq', String(request.beforeSeq))
    if (request.fromSeq !== undefined) query.set('fromSeq', String(request.fromSeq))
    if (request.direction !== undefined) query.set('direction', request.direction)
    if (request.maxBytes !== undefined) query.set('maxBytes', String(request.maxBytes))
    if (request.maxEvents !== undefined) query.set('maxEvents', String(request.maxEvents))
    if (request.maxGroups !== undefined) query.set('maxGroups', String(request.maxGroups))
    const raw = await this.optional(
      `/internal/runtime/session/page?${query.toString()}`,
      signal,
      {},
      GATEWAY_SESSION_PAGE_RESPONSE_MAX_BYTES,
    )
    if (raw === undefined) throw new SessionPersistenceNotFoundError(id)
    const value = record(raw)
    if (typeof value?.revision !== 'string' || value.revision === '') {
      throw new SessionPersistenceReadError('protocol', 'Gateway returned an invalid session page revision')
    }
    let header: SessionHeader
    try {
      header = headerFrom(value.header)
    } catch (error: unknown) {
      throw protocolReadError(error, 'Gateway returned an invalid session header')
    }
    if (header.id !== id) {
      throw new SessionPersistenceReadError('protocol', 'Gateway returned a page for another session')
    }
    if ((header.version as number) < SESSION_FORMAT_VERSION) {
      if (migrationError !== undefined) throw migrationError
      if (request.cursor !== undefined) {
        throw new SessionPersistenceReadError('dependency', 'legacy page cursor must restart after migration')
      }
      try {
        const page = await this.migratedPage(id, request, signal)
        // A published successor needs the Gateway's indexed cursor, even when the
        // fallback reader accepts the revision change caused by its own migration.
        if (page.revision !== value.revision) {
          throw new SessionPersistenceReadError('dependency', 'session revision changed during legacy page read')
        }
        return page
      } catch (error: unknown) {
        if (!(error instanceof SessionPersistenceReadError) || error.code !== 'dependency') throw error
        return this.readIndexedPage(id, request, signal, error)
      }
    }
    assertVersion(header)
    let events: SessionEvent[]
    try {
      events = eventsFrom(value.events)
    } catch (error: unknown) {
      throw protocolReadError(error, 'Gateway returned an invalid session event list')
    }
    const startSeq = value.startSeq === null ? null : value.startSeq
    const endSeq = value.endSeq === null ? null : value.endSeq
    if ((startSeq !== null && !nonNegativeInteger(startSeq))
      || (endSeq !== null && !nonNegativeInteger(endSeq))
      || typeof value.hasMore !== 'boolean'
      || !nonNegativeInteger(value.uncompressedBytes)) {
      throw new SessionPersistenceReadError('protocol', 'Gateway returned invalid session page metadata')
    }
    const cursor = value.nextCursor
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor === '')) {
      throw new SessionPersistenceReadError('protocol', 'Gateway returned an invalid session page cursor')
    }
    if ((value.hasMore && cursor === undefined) || (!value.hasMore && cursor !== undefined)) {
      throw new SessionPersistenceReadError('protocol', 'Gateway returned an inconsistent session page continuation')
    }
    const first = events[0]
    const last = events.at(-1)
    if ((first === undefined && (startSeq !== null || endSeq !== null))
      || (last === undefined && (startSeq !== null || endSeq !== null))
      || (first !== undefined && (startSeq !== first.seq || endSeq !== last?.seq))) {
      throw new SessionPersistenceReadError('protocol', 'Gateway returned inconsistent page sequence bounds')
    }
    let previous = -1
    let encodedBytes = 0
    for (const event of events) {
      if (event.seq <= previous || (previous >= 0 && event.seq !== previous + 1)) {
        throw new SessionPersistenceReadError('protocol', 'Gateway returned an unordered session page')
      }
      encodedBytes += Buffer.byteLength(JSON.stringify(event), 'utf8')
      previous = event.seq
    }
    if (value.uncompressedBytes < encodedBytes) {
      throw new SessionPersistenceReadError('protocol', 'Gateway under-reported session page bytes')
    }
    return {
      meta: header,
      revision: SessionPersistenceRevision(value.revision),
      events: validateStoredEvents(header, events),
      startSeq,
      endSeq,
      hasMore: value.hasMore,
      ...(cursor === undefined ? {} : { nextCursor: SessionPersistenceReadCursor(cursor) }),
      uncompressedBytes: value.uncompressedBytes,
    }
  }
  /* jscpd:ignore-end */

  private signal(signal?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new Error('Gateway session persistence request timed out'))
    }, this.requestTimeoutMs)
    timer.unref()
    return {
      signal: signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]),
      dispose: () => { clearTimeout(timer) },
    }
  }

  private rememberCreation(storage: SessionStorageMetadata): PendingSessionCreation | undefined {
    this.creationLifetime.signal.throwIfAborted()
    const header = wireHeader(storage)
    const creation = this.ctx.get('collaboration')?.currentCreation()
    if (creation === undefined) return this.creations.get(header.id)
    const principal = this.ctx.gatewayRuntime.current()
    if (principal === undefined) {
      throw new Error('Gateway session creation requires an authenticated principal')
    }
    const existing = this.creations.get(header.id)
    if (existing !== undefined) {
      if (existing.visibility !== creation.visibility
        || JSON.stringify(existing.header) !== JSON.stringify(header)) {
        throw new Error(`session "${header.id}" has conflicting Gateway creation metadata`)
      }
      return existing
    }
    const pending: PendingSessionCreation = {
      visibility: creation.visibility,
      header,
      principal,
      unregister: () => {},
    }
    pending.unregister = this.ctx.gatewayRuntime.registerSessionCreation(header.id, () => this.creationAuthorization(pending))
    this.creations.set(header.id, pending)
    void this.creationAuthorization(pending)
    return pending
  }

  private creationAuthorization(creation: PendingSessionCreation): Promise<SessionCreationAuthorization> {
    const signal = this.creationLifetime.signal
    if (signal.aborted) return Promise.reject(new Error('Gateway Session persistence is closed'))
    if (creation.authorization !== undefined) return creation.authorization
    const authorization = this.prepareCreation(creation.header, creation.visibility, creation.principal, signal)
    creation.authorization = authorization
    void authorization.catch(() => {
      if (creation.authorization === authorization) delete creation.authorization
    })
    this.trackCreationTask(authorization)
    return authorization
  }

  private trackCreationTask(task: Promise<unknown>): void {
    this.creationTasks.add(task)
    const settled = () => { this.creationTasks.delete(task) }
    void task.then(settled, settled)
  }

  private async awaitCreation(creation: PendingSessionCreation, signal?: AbortSignal): Promise<SessionCreationAuthorization> {
    signal?.throwIfAborted()
    const authorization = this.creationAuthorization(creation)
    if (signal === undefined) return authorization
    const aborted = Promise.withResolvers<never>()
    using listener = addAbortListener(signal, () => { aborted.reject(signal.reason) })
    void listener
    return await Promise.race([authorization, aborted.promise])
  }

  private forgetCreation(id: SessionId, expected?: PendingSessionCreation): void {
    const creation = this.creations.get(id)
    if (creation === undefined || (expected !== undefined && creation !== expected)) return
    this.creations.delete(id)
    creation.unregister()
  }

  private async prepareCreation(
    header: GatewayWireHeader,
    visibility: 'project' | 'private',
    principal: GatewayRequestPrincipal,
    signal: AbortSignal,
  ): Promise<SessionCreationAuthorization> {
    const value = record(await this.request('/internal/runtime/session/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ header, visibility }),
      principal,
    }, signal))
    if (typeof value?.authorization !== 'string' || value.authorization === '') {
      throw new Error('Gateway returned an invalid session creation authorization')
    }
    return GatewaySessionCreationAuthorization(value.authorization)
  }

  /** Issue one Gateway request under the shared deadline, classifying transport failures. */
  private async fetchResponse(
    path: string,
    init: GatewayRuntimeRequestInit,
    deadline: { signal: AbortSignal; dispose: () => void },
    signal?: AbortSignal,
  ): Promise<Response> {
    try {
      return await this.resources.gatewayRuntime.request(path, { ...init, signal: deadline.signal })
    } catch (error: unknown) {
      throw classifyGatewayReadError(error, signal, deadline.signal)
    }
  }

  private async requestValue(
    response: Response,
    responseLimit: number,
    deadline: { signal: AbortSignal; dispose: () => void },
    signal?: AbortSignal,
  ): Promise<unknown> {
    let value: unknown
    try {
      value = await readGatewayResponseJson(response, responseLimit, deadline.signal)
    } catch (error: unknown) {
      if (!response.ok) {
        throwGatewayResponseError(response, undefined)
      }
      throw classifyGatewayReadError(error, signal, deadline.signal)
    }
    if (!response.ok) {
      throwGatewayResponseError(response, value)
    }
    return value
  }

  private async request(
    path: string,
    init: GatewayRuntimeRequestInit = {},
    signal?: AbortSignal,
    responseLimit = GATEWAY_SESSION_RESPONSE_MAX_BYTES,
  ): Promise<unknown> {
    signal?.throwIfAborted()
    const deadline = this.signal(signal)
    try {
      const response = await this.fetchResponse(path, init, deadline, signal)
      return await this.requestValue(response, responseLimit, deadline, signal)
    } finally {
      deadline.dispose()
    }
  }

  private async optional(path: string, signal?: AbortSignal, init: GatewayRuntimeRequestInit = {},
    responseLimit = GATEWAY_SESSION_RESPONSE_MAX_BYTES): Promise<unknown> {
    signal?.throwIfAborted()
    const deadline = this.signal(signal)
    try {
      const response = await this.fetchResponse(path, init, deadline, signal)
      if (response.status === 404) {
        await response.body?.cancel().catch(() => {})
        return undefined
      }
      return await this.requestValue(response, responseLimit, deadline, signal)
    } finally {
      deadline.dispose()
    }
  }

  /** Parse the stored header and event list of one load/read response, verifying Session identity. */
  private storedEvents(value: Record<string, unknown>, id: SessionId): { storage: SessionStorageMetadata; events: SessionEvent[] } {
    let storage: SessionStorageMetadata
    try {
      storage = storageFrom(value.header)
    } catch (error: unknown) {
      throw protocolReadError(error, 'Gateway returned an invalid session header')
    }
    if (storage.meta.id !== id) throw new SessionPersistenceReadError('protocol', 'Gateway returned a different session header')
    let events: SessionEvent[]
    try {
      events = eventsFrom(value.events, (storage.meta.version as number) !== SESSION_FORMAT_VERSION)
    } catch (error: unknown) {
      throw protocolReadError(error, 'Gateway returned an invalid session event list')
    }
    return { storage, events }
  }

  async loadStored(id: SessionId, signal?: AbortSignal): Promise<StoredPrefix<never> | undefined> {
    const value = record(await this.optional(
      `/internal/runtime/session/load?sessionId=${encodeURIComponent(id)}`,
      signal,
    ))
    if (value === undefined) return undefined
    if (typeof value.revision !== 'string' || value.revision === '') {
      throw new SessionPersistenceReadError('protocol', 'Gateway returned an invalid session revision')
    }
    const { storage, events } = this.storedEvents(value, id)
    return {
      ...storage,
      events,
      revision: SessionPersistenceRevision(value.revision),
    }
  }

  /**
   * Ask the Gateway to migrate the stored body to the current format. The wire
   * carries only identity, the source revision, and the target header: the
   * server recomputes the successor body through its own format catalog inside
   * one transaction, so a content-changing migration publishes durably and a
   * response `nextSeq`/`seedLength` that diverges from the local computation
   * surfaces as a protocol error instead of a split cursor. A missing route is
   * a compatibility no-op for older Gateway deployments; the coordinator still
   * exposes the normalized in-memory view, and a later append fails loudly on
   * the stale stored cursor rather than corrupting the log.
   * @param sourceStorage - legacy storage metadata.
   * @param currentStorage - normalized current storage metadata.
   * @param events - migrated logical events; used to verify the committed cursor.
   * @param sourceRevision - revision that the remote transaction must match.
   * @param signal - optional cancellation of the migration request.
   * @returns the exact successor revision when this request committed it.
   */
  async migrateStored(
    sourceStorage: SessionStorageMetadata,
    currentStorage: SessionStorageMetadata,
    events: readonly SessionEvent[],
    sourceRevision: PersistenceRevision,
    signal?: AbortSignal,
  ): Promise<PersistenceRevision | undefined> {
    const targetHeader = wireHeader(currentStorage)
    const value = record(await this.optional('/internal/runtime/session/migrate', signal, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: sourceStorage.meta.id,
        sourceRevision: String(sourceRevision),
        targetHeader,
        migrationId: deterministicBatchId('migrate', sourceStorage.meta.id, {
          sourceRevision: String(sourceRevision),
          targetHeader,
        }),
      }),
    }))
    if (value === undefined) return
    if ((value.result !== 'committed' && value.result !== 'current')
      || typeof value.revision !== 'string' || value.revision === ''
      || !nonNegativeInteger(value.nextSeq)
      || (value.seedLength !== null && !nonNegativeInteger(value.seedLength))) {
      throw new SessionPersistenceReadError('protocol', 'Gateway returned an invalid session migration result')
    }
    const lastMigrated = events.at(-1)
    const expectedNextSeq = lastMigrated === undefined ? 0 : lastMigrated.seq + 1
    if (value.nextSeq !== expectedNextSeq || (value.seedLength ?? null) !== (targetHeader.seedLength ?? null)) {
      throw new SessionPersistenceReadError('protocol', 'Gateway committed a divergent session migration')
    }
    return value.result === 'committed' ? SessionPersistenceRevision(value.revision) : undefined
  }

  async readStoredRevision(id: SessionId, signal?: AbortSignal): Promise<PersistenceRevision | undefined> {
    const value = record(await this.request(
      `/internal/runtime/session/revision?sessionId=${encodeURIComponent(id)}`,
      {},
      signal,
    ))
    if (value?.revision === null) return undefined
    if (typeof value?.revision !== 'string' || value.revision === '') {
      throw new SessionPersistenceReadError('protocol', 'Gateway returned an invalid session revision')
    }
    return SessionPersistenceRevision(value.revision)
  }

  async loadStoredFrom(id: SessionId, fromSeq: SessionLogOffsetType, signal?: AbortSignal): Promise<StoredSuffix | undefined> {
    const value = record(await this.optional(
      `/internal/runtime/session/read-from?sessionId=${encodeURIComponent(id)}&fromSeq=${String(fromSeq)}`,
      signal,
    ))
    if (value === undefined) return undefined
    const { storage, events } = this.storedEvents(value, id)
    return { ...storage, events }
  }

  /** Durably publish a header-only artifact without inventing an event row. */
  async materializeHeader(storage: SessionStorageMetadata): Promise<void> {
    await this.appendBatch(storage, [], false)
  }

  async appendBatch(
    storage: SessionStorageMetadata, events: readonly SessionEvent[], isMaterialized: boolean, signal?: AbortSignal,
  ): Promise<void> {
    const meta = storage.meta
    const creation = isMaterialized ? undefined : this.creations.get(meta.id)
    const authorization = creation === undefined ? undefined : await this.awaitCreation(creation, signal)
    await this.request('/internal/runtime/session/append', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: meta.id,
        batchId: deterministicBatchId('append', meta.id, events),
        events,
        ...isMaterialized ? {} : {
          ...(authorization === undefined ? { header: wireHeader(storage) } : { creationAuthorization: authorization }),
        },
      }),
    }, signal)
    if (creation !== undefined) this.forgetCreation(meta.id, creation)
    if (!isMaterialized) await this.releaseDraftBestEffort(meta.id)
  }

  private async releaseDraftBestEffort(id: SessionId): Promise<void> {
    const draft = this.drafts.get(id)
    if (draft === undefined) return
    try {
      await this.releaseDraft(draft.request)
    } catch (error: unknown) {
      this.resources.logger.warn(`session-persistence-gateway: draft release for "${id}" deferred: ${String(error)}`)
    }
  }

  /** Join pending creation work and release its exact local registrations after the coordinator drains writes. */
  async close(): Promise<void> {
    this.creationLifetime.abort(new Error('Gateway Session persistence is closed'))
    for (const id of this.creations.keys()) this.forgetCreation(id)
    await Promise.allSettled(this.creationTasks)
  }

  async commitRepair(storage: SessionStorageMetadata, _tornMarker: undefined, closers: readonly SessionEvent[]): Promise<void> {
    const meta = storage.meta
    if (closers.length === 0) return
    await this.request('/internal/runtime/session/repair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: meta.id,
        batchId: deterministicBatchId('repair', meta.id, closers),
        closers,
      }),
    })
  }

  override async listStored(signal?: AbortSignal): Promise<SessionHeader[]> {
    return (await this.listSnapshots(signal)).map(snapshot => snapshot.header)
  }

  override revision(id: SessionId, signal?: AbortSignal): Promise<PersistenceRevision | undefined> {
    return this.readStoredRevision(id, signal)
  }

  override async listSnapshots(signal?: AbortSignal): Promise<SessionPersistenceSnapshot[]> {
    const value = record(await this.request('/internal/runtime/session/list', {}, signal))
    if (!Array.isArray(value?.items)) throw new Error('Gateway returned an invalid session list')
    return value.items.map((candidate) => {
      const item = record(candidate)
      const snapshot = snapshotHeader(item)
      const content = contentMetadataFrom(item?.content)
      return content === undefined ? snapshot : { ...snapshot, content }
    })
  }
}

/** Mount Gateway Session persistence with write routing retained through consumer cleanup. */
export default {
  name: 'session-persistence-gateway',
  inject: GatewaySessionPersistence.inject,
  Config: GatewaySessionPersistence.Config,
  apply(ctx: Context, config: Config): Promise<void> {
    return mountPersistenceProvider(ctx, 'session-persistence-gateway', (service, resources) => {
      new GatewaySessionPersistence(service, config, resources)
    })
  },
}
