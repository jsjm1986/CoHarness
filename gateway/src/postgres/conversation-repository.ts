import {requireNodeContentRelations,type NodeContentCheckInput} from '../node-content-publication.ts'
import { conversationQueryFieldsV1 } from './conversation-query-fields-v1.ts'
import { createHash } from 'node:crypto'
import { escapeLiteral, type Pool, type PoolClient, type QueryResultRow } from 'pg'
import { z } from 'zod'
import { transaction, type Queryable } from './database.ts'
import { publicNumber } from './runtime-context.ts'
import { assertSafeAssistantEvent } from '../conversation-safety.ts'
import { encodeSearchText, literalSearchParts } from './search-text.ts'
import { literalLikePattern } from './literal-like-pattern.ts'
import { CollaborationDeniedError } from '../collaboration.ts'
import type { RuntimeId } from '../runtime-catalog.ts'
import type { ConversationArchiveId } from '../archive-identity.ts'
import { queueConversationFileCleanup, type ConversationFileProof } from './conversation-file-cleanup.ts'
import { observeDecisionTurn } from '../project-decision-continuation.ts'
import { attestProjectDecision } from '../execution-identity.ts'
import type { RuntimeCredentialSubject } from '../runtime-api.ts'
import { isProjectDecisionEvent, ProjectDecisionError, readRuntimeDecisions, recordProjectDecisionEvent, type RuntimeProjectDecision } from '../project-decisions.ts'
import { NodeContentUnavailable, type NodeContentBinding, type NodeContentStore } from '../node-content-store.ts'

export type ConversationVisibility = 'personal' | 'project' | 'private'

export interface ConversationHeader {
  id: string
  organizationId: string
  /** Gateway-owned allocation metadata; serialized Session headers keep their existing fields. */
  runtimeId?: RuntimeId
  creatorUserId?: string
  projectId?: string
  parentSessionId?: string
  rootSessionId?: string
  visibility?: ConversationVisibility
  sessionFormatVersion: number
  createdAt: number
  cwd?: string
  seedLength?: number
  origin?: string
  delegationDepth?: number
  agentPreset?: string
  draft?: boolean
  title?: string
  /**
   * Registered SSH target public id bound to this session's execution.
   * Deliberately not a foreign key: a deleted target must not block cleanup,
   * and the surviving binding is what lets a later resume report the loss
   * instead of silently relocalizing the session.
   */
  sshTargetId?: number
}

export interface StoredConversation {
  header: ConversationHeader
  events: ConversationEvent[]
  revision: string
}

/** Direction for a bounded conversation event page. */
export type ConversationPageDirection = 'older' | 'newer'

/** Request for one bounded, revision-aware conversation page. */
export interface ConversationPageRequest {
  cursor?: string
  beforeSeq?: number
  fromSeq?: number
  direction?: ConversationPageDirection
  maxBytes?: number
  maxEvents?: number
  maxGroups?: number
}

/** One bounded page returned without materializing the complete conversation. */
export interface ConversationPage {
  header: ConversationHeader
  events: ConversationEvent[]
  revision: string
  startSeq: number | null
  endSeq: number | null
  hasMore: boolean
  nextCursor?: string
  uncompressedBytes: number
}

/** One bounded turn marker returned by the history navigation index. */
export interface ConversationHistoryIndexItem {
  turn: number
  startSeq: number
  endSeq: number
  prompt?: string
  response?: string
}

/** Revision-bound, payload-light index for navigating a conversation. */
export interface ConversationHistoryIndex {
  revision: string
  asOfSeq: number
  totalTurns: number
  items: ConversationHistoryIndexItem[]
  truncated: boolean
}

/** Stable failure category for a bounded conversation observation. */
export type ConversationReadErrorCode = 'too-large' | 'aborted' | 'timeout' | 'dependency' | 'protocol'

/** Error raised by bounded conversation reads. */
export class ConversationReadError extends Error {
  constructor(readonly code: ConversationReadErrorCode, message: string, options: ErrorOptions = {}) {
    super(message, options)
    this.name = 'ConversationReadError'
  }
}

function conversationWriteDenied(message: string): CollaborationDeniedError {
  const error = new CollaborationDeniedError('forbidden')
  error.message = message
  return error
}

/** Raised when one indivisible event exceeds a page's byte budget. */
export class ConversationPageTooLargeError extends ConversationReadError {
  constructor(readonly bytes: number, readonly limit: number) {
    super('too-large', `conversation page event is ${String(bytes)} bytes, exceeding the ${String(limit)}-byte limit`)
    this.name = 'ConversationPageTooLargeError'
  }
}

/** Durable content facts used by cold session-list projections. */
export interface ConversationContentMetadata {
  blank: boolean
  visibleContentSeq: number | null
  lastPromptAt: number | null
}

/** One lightweight scoped session row with its authoritative content facts. */
export interface ConversationListSnapshot {
  header: ConversationHeader
  revision: string
  content: ConversationContentMetadata
}

/** Organization and Runtime identity, with the catalog's project and optional creator filter. */
export interface ConversationListScope {
  organizationId: string
  runtimeId?: RuntimeId
  projectId?: string
  creatorUserId?: string
}

/** Scope-qualified browser draft reservation request. No prompt data is stored. */
export interface ConversationDraftReservationInput {
  organizationId: string
  runtimeId: RuntimeId
  scopeKey: string
  draftId: string
  sessionId: string
  userId?: string
  projectId?: string
  cwd: string
  visibility: ConversationVisibility
  agentPreset?: string
  sshTarget?: number
}

/** Credentials-free model selection stored with an owned project draft. */
export const draftModelSelectionSchema = z.strictObject({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1).optional(),
})
type DraftModelSelection = z.infer<typeof draftModelSelectionSchema>

/** Canonical session identity and saved model choice returned by a draft reservation. */
export interface ConversationDraftReservation {
  draftId: string
  sessionId: string
  leaseExpiresAt: number
  created: boolean
  modelSelection?: DraftModelSelection
}

export interface ConversationEvent {
  type: string
  seq: number
  time: number
  data: unknown
  sourceEventSeqs?: number[]
  surfaceOp?: unknown
  ignorable?: true
}

