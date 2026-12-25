/**
 * sessions domain zod schemas (names derived from map keys: sessionListRequestSchema /
 * sessionListValueSchema). SessionEvent passthrough = strict envelope (type/seq/time) + wide
 * data: the merge-extensible event API keeps an unknown-type branch at the union level,
 * with no field-level passthrough. SessionId brand cast point: sessionIdSchema, and only there.
 */

import { z } from 'zod'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { RequestPayload, ResponseValue } from './rpc-map.ts'
import { rpcIdSchema } from './rpc.schema.ts'
import type { Wire } from './rpc.schema.ts'
import type {
  HistoryContext, HistoryEntry, HistoryOmittedSpan, ModelCatalogFailure, ModelCatalogModel, ModelProviderGroup, ModelReasoning,
  ModelReasoningEffort, ModelSelection, SessionDraftId, SessionHistoryIndexItem,
  SessionListMetadata, SessionProjectionsBlock, SessionSearchItem, SessionSummary,
} from './sessions.ts'
import type { ToolEventView } from './events.ts'
import type { AttachmentIdType, ImageAttachmentLimits, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { WorkspaceId, WorkspaceView } from './workspace.ts'
import { imageMediaTypeSchema, promptContentPartSchema } from './prompt-wire.ts'
export { imageMediaTypeSchema, promptContentPartSchema } from './prompt-wire.ts'
import {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
  truncateUnicodeCodePoints,
} from './session-search.ts'

/** SessionId: one brand cast after schema validation (the only cast point in this domain). */
export const sessionIdSchema = z.string().min(1) as unknown as z.ZodType<SessionId>

/** MessageId: one brand cast after non-empty string validation. */
export const messageIdSchema = z.string().min(1) as unknown as z.ZodType<MessageId>

/**
 * WorkspaceId: the workspace domain's one brand cast. Hosted here rather
 * than in workspace.schema because session.create references it while
 * workspace.schema references sessionIdSchema — schema modules must stay a
 * DAG (both casts used at module top level; a cycle is a load-time TDZ).
 */
export const workspaceIdSchema = z.string().min(1) as unknown as z.ZodType<WorkspaceId>

/** WorkspaceView row of every workspace.* response. */
export const workspaceViewSchema = z.object({
  workspaceId: workspaceIdSchema,
  path: z.string(),
  title: z.string(),
  sessionIds: z.array(sessionIdSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
}) satisfies z.ZodType<Wire<WorkspaceView>>

/** Draft id: the opaque browser reservation identity. */
export const sessionDraftIdSchema = z.string().min(1) as unknown as z.ZodType<SessionDraftId>

const eventSeqSchema = z.number().int().nonnegative().refine(value => !Object.is(value, -0)).transform(value => value as SessionSeq)

/** SessionEvent passthrough: strict envelope, wide data (the client fold handles unknown types via its documented default). */
export const sessionEventSchema = z.object({
  type: z.string(),
  seq: eventSeqSchema,
  time: z.number(),
  data: z.unknown(),
  sourceEventSeqs: z.array(eventSeqSchema).optional(),
  surfaceOp: z.unknown().optional(),
  ignorable: z.literal(true).optional(),
}) as z.ZodType<SessionEvent>

/** SessionSummary row of session.list (`projections` reuses the history block's shape and schema). */
export const sessionSummarySchema: z.ZodType<Wire<SessionSummary>> = z.object({
  sessionId: sessionIdSchema,
  executionRestriction: z.literal('recovery-read-only').optional(),
  updatedAt: z.number(),
  running: z.boolean(),
  blank: z.boolean(),
  visibleContentSeq: z.number().int().nonnegative().optional(),
  parentSessionId: sessionIdSchema.optional(),
  origin: z.literal('subagent').optional(),
  cwd: z.string().optional(),
  agentPreset: z.string().optional(),
  sshTarget: z.number().int().positive().optional(),
  projections: z.lazy(() => sessionProjectionsBlockSchema).optional(),
  visibility: z.union([z.literal('project'), z.literal('private')]).optional(),
  projectId: z.number().int().positive().optional(),
})

/** session.list request payload (cursor is a reserved seat, unimplemented in v1). */
export const sessionListRequestSchema = z.object({
  cursor: z.string().optional(),
}) satisfies z.ZodType<Wire<RequestPayload<'session.list'>>>

/** session.list response value. */
export const sessionListValueSchema: z.ZodType<Wire<ResponseValue<'session.list'>>> = z.object({
  items: z.array(sessionSummarySchema),
})

/** Fixed wire bound for one interactive sidebar query. */
const SESSION_SEARCH_QUERY_MAX_CHARS = 500

/** session.search request payload. */
export const sessionSearchRequestSchema = z.object({
  archived: z.boolean().optional(),
  query: z.string().trim().min(1).max(SESSION_SEARCH_QUERY_MAX_CHARS)
    .refine(query => !query.includes('\0'), { message: 'search query must not contain NUL' }),
}) satisfies z.ZodType<Wire<RequestPayload<'session.search'>>>

/** One session.search result. */
export const sessionSearchItemSchema = z.object({
  sessionId: sessionIdSchema,
  snippet: z.string().refine(
    snippet => truncateUnicodeCodePoints(
      snippet,
      SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
    ) === snippet,
    { message: `search snippet must contain at most ${SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS} Unicode code points` },
  ),
}) satisfies z.ZodType<Wire<SessionSearchItem>>

/** session.search response value. */
export const sessionSearchValueSchema = z.object({
  items: z.array(sessionSearchItemSchema).max(SESSION_SEARCH_RESULT_LIMIT),
  hasMore: z.boolean(),
}) satisfies z.ZodType<Wire<ResponseValue<'session.search'>>>

/** session.historyIndex marker; previews stay short so the index is not a second transcript. */
export const sessionHistoryIndexItemSchema: z.ZodType<Wire<SessionHistoryIndexItem>> = z.object({
  turn: z.number().int().nonnegative(),
  startSeq: z.number().int().nonnegative(),
  endSeq: z.number().int().nonnegative(),
  prompt: z.string().refine(value => truncateUnicodeCodePoints(value, 160) === value).optional(),
  response: z.string().refine(value => truncateUnicodeCodePoints(value, 160) === value).optional(),
}).refine(item => item.startSeq <= item.endSeq, { message: 'history index startSeq must be <= endSeq' })

/** session.historyIndex request payload. */
export const sessionHistoryIndexRequestSchema = z.object({
  sessionId: sessionIdSchema,
  maxItems: z.number().int().min(1).max(2_000).optional(),
}) satisfies z.ZodType<Wire<RequestPayload<'session.historyIndex'>>>

/** session.historyIndex response value. */
export const sessionHistoryIndexValueSchema: z.ZodType<Wire<ResponseValue<'session.historyIndex'>>> = z.object({
  asOfSeq: z.number().int().min(-1),
  totalTurns: z.number().int().nonnegative(),
  items: z.array(sessionHistoryIndexItemSchema).max(2_000),
  truncated: z.boolean(),
}).refine(value => value.items.length <= value.totalTurns, { message: 'history index item count exceeds totalTurns' })

/** session.create request payload (at most one of workspaceId / cwd). */
export const sessionCreateRequestSchema = z.object({
  workspaceId: workspaceIdSchema.optional(),
  cwd: z.string().optional(),
  sessionId: sessionIdSchema.optional(),
  agentPreset: z.string().optional(),
  sshTarget: z.number().int().positive().optional(),
  visibility: z.union([z.literal('project'), z.literal('private')]).optional(),
  defaultWorkspace: z.literal(true).optional(),
  includeWorkspace: z.literal(true).optional(),
  includeInitialHistory: z.literal(true).optional(),
  reuseWorkspaceBlank: z.literal(true).optional(),
  draftId: sessionDraftIdSchema.optional(),
}).refine(
  payload => payload.workspaceId === undefined || payload.cwd === undefined,
  { message: 'session.create accepts workspaceId or cwd, not both' },
).refine(
  payload => payload.defaultWorkspace !== true ||
    (payload.workspaceId === undefined && payload.cwd === undefined && payload.sshTarget === undefined),
  { message: 'defaultWorkspace requires the local Host default directory' },
).refine(
  payload => payload.includeWorkspace !== true || payload.workspaceId !== undefined || payload.defaultWorkspace === true,
  { message: 'includeWorkspace requires a workspace selection' },
).refine(
  payload => payload.reuseWorkspaceBlank !== true
    || (payload.workspaceId !== undefined && payload.sessionId !== undefined),
  { message: 'session.create reuseWorkspaceBlank requires workspaceId and sessionId' },
).refine(
  payload => payload.draftId === undefined || payload.sessionId !== undefined,
  { message: 'session.create draftId requires a preallocated sessionId' },
) satisfies z.ZodType<Wire<RequestPayload<'session.create'>>>

/** session.rename request payload (raw title; host-side normalization decides acceptance). */
export const sessionRenameRequestSchema = z.object({
  sessionId: sessionIdSchema,
  title: z.string(),
  preserveForkNumber: z.boolean().optional(),
}) satisfies z.ZodType<Wire<RequestPayload<'session.rename'>>>

/** session.rename response value (the normalized accepted title and its event seq). */
export const sessionRenameValueSchema = z.object({
  title: z.string().min(1),
  seq: z.number().int().nonnegative(),
}) satisfies z.ZodType<Wire<ResponseValue<'session.rename'>>>

/** session.fork request payload (atSeq anchors the completed-turn cut). */
export const sessionForkRequestSchema = z.object({
  forkPurpose: z.literal('sidechat').optional(),
  sessionId: sessionIdSchema,
  atSeq: z.number().int().nonnegative().optional(),
}) satisfies z.ZodType<Wire<RequestPayload<'session.fork'>>>

/** session.fork response value (the child session id and optional list-level projections). */
export const sessionForkValueSchema: z.ZodType<Wire<ResponseValue<'session.fork'>>> = z.object({
  sessionId: sessionIdSchema,
  projections: z.lazy(() => sessionProjectionsBlockSchema).optional(),
})

/** Inclusive seq range of omitted historical chunk runs. */
export const historyOmittedSpanSchema = z.object({
  startSeq: z.number().int().nonnegative(),
  endSeq: z.number().int().nonnegative(),
}).refine(
  span => span.startSeq <= span.endSeq,
  { message: 'omitted span startSeq must be <= endSeq' },
) satisfies z.ZodType<Wire<HistoryOmittedSpan>>

/** A durable root or nested Tool call identity validated at the wire parser. */
export const historyToolCallIdSchema = z.string().min(1) as unknown as z.ZodType<ToolCallId>

/** Reject ambiguous call lookup and pagination combinations.
 * @param request - parsed history selection.
 * @returns whether exactly one history selection mode is requested.
 */
export function validHistorySelection(request: {
  toolCallId?: ToolCallId | undefined
  beforeSeq?: number | undefined
  maxMessages?: number | undefined
  detail?: string | undefined
}): boolean {
  return request.toolCallId === undefined
    || (request.beforeSeq === undefined && request.maxMessages === undefined && request.detail !== 'conversation')
}

/** session.history request payload (beforeSeq/maxMessages page backwards from the window tail). */
export const sessionHistoryRequestSchema = z.object({
  sessionId: sessionIdSchema,
  onlyActive: z.literal(true).optional(),
  restoreSelection: z.literal(true).optional(),
  toolCallId: historyToolCallIdSchema.optional(),
  beforeSeq: z.number().int().nonnegative().optional(),
  maxMessages: z.number().int().positive().optional(),
  detail: z.enum(['conversation', 'full']).optional(),
}).refine(validHistorySelection, { message: 'toolCallId cannot be combined with pagination or conversation detail' }) satisfies z.ZodType<Wire<RequestPayload<'session.history'>>>

/** Complete provider/model selection. */
export const modelSelectionSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1).optional(),
}) satisfies z.ZodType<Wire<ModelSelection>>

/** One adapter-owned reasoning effort. */
export const modelReasoningEffortSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
}) satisfies z.ZodType<Wire<ModelReasoningEffort>>

/** Exact-model reasoning metadata. */
export const modelReasoningSchema = z.object({
  efforts: z.array(modelReasoningEffortSchema).min(1),
  defaultEffort: z.string().min(1).optional(),
}) satisfies z.ZodType<Wire<ModelReasoning>>

/** One advisory model entry inside a provider group. */
export const modelCatalogModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  inputModalities: z.array(z.enum(['text', 'image'])).optional(),
  reasoning: modelReasoningSchema.optional(),
}) satisfies z.ZodType<Wire<ModelCatalogModel>>

/** One successfully loaded provider group. */
export const modelProviderGroupSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  models: z.array(modelCatalogModelSchema),
}) satisfies z.ZodType<Wire<ModelProviderGroup>>

/** One provider-local catalog failure. */
export const modelCatalogFailureSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  message: z.string(),
}) satisfies z.ZodType<Wire<ModelCatalogFailure>>

/**
 * ToolEventView passthrough: lock only the `for` discriminant and the presence
 * of a card-tagged `view` object. The view interior is a host-computed product
 * the client reads without echoing back; deep-validating it would hand-copy
 * the dsh-tools vocabulary into this schema and drift with it.
 */