function contentBlocks(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

function eventHasVisibleContent(event: ConversationEvent): boolean {
  if (event.type === 'user/message') {
    return contentBlocks((event.data as { content?: unknown }).content).length > 0
  }
  if (event.type === 'assistant/message' || event.type === 'tool/result') {
    return contentBlocks((event.data as { message?: { content?: unknown } }).message?.content).length > 0
  }
  return false
}

function eventPromptTime(event: ConversationEvent): number | undefined {
  if (event.type !== 'user/message') return undefined
  const source = (event.data as { source?: { kind?: unknown } }).source
  return source?.kind === 'user' ? event.time : undefined
}

function serialized(value: unknown): string {
  // Event strings may legitimately contain U+0000 (instruction scope-key
  // separators). JSON.stringify emits them as \u0000 escapes, which json
  // columns preserve verbatim and decode back to the real character; jsonb
  // columns reject the escape outright, so event payloads must only ever be
  // written to json columns.
  const encoded = JSON.stringify(value)
  if (encoded === undefined) throw new TypeError('conversation value is not JSON serializable')
  return encoded
}

function eventText(event: ConversationEvent): { role: 'user' | 'assistant' | 'tool'; content: string } | undefined {
  if (event.type === 'user/message') {
    const data = event.data as { content?: unknown; source?: { kind?: unknown } }
    if (data.source?.kind !== 'user') return undefined
    return { role: 'user', content: messageText(data) }
  }
  if (event.type === 'assistant/message') {
    const data = event.data as { message?: { content?: unknown } }
    return { role: 'assistant', content: messageText(data.message) }
  }
  if (event.type === 'tool/result') {
    const data = event.data as { message?: { content?: unknown } }
    return { role: 'tool', content: messageText(data.message) }
  }
  return undefined
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.flatMap((block) => {
    if (typeof block !== 'object' || block === null) return []
    const value = block as { type?: unknown; text?: unknown; content?: unknown }
    if (value.type === 'text' && typeof value.text === 'string') return [value.text]
    if (value.type === 'tool-result') {
      const nested = contentText(value.content)
      return nested === '' ? [] : [nested]
    }
    return []
  }).join('\n')
}

function messageText(message: { content?: unknown } | undefined): string {
  return contentText(message?.content)
}

function historyIndexPreview(value: string): string | undefined {
  const normalized = value.replace(/\s+/gu, ' ').trim()
  if (normalized === '') return undefined
  return Array.from(normalized).slice(0, MAX_HISTORY_INDEX_PREVIEW_CODE_POINTS).join('')
}

function eventTurn(event: ConversationEvent): number | undefined {
  if (typeof event.data !== 'object' || event.data === null) return undefined
  const value = (event.data as { turn?: unknown }).turn
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function sampledIndexes(total: number, maximum: number): number[] {
  if (total <= maximum) return Array.from({ length: total }, (_, index) => index)
  if (maximum === 1) return [0]
  const indexes = new Set<number>([0, total - 1])
  for (let index = 0; index < maximum; index++) {
    indexes.add(Math.round(index * (total - 1) / (maximum - 1)))
  }
  return [...indexes].sort((left, right) => left - right)
}

function turnOrdinalAtSeq(starts: readonly { startSeq: number }[], seq: number): number {
  let low = 0
  let high = starts.length - 1
  let found = -1
  while (low <= high) {
    const middle = low + Math.floor((high - low) / 2)
    const candidate = starts[middle]
    if (candidate === undefined || candidate.startSeq > seq) high = middle - 1
    else {
      found = middle
      low = middle + 1
    }
  }
  return found
}

/**
 * Fold an already available event range into bounded turn markers. This is
 * used for attached sessions and keeps the same output rules as the indexed
 * PostgreSQL reader without copying raw chunk payloads into the result.
 * @param events - ordered session events.
 * @param revision - source revision represented by the events.
 * @param maxItems - maximum markers to return.
 * @returns a bounded navigation index.
 */
export function conversationHistoryIndexFromEvents(
  events: readonly ConversationEvent[],
  revision: string,
  maxItems = DEFAULT_HISTORY_INDEX_MAX_ITEMS,
): ConversationHistoryIndex {
  if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > DEFAULT_HISTORY_INDEX_MAX_ITEMS) {
    throw new ConversationReadError('protocol', 'conversation history index maxItems is invalid')
  }
  const starts = events
    .filter(event => event.type === 'turn/start' && eventTurn(event) !== undefined)
    .map(event => ({ turn: eventTurn(event) as number, startSeq: event.seq }))
  const selected = sampledIndexes(starts.length, maxItems)
  const selectedByOrdinal = new Map(selected.map((ordinal, index) => [ordinal, index]))
  const ordinalByTurn = new Map(starts.map((start, index) => [start.turn, index]))
  const items: ConversationHistoryIndexItem[] = selected.map((ordinal) => {
    const start = starts[ordinal]!
    const next = starts[ordinal + 1]
    return {
      turn: start.turn,
      startSeq: start.startSeq,
      endSeq: next === undefined ? events.at(-1)!.seq : next.startSeq - 1,
    }
  })
  for (const event of events) {
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    const turn = eventTurn(event)
    const ordinal = (turn === undefined ? undefined : ordinalByTurn.get(turn)) ?? turnOrdinalAtSeq(starts, event.seq)
    const itemIndex = selectedByOrdinal.get(ordinal)
    if (itemIndex === undefined) continue
    const item = items[itemIndex]!
    const content = eventText(event)?.content ?? ''
    const preview = historyIndexPreview(content)
    if (preview === undefined) continue
    if (event.type === 'user/message' && item.prompt === undefined) item.prompt = preview
    if (event.type === 'assistant/message') item.response = preview
  }
  return {
    revision,
    asOfSeq: events.at(-1)?.seq ?? -1,
    totalTurns: starts.length,
    items,
    truncated: selected.length < starts.length,
  }
}

function participantUserId(event: ConversationEvent): number | undefined {
  if (event.type !== 'user/message' || typeof event.data !== 'object' || event.data === null) return undefined
  const source = (event.data as { source?: unknown }).source
  if (typeof source !== 'object' || source === null) return undefined
  const participant = (source as { participant?: unknown }).participant
  if (typeof participant !== 'object' || participant === null) return undefined
  const userId = (participant as { userId?: unknown }).userId
  return typeof userId === 'number' && Number.isSafeInteger(userId) && userId > 0 ? userId : undefined
}

interface StoredHeaderRow {
  id: string
  organization_id: string
  runtime_id: RuntimeId | null
  creator_user_id: string
  project_id: string | null
  parent_session_id: string | null
  root_session_id: string
  visibility: ConversationVisibility
  session_format_version: number
  created_at_ms: string
  cwd: string | null
  seed_length: string | null
  origin: string | null
  delegation_depth: number | null
  agent_preset: string | null
  draft: boolean
  title: string | null
  ssh_target_id: string | null
  version: string
  next_seq: string
  has_visible_content: boolean
  visible_content_seq: string | null
  last_prompt_at_ms: string | null
}

interface ResolvedConversationHeader {
  id: string
  organizationId: string
  runtimeId: RuntimeId | null
  creatorUserId: string
  projectId: string | null
  parentSessionId: string | null
  rootSessionId: string
  visibility: ConversationVisibility
  sessionFormatVersion: number
  createdAt: number
  cwd: string | null
  seedLength: number | null
  origin: string | null
  delegationDepth: number | null
  agentPreset: string | null
  draft: boolean
  title: string | null
  sshTargetId: number | null
}

function headerFromRow(row: StoredHeaderRow): ConversationHeader {
  return {
    id: row.id,
    organizationId: row.organization_id,
    creatorUserId: row.creator_user_id,
    ...(row.project_id === null ? {} : { projectId: row.project_id }),
    ...(row.parent_session_id === null ? {} : { parentSessionId: row.parent_session_id }),
    rootSessionId: row.root_session_id,
    visibility: row.visibility,
    sessionFormatVersion: row.session_format_version,
    createdAt: Number(row.created_at_ms),
    ...(row.cwd === null ? {} : { cwd: row.cwd }),
    ...(row.seed_length === null ? {} : { seedLength: Number(row.seed_length) }),
    ...(row.origin === null ? {} : { origin: row.origin }),
    ...(row.delegation_depth === null ? {} : { delegationDepth: row.delegation_depth }),
    ...(row.agent_preset === null ? {} : { agentPreset: row.agent_preset }),
    ...(row.draft ? { draft: true } : {}),
    ...(row.title === null ? {} : { title: row.title }),
    ...(row.ssh_target_id === null ? {} : { sshTargetId: Number(row.ssh_target_id) }),
  }
}

const HEADER_COLUMNS = `id,organization_id,runtime_id,creator_user_id,project_id,parent_session_id,root_session_id,visibility,
  session_format_version,(extract(epoch FROM created_at)*1000)::bigint::text created_at_ms,cwd,
  seed_length::text,origin,delegation_depth,agent_preset,draft,title,ssh_target_id::text,version::text,next_seq::text,
  has_visible_content,visible_content_seq::text,(extract(epoch FROM last_prompt_at)*1000)::bigint::text last_prompt_at_ms`

const DEFAULT_PAGE_MAX_BYTES = 512 * 1024
const DEFAULT_PAGE_MAX_EVENTS = 2_000
const DEFAULT_PAGE_MAX_GROUPS = 50
const MAX_PAGE_QUERY_EVENTS = 10_000
const MAX_PAGE_CURSOR_LENGTH = 16 * 1024
const DEFAULT_HISTORY_INDEX_MAX_ITEMS = 2_000
const MAX_HISTORY_INDEX_PREVIEW_CODE_POINTS = 160
const MAX_HISTORY_INDEX_SEARCH_ROWS = 20_000
/** Keep one multi-row INSERT comfortably below PostgreSQL's parameter limit. */
const APPEND_INSERT_BATCH_SIZE = 500
/** Keep SQL text and parameter buffers bounded when one event is unusually large. */
const APPEND_INSERT_BATCH_BYTES = 4 * 1024 * 1024

interface ConversationEventRow {
  event: ConversationEvent
  seq: string
  payload_bytes: number
}

interface HistoryIndexStartRow {
  start_seq: string
  end_seq: string
  turn: string
  ordinal: string
  total: string
}

interface HistoryIndexSearchRow {
  event_seq: string
  role: 'user' | 'assistant'
  content: string
}

interface ConversationSearchInsertRow {
  role: 'user' | 'assistant' | 'tool'
  content: string
  seq: number
  time: number
}

type ContentSchema = 'harness' | 'node_content'

async function insertConversationEvents(
  client: PoolClient,
  schema: ContentSchema,
  scope: ConversationRuntimeScope,
  sessionId: string,
  events: readonly { event: ConversationEvent; json: string; payloadBytes: number }[],
): Promise<void> {
  let offset = 0
  while (offset < events.length) {
    const batch: typeof events[number][] = []
    let batchBytes = 0
    while (offset + batch.length < events.length && batch.length < APPEND_INSERT_BATCH_SIZE) {
      const candidate = events[offset + batch.length]!
      const candidateBytes = Buffer.byteLength(candidate.json, 'utf8')
      if (batch.length > 0 && batchBytes + candidateBytes > APPEND_INSERT_BATCH_BYTES) break
      batch.push(candidate)
      batchBytes += candidateBytes
    }
    const values: unknown[] = []
    const rows = batch.map(({ event, json, payloadBytes }, index) => {
      const base = index * 9
      values.push(scope.organizationId, scope.runtimeId, sessionId, event.seq, event.type, event.time, json, payloadBytes, serialized(conversationQueryFieldsV1(event)))
      return `($${String(base + 1)},$${String(base + 2)},$${String(base + 3)},$${String(base + 4)},$${String(base + 5)},to_timestamp($${String(base + 6)}/1000.0),$${String(base + 7)}::json,$${String(base + 8)},$${String(base + 9)}::jsonb)`
    }).join(',')
    await client.query(`INSERT INTO ${schema}.conversation_events(
      organization_id,runtime_id,session_id,seq,event_type,occurred_at,event,payload_bytes,query_fields
    ) VALUES${rows}`, values)
    offset += batch.length
  }
}

async function insertConversationSearch(
  client: PoolClient,
  schema: ContentSchema,
  scope: ConversationRuntimeScope,
  sessionId: string,
  rows: readonly ConversationSearchInsertRow[],
): Promise<void> {
  let offset = 0
  while (offset < rows.length) {
    const batch: ConversationSearchInsertRow[] = []
    let batchBytes = 0
    while (offset + batch.length < rows.length && batch.length < APPEND_INSERT_BATCH_SIZE) {
      const candidate = rows[offset + batch.length]!
      const candidateBytes = Buffer.byteLength(candidate.content, 'utf8')
      if (batch.length > 0 && batchBytes + candidateBytes > APPEND_INSERT_BATCH_BYTES) break
      batch.push(candidate)
      batchBytes += candidateBytes
    }
    const values: unknown[] = []
    const placeholders = batch.map(({ role, content, seq, time }, index) => {
      const base = index * 8
      const encoded = encodeSearchText(content)
      values.push(scope.organizationId, scope.runtimeId, sessionId, seq, role, encoded.text, time, encoded.nulParts)
      return `($${String(base + 1)},$${String(base + 2)},$${String(base + 3)},$${String(base + 4)},$${String(base + 5)},$${String(base + 6)},to_timestamp($${String(base + 7)}/1000.0),$${String(base + 8)}::text[])`
    }).join(',')
    await client.query(`INSERT INTO ${schema}.conversation_search(organization_id,runtime_id,session_id,event_seq,role,content,occurred_at,content_nul_parts)
      VALUES${placeholders}`, values)
    offset += batch.length
  }
}

function validateReadRows(
  rows: readonly { event: ConversationEvent; seq: string }[],
  fromSeq: number,
): void {
  let previous = fromSeq - 1
  let first = true
  for (const row of rows) {
    const seq = Number(row.seq)
    if (!Number.isSafeInteger(seq) || seq < fromSeq || row.event.seq !== seq
      || (first && seq !== fromSeq)
      || (!first && seq !== previous + 1)) {
      throw new ConversationReadError('protocol', 'conversation read returned an invalid sequence range')
    }
    previous = seq
    first = false
  }
}

/** Revision-bound payload encoded in a conversation page continuation cursor. */
export interface ConversationCursorPayload {
  version: 2
  organizationId: string
  runtimeId: RuntimeId
  sessionId: string
  revision: string
  direction: ConversationPageDirection
  anchor: number
}

function assertSignal(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted()
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : undefined
}

/** Normalize database cancellation and connectivity failures for read callers. */
function normalizeReadError(error: unknown, signal?: AbortSignal): ConversationReadError | undefined {
  if (error instanceof ConversationReadError) return error
  if (signal?.aborted) return new ConversationReadError('aborted', 'conversation read was cancelled', { cause: error })
  const code = errorCode(error)
  if (code === '57014' || code === '55P03' || code === 'ETIMEDOUT') {
    return new ConversationReadError('timeout', 'conversation read timed out', { cause: error })
  }
  if (code?.startsWith('08') === true || code === 'ECONNRESET' || code === 'ECONNREFUSED'
    || code === 'EPIPE' || code === '53300' || code === 'DB_CHECKOUT_QUEUE_FULL'
    || code === '57P01' || code === '57P02' || code === '57P03') {
    return new ConversationReadError('dependency', 'conversation storage is temporarily unavailable', { cause: error })
  }
  return undefined
}

async function checkedQuery<R extends QueryResultRow>(
  source: Queryable,
  text: string,
  values: readonly unknown[],
  signal?: AbortSignal,
): Promise<{ rows: R[]; rowCount: number | null }> {
  assertSignal(signal)
  const result = await source.query<R>(text, values)
  assertSignal(signal)
  return result
}

function pageDirection(request: ConversationPageRequest): ConversationPageDirection {
  const cursorDirection = request.cursor === undefined
    ? undefined
    : decodePageCursor(request.cursor).direction
  const direction = request.direction
    ?? cursorDirection
    ?? (request.beforeSeq !== undefined ? 'older' : request.fromSeq !== undefined ? 'newer' : 'older')
  if (direction !== 'older' && direction !== 'newer') {
    throw new ConversationReadError('protocol', 'conversation page direction is invalid')
  }
  if (cursorDirection !== undefined && cursorDirection !== direction) {
    throw new ConversationReadError('protocol', 'conversation page direction does not match its cursor')
  }
  return direction
}

function positiveLimit(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > fallback) {
    throw new ConversationReadError(
      'protocol',
      `conversation page ${name} must be a positive safe integer no greater than ${String(fallback)}`,
    )
  }
  return resolved
}

function optionalSeq(name: string, value: number | undefined): number | undefined {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new ConversationReadError('protocol', `conversation page ${name} must be a non-negative safe integer`)
  }
  return value
}

/** Encode one canonical revision-bound conversation page cursor. */
export function encodePageCursor(payload: ConversationCursorPayload): string {
  if (payload.version !== 2 || payload.organizationId === '' || payload.runtimeId === '' || payload.sessionId === '' || payload.revision === ''
    || (payload.direction !== 'older' && payload.direction !== 'newer')
    || !Number.isSafeInteger(payload.anchor) || payload.anchor < 0) {
    throw new ConversationReadError('protocol', 'conversation page cursor fields are invalid')
  }
  return Buffer.from(JSON.stringify([
    payload.version, payload.organizationId, payload.runtimeId, payload.sessionId,
    payload.revision, payload.direction, payload.anchor,
  ]), 'utf8').toString('base64url')
}