export const toolEventViewSchema = z.discriminatedUnion('for', [
  z.object({ for: z.literal('call'), view: z.looseObject({ card: z.string() }) }),
  z.object({ for: z.literal('result'), view: z.looseObject({ card: z.string() }) }),
]) as unknown as z.ZodType<ToolEventView>

/** One session.history item: the session event plus its optional host-computed tool view. */
export const historyEntrySchema: z.ZodType<Wire<HistoryEntry>> = z.object({
  event: sessionEventSchema,
  view: toolEventViewSchema.optional(),
}) as unknown as z.ZodType<Wire<HistoryEntry>>

/** Maximum length of one plain-text history excerpt, in Unicode code points. */
export const HISTORY_EXCERPT_CODE_POINTS = 240
const historyPosition = z.number().int().nonnegative()
const historyExcerpt = z.object({
  seq: historyPosition,
  text: z.string().min(1).refine(text => truncateUnicodeCodePoints(text, HISTORY_EXCERPT_CODE_POINTS) === text),
})

const historyContextSchema = z.object({
  turn: historyPosition,
  startSeq: historyPosition,
  prompt: historyExcerpt.extend({ rpcId: rpcIdSchema.optional() }).optional(),
  previous: z.object({
    turn: historyPosition,
    startSeq: historyPosition,
    endSeq: historyPosition,
    prompt: historyExcerpt.optional(),
    response: historyExcerpt.optional(),
  }).optional(),
}).refine(({ startSeq, prompt, previous }) =>
  (prompt === undefined || prompt.seq > startSeq)
  && (previous === undefined || (previous.startSeq < previous.endSeq && previous.endSeq < startSeq
    && [previous.prompt, previous.response].every(item =>
      item === undefined || (previous.startSeq < item.seq && item.seq < previous.endSeq)))),
) satisfies z.ZodType<Wire<HistoryContext>>