/** Decode one canonical Runtime-qualified, revision-bound conversation page cursor. */
export function decodePageCursor(value: string): ConversationCursorPayload {
  if (value === '' || value.length > MAX_PAGE_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new ConversationReadError('protocol', 'conversation page cursor is invalid')
  }
  try {
    const decoded: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (!Array.isArray(decoded) || decoded.length !== 7 || decoded[0] !== 2
      || typeof decoded[1] !== 'string' || decoded[1] === ''
      || typeof decoded[2] !== 'string' || decoded[2] === ''
      || typeof decoded[3] !== 'string' || decoded[3] === ''
      || typeof decoded[4] !== 'string' || decoded[4] === ''
      || (decoded[5] !== 'older' && decoded[5] !== 'newer')
      || typeof decoded[6] !== 'number' || !Number.isSafeInteger(decoded[6]) || decoded[6] < 0) {
      throw new Error('invalid fields')
    }
    if (Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url') !== value) throw new Error('non-canonical')
    return {
      version: 2,
      organizationId: decoded[1],
      runtimeId: decoded[2] as RuntimeId,
      sessionId: decoded[3],
      revision: decoded[4],
      direction: decoded[5],
      anchor: decoded[6],
    }
  } catch (error: unknown) {
    if (error instanceof ConversationReadError) throw error
    throw new ConversationReadError('protocol', 'conversation page cursor is invalid', { cause: error })
  }
}

function eventBytes(row: ConversationEventRow): number {
  const encoded = JSON.stringify(row.event)
  if (encoded === undefined) throw new ConversationReadError('protocol', 'conversation event is not JSON serializable')
  const actual = Buffer.byteLength(encoded, 'utf8')
  // `payload_bytes` is an acceleration hint maintained by the append path;
  // never let a stale or under-reported column bypass the page budget.
  return Number.isSafeInteger(row.payload_bytes) && row.payload_bytes >= 0
    ? Math.max(row.payload_bytes, actual)
    : actual
}

function eventNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * Return the logical page group for one event. Stream records do not carry
 * `sourceEventSeqs`, so grouping every attempt by its own sequence silently
 * reduced a page to a few dozen tokens. Turn/step coordinates keep all
 * events from one model step in one group while call ids keep tool lifecycles
 * independent.
 */
export function conversationEventGroupKey(event: ConversationEvent): string {
  const sources = event.sourceEventSeqs
  if (sources !== undefined && sources.length > 0) {
    let start = event.seq
    for (const seq of sources) if (seq < start) start = seq
    return `source:${String(start)}`
  }
  const data = typeof event.data === 'object' && event.data !== null
    ? event.data as { turn?: unknown; step?: unknown; callId?: unknown }
    : {}
  const turn = eventNumber(data.turn)
  const step = eventNumber(data.step)
  if (event.type === 'user/message') return `message:${String(event.seq)}`
  if ((event.type === 'tool/call' || event.type === 'tool/result')
    && turn !== undefined && step !== undefined && typeof data.callId === 'string' && data.callId !== '') {
    return `call:${String(turn)}:${String(step)}:${data.callId}`
  }
  if (turn !== undefined && step !== undefined) return `step:${String(turn)}:${String(step)}`
  if (turn !== undefined) return `turn:${String(turn)}`
  if (event.type === 'assistant/message' || event.type === 'tool/result') return `message:${String(event.seq)}`
  return `event:${String(event.seq)}`
}

function selectPageRows(
  rows: readonly ConversationEventRow[],
  direction: ConversationPageDirection,
  maxBytes: number,
  maxEvents: number,
  maxGroups: number,
): { rows: ConversationEventRow[]; bytes: number; hasMore: boolean } {
  const selected: ConversationEventRow[] = []
  const groups = new Set<string>()
  let bytes = 0
  let index = direction === 'older' ? rows.length - 1 : 0
  const step = direction === 'older' ? -1 : 1
  while (index >= 0 && index < rows.length) {
    const row = rows[index]!
    const size = eventBytes(row)
    if (selected.length === 0 && size > maxBytes) throw new ConversationPageTooLargeError(size, maxBytes)
    const group = conversationEventGroupKey(row.event)
    if (selected.length >= maxEvents || bytes + size > maxBytes
      || (!groups.has(group) && groups.size >= maxGroups)) break
    selected.push(row)
    groups.add(group)
    bytes += size
    index += step
  }
  selected.sort((left, right) => Number(left.seq) - Number(right.seq))
  return { rows: selected, bytes, hasMore: selected.length < rows.length }
}

/** Validate the logical sequence carried by one bounded database result. */
function validatePageRows(rows: readonly ConversationEventRow[]): void {
  let previous = -1
  for (const row of rows) {
    const seq = Number(row.seq)
    if (!Number.isSafeInteger(seq) || seq < 0 || row.event.seq !== seq
      || (previous >= 0 && seq !== previous + 1)) {
      throw new ConversationReadError('protocol', 'conversation page contains an invalid sequence range')
    }
    previous = seq
  }
}

/** Reject a bounded query that starts after a missing logical sequence. */
function validatePageAnchor(
  rows: readonly ConversationEventRow[],
  direction: ConversationPageDirection,
  anchor: number,
  nextSeq: number,
): void {
  if (rows.length === 0) {
    if ((direction === 'newer' && anchor < nextSeq)
      || (direction === 'older' && Math.min(anchor, nextSeq) > 0)) {
      throw new ConversationReadError('protocol', 'conversation page query returned an unexpected sequence gap')
    }
    return
  }
  const first = Number(rows[0]!.seq)
  const last = Number(rows.at(-1)!.seq)
  const expected = direction === 'newer'
    ? anchor
    : Math.min(anchor, nextSeq) - 1
  if ((direction === 'newer' && first !== expected)
    || (direction === 'older' && last !== expected)) {
    throw new ConversationReadError('protocol', 'conversation page query returned an unexpected sequence gap')
  }
}

/** Storage coordinates selected from authenticated Runtime allocation metadata. */
export interface ConversationRuntimeScope {
  readonly organizationId: string
  readonly runtimeId: RuntimeId
}

type WriterSelector = { readonly internalId: string } | { readonly publicId: number }
interface Writer { id: string; administrator: boolean }
type ContentTransactions = Pick<NodeContentStore, 'read' | 'write'>
interface NodeRepository { store: ContentTransactions; binding: NodeContentBinding; generation: number }

function writerKey(selector: WriterSelector): string {
  return 'internalId' in selector ? 'internal:' + selector.internalId : 'public:' + String(selector.publicId)
}

type ConversationScopedTable = 'conversation_sessions' | 'conversation_events' | 'conversation_search'
  | 'conversation_append_batches' | 'conversation_draft_reservations'

/** Session storage bound to one organization and Runtime; Host identifiers remain unchanged. */
export class ConversationRepository {
  readonly scope: ConversationRuntimeScope
  private readonly organizationSql: string
  private readonly runtimeSql: string

  private readonly schema: ContentSchema
  private readonly reader: Queryable
  private readonly mutator: Queryable
  private readonly heldWriters = new WeakMap<PoolClient, ReadonlyMap<string, Writer>>()

  constructor(private readonly pool: Pool, scope: ConversationRuntimeScope, private readonly local?: NodeRepository,
    private readonly credential?: RuntimeCredentialSubject, private readonly nodeId?: string) {
    this.schema = local === undefined ? 'harness' : 'node_content'
    this.reader = local === undefined ? pool : { query: <R extends QueryResultRow>(sql: string, values?: readonly unknown[]) =>
      local.store.read(local.binding, tx => tx.query<R>(sql, values === undefined ? [] : [...values]), undefined, local.generation) }
    this.mutator = local === undefined ? pool : { query: <R extends QueryResultRow>(sql: string, values?: readonly unknown[]) =>
      local.store.write(local.binding, tx => tx.query<R>(sql, values === undefined ? [] : [...values]), local.generation) }
    this.scope = Object.freeze({ ...scope })
    this.organizationSql = `${escapeLiteral(scope.organizationId)}::uuid`
    this.runtimeSql = `${escapeLiteral(scope.runtimeId)}::uuid`
  }

  private predicate(alias?: string): string {
    const prefix = alias === undefined ? '' : `${alias}.`
    const shared=this.schema==='harness'?` AND NOT EXISTS(SELECT FROM harness.project_content_placement b WHERE b.organization_id=${this.organizationSql} AND b.runtime_id=${this.runtimeSql})`:''
    return `${prefix}organization_id=${this.organizationSql} AND ${prefix}runtime_namespace=${this.runtimeSql}::text${shared}`
  }

  private rows(table: ConversationScopedTable): string {
    return `(SELECT * FROM ${this.schema}.${table} WHERE ${this.predicate()})`
  }

  private assertOrganization(organizationId: string): void {
    if (organizationId !== this.scope.organizationId) throw conversationWriteDenied('conversation belongs to another organization')
  }

  private assertRuntime(runtimeId: RuntimeId | undefined): void {
    if (runtimeId !== undefined && runtimeId !== this.scope.runtimeId) throw conversationWriteDenied('conversation belongs to another Runtime')
  }

  private readSnapshot<T>(work: (client: PoolClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.local !== undefined) return this.local.store.read(this.local.binding, work, signal, this.local.generation)
    return transaction(this.pool, async client => {
      await checkedQuery(client, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY', [], signal)
      return work(client)
    }, signal)
  }

  private async decisionWriter(control: PoolClient): Promise<RuntimeCredentialSubject & { projectInternalId: string }> {
    const subject = this.credential,
      node = this.nodeId
    if (
      !subject?.projectInternalId ||
      !node ||
      subject.organizationId !== this.scope.organizationId ||
      subject.target.kind !== 'project' ||
      subject.target.runtimeId !== this.scope.runtimeId
    )
      throw new ProjectDecisionError(403, 'project-decision/writer-required')
    const result = await control.query(
      `SELECT 1 FROM harness.instances i JOIN harness.projects p
        ON p.organization_id=i.organization_id AND p.id=i.project_id AND p.kind='standard' AND p.status='active'
      JOIN harness.runtime_environments e ON e.organization_id=i.organization_id AND e.id=i.runtime_id AND e.owner_kind='project'
        AND e.owner_id=p.id AND e.node_id=i.assigned_node_id AND e.retired_at IS NULL
      WHERE i.organization_id=$1 AND i.runtime_id=$2 AND i.project_id=$3 AND p.public_id=$4 AND i.assigned_node_id=$5
        AND i.generation=$6 AND i.desired_state='running' AND i.observed_state IN ('starting','ready') AND i.provisioning_state='ready'
        AND i.runtime_token_hash IS NOT NULL AND harness.runtime_node_execution_allowed(i.organization_id,i.assigned_node_id,i.node_connection_id,i.node_connection_epoch)
        AND ${
          this.local
            ? `EXISTS(SELECT FROM harness.project_content_placement cp WHERE cp.organization_id=i.organization_id AND cp.runtime_id=i.runtime_id
          AND cp.project_id=i.project_id AND cp.node_id=i.assigned_node_id AND cp.volume_id=$7 AND cp.writer_epoch=$8 FOR SHARE)`
            : 'NOT EXISTS(SELECT FROM harness.project_content_placement cp WHERE cp.organization_id=i.organization_id AND cp.runtime_id=i.runtime_id)'
        }
      FOR SHARE OF i,p,e`,
      [
        this.scope.organizationId,
        this.scope.runtimeId,
        subject.projectInternalId,
        subject.target.id,
        node,
        subject.generation,
        ...(this.local ? [this.local.binding.volumeId, this.local.binding.writerEpoch] : []),
      ],
    )
    if (!result.rowCount) throw new ProjectDecisionError(403, 'project-decision/writer-required')
    return { ...subject, projectInternalId: subject.projectInternalId }
  }

  /** @param query - optional Session and decision identities. @returns current answers on this authenticated and fenced project Runtime. */
  runtimeProjectDecisions(query: { sessionId?: string; decisionId?: string }): Promise<RuntimeProjectDecision[]> {
    return transaction(this.pool, async control => {
      const subject = await this.decisionWriter(control)
      const read = (content: PoolClient) =>
        readRuntimeDecisions(content, this.schema, { ...this.scope, projectId: subject.projectInternalId }, query)
      return this.local
        ? this.local.store.read(this.local.binding, read, undefined, this.local.generation)
        : read(control)
    })
  }

  private mutate<T>(
    writers: readonly WriterSelector[],
    work: (client: PoolClient, control?: PoolClient) => Promise<T>,
    decisions = false,
    recoverReceipt?: (client: PoolClient) => Promise<T | undefined>,
  ): Promise<T> {
    const local = this.local
    if (local === undefined) return transaction(this.pool, async control => {
      if (decisions && this.credential?.target.kind === 'project') await this.decisionWriter(control)
      return work(control, control)
    })
    const commit = (allowed: ReadonlyMap<string, Writer>, control?: PoolClient) => local.store.write(local.binding, async client => {
      this.heldWriters.set(client, allowed)
      try { return await work(client, control) } finally { this.heldWriters.delete(client) }
    }, local.generation)
    if (writers.length === 0 && !decisions) return commit(new Map())
    return transaction(this.pool, async control => {
      if (decisions && this.credential?.target.kind === 'project') await this.decisionWriter(control)
      if (!writers.length) return commit(new Map(), control)
      const allowed = new Map<string, Writer>()
      const b=local.binding
      const internal=[...new Set(writers.flatMap(selector=>'internalId' in selector?[selector.internalId]:[]))]
      const publicIds=[...new Set(writers.flatMap(selector=>'publicId' in selector?[selector.publicId]:[]))]
      const result=await control.query<Writer & {public_id:string}>(
        'SELECT id,public_id::text,administrator FROM harness.node_project_content_writers($1,$2,$3,$4,$5,$6,$7,$8)',
        [b.organizationId,b.projectId,b.runtimeId,b.nodeId,b.volumeId,b.writerEpoch,internal,publicIds])
      for (const row of result.rows) {
        allowed.set(writerKey({internalId:row.id}),row)
        allowed.set(writerKey({publicId:Number(row.public_id)}),row)
      }
      if (!writers.every(selector=>allowed.has(writerKey(selector)))) {
        if (decisions && this.credential?.target.kind === 'project' && recoverReceipt) {
          const receipt = await local.store.read(local.binding, recoverReceipt, undefined, local.generation)
          if (receipt !== undefined) return receipt
        }
        throw conversationWriteDenied('The contributing account no longer has write access on this computer and project.')
      }
      // Hold current writer grants through the acknowledged local content commit.
      return commit(allowed, control)
    })
  }

  private projectWriter(client: PoolClient, organizationId: string, projectId: string, selector: WriterSelector): Promise<Writer | undefined> {
    if (this.local === undefined) return this.checkProjectWriter(client, organizationId, projectId, selector)
    if (organizationId !== this.local.binding.organizationId || projectId !== this.local.binding.projectId) throw conversationWriteDenied('Project content placement mismatch')
    return Promise.resolve(this.heldWriters.get(client)?.get(writerKey(selector)))
  }

  /** Lock the account and project before reading current writer authority. */
  private async checkProjectWriter(
    client: PoolClient,
    organizationId: string,
    projectId: string,
    selector: { readonly internalId: string } | { readonly publicId: number },
  ): Promise<{ id: string; administrator: boolean } | undefined> {
    const predicate = 'internalId' in selector ? 'u.id=$2' : 'u.public_id=$2'
    const locked = await client.query<{ id: string; kind: 'standard' | 'steward' }>(`WITH actor AS MATERIALIZED (
      SELECT u.id FROM harness.users u
      WHERE u.organization_id=$1 AND ${predicate} AND u.status='active' AND u.deleted_at IS NULL
      FOR SHARE OF u
    ) SELECT actor.id,p.kind FROM actor JOIN harness.projects p
      ON p.organization_id=$1 AND p.id=$3 AND p.status='active' FOR SHARE OF p`,
    [organizationId, 'internalId' in selector ? selector.internalId : selector.publicId, projectId])
    const account = locked.rows[0]
    if (account === undefined) return undefined
    // A separate statement sees revocations committed during either lock wait.
    const authority = await client.query<{ administrator: boolean }>(`SELECT m.role='admin' administrator
      FROM harness.memberships m
      WHERE m.organization_id=$1 AND m.user_id=$2 AND m.status='active'
        AND harness.project_computer_use_allowed($1,m.user_id,$3)
        AND CASE WHEN $4::boolean THEN m.role='admin' AND EXISTS (
          SELECT 1 FROM harness.steward_access_policies sp
          WHERE sp.organization_id=m.organization_id AND sp.user_id=m.user_id AND sp.node_id=harness.project_node_id($1,$3) AND sp.enabled
        ) ELSE m.role='admin' OR EXISTS (SELECT 1 FROM harness.project_members pm
          WHERE pm.organization_id=m.organization_id AND pm.project_id=$3
            AND pm.user_id=m.user_id AND pm.access_mode='rw') END`,
    [organizationId, account.id, projectId, account.kind === 'steward'])
    const row = authority.rows[0]
    return row === undefined ? undefined : { id: account.id, administrator: row.administrator }
  }

  private async assertProjectCreatorMembership(
    client: PoolClient,
    organizationId: string,
    projectId: string,
    creatorUserId: string,
  ): Promise<void> {
    if (await this.projectWriter(client, organizationId, projectId, { internalId: creatorUserId }) === undefined) {
      throw conversationWriteDenied(`conversation creator ${creatorUserId} is not an active rw project member`)
    }
  }

  private async resolveHeader(client: PoolClient, header: ConversationHeader): Promise<ResolvedConversationHeader> {
    this.assertOrganization(header.organizationId)
    this.assertRuntime(header.runtimeId)
    let projectId = header.projectId ?? null
    let rootSessionId = header.rootSessionId ?? header.id
    let visibility = header.visibility ?? (projectId === null ? 'personal' : 'project')
    let creatorUserId = header.creatorUserId
    if (header.parentSessionId !== undefined) {
      const parent = await client.query<{
        organization_id: string
        project_id: string | null
        root_session_id: string
        visibility: ConversationVisibility
        creator_user_id: string
      }>(`SELECT p.organization_id,p.project_id,p.root_session_id,r.visibility,r.creator_user_id
        FROM ${this.rows('conversation_sessions')} p
        JOIN ${this.rows('conversation_sessions')} r ON r.id=p.root_session_id AND r.organization_id=p.organization_id
        WHERE p.id=$1 AND p.status<>'deleted' AND r.status<>'deleted'`, [header.parentSessionId])
      const row = parent.rows[0]
      if (row === undefined) throw new Error(`unknown parent conversation session ${header.parentSessionId}`)
      if (row.organization_id !== header.organizationId) {
        throw new Error(`parent conversation session ${header.parentSessionId} belongs to another organization`)
      }
      if (projectId !== null && projectId !== row.project_id) {
        throw new Error(`parent conversation session ${header.parentSessionId} belongs to another project`)
      }
      const root = await client.query<{
        project_id: string | null
        visibility: ConversationVisibility
        creator_user_id: string
      }>(`SELECT project_id,visibility,creator_user_id FROM ${this.rows('conversation_sessions')} conversation_sessions
        WHERE id=$1 AND organization_id=$2 AND status<>'deleted' FOR UPDATE`,
      [row.root_session_id, header.organizationId])
      const lockedRoot = root.rows[0]
      if (lockedRoot === undefined) throw new Error(`unknown root conversation session ${row.root_session_id}`)
      const lockedParent = await client.query(`SELECT id FROM ${this.rows('conversation_sessions')} conversation_sessions
        WHERE id=$1 AND organization_id=$2 AND status<>'deleted' FOR SHARE`,
      [header.parentSessionId, header.organizationId])
      if (lockedParent.rows[0] === undefined) {
        throw new Error(`unknown parent conversation session ${header.parentSessionId}`)
      }
      projectId = lockedRoot.project_id
      rootSessionId = row.root_session_id
      visibility = lockedRoot.visibility
      creatorUserId = lockedRoot.creator_user_id
    } else if (rootSessionId !== header.id) {
      throw new Error(`root conversation session ${header.id} cannot name another root`)
    }
    if (creatorUserId === undefined) throw new Error(`conversation session ${header.id} has no creator`)
    if ((projectId === null && visibility !== 'personal')
      || (projectId !== null && visibility !== 'project' && visibility !== 'private')) {
      throw new Error(`conversation session ${header.id} has invalid scope visibility`)
    }
    if (header.parentSessionId === undefined && projectId !== null) {
      await this.assertProjectCreatorMembership(client, header.organizationId, projectId, creatorUserId)
    }
    return {
      id: header.id,
      organizationId: header.organizationId,
      runtimeId: this.scope.runtimeId,
      creatorUserId,
      projectId,
      parentSessionId: header.parentSessionId ?? null,
      rootSessionId,
      visibility,
      sessionFormatVersion: header.sessionFormatVersion,
      createdAt: header.createdAt,
      cwd: header.cwd ?? null,
      seedLength: header.seedLength ?? null,
      origin: header.origin ?? null,
      delegationDepth: header.delegationDepth ?? null,
      agentPreset: header.agentPreset ?? null,
      draft: header.draft ?? false,
      title: header.title ?? null,
      sshTargetId: header.sshTargetId ?? null,
    }
  }

  private assertSameHeader(row: StoredHeaderRow, header: ResolvedConversationHeader, replay: boolean): void {
    const same = row.id === header.id
      && row.organization_id === header.organizationId
      && row.runtime_id === header.runtimeId
      && row.creator_user_id === header.creatorUserId
      && row.project_id === header.projectId
      && row.parent_session_id === header.parentSessionId
      && row.root_session_id === header.rootSessionId
      && row.visibility === header.visibility
      && row.session_format_version === header.sessionFormatVersion
      && Number(row.created_at_ms) === header.createdAt
      && row.cwd === header.cwd
      && (row.seed_length === null ? null : Number(row.seed_length)) === header.seedLength
      && row.origin === header.origin
      && row.delegation_depth === header.delegationDepth
      && row.agent_preset === header.agentPreset
      && (row.draft === header.draft || (replay && header.draft && !row.draft && row.has_visible_content))
      && row.title === header.title
      && (row.ssh_target_id === null ? null : Number(row.ssh_target_id)) === header.sshTargetId
    if (!same) throw new Error(`conversation session ${header.id} already exists with different metadata`)
  }

  private async ensureMaterialized(client: PoolClient, input: ConversationHeader, replay = false): Promise<StoredHeaderRow> {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`conversation:${JSON.stringify([this.scope.organizationId, this.scope.runtimeId, input.id])}`])
    const header = await this.resolveHeader(client, input)
    const existing = await client.query<StoredHeaderRow>(`SELECT ${HEADER_COLUMNS}
      FROM ${this.rows('conversation_sessions')} conversation_sessions WHERE id=$1 FOR UPDATE`, [header.id])
    const row = existing.rows[0]
    if (row !== undefined) {
      this.assertSameHeader(row, header, replay)
      return row
    }
    await client.query(`INSERT INTO ${this.schema}.conversation_sessions(
      id,organization_id,creator_user_id,project_id,parent_session_id,root_session_id,visibility,
      session_format_version,created_at,updated_at,cwd,seed_length,origin,delegation_depth,agent_preset,draft,title,ssh_target_id,runtime_id
    ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9/1000.0),to_timestamp($9/1000.0),$10,$11,$12,$13,$14,$15,$16,$17,$18)`, [
      header.id, header.organizationId, header.creatorUserId, header.projectId,
      header.parentSessionId, header.rootSessionId, header.visibility, header.sessionFormatVersion, header.createdAt,
      header.cwd, header.seedLength, header.origin, header.delegationDepth, header.agentPreset,
      header.draft ?? false, header.title, header.sshTargetId, header.runtimeId,
    ])
    const inserted = await client.query<StoredHeaderRow>(`SELECT ${HEADER_COLUMNS}
      FROM ${this.rows('conversation_sessions')} conversation_sessions WHERE id=$1 FOR UPDATE`, [header.id])
    const insertedRow = inserted.rows[0]
    if (insertedRow === undefined) throw new Error(`conversation session ${header.id} was not materialized`)
    return insertedRow
  }

  private rootWriter(header?: ConversationHeader): WriterSelector[] {
    return header !== undefined && header.parentSessionId === undefined && header.creatorUserId !== undefined
      ? [{ internalId: header.creatorUserId }] : []
  }

  /**
   * Materialize unchanged metadata idempotently; project roots require current writer authority after lock acquisition.
   * @param header - complete Session metadata, including the project creator.
   * @returns completion after materialization commits; denies an inactive or unauthorized creator.
   */
  async create(header: ConversationHeader): Promise<void> {
    await this.mutate(this.rootWriter(header), async client => { await this.ensureMaterialized(client, header) })
  }

  /**
   * Reserve one browser draft id; retries validate the canonical Session's current archive state.
   * @param input - authenticated owner, proposed Session id and browser draft metadata.
   * @returns canonical Session identity and expiry; refuses inactive roots or a reservation released during the root-lock wait.
   */
  async reserveDraft(input: ConversationDraftReservationInput): Promise<ConversationDraftReservation> {
    this.assertOrganization(input.organizationId)
    this.assertRuntime(input.runtimeId)
    if (input.organizationId === '' || input.scopeKey === '' || input.draftId === '' || input.sessionId === '') {
      throw new Error('draft reservation identifiers must be non-empty')
    }
    if (input.cwd === '') throw new Error('draft reservation cwd must be non-empty')
    if (input.userId === undefined && input.projectId === undefined) {
      throw new Error('draft reservation requires an owner')
    }
    if ((input.projectId === undefined && input.visibility !== 'personal')
      || (input.projectId !== undefined && input.visibility !== 'project' && input.visibility !== 'private')) {
      throw new Error('draft reservation has invalid scope visibility')
    }
    return await this.mutate(input.userId === undefined ? [] : [{ internalId: input.userId }], async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `draft:${JSON.stringify([input.organizationId, this.scope.runtimeId, input.scopeKey, input.draftId])}`,
      ])
      const observed = await client.query<{ session_id: string }>(`SELECT session_id
        FROM ${this.rows('conversation_draft_reservations')} conversation_draft_reservations
        WHERE organization_id=$1 AND scope_key=$2 AND draft_id=$3 AND lease_expires_at > now()`,
      [input.organizationId, input.scopeKey, input.draftId])
      const reservedSessionId = observed.rows[0]?.session_id ?? input.sessionId
      // Root locks precede reservation-row locks, including retries that propose another Session id.
      const lineage = await client.query<{ root_session_id: string }>(
        `SELECT root_session_id FROM ${this.rows('conversation_sessions')} conversation_sessions
         WHERE organization_id=$1 AND id=$2`,
        [input.organizationId, reservedSessionId])
      const unavailable = (): Error => new Error('invalid draft reservation: session is archived or unavailable')
      if (lineage.rows[0] !== undefined) {
        await client.query(
          `SELECT r.id FROM ${this.rows('conversation_sessions')} r
           WHERE r.organization_id=$1 AND r.id=$2
           FOR UPDATE`, [input.organizationId, lineage.rows[0]!.root_session_id])
        // Read the root and its archive state only after the lock: this
        // statement's snapshot sees an archive record committed while the lock
        // was held by archive cleanup.
        const root = await client.query<{
          status: string; runtime_id: RuntimeId | null; project_id: string | null; creator_user_id: string | null; archive_state: string | null; archive_restored_at: Date | null
        }>(`SELECT r.status,r.runtime_id,r.project_id,r.creator_user_id,a.state archive_state,a.restored_at archive_restored_at
          FROM ${this.rows('conversation_sessions')} r
          LEFT JOIN ${this.schema}.conversation_archive_records a
            ON a.organization_id=r.organization_id AND a.root_session_id=r.id AND a.runtime_id=r.runtime_id
          WHERE r.organization_id=$1 AND r.id=$2`, [input.organizationId, lineage.rows[0]!.root_session_id])
        const row = root.rows[0]
        if (row === undefined || row.status === 'deleted' || row.runtime_id !== input.runtimeId
          || row.archive_state === 'trash' || row.archive_state === 'purged'
          || (row.archive_state === 'archived' && row.archive_restored_at === null)) throw unavailable()
        if (input.projectId !== undefined) {
          if (row.project_id !== input.projectId) throw unavailable()
        } else if (row.project_id !== null || row.creator_user_id !== input.userId) {
          throw unavailable()
        }
      } else {
        const tombstone = await client.query<{ state: string; restored_at: Date | null }>(
          `SELECT state,restored_at FROM ${this.schema}.conversation_archive_records WHERE organization_id=$1 AND root_session_id=$2 AND runtime_id=$3`,
          [input.organizationId, reservedSessionId, input.runtimeId])
        const state = tombstone.rows[0]?.state
        if (state === 'trash' || state === 'purged' || (state === 'archived' && tombstone.rows[0]!.restored_at === null)) throw unavailable()
      }
      await client.query(
        `DELETE FROM ${this.schema}.conversation_draft_reservations
         WHERE organization_id=$1 AND (runtime_id IS NULL OR runtime_namespace=${this.runtimeSql}::text) AND lease_expires_at <= now()`,
        [input.organizationId],
      )
      const existing = await client.query<{
        session_id: string
        user_id: string | null
        project_id: string | null
        cwd: string
        visibility: ConversationVisibility
        agent_preset: string | null
        ssh_target_id: string | null
        model_selection: unknown
      }>(`SELECT session_id,user_id,project_id,cwd,visibility,agent_preset,ssh_target_id::text,model_selection
          FROM ${this.rows('conversation_draft_reservations')} conversation_draft_reservations
          WHERE organization_id=$1 AND scope_key=$2 AND draft_id=$3 FOR UPDATE`,
      [input.organizationId, input.scopeKey, input.draftId])
      const row = existing.rows[0]
      if (row?.session_id !== observed.rows[0]?.session_id) {
        throw new Error('invalid draft reservation: reservation changed while waiting; retry')
      }
      if (row !== undefined) {
        if (row.user_id !== (input.userId ?? null)
          || row.project_id !== (input.projectId ?? null)
          || row.cwd !== input.cwd
          || row.visibility !== input.visibility
          || row.agent_preset !== (input.agentPreset ?? null)
          || row.ssh_target_id !== (input.sshTarget === undefined ? null : String(input.sshTarget))) {
          throw new Error(`draft reservation "${input.draftId}" conflicts with its existing scope`)
        }
        const renewed = await client.query<{ lease_expires_at_ms: string }>(`UPDATE ${this.schema}.conversation_draft_reservations
          SET updated_at=now(),lease_expires_at=now()+interval '1 hour'
          WHERE ${this.predicate()} AND organization_id=$1 AND scope_key=$2 AND draft_id=$3
          RETURNING (extract(epoch FROM lease_expires_at)*1000)::bigint::text lease_expires_at_ms`,
        [input.organizationId, input.scopeKey, input.draftId])
        return {
          draftId: input.draftId,
          sessionId: row.session_id,
          leaseExpiresAt: Number(renewed.rows[0]!.lease_expires_at_ms),
          created: false,
          ...(row.model_selection === null ? {} : { modelSelection: draftModelSelectionSchema.parse(row.model_selection) }),
        }
      }
      const sessionCollision = await client.query<{ draft_id: string }>(`SELECT draft_id
        FROM ${this.rows('conversation_draft_reservations')} conversation_draft_reservations
        WHERE organization_id=$1 AND session_id=$2 FOR UPDATE`, [input.organizationId, input.sessionId])
      if (sessionCollision.rows[0] !== undefined) {
        throw new Error(`session "${input.sessionId}" is already reserved by another draft`)
      }
      const inserted = await client.query<{ lease_expires_at_ms: string }>(`INSERT INTO ${this.schema}.conversation_draft_reservations(
        organization_id,runtime_id,scope_key,draft_id,session_id,user_id,project_id,cwd,visibility,agent_preset,ssh_target_id,lease_expires_at
      ) VALUES($1,${this.runtimeSql},$2,$3,$4,$5,$6,$7,$8,$9,$10,now()+interval '1 hour')
      RETURNING (extract(epoch FROM lease_expires_at)*1000)::bigint::text lease_expires_at_ms`, [
        input.organizationId, input.scopeKey, input.draftId, input.sessionId,
        input.userId ?? null, input.projectId ?? null, input.cwd, input.visibility, input.agentPreset ?? null,
        input.sshTarget ?? null,
      ])
      return {
        draftId: input.draftId,
        sessionId: input.sessionId,
        leaseExpiresAt: Number(inserted.rows[0]!.lease_expires_at_ms),
        created: true,
      }
    })
  }

  /** Renew a draft lease; missing or mismatched reservations are idempotent false results. */
  async heartbeatDraft(organizationId: string, scopeKey: string, draftId: string, sessionId: string): Promise<boolean> {
    this.assertOrganization(organizationId)
    const result = await this.mutator.query(`UPDATE ${this.schema}.conversation_draft_reservations
      SET updated_at=now(),lease_expires_at=now()+interval '1 hour'
      WHERE ${this.predicate()} AND organization_id=$1 AND scope_key=$2 AND draft_id=$3 AND session_id=$4 AND lease_expires_at > now()`,
    [organizationId, scopeKey, draftId, sessionId])
    return (result.rowCount ?? 0) > 0
  }

  /** Renew a reservation only when it belongs to the authenticated runtime owner. */
  async heartbeatDraftForOwner(input: {
    organizationId: string
    draftId: string
    sessionId: string
    userId?: string
    projectId?: string
  }): Promise<boolean> {
    this.assertOrganization(input.organizationId)
    const result = await this.mutator.query(`UPDATE ${this.schema}.conversation_draft_reservations
      SET updated_at=now(),lease_expires_at=now()+interval '1 hour'
      WHERE ${this.predicate()} AND organization_id=$1 AND draft_id=$2 AND session_id=$3
        AND lease_expires_at > now()
        AND (($4::uuid IS NOT NULL AND user_id=$4 AND project_id IS NULL)
          OR ($5::uuid IS NOT NULL AND project_id=$5 AND ($4::uuid IS NULL OR user_id=$4)))`,
    [input.organizationId, input.draftId, input.sessionId, input.userId ?? null, input.projectId ?? null])
    return (result.rowCount ?? 0) > 0
  }

  /** Release one draft lease after materialization or abandonment. */
  async releaseDraft(organizationId: string, scopeKey: string, draftId: string, sessionId?: string): Promise<void> {
    this.assertOrganization(organizationId)
    await this.mutator.query(`DELETE FROM ${this.schema}.conversation_draft_reservations
      WHERE ${this.predicate()} AND organization_id=$1 AND scope_key=$2 AND draft_id=$3
        AND ($4::text IS NULL OR session_id=$4)`, [organizationId, scopeKey, draftId, sessionId ?? null])
  }

  /** Release a reservation only when it belongs to the authenticated runtime owner. */
  async releaseDraftForOwner(input: {
    organizationId: string
    draftId: string
    sessionId: string
    userId?: string
    projectId?: string
  }): Promise<void> {
    this.assertOrganization(input.organizationId)
    await this.mutator.query(`DELETE FROM ${this.schema}.conversation_draft_reservations
      WHERE ${this.predicate()} AND organization_id=$1 AND draft_id=$2 AND session_id=$3
        AND (($4::uuid IS NOT NULL AND user_id=$4 AND project_id IS NULL)
          OR ($5::uuid IS NOT NULL AND project_id=$5 AND ($4::uuid IS NULL OR user_id=$4)))`,
    [input.organizationId, input.draftId, input.sessionId, input.userId ?? null, input.projectId ?? null])
  }

  /** Release every reservation that points at a materialized session. */
  async releaseDraftForSession(organizationId: string, sessionId: string): Promise<void> {
    this.assertOrganization(organizationId)
    await this.mutator.query(`DELETE FROM ${this.schema}.conversation_draft_reservations WHERE ${this.predicate()} AND organization_id=$1 AND session_id=$2`, [organizationId, sessionId])
  }

  /** Whether an unexpired draft lease binds this Session id to the project. */
  async hasProjectDraftReservation(organizationId: string, sessionId: string, projectId: string): Promise<boolean> {
    this.assertOrganization(organizationId)
    const result = await this.reader.query(`SELECT 1 FROM ${this.rows('conversation_draft_reservations')} conversation_draft_reservations
      WHERE organization_id=$1 AND session_id=$2 AND project_id=$3 AND lease_expires_at > now()`,
    [organizationId, sessionId, projectId])
    return (result.rowCount ?? 0) > 0
  }

  /**
   * Read one live reservation in this Runtime's content store. Archived, materialized and other creators' drafts are excluded.
   * @param sessionId - original draft Session identifier.
   * @param projectId - verified internal project identifier.
   * @param userId - verified internal creator identifier.
   * @returns the original draft metadata, or undefined when it cannot be recovered.
   */
  async readReservedProjectDraft(sessionId: string, projectId: string, userId: string) {
    const { rows: [row] } = await this.reader.query<{
      draft_id: string; cwd: string; visibility: 'project' | 'private'; agent_preset: string | null;
      ssh_target_id: string | null; model_selection: unknown
    }>(`SELECT d.draft_id,d.cwd,d.visibility,d.agent_preset,d.ssh_target_id::text,d.model_selection
      FROM ${this.schema}.conversation_draft_reservations d WHERE ${this.liveProjectDraftPredicate()}`,
    [sessionId, projectId, userId])
    if (row === undefined) return undefined
    return { sessionId, draftId: row.draft_id, cwd: row.cwd, visibility: row.visibility,
      ...(row.agent_preset === null ? {} : { agentPreset: row.agent_preset }),
      ...(row.ssh_target_id === null ? {} : { sshTarget: publicNumber(row.ssh_target_id, 'SSH target') }),
      ...(row.model_selection === null ? {} : { modelSelection: draftModelSelectionSchema.parse(row.model_selection) }) }
  }

  private liveProjectDraftPredicate(): string {
    return `${this.predicate('d')} AND d.session_id=$1 AND d.project_id=$2 AND d.user_id=$3
        AND d.visibility IN ('project','private') AND d.lease_expires_at>clock_timestamp()
        AND NOT EXISTS (SELECT FROM ${this.rows('conversation_sessions')} c WHERE c.id=d.session_id)
        AND NOT EXISTS (SELECT FROM ${this.schema}.conversation_archive_records a
          WHERE a.organization_id=d.organization_id AND a.runtime_id=d.runtime_id AND a.root_session_id=d.session_id
            AND (a.state IN ('trash','purged') OR (a.state='archived' AND a.restored_at IS NULL)))`
  }

  /**
   * Commit a model choice in the same content store and ownership scope as the unmaterialized draft.
   * @param input - exact draft, creator, and current Runtime placement with the validated selection.
   * @returns true after commit, or false when the reservation is unavailable.
   */
  async saveReservedProjectDraftModel(input: { sessionId: string; draftId: string; projectId: string; userId: string;
    nodeId: string; generation: number; selection: DraftModelSelection }): Promise<boolean> {
    return this.mutate([{ internalId: input.userId }], async client => {
      if (this.local === undefined) {
        // Order this write with first materialization and with a replacement Runtime in the shared store.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
          [`conversation:${JSON.stringify([this.scope.organizationId, this.scope.runtimeId, input.sessionId])}`])
        const active = await client.query(`SELECT FROM harness.instances i WHERE i.organization_id=$1 AND i.runtime_id=$2
          AND i.project_id=$3 AND i.assigned_node_id=$4 AND i.generation=$5
          AND i.provisioning_state='ready' AND i.desired_state='running' AND i.observed_state IN ('starting','ready')
          AND harness.runtime_node_execution_allowed(i.organization_id,i.assigned_node_id,i.node_connection_id,i.node_connection_epoch)
          FOR SHARE OF i`, [this.scope.organizationId, this.scope.runtimeId, input.projectId, input.nodeId, input.generation])
        if (active.rowCount !== 1) throw conversationWriteDenied('The draft Runtime is no longer current.')
      }
      await this.assertProjectCreatorMembership(client, this.scope.organizationId, input.projectId, input.userId)
      const result = await client.query(`UPDATE ${this.schema}.conversation_draft_reservations d SET model_selection=$5::jsonb
        WHERE ${this.liveProjectDraftPredicate()} AND d.draft_id=$4`,
      [input.sessionId, input.projectId, input.userId, input.draftId, JSON.stringify(input.selection)])
      return result.rowCount === 1
    })
  }

  /**
   * Append one contiguous batch atomically; project contributors require current writer authority after lock acquisition.
   * @param sessionId - destination Session id.
   * @param batchId - idempotency key for exactly these event bytes and Session.
   * @param events - contiguous events whose attributed writers must remain authorized.
   * @param header - optional metadata materialized with the first batch.
   * @returns inserted or duplicate after commit; a denied writer rolls back the complete batch.
   */
  async append(
    sessionId: string,
    batchId: string,
    events: readonly ConversationEvent[],
    header?: ConversationHeader,
  ): Promise<'inserted' | 'duplicate'> {
    if (header !== undefined && header.id !== sessionId) throw new Error('conversation append header id mismatch')
    if (events.length === 0) {
      if (header !== undefined) await this.create(header)
      return 'inserted'
    }
    for (let index = 0; index < events.length; index++) {
      if (events[index]!.seq !== events[0]!.seq + index) throw new Error('conversation event batch must be contiguous')
    }
    for (const event of events) assertSafeAssistantEvent(event)
    const encodedEvents = events.map(event => {
      const json = serialized(event)
      return { event, json, payloadBytes: Buffer.byteLength(json, 'utf8') }
    })
    // The event envelopes were serialized once for insertion. JSON arrays use
    // the same comma-separated representation, so hash those bytes directly
    // instead of joining a second full-size batch string in memory.
    const checksum = createHash('sha256').update('[')
    for (const [index, { json }] of encodedEvents.entries()) {
      if (index > 0) checksum.update(',')
      checksum.update(json)
    }
    const batchChecksum = checksum.update(']').digest()
    const storedBatch = async (client: PoolClient, requireLiveSession = false) => {
      const row = (await client.query<{ session_id: string; first_seq: string; event_count: number; checksum: Buffer }>(
        `SELECT b.session_id,b.first_seq,b.event_count,b.checksum FROM ${this.rows('conversation_append_batches')} b
          ${requireLiveSession ? `JOIN ${this.rows('conversation_sessions')} c ON c.id=b.session_id AND c.status<>'deleted'
            JOIN ${this.rows('conversation_sessions')} r ON r.id=c.root_session_id AND r.status<>'deleted'` : ''} WHERE b.batch_id=$1`,
        [batchId])).rows[0]
      if (!row) return 'absent'
      return row.session_id === sessionId && Number(row.first_seq) === events[0]!.seq && row.event_count === events.length
        && row.checksum.equals(batchChecksum) ? 'same' : 'different'
    }
    const writers = this.rootWriter(header)
    if (this.local !== undefined) for (const event of events) {
      if (event.seq < (header?.seedLength ?? 0)) continue
      const publicId = participantUserId(event)
      if (publicId !== undefined) writers.push({ publicId })
    }
    const decisions = events.some(event => event.seq >= (header?.seedLength ?? 0) && isProjectDecisionEvent(event))
    return this.mutate(writers, async (client, control) => {
      // A batch key is shared by this Runtime's Sessions; equal keys serialize before their Session locks.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`batch:${JSON.stringify([this.scope.organizationId, this.scope.runtimeId, batchId])}`])
      // The first append atomically materializes its header. Later appends lock
      // the existing row before reading the idempotency marker and cursor.
      // The first visible append can promote its own draft. Only an exact replay may carry the old flag.
      const draftBatch = header?.draft === true ? await storedBatch(client) : undefined
      let sessionRow: StoredHeaderRow | undefined
      if (header === undefined) {
        const lineage = await client.query<{ organization_id: string; root_session_id: string }>(`SELECT
          c.organization_id,c.root_session_id FROM ${this.rows('conversation_sessions')} c
          JOIN ${this.rows('conversation_sessions')} r ON r.id=c.root_session_id AND r.organization_id=c.organization_id
          WHERE c.id=$1 AND c.status<>'deleted' AND r.status<>'deleted'`, [sessionId])
        const scope = lineage.rows[0]
        if (scope !== undefined) {
          const root = await client.query(`SELECT id FROM ${this.rows('conversation_sessions')} conversation_sessions
            WHERE id=$1 AND organization_id=$2 AND status<>'deleted' FOR UPDATE`,
          [scope.root_session_id, scope.organization_id])
          if (root.rows[0] !== undefined) {
            sessionRow = (await client.query<StoredHeaderRow>(`SELECT ${HEADER_COLUMNS}
              FROM ${this.rows('conversation_sessions')} conversation_sessions WHERE id=$1 AND status<>'deleted' FOR UPDATE`, [sessionId])).rows[0]
          }
        }
      } else {
        sessionRow = await this.ensureMaterialized(client, header, draftBatch === 'same')
      }
      if (sessionRow === undefined) throw new Error(`unknown conversation session ${sessionId}`)
      const firstOwnedSeq = Number(sessionRow.seed_length ?? 0)
      if (decisions && this.credential?.target.kind !== 'project'
        && events.some(event => event.seq >= firstOwnedSeq && isProjectDecisionEvent(event))) {
        throw new ProjectDecisionError(403, 'project-decision/writer-required')
      }
      const duplicate = draftBatch ?? await storedBatch(client)
      if (duplicate === 'different') throw new Error('conversation batch id reused with different content')
      if (duplicate === 'same') return 'duplicate'
      const expected = Number(sessionRow.next_seq)
      if (events[0]!.seq !== expected) throw new Error(`conversation append expected seq ${String(expected)}, got ${String(events[0]!.seq)}`)

      let bytes = 0
      let hasVisibleContent = sessionRow.has_visible_content
      let visibleContentSeq = sessionRow.visible_content_seq === null ? null : Number(sessionRow.visible_content_seq)
      let lastPromptAt = sessionRow.last_prompt_at_ms === null ? null : Number(sessionRow.last_prompt_at_ms)
      const contributions = new Map<number, { count: number; first: number; last: number }>()
      const searchRows: ConversationSearchInsertRow[] = []
      for (const { event, json, payloadBytes } of encodedEvents) {
        bytes += payloadBytes
        const search = eventText(event)
        if (search !== undefined && search.content !== '') {
          searchRows.push({ role: search.role, content: search.content, seq: event.seq, time: event.time })
        }
        if (eventHasVisibleContent(event)) {
          hasVisibleContent = true
          visibleContentSeq = Math.max(visibleContentSeq ?? -1, event.seq)
        }
        const promptTime = eventPromptTime(event)
        if (promptTime !== undefined) lastPromptAt = Math.max(lastPromptAt ?? 0, promptTime)
        const contributor = event.seq < firstOwnedSeq ? undefined : participantUserId(event)
        if (contributor !== undefined) {
          const current = contributions.get(contributor)
          contributions.set(contributor, current === undefined
            ? { count: 1, first: event.time, last: event.time }
            : { count: current.count + 1, first: Math.min(current.first, event.time), last: Math.max(current.last, event.time) })
        }
      }
      await insertConversationEvents(client, this.schema, this.scope, sessionId, encodedEvents)
      const subject = this.credential
      const nodeId = this.nodeId
      const projectId = sessionRow.project_id
      for (const event of events) {
        // Inherited fork events retain their original Session's decision ownership.
        if (event.seq < firstOwnedSeq) continue
        if (isProjectDecisionEvent(event)) {
          if (!control || !subject || !nodeId || !projectId || subject.projectInternalId !== projectId) {
            throw new ProjectDecisionError(403, 'project-decision/writer-required')
          }
          await recordProjectDecisionEvent(
            client, this.schema, { ...this.scope, projectId }, sessionId, sessionRow.root_session_id, batchId, event,
            input => attestProjectDecision({ ...input, nodeId, subject, sessionId, control, content: client, schema: this.schema }),
          )
        } else if (projectId && subject?.target.kind === 'project' && subject.projectInternalId === projectId
          && (event.type === 'tool/result' || event.type === 'turn/end')) {
          await observeDecisionTurn(client, this.schema, { ...this.scope, projectId }, sessionId, event)
        }
      }
      await insertConversationSearch(client, this.schema, this.scope, sessionId, searchRows)
      for (const [publicUserId, contribution] of contributions) {
        let writer: { id: string; administrator: boolean } | undefined
        if (sessionRow.project_id === null) {
          const user = await client.query<{ id: string }>(`SELECT u.id FROM harness.users u
              WHERE u.organization_id=$1 AND u.public_id=$2 AND u.status='active'
              FOR SHARE OF u`, [sessionRow.organization_id, publicUserId])
          const id = user.rows[0]?.id
          writer = id === undefined ? undefined : { id, administrator: false }
        } else {
          writer = await this.projectWriter(client, sessionRow.organization_id, sessionRow.project_id, { publicId: publicUserId })
        }
        const contributorId = writer?.id
        if (contributorId === undefined) {
          throw conversationWriteDenied(`conversation contributor ${String(publicUserId)} is not an active rw project member`)
        }
        if (sessionRow.visibility === 'private' && contributorId !== sessionRow.creator_user_id && writer?.administrator !== true) {
          throw conversationWriteDenied(`private conversation ${sessionRow.root_session_id} rejects another contributor`)
        }
        await client.query(`INSERT INTO ${this.schema}.conversation_participants(
          organization_id,runtime_id,conversation_id,user_id,first_contributed_at,last_contributed_at,contribution_count
        ) VALUES($1,${this.runtimeSql},$2,$3,to_timestamp($4/1000.0),to_timestamp($5/1000.0),$6)
        ON CONFLICT(organization_id,runtime_namespace,conversation_id,user_id) DO UPDATE SET
          first_contributed_at=LEAST(${this.schema}.conversation_participants.first_contributed_at,excluded.first_contributed_at),
          last_contributed_at=GREATEST(${this.schema}.conversation_participants.last_contributed_at,excluded.last_contributed_at),
          contribution_count=${this.schema}.conversation_participants.contribution_count+excluded.contribution_count`,
        [sessionRow.organization_id, sessionRow.root_session_id, contributorId,
          contribution.first, contribution.last, contribution.count])
      }
      await client.query(`UPDATE ${this.schema}.conversation_sessions SET
        next_seq=$2,event_count=event_count+$3,total_payload_bytes=total_payload_bytes+$4,
        has_visible_content=$5,visible_content_seq=$6,last_prompt_at=CASE
          WHEN $7::bigint IS NULL THEN last_prompt_at
          WHEN last_prompt_at IS NULL THEN to_timestamp($7/1000.0)
          ELSE GREATEST(last_prompt_at,to_timestamp($7/1000.0))
        END,draft=CASE WHEN $5 THEN false ELSE draft END,
        updated_at=now(),version=version+1 WHERE ${this.predicate()} AND id=$1`,
      [sessionId, events.at(-1)!.seq + 1, events.length, bytes,
        hasVisibleContent, visibleContentSeq, lastPromptAt])
      if (sessionRow.root_session_id !== sessionId) {
        await client.query(`UPDATE ${this.schema}.conversation_sessions SET
          has_visible_content=has_visible_content OR $2,
          draft=CASE WHEN $2 THEN false ELSE draft END,
          visible_content_seq=CASE WHEN $2 THEN GREATEST(COALESCE(visible_content_seq,-1),$3) ELSE visible_content_seq END,
          last_prompt_at=CASE WHEN $4::bigint IS NULL THEN last_prompt_at
            WHEN last_prompt_at IS NULL THEN to_timestamp($4/1000.0)
            ELSE GREATEST(last_prompt_at,to_timestamp($4/1000.0)) END,
          updated_at=now() WHERE ${this.predicate()} AND id=$1`,
        [sessionRow.root_session_id, hasVisibleContent, visibleContentSeq, lastPromptAt])
      }
      await client.query(`INSERT INTO ${this.schema}.conversation_append_batches(organization_id,runtime_id,batch_id,session_id,first_seq,event_count,checksum)
        VALUES(${this.organizationSql},${this.runtimeSql},$1,$2,$3,$4,$5)`, [batchId, sessionId, events[0]!.seq, events.length, batchChecksum])
      return 'inserted'
    }, decisions, async client => {
      if (header === undefined && await storedBatch(client, true) === 'same') return 'duplicate' as const
    })
  }

  /**
   * Atomically replace one session's committed event body with a migrated
   * successor generation. The transform runs under the session row lock — in
   * the same root-then-session order as appends — so a concurrent append either
   * lands before the migration (and invalidates the caller's source revision)
   * or after it (onto the migrated cursor). The committed predecessor body is
   * preserved in `conversation_migrated_events` before the rewrite, matching
   * the file backend's retained-generation rule. Contribution rows are
   * write-time attribution, not a derived projection, so they are not rebuilt.
   * @param sessionId - materialized session to migrate.
   * @param migrationId - caller-determined idempotency key for the attempt.
   * @param sourceRevision - `version:next_seq` revision the caller migrated from.
   * @param targetFormatVersion - format version the migrated body must carry.
   * @param migrate - pure transform from the stored header and events.
   * @returns the post-commit revision, or the current one when the target is already stored.
   */
  async migrate(
    sessionId: string,
    migrationId: string,
    sourceRevision: string,
    targetFormatVersion: number,
    migrate: (header: ConversationHeader, events: ConversationEvent[]) => {
      sessionFormatVersion: number
      seedLength: number | null
      agentPreset?: string
      events: ConversationEvent[]
    },
  ): Promise<{ status: 'committed' | 'current'; revision: string; nextSeq: number; seedLength: number | null }> {
    return await this.mutate([], async (client) => {
      const lineage = await client.query<{ organization_id: string; root_session_id: string }>(`SELECT
        c.organization_id,c.root_session_id FROM ${this.rows('conversation_sessions')} c
        JOIN ${this.rows('conversation_sessions')} r ON r.id=c.root_session_id AND r.organization_id=c.organization_id
        WHERE c.id=$1 AND c.status<>'deleted' AND r.status<>'deleted'`, [sessionId])
      const scope = lineage.rows[0]
      if (scope === undefined) throw new Error(`unknown conversation session ${sessionId}`)
      await client.query(`SELECT id FROM ${this.rows('conversation_sessions')} conversation_sessions
        WHERE id=$1 AND organization_id=$2 AND status<>'deleted' FOR UPDATE`,
      [scope.root_session_id, scope.organization_id])
      const sessionRow = (await client.query<StoredHeaderRow>(`SELECT ${HEADER_COLUMNS}
        FROM ${this.rows('conversation_sessions')} conversation_sessions WHERE id=$1 AND status<>'deleted' FOR UPDATE`, [sessionId])).rows[0]
      if (sessionRow === undefined) throw new Error(`unknown conversation session ${sessionId}`)
      const revision = `${sessionRow.version}:${sessionRow.next_seq}`
      const storedSeedLength = sessionRow.seed_length === null ? null : Number(sessionRow.seed_length)
      if (sessionRow.session_format_version === targetFormatVersion) {
        return {
          status: 'current' as const,
          revision,
          nextSeq: Number(sessionRow.next_seq),
          seedLength: storedSeedLength,
        }
      }
      if (sessionRow.session_format_version > targetFormatVersion) {
        throw new Error(`conversation session ${sessionId} already uses a newer format`)
      }
      if (revision !== sourceRevision) {
        throw new ConversationReadError('dependency', 'conversation changed while its format migration was preparing')
      }
      const events = await this.readFromWith(client, sessionId, 0)
      const migrated = migrate(headerFromRow(sessionRow), events)
      if (migrated.sessionFormatVersion !== targetFormatVersion
        || migrated.events.some((event, index) => event.seq !== index || typeof event.type !== 'string' || event.type === '')) {
        throw new Error(`conversation session ${sessionId} migration returned an invalid successor body`)
      }
      const receipt = await client.query<{ id: string }>(`INSERT INTO ${this.schema}.conversation_migrations(
        organization_id,runtime_id,session_id,migration_id,from_format_version,to_format_version,source_revision,event_count
      ) VALUES(${this.organizationSql},${this.runtimeSql},$1,$2,$3,$4,$5,$6) ON CONFLICT (organization_id,runtime_namespace,session_id,migration_id) DO NOTHING RETURNING id`,
      [sessionId, migrationId, sessionRow.session_format_version, targetFormatVersion,
        sourceRevision, events.length])
      const receiptRow = receipt.rows[0]
      if (receiptRow === undefined) {
        return {
          status: 'current' as const,
          revision,
          nextSeq: Number(sessionRow.next_seq),
          seedLength: storedSeedLength,
        }
      }
      await client.query(`INSERT INTO ${this.schema}.conversation_migrated_events(
        migration_id,organization_id,runtime_id,session_id,seq,event_type,occurred_at,event,payload_bytes
      ) SELECT $1,organization_id,runtime_id,session_id,seq,event_type,occurred_at,event,payload_bytes
        FROM ${this.rows('conversation_events')} conversation_events WHERE session_id=$2`, [receiptRow.id, sessionId])
      const encodedEvents = migrated.events.map((event) => {
        const json = serialized(event)
        return { event, json, payloadBytes: Buffer.byteLength(json, 'utf8') }
      })
      let bytes = 0
      let hasVisibleContent = false
      let visibleContentSeq: number | null = null
      let lastPromptAt: number | null = null
      const searchRows: ConversationSearchInsertRow[] = []
      for (const { event, payloadBytes } of encodedEvents) {
        bytes += payloadBytes
        const search = eventText(event)
        if (search !== undefined && search.content !== '') {
          searchRows.push({ role: search.role, content: search.content, seq: event.seq, time: event.time })
        }
        if (eventHasVisibleContent(event)) {
          hasVisibleContent = true
          visibleContentSeq = Math.max(visibleContentSeq ?? -1, event.seq)
        }
        const promptTime = eventPromptTime(event)
        if (promptTime !== undefined) lastPromptAt = Math.max(lastPromptAt ?? 0, promptTime)
      }
      await client.query(`DELETE FROM ${this.schema}.conversation_events WHERE ${this.predicate()} AND session_id=$1`, [sessionId])
      await client.query(`DELETE FROM ${this.schema}.conversation_search WHERE ${this.predicate()} AND session_id=$1`, [sessionId])
      await insertConversationEvents(client, this.schema, this.scope, sessionId, encodedEvents)
      await insertConversationSearch(client, this.schema, this.scope, sessionId, searchRows)
      const nextSeq = migrated.events.length === 0 ? 0 : migrated.events.at(-1)!.seq + 1
      await client.query(`UPDATE ${this.schema}.conversation_sessions SET
        session_format_version=$2,seed_length=$3,next_seq=$4,event_count=$5,total_payload_bytes=$6,
        has_visible_content=$7,visible_content_seq=$8,
        last_prompt_at=CASE WHEN $9::bigint IS NULL THEN NULL ELSE to_timestamp($9/1000.0) END,
        agent_preset=$10,
        updated_at=now(),version=version+1 WHERE ${this.predicate()} AND id=$1`,
      [sessionId, migrated.sessionFormatVersion, migrated.seedLength, nextSeq, migrated.events.length,
        bytes, hasVisibleContent, visibleContentSeq, lastPromptAt, migrated.agentPreset ?? sessionRow.agent_preset])
      if (sessionRow.root_session_id !== sessionId) {
        await client.query(`UPDATE ${this.schema}.conversation_sessions SET
          has_visible_content=tree.has_visible_content,visible_content_seq=tree.visible_content_seq,
          last_prompt_at=tree.last_prompt_at,updated_at=now()
          FROM (SELECT bool_or(has_visible_content) has_visible_content,
              max(visible_content_seq) visible_content_seq,max(last_prompt_at) last_prompt_at
            FROM ${this.rows('conversation_sessions')} conversation_sessions
            WHERE root_session_id=$1 AND status<>'deleted') tree
          WHERE ${this.predicate()} AND id=$1`, [sessionRow.root_session_id])
      }
      return {
        status: 'committed' as const,
        revision: `${String(Number(sessionRow.version) + 1)}:${String(nextSeq)}`,
        nextSeq,
        seedLength: migrated.seedLength,
      }
    })
  }

  private async readFromWith(
    source: Queryable,
    sessionId: string,
    fromSeq: number,
    signal?: AbortSignal,
  ): Promise<ConversationEvent[]> {
    const result = await checkedQuery<{ event: ConversationEvent; seq: string }>(source,
      `SELECT e.seq::text,e.event FROM ${this.rows('conversation_events')} e WHERE e.session_id=$1 AND e.seq >= $2 ORDER BY e.seq`,
      [sessionId, fromSeq], signal,
    )
    validateReadRows(result.rows, fromSeq)
    return result.rows.map(row => row.event)
  }

  async readFrom(sessionId: string, fromSeq: number, signal?: AbortSignal): Promise<ConversationEvent[]> {
    if (!Number.isSafeInteger(fromSeq) || fromSeq < 0) {
      throw new ConversationReadError('protocol', 'conversation readFrom seq must be a non-negative safe integer')
    }
    try {
      return await this.readFromWith(this.reader, sessionId, fromSeq, signal)
    } catch (error: unknown) {
      const normalized = normalizeReadError(error, signal)
      if (normalized !== undefined) throw normalized
      throw error
    }
  }

  /**
   * Read an exact committed sequence and its owning header in one snapshot.
   * @param sessionId - Session in this repository's Runtime.
   * @param seq - logical event sequence.
   * @param signal - optional read cancellation.
   * @returns the header and event, or undefined when the Session is absent.
   */
  async readEvent(sessionId: string, seq: number, signal?: AbortSignal):
  Promise<{ header: ConversationHeader; event: ConversationEvent | null } | undefined> {
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new ConversationReadError('protocol', 'conversation event seq must be a non-negative safe integer')
    }
    try {
      const { rows: [row] } = await checkedQuery<StoredHeaderRow & { event: ConversationEvent | null }>(this.reader,
        `SELECT ${HEADER_COLUMNS},requested.event
          FROM ${this.rows('conversation_sessions')} conversation_sessions
          LEFT JOIN LATERAL (SELECT e.event FROM ${this.rows('conversation_events')} e
            WHERE e.session_id=$1 AND e.seq=$2) requested ON true
          WHERE id=$1 AND status<>'deleted'`,
        [sessionId, seq], signal)
      if (row === undefined) return undefined
      const nextSeq = Number(row.next_seq)
      if (!Number.isSafeInteger(nextSeq) || nextSeq < 0
        || (row.event === null ? seq < nextSeq : seq >= nextSeq || row.event.seq !== seq)) {
        throw new ConversationReadError('protocol', 'conversation event does not match its committed sequence')
      }
      return { header: headerFromRow(row), event: row.event }
    } catch (error: unknown) {
      const normalized = normalizeReadError(error, signal)
      if (normalized !== undefined) throw normalized
      throw error
    }
  }

  /** Read one conversation header and revision without touching its event rows. */
  async readHeader(sessionId: string, signal?: AbortSignal): Promise<ConversationHeader | undefined> {
    try {
      const result = await checkedQuery<StoredHeaderRow>(this.reader, `SELECT ${HEADER_COLUMNS}
        FROM ${this.rows('conversation_sessions')} conversation_sessions WHERE id=$1 AND status<>'deleted'`, [sessionId], signal)
      const row = result.rows[0]
      return row === undefined ? undefined : headerFromRow(row)
    } catch (error: unknown) {
      const normalized = normalizeReadError(error, signal)
      if (normalized !== undefined) throw normalized
      throw error
    }
  }

  /**
   * Read bounded turn markers and short previews without loading event
   * payloads. Turn boundaries come from the event-type index; previews come
   * from the already-maintained conversation search rows.
   */
  async readHistoryIndex(
    sessionId: string,
    maxItems = DEFAULT_HISTORY_INDEX_MAX_ITEMS,
    signal?: AbortSignal,
  ): Promise<ConversationHistoryIndex | undefined> {
    if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > DEFAULT_HISTORY_INDEX_MAX_ITEMS) {
      throw new ConversationReadError('protocol', 'conversation history index maxItems is invalid')
    }
    try {
      return await this.readSnapshot(async (client) => {
        const headerResult = await checkedQuery<StoredHeaderRow>(client, `SELECT ${HEADER_COLUMNS}
          FROM ${this.rows('conversation_sessions')} conversation_sessions WHERE id=$1 AND status<>'deleted'`, [sessionId], signal)
        const headerRow = headerResult.rows[0]
        if (headerRow === undefined) return undefined
        const nextSeq = Number(headerRow.next_seq)
        if (!Number.isSafeInteger(nextSeq) || nextSeq < 0) {
          throw new ConversationReadError('protocol', 'conversation history index next sequence is invalid')
        }
        const starts = await checkedQuery<HistoryIndexStartRow>(client, `WITH raw AS (
            SELECT e.seq,
              (e.query_fields->>'turn')::bigint AS turn
            FROM ${this.rows('conversation_events')} e
            WHERE e.session_id=$1 AND e.event_type='turn/start'
          ), indexed AS (
            SELECT seq,turn,
              lead(seq,1,$2::bigint) OVER (ORDER BY seq)-1 AS end_seq,
              row_number() OVER (ORDER BY seq)-1 AS ordinal,
              count(*) OVER () AS total
            FROM raw WHERE turn IS NOT NULL
          ),
          bounds AS (
            SELECT count(*)::bigint AS total FROM indexed
          ),
          picked AS (
            SELECT round(k::numeric * (b.total - 1)::numeric / GREATEST(1, $3::bigint - 1)::numeric)::bigint AS ordinal
            FROM bounds b, generate_series(0, $3::bigint - 1) AS k
            WHERE b.total > $3::bigint AND $3::bigint > 1
          )
          SELECT i.seq::text AS start_seq,i.end_seq::text,i.turn::text,
            i.ordinal::text,i.total::text
          FROM indexed i
          WHERE i.total <= $3::bigint
            OR ($3::bigint = 1 AND i.ordinal = 0)
            OR i.ordinal IN (SELECT ordinal FROM picked)
          ORDER BY i.seq`, [sessionId, nextSeq, maxItems], signal)
        const totalTurns = starts.rows.length === 0 ? 0 : Number(starts.rows[0]!.total)
        if (!Number.isSafeInteger(totalTurns) || totalTurns < 0) {
          throw new ConversationReadError('protocol', 'conversation history index turn count is invalid')
        }
        const items = starts.rows.map((row): ConversationHistoryIndexItem => {
          const startSeq = Number(row.start_seq)
          const endSeq = Number(row.end_seq)
          const turn = Number(row.turn)
          if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq)
            || !Number.isSafeInteger(turn) || startSeq < 0 || endSeq < startSeq || turn < 0) {
            throw new ConversationReadError('protocol', 'conversation history index row is invalid')
          }
          return { turn, startSeq, endSeq }
        })
        // Sampled markers can span omitted turns; only complete turn ranges receive previews.
        if (items.length > 0 && items.length === totalTurns) {
          const first = items[0]!
          const last = items.at(-1)!
          const search = await checkedQuery<HistoryIndexSearchRow>(client, `SELECT event_seq::text,role,
              ${this.schema}.conversation_search_text(content,content_nul_parts,320) AS content
            FROM ${this.rows('conversation_search')} conversation_search
            WHERE session_id=$1 AND role IN ('user','assistant')
              AND event_seq >= $2 AND event_seq <= $3
            ORDER BY event_seq LIMIT $4`, [sessionId, first.startSeq, last.endSeq, MAX_HISTORY_INDEX_SEARCH_ROWS], signal)
          for (const row of search.rows) {
            const seq = Number(row.event_seq)
            if (!Number.isSafeInteger(seq) || seq < 0) continue
            let low = 0
            let high = items.length - 1
            let found = -1
            while (low <= high) {
              const middle = low + Math.floor((high - low) / 2)
              const candidate = items[middle]!
              if (seq < candidate.startSeq) high = middle - 1
              else if (seq > candidate.endSeq) low = middle + 1
              else { found = middle; break }
            }
            if (found < 0) continue
            const preview = historyIndexPreview(row.content)
            if (preview === undefined) continue
            const item = items[found]!
            if (row.role === 'user' && item.prompt === undefined) item.prompt = preview
            if (row.role === 'assistant') item.response = preview
          }
        }
        return {
          revision: `${headerRow.version}:${headerRow.next_seq}`,
          asOfSeq: nextSeq - 1,
          totalTurns,
          items,
          truncated: items.length < totalTurns,
        }
      }, signal)
    } catch (error: unknown) {
      const normalized = normalizeReadError(error, signal)
      if (normalized !== undefined) throw normalized
      throw error
    }
  }

  /**
   * Read a bounded conversation page using the `(session_id, seq)` index.
   * Header and event rows are selected in one repeatable-read snapshot so a
   * continuation cursor never mixes two revisions.
   */
  async readPage(
    sessionId: string,
    request: ConversationPageRequest = {},
    signal?: AbortSignal,
  ): Promise<ConversationPage | undefined> {
    const direction = pageDirection(request)
    const beforeSeq = optionalSeq('beforeSeq', request.beforeSeq)
    const fromSeq = optionalSeq('fromSeq', request.fromSeq)
    if (request.cursor !== undefined && (beforeSeq !== undefined || fromSeq !== undefined)) {
      throw new ConversationReadError('protocol', 'conversation page cursor cannot be combined with a sequence anchor')
    }
    if (direction === 'older' && fromSeq !== undefined) {
      throw new ConversationReadError('protocol', 'older conversation pages cannot use fromSeq')
    }
    if (direction === 'newer' && beforeSeq !== undefined) {
      throw new ConversationReadError('protocol', 'newer conversation pages cannot use beforeSeq')
    }
    const maxBytes = positiveLimit('maxBytes', request.maxBytes, DEFAULT_PAGE_MAX_BYTES)
    const maxEvents = positiveLimit('maxEvents', request.maxEvents, DEFAULT_PAGE_MAX_EVENTS)
    const maxGroups = positiveLimit('maxGroups', request.maxGroups, DEFAULT_PAGE_MAX_GROUPS)
    const queryLimit = Math.min(MAX_PAGE_QUERY_EVENTS, maxEvents + 1)
    assertSignal(signal)
    try {
      return await this.readSnapshot(async (client) => {
        const headerResult = await checkedQuery<StoredHeaderRow>(client, `SELECT ${HEADER_COLUMNS}
          FROM ${this.rows('conversation_sessions')} conversation_sessions WHERE id=$1 AND status<>'deleted'`, [sessionId], signal)
        const headerRow = headerResult.rows[0]
        if (headerRow === undefined) return undefined
        const header = headerFromRow(headerRow)
        const revision = `${headerRow.version}:${headerRow.next_seq}`
        let anchor: number
        if (request.cursor !== undefined) {
          const cursor = decodePageCursor(request.cursor)
          if (cursor.organizationId !== this.scope.organizationId || cursor.runtimeId !== this.scope.runtimeId
            || cursor.sessionId !== sessionId || cursor.direction !== direction) {
            throw new ConversationReadError('protocol', 'conversation page cursor belongs to another request')
          }
          // A moved log is the same transient condition as a revision change
          // inside one page read; the Host retries `dependency`, never `protocol`.
          if (cursor.revision !== revision) {
            throw new ConversationReadError('dependency', 'conversation revision changed since the page cursor was issued')
          }
          anchor = cursor.anchor
        } else if (direction === 'older') {
          anchor = beforeSeq ?? Number(headerRow.next_seq)
        } else {
          anchor = fromSeq ?? 0
        }
        const query = direction === 'older'
          ? `SELECT e.seq::text,e.event,e.payload_bytes FROM ${this.rows('conversation_events')} e
            WHERE e.session_id=$1 AND e.seq < $2 ORDER BY e.seq DESC LIMIT $3`
          : `SELECT e.seq::text,e.event,e.payload_bytes FROM ${this.rows('conversation_events')} e
            WHERE e.session_id=$1 AND e.seq >= $2 ORDER BY e.seq ASC LIMIT $3`
        const result = await checkedQuery<ConversationEventRow>(client, query, [sessionId, anchor, queryLimit], signal)
        const rows = direction === 'older' ? [...result.rows].reverse() : result.rows
        validatePageAnchor(rows, direction, anchor, Number(headerRow.next_seq))
        const selected = selectPageRows(rows, direction, maxBytes, maxEvents, maxGroups)
        validatePageRows(selected.rows)
        const first = selected.rows[0]
        const last = selected.rows.at(-1)
        const hasMore = selected.hasMore
          || (direction === 'older' ? (first !== undefined && Number(first.seq) > 0) : (last !== undefined && Number(last.seq) < Number(headerRow.next_seq) - 1))
        const nextAnchor = direction === 'older'
          ? (first === undefined ? anchor : Number(first.seq))
          : (last === undefined ? anchor : Number(last.seq) + 1)
        const nextCursor = hasMore
          ? encodePageCursor({ version: 2, ...this.scope, sessionId, revision, direction, anchor: nextAnchor })
          : undefined
        return {
          header,
          events: selected.rows.map(row => row.event),
          revision,
          startSeq: first === undefined ? null : Number(first.seq),
          endSeq: last === undefined ? null : Number(last.seq),
          hasMore,
          ...(nextCursor === undefined ? {} : { nextCursor }),
          uncompressedBytes: selected.bytes,
        }
      }, signal)
    } catch (error: unknown) {
      const normalized = normalizeReadError(error, signal)
      if (normalized !== undefined) throw normalized
      throw error
    }
  }

  /** Read metadata, revision, and events from one PostgreSQL snapshot. */
  async load(sessionId: string): Promise<StoredConversation | undefined> {
    return await this.readSnapshot(async (client) => {
      const header = await client.query<StoredHeaderRow>(`SELECT ${HEADER_COLUMNS}
        FROM ${this.rows('conversation_sessions')} conversation_sessions WHERE id=$1 AND status<>'deleted'`, [sessionId])
      const row = header.rows[0]
      if (row === undefined) return undefined
      return {
        header: headerFromRow(row),
        events: await this.readFromWith(client, sessionId, 0),
        revision: `${row.version}:${row.next_seq}`,
      }
    })
  }

  async revision(sessionId: string, signal?: AbortSignal): Promise<string | undefined> {
    try {
      const result = await checkedQuery<{ version: string; next_seq: string }>(this.reader, `SELECT version::text,next_seq::text
        FROM ${this.rows('conversation_sessions')} conversation_sessions WHERE id=$1 AND status<>'deleted'`, [sessionId], signal)
      const row = result.rows[0]
      return row === undefined ? undefined : `${row.version}:${row.next_seq}`
    } catch (error: unknown) {
      const normalized = normalizeReadError(error, signal)
      if (normalized !== undefined) throw normalized
      throw error
    }
  }

  async list(organizationId: string, projectId?: string): Promise<ConversationHeader[]> {
    this.assertOrganization(organizationId)
    const result = await this.reader.query<StoredHeaderRow>(`SELECT ${HEADER_COLUMNS}
      FROM ${this.rows('conversation_sessions')} conversation_sessions
      WHERE organization_id=$1 AND status<>'deleted'
        AND (($2::uuid IS NULL AND project_id IS NULL) OR project_id=$2)
      ORDER BY updated_at DESC,id`, [organizationId, projectId ?? null])
    return result.rows.map(headerFromRow)
  }

  /**
   * Read one catalog entry, including content facts and revision from the same stored row.
   * @param scope - authenticated Runtime's catalog scope.
   * @param sessionId - exact Session identity.
   * @param signal - optional caller cancellation.
   * @returns the visible entry, or undefined for an absent, deleted, or out-of-scope Session.
   */
  async readCatalogSnapshot(scope: ConversationListScope, sessionId: string, signal?: AbortSignal): Promise<ConversationListSnapshot | undefined> {
    try {
      return (await this.scopedSnapshots(scope, sessionId, signal))[0]
    } catch (error: unknown) {
      throw normalizeReadError(error, signal) ?? error
    }
  }

  async listScoped(scope: ConversationListScope): Promise<ConversationListSnapshot[]> {
    return this.scopedSnapshots(scope)
  }

  private async scopedSnapshots(scope: ConversationListScope, sessionId?: string, signal?: AbortSignal): Promise<ConversationListSnapshot[]> {
    this.assertOrganization(scope.organizationId)
    this.assertRuntime(scope.runtimeId)
    const values = [scope.organizationId, scope.projectId ?? null, scope.creatorUserId ?? null, scope.runtimeId ?? null]
    if (sessionId !== undefined) values.push(sessionId)
    const result = await checkedQuery<StoredHeaderRow>(this.reader, `SELECT ${HEADER_COLUMNS}
      FROM ${this.rows('conversation_sessions')} conversation_sessions
      WHERE organization_id=$1 AND status<>'deleted'
        AND (($2::uuid IS NULL AND project_id IS NULL) OR project_id=$2)
        AND ($3::uuid IS NULL OR creator_user_id=$3)
        AND ($4::uuid IS NULL OR runtime_id=$4)
      ${sessionId === undefined ? 'ORDER BY updated_at DESC,id' : 'AND id=$5'}`, values, signal)
    return result.rows.map(row => ({
      header: headerFromRow(row),
      revision: `${row.version}:${row.next_seq}`,
      content: {
        blank: !row.has_visible_content,
        visibleContentSeq: row.visible_content_seq === null ? null : Number(row.visible_content_seq),
        lastPromptAt: row.last_prompt_at_ms === null ? null : Number(row.last_prompt_at_ms),
      },
    }))
  }

  /**
   * Find literal contained text and fuzzy alternatives in an organization's indexed events.
   * @param organizationId - owning organization UUID.
   * @param query - literal search text; blank queries return no matches.
   * @param limit - maximum number of matches.
   * @returns literal matches before fuzzy alternatives, then similarity and recency.
   */
  async search(organizationId: string, query: string, limit = 50): Promise<Array<{ sessionId: string; seq: number; content: string }>> {
    this.assertOrganization(organizationId)
    if (query.trim() === '') return []
    const text = encodeSearchText(query).text
    const pattern = literalLikePattern(text)
    const literal = `s.content ILIKE $4 AND ${this.schema}.conversation_search_literal(s.content,s.content_nul_parts,$5::text[])`
    const result = await this.reader.query<{ session_id: string; event_seq: string; content: string }>(`SELECT s.session_id,s.event_seq,
        ${this.schema}.conversation_search_text(s.content,s.content_nul_parts) AS content
      FROM ${this.rows('conversation_search')} s
      JOIN ${this.rows('conversation_sessions')} c ON c.id=s.session_id
      WHERE c.organization_id=$1 AND ((${literal}) OR s.content % $2)
      ORDER BY (${literal}) DESC,similarity(s.content,$2) DESC,s.occurred_at DESC LIMIT $3`, [organizationId, text, limit, pattern, literalSearchParts(query)])
    return result.rows.map(row => ({ sessionId: row.session_id, seq: Number(row.event_seq), content: row.content }))
  }

  private async registerRemovedFiles(
    client: PoolClient, rootSessionId: string, files: readonly ConversationFileProof[],
  ): Promise<void> {
    const subject = this.credential, nodeId = this.local?.binding.nodeId ?? this.nodeId
    if (!files.length || subject?.target.kind !== 'project') return
    const { organizationId, runtimeId } = this.scope
    if (!nodeId || !subject.projectInternalId || subject.organizationId !== organizationId ||
      (subject.target.runtimeId !== undefined && subject.target.runtimeId !== runtimeId)) {
      throw conversationWriteDenied('project attachment cleanup requires the owning Runtime')
    }
    const result = await client.query<{ archive_id: ConversationArchiveId }>(`INSERT INTO ${this.schema}.conversation_archive_records AS stored
      (organization_id,node_id,runtime_id,root_session_id,runtime_kind,runtime_public_id,project_id,creator_user_id,state,sync_state)
      SELECT s.organization_id,$4,s.runtime_id,s.id,'project',$5,s.project_id,s.creator_user_id,'purged','synced'
      FROM ${this.schema}.conversation_sessions s
      WHERE s.organization_id=$1 AND s.runtime_id=$2 AND s.id=$3 AND s.root_session_id=$3 AND s.project_id=$6
      ON CONFLICT (organization_id,runtime_id,root_session_id) DO UPDATE SET state='purged',purge_after=NULL,updated_at=now()
      WHERE stored.node_id=EXCLUDED.node_id AND stored.project_id=EXCLUDED.project_id
        AND stored.runtime_kind='project' AND stored.runtime_public_id=EXCLUDED.runtime_public_id
        AND stored.state='archived' AND stored.restored_at IS NOT NULL AND stored.sync_state='synced'
      RETURNING archive_id`, [organizationId, runtimeId, rootSessionId, nodeId, subject.target.id, subject.projectInternalId])
    const archiveId = result.rows[0]?.archive_id
    if (!archiveId) throw conversationWriteDenied('project attachments cannot be removed while the archive owns the Session')
    await queueConversationFileCleanup(client, this.schema, { organizationId, nodeId, archiveId }, files)
    await client.query(`DELETE FROM ${this.schema}.conversation_archive_search WHERE organization_id=$1 AND archive_id=$2`,
      [organizationId, archiveId])
  }

  /**
   * Remove a root tree and register managed project attachments before committing.
   * @param organizationId - organization of the authenticated Runtime.
   * @param rootSessionId - root of the tree in the current Runtime.
   * @returns removed paths for callers managing their own file storage.
   */
  async removeTree(organizationId: string, rootSessionId: string): Promise<string[]> {
    this.assertOrganization(organizationId)
    return await this.mutate([], async client => {
      await client.query(`SELECT id FROM ${this.schema}.conversation_sessions
        WHERE ${this.predicate()} AND organization_id=$1 AND root_session_id=$2
        ORDER BY (id=root_session_id) DESC,id FOR UPDATE`, [organizationId, rootSessionId])
      const files = await client.query<ConversationFileProof>(`DELETE FROM ${this.schema}.content_files f
        USING ${this.rows('conversation_sessions')} s
        WHERE (f.organization_id,f.runtime_namespace,f.session_id)=(s.organization_id,s.runtime_namespace,s.id)
          AND f.organization_id=$1 AND s.root_session_id=$2
        RETURNING f.local_path,f.sha256::text,f.byte_length::text`, [organizationId, rootSessionId])
      await this.registerRemovedFiles(client, rootSessionId, files.rows)
      await client.query(`DELETE FROM ${this.schema}.conversation_draft_reservations
        WHERE ${this.predicate()} AND organization_id=$1 AND session_id IN
          (SELECT id FROM ${this.rows('conversation_sessions')} conversation_sessions WHERE organization_id=$1 AND root_session_id=$2)`,
      [organizationId, rootSessionId])
      await client.query(`DELETE FROM ${this.schema}.conversation_sessions WHERE ${this.predicate()} AND organization_id=$1 AND root_session_id=$2`, [organizationId, rootSessionId])
      return files.rows.map(row => row.local_path)
    })
  }
}