/**
 * Projection baseline passthrough: `values` stays a wide record — each value
 * was already parsed by its provider's own schema on the host side, and
 * deep-validating here would import every domain's schema into the carrier.
 */
export const sessionProjectionsBlockSchema: z.ZodType<Wire<SessionProjectionsBlock>> = z.object({
  historyContext: historyContextSchema.optional(),
  serverNow: z.number().int().nonnegative().optional(),
  // -1 = empty log (the lastSeq convention of session/subscribed).
  asOfSeq: z.number().int().min(-1),
  values: z.record(z.string(), z.unknown()),
})

/** Create receipt with the caller's decoder for an optional logical or fetch-encoded history page.
 * @param history - page decoder returning the same logical history as a separate active Session read.
 * @returns the bounded create receipt decoder.
 */
export function sessionCreateResultSchema(history: z.ZodType<Wire<ResponseValue<'session.history'>>>): z.ZodType<Wire<ResponseValue<'session.create'>>> {
  return z.object({ sessionId: sessionIdSchema, agentPreset: z.string().optional(), sshTarget: z.number().int().positive().optional(),
    draft: z.literal(true).optional(), workspace: workspaceViewSchema.optional(), initialHistory: history.optional() })
}

/** Logical session.create response. HTTP carriers decode the optional page from their bounded record representation. */
export const sessionCreateValueSchema: z.ZodType<Wire<ResponseValue<'session.create'>>> = sessionCreateResultSchema(z.object({
  executionRestriction: z.literal('recovery-read-only').optional(),
  restoredSelection: sessionSummarySchema.optional(),
  events: z.array(historyEntrySchema), hasMore: z.boolean(), projections: sessionProjectionsBlockSchema.optional(),
  omittedSpans: z.array(historyOmittedSpanSchema).optional(),
}))