/** Produce repositories for authenticated Runtime requests without retaining request state. */
export class PostgresConversationStore {
  constructor(private readonly pool: Pool, private readonly local?: ContentTransactions, private readonly nodeId?: string) {}

  /** Check the actual installed Session adapter against the prospective volume. */
  async verifyNodeContent(input:NodeContentCheckInput):Promise<void>{
    if(!this.local) throw new NodeContentUnavailable()
    await requireNodeContentRelations(input.local,['conversation_sessions','conversation_events','conversation_append_batches','conversation_search',
      'conversation_draft_reservations','conversation_migrations','conversation_migrated_events'])
    await input.local.query('SELECT id FROM node_content.conversation_sessions WHERE organization_id=$1 AND runtime_id=$2 LIMIT 1',
      [input.binding.organizationId,input.binding.runtimeId])
  }

  /** @param scope - verified organization and Runtime allocation. @returns storage restricted to those coordinates. */
  forRuntime(scope: ConversationRuntimeScope, subject?: { generation: number; contentBinding?: NodeContentBinding } | RuntimeCredentialSubject): ConversationRepository {
    const binding = subject?.contentBinding
    const credential = subject && 'target' in subject ? subject : undefined
    if (binding === undefined || subject === undefined) return new ConversationRepository(this.pool, scope, undefined, credential, this.nodeId)
    if (this.local === undefined || binding.organizationId !== scope.organizationId || binding.runtimeId !== scope.runtimeId) throw new NodeContentUnavailable()
    return new ConversationRepository(this.pool, scope, { store: this.local, binding, generation: subject.generation }, credential, this.nodeId)
  }
}