/** Host-side validation for the persisted Session-list projection. */
export const sessionListMetadataProjectionSchema: z.ZodType<SessionListMetadata> = z.object({
  blank: z.boolean(),
  visibleContentSeq: z.number().int().nonnegative().nullable(),
  lastPromptAt: z.number().nullable(),
})

/**
 * imageLimits projection unit schema (host-side view validation). zod widens
 * `readonly ImageMediaType[]` to `string[]`; on the JSON wire the two
 * serialize identically, so the cast records exactly that widening.
 */
export const imageLimitsProjectionSchema = z.object({
  maxImageBytes: z.number().int().positive(),
  maxImagesPerMessage: z.number().int().positive(),
  maxMessageImageBytes: z.number().int().positive(),
  maxImagePixels: z.number().int().positive(),
  maxImageDimension: z.number().int().positive(),
  mediaTypes: z.array(z.string()),
}) as unknown as z.ZodType<ImageAttachmentLimits>

/** session.models request payload. */
export const sessionModelsRequestSchema = z.object({
  sessionId: sessionIdSchema,
}) satisfies z.ZodType<Wire<RequestPayload<'session.models'>>>

/** session.models response value. */
export const sessionModelsValueSchema = z.object({
  current: modelSelectionSchema,
  routable: z.boolean(),
  groups: z.array(modelProviderGroupSchema),
  failures: z.array(modelCatalogFailureSchema),
}) satisfies z.ZodType<Wire<ResponseValue<'session.models'>>>

/** session.selectModel request payload. */
export const sessionSelectModelRequestSchema = z.object({
  sessionId: sessionIdSchema,
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1).optional(),
}) satisfies z.ZodType<Wire<RequestPayload<'session.selectModel'>>>

/** session.selectModel response value. */
export const sessionSelectModelValueSchema = z.object({
  selected: modelSelectionSchema,
}) satisfies z.ZodType<Wire<ResponseValue<'session.selectModel'>>>

/** ContentBlock passthrough: core is merge-extensible — the type discriminant envelope is strict, the rest stays wide. */
export const contentBlockSchema = z.looseObject({ type: z.string() })

/** session.prompt request payload, including optional browser-local request metadata. */
export const sessionPromptRequestSchema = z.object({
  sessionId: sessionIdSchema,
  mode: z.union([z.literal('queue'), z.literal('steer')]),
  content: z.array(promptContentPartSchema),
  clientTimeZone: z.string().optional(),
  requestId: rpcIdSchema.optional(),
  durable: z.literal(true).optional(),
}).refine(input => input.durable !== true || (input.requestId !== undefined && input.requestId.length > 0 && input.requestId.length <= 256),
  { message: 'durable prompt admission requires a bounded requestId' })

/** Receipt lookup for one immutable browser intent in the authenticated Session. */
export const sessionPromptStatusRequestSchema = z.object({
  sessionId: sessionIdSchema, requestId: rpcIdSchema.refine(id => id.length > 0 && id.length <= 256),
  confirmInput: z.literal(true).optional(),
  watch: z.strictObject({ timeoutMs: z.int().min(0).max(120_000), afterCursor: z.string().max(128).optional() }).optional(),
}).refine(value => !value.watch || !value.confirmInput && /^thread-message-NEW_TASK-[a-f0-9]{64}$/u.test(value.requestId)) satisfies z.ZodType<Wire<RequestPayload<'session.promptStatus'>>>

/** A positive receipt represents a flushed input. */
export const sessionPromptStatusValueSchema = z.object({
  state: z.enum(['accepted', 'unknown']), inputProof: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  progress: z.strictObject({
    status: z.enum(['queued', 'running', 'approval', 'input', 'completed', 'failed', 'interrupted']),
    cursor: z.string().min(1).max(128),
  }).optional(),
}) satisfies z.ZodType<Wire<ResponseValue<'session.promptStatus'>>>

/** session.prompt response value. */
export const sessionPromptValueSchema = z.object({
  accepted: z.literal(true),
}) satisfies z.ZodType<Wire<ResponseValue<'session.prompt'>>>

/** Opaque attachment id after string-shape validation. */
export const attachmentIdSchema = z.string().min(1) as unknown as z.ZodType<AttachmentIdType>

/** Durable image reference returned from the authenticated session lookup. */
export const imageAttachmentRefSchema = z.object({
  attachmentId: attachmentIdSchema,
  mediaType: imageMediaTypeSchema,
  bytes: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  name: z.string().optional(),
}) as unknown as z.ZodType<ImageAttachmentRef>

/** session.attachment request payload. */
export const sessionAttachmentRequestSchema = z.object({
  sessionId: sessionIdSchema,
  attachmentId: attachmentIdSchema,
}) satisfies z.ZodType<Wire<RequestPayload<'session.attachment'>>>

/** session.attachment response value. */
export const sessionAttachmentValueSchema = z.object({
  attachment: imageAttachmentRefSchema,
  data: z.string(),
}) satisfies z.ZodType<Wire<ResponseValue<'session.attachment'>>>

/** session.updateQueue request payload. */
export const sessionUpdateQueueRequestSchema = z.object({
  sessionId: sessionIdSchema,
  itemId: messageIdSchema,
  action: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('edit'), content: z.array(contentBlockSchema) }),
    z.object({ kind: z.literal('remove') }),
    z.object({ kind: z.literal('steer') }),
  ]),
}) as unknown as z.ZodType<RequestPayload<'session.updateQueue'>>

/** session.updateQueue response value. */
export const sessionUpdateQueueValueSchema = z.object({
  accepted: z.literal(true),
}) satisfies z.ZodType<Wire<ResponseValue<'session.updateQueue'>>>

/** session.cancel request payload. */
export const sessionCancelRequestSchema = z.object({
  sessionId: sessionIdSchema,
}) satisfies z.ZodType<Wire<RequestPayload<'session.cancel'>>>

/** session.cancel response value. */
export const sessionCancelValueSchema = z.object({
  accepted: z.literal(true),
}) satisfies z.ZodType<Wire<ResponseValue<'session.cancel'>>>

/** session.activate request payload. */
export const sessionActivateRequestSchema = z.object({
  sessionId: sessionIdSchema,
}) satisfies z.ZodType<Wire<RequestPayload<'session.activate'>>>

/** session.activate response value. */
export const sessionActivateValueSchema = z.object({
  accepted: z.literal(true),
}) satisfies z.ZodType<Wire<ResponseValue<'session.activate'>>>
