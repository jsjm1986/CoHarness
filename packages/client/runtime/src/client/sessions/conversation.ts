// ConversationSnapshot / ConversationNode: the only data shape the logic layer feeds the UI.
// Publication contract: every change swaps the top-level object; unchanged
// substructures keep their references (the React.memo premise). Chat node and
// Location stores are stable live readers, so old snapshots are not time-point
// views. callId/approvalId stay plain string here (narrow to real brands when
// convenient).

import type { CommandId } from '@deepseek-ai/dsh-commands/brand'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { LlmRetryEventData } from '@deepseek-ai/dsh-llm-retry/types'
import type { TodoItem } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionsBlock } from '@deepseek-ai/dsh-host-apiproxy/api'
import type {
  RpcError, RpcId, SessionId, SubagentAddress, ToolCallView, ToolResultView,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { RemoteFailure } from '@deepseek-ai/dsh-typert-protocol'
import type { HostClockSample } from './projection-store.ts'
import type { SessionPendingEntry } from './pending.ts'
import type { ContextProducerView, KnownContextForm } from './context-producer.ts'
import type {
  ChatConversationViewNode, ConversationTimelineSnapshot, ConversationViewSnapshotStore,
} from '../contract/conversation.ts'
export type { TodoItem }

/** Request configuration recorded for one provider call. */
export interface AssistantRequestConfig {
  provider: string
  model: string
  purpose?: string
  thinking?: string
  reasoningEffort?: string
  temperature?: number
  maxTokens?: number
  stop?: readonly string[]
}

/** Stable provider/model identity reported for one completed request. */
export interface AssistantProviderMetadataView {
  provider: string
  model: string
}

/** Assistant content blocks sorted by what the UI cares about
 *  (text body / collapsible reasoning / tool-call card head / other fallback). */
export type AssistantBlock =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'image'; attachment: ImageAttachmentRef }
  | { kind: 'tool-call'; callId: string; name: string; argsRaw: string }
  | { kind: 'other'; block: unknown }

const TAG_NAMES = ['thinking', 'analysis', 'think'] as const

function firstNonWhitespace(value: string): number {
  const index = value.search(/\S/u)
  return index < 0 ? value.length : index
}

function taggedSuffix(value: string): string | undefined {
  const first = firstNonWhitespace(value)
  if (first === value.length) return undefined
  const candidate = value.slice(first)
  const opening = candidate.match(/^<(thinking|analysis|think)(?:\s[^>]*)?>/iu)
  if (opening === null || opening[1] === undefined) {
    const lower = candidate.toLowerCase()
    const name = /^<([a-z][\p{L}\p{N}\p{M}_.:-]*)(?=[\t\n\r >]|\/>)/u.exec(lower)?.[1]
    if (name !== undefined && !TAG_NAMES.some(tag => tag.startsWith(name))) return undefined
    return TAG_NAMES.some(tag => `<${tag}`.startsWith(lower) || lower.startsWith(`<${tag}`)) ? '' : undefined
  }
  const close = new RegExp(`</${opening[1]}\\s*>`, 'iu')
  const bodyStart = opening[0].length
  const body = candidate.slice(bodyStart)
  const match = close.exec(body)
  return match === null ? '' : body.slice(match.index + match[0].length)
}

/**
 * Remove an unnormalized tagged-thinking prefix from a user-visible text block.
 * @param text - Stored or streamed assistant text.
 * @returns The answer suffix, an empty string for an incomplete known prefix, or the original text.
 */
export function sanitizeAssistantText(text: string): string {
  const suffix = taggedSuffix(text)
  return suffix === undefined ? text : suffix
}

/**
 * core ContentBlock[] -> AssistantBlock[] (classifier shared by finalized messages and partial block-end).
 * @param content - core content blocks verbatim.
 * @returns UI-classified blocks in source order.
 */
export function toAssistantBlocks(content: readonly ContentBlock[]): AssistantBlock[] {
  return content.map(toAssistantBlock)
}

/**
 * Classify one block (ToolCallBlock fields are id/arguments, mapped to callId/argsRaw).
 * @param block - one core content block.
 * @returns the UI classification.
 */
export function toAssistantBlock(block: ContentBlock): AssistantBlock {
  switch (block.type) {
    case 'text': return { kind: 'text', text: sanitizeAssistantText(block.text) }
    case 'reasoning': return { kind: 'reasoning', text: block.text }
    case 'image': return { kind: 'image', attachment: block.attachment }
    case 'tool-call': return { kind: 'tool-call', callId: String(block.id), name: block.name, argsRaw: block.arguments }
    default: return { kind: 'other', block }
  }
}

/** A finalized user message. */
export interface UserMessageNode {
  kind: 'user'
  seq: number
  /** Unix epoch ms from the source session event. */
  time: number
  content: readonly ContentBlock[]
  source: unknown
}

/** Recorded boundaries used to derive assistant latency and throughput. */
export interface AssistantTiming {
  /** Matching step/start timestamp, or null when it is outside the current event window. */
  stepStartTime: number | null
  /** First non-empty text/reasoning/tool delta timestamp, or null when no token delta was recorded. */
  firstTokenTime: number | null
  /** Final assistant/message timestamp. */
  completedTime: number
}

/** A finalized assistant message or an interruption-frozen streaming prefix. */
export interface AssistantMessageNode {
  kind: 'assistant'
  seq: number
  /**
   * Stable identity carried from the `assistant/message` event. Absent only on
   * synthetic interruption fallbacks assembled from chunks without a durable
   * assistant message.
   */
  messageId?: MessageId
  /** Unix epoch ms from the source session event (or turn/end when frozen from a partial). */
  time: number
  turn: number
  step: number
  blocks: readonly AssistantBlock[]
  usage?: unknown
  providerMetadata?: AssistantProviderMetadataView
  requestConfig?: AssistantRequestConfig
  /** Timing derived from the recorded step/chunk/message event sequence. */
  timing?: AssistantTiming
  /** Prefix of an aborted turn, rendered with a 已停止 marker. A durable
   *  finalized prefix uses its event seq; a chunk-only fallback uses a fractional
   *  seq derived from the closing boundary to keep it ordered inside the flow. */
  interrupted?: true
}

/** A human message admitted from the next-step inbox while a turn was running. */
export interface SteeringMessageNode {
  kind: 'steering'
  /** Stable message identity shared with its pre-admission inbox occurrence. */
  messageId: MessageId
  seq: number
  /** Unix epoch ms from the source session event. */
  time: number
  content: readonly ContentBlock[]
  source: unknown
}

/** A context/system injection surfaced in the flow. */
export interface ContextMessageNode {
  kind: 'context'
  seq: number
  /** Unix epoch ms from the source session event. */
  time: number
  content: readonly ContentBlock[]
  source: unknown
  /** Role and producer name projected from `source` ({@link contextProducer}). */
  producer: ContextProducerView
  /** Producer-declared information form ({@link contextForm}); null presents as opaque. */
  form: KnownContextForm | null
}

/** Durable notice that a closed failed step is waiting for a model-request retry. */
export type ModelRetryNode = LlmRetryEventData & {
  kind: 'model-retry'
  seq: number
  /** Unix epoch ms from the llm/retry session event. */
  time: number
  /**
   * Client-derived lifecycle: scheduled until a retry turn starts, started
   * once it does, or cancelled when the failed turn aborts first.
   */
  retryState: 'scheduled' | 'started' | 'cancelled'
}

/** Durable terminal failure for a turn that has no scheduled retry. */
export interface TurnErrorNode {
  kind: 'turn-error'
  /** Seq of the owning turn/end event. */
  seq: number
  /** Unix epoch ms from the turn/end event. */
  time: number
  turn: number
  step: number
  message: string
  code?: string
}

/** Durable notice for a turn ended by the per-request output-token cap. */
export interface TurnMaxTokensNode {
  kind: 'turn-max-tokens'
  /** Seq of the owning turn/end event. */
  seq: number
  /** Unix epoch ms from the turn/end event. */
  time: number
  turn: number
  step: number
}

/** A tool result paired (when in-window) with its call head. */
export interface ToolResultNode {
  kind: 'tool-result'
  seq: number
  /** Unix epoch ms from the tool/result session event. */
  time: number
  callId: string
  /** Parent Tool call for a PTC dispatch result; absent on a root Session result. */
  parentCallId?: string
  /** Call head backfilled from the in-window tool/call; null when window truncation left the call outside (card head shows callId). */
  call: { name: string; argsRaw: string } | null
  /** Unix epoch ms of the paired tool/call when the call is still in-window; used for call-row duration. */
  callTime: number | null
  content: readonly ContentBlock[]
  isError: boolean
  error?: { name: string; code: string; reason?: string }
  meta?: unknown
  /** Host-computed render intent from the paired tool/call's wire view; null = generic JSON card (documented default). */
  callView: ToolCallView | null
  /** Host-computed render intent from this tool/result's wire view; null = same default. */
  resultView: ToolResultView | null
  /** Child calls owned by this call, in dispatch order. */
  subCalls: readonly ToolCallBlock[]
}

/**
 * One landed compaction, marked at the checkpoint's own log position. The
 * conversation it shadowed on the model surface stays in the transcript above
 * it: the marker reports where the model stopped seeing that history, it does
 * not replace it. The framed checkpoint payload is an instruction envelope
 * written for the model and never renders.
 */
export interface CompactionSummaryNode {
  kind: 'compaction'
  /** Seq of the replacement `user/message` that landed the checkpoint. */
  seq: number
  /** Unix epoch ms of the checkpoint event. */
  time: number
  /** Summary text from the checkpoint's cited `compaction/summary` event; null when
   *  the window cut left that event outside (the marker is then not expandable). */
  summary: string | null
  /** Seq of the loaded `compaction/summary` event, or null when that event is outside the window. */
  summaryEventSeq: number | null
  /** Number of surface items replaced, or null when the summary event is unavailable or malformed. */
  shadowedItemCount: number | null
  /** Estimated token price of the replaced items, or null when the summary event is unavailable or malformed. */
  shadowedTokenCount: number | null
}

/**
 * Fallback for surface events this UI version does not know: the documented
 * default arm of `SessionEventMap`, which is merge-extensible, so the
 * projection's switch cannot end in `assertNever`. No event produces this node
 * today — `isAppendSurfaceEvent` admits only the three types in core's
 * `SurfaceEventType`, and each has its own arm — and it exists so widening that
 * set core-side degrades to a raw row instead of dropping the event silently.
 */
export interface UnknownSurfaceNode {
  kind: 'unknown'
  seq: number
  /** Unix epoch ms from the source session event when known. */
  time: number
  type: string
  data: unknown
}

/**
 * One slash-command lifecycle folded from the log-only `command/run` /
 * `command/done` pair (paired by commandId, mirroring tool call↔result).
 * Log-only events are not surface events, so the command Definition indexes
 * them separately and the Chat builder orders the resulting node by seq. A window cut
 * between the pair soft-falls like tool pairs: a done with no in-window run
 * still builds a node (name/args null), and a run with no done renders as
 * still executing.
 */
export interface CommandNode {
  kind: 'command'
  /** Seq of the command/run event; the done event's seq when only the done is in-window. */
  seq: number
  /** Unix epoch ms of the anchoring event. */
  time: number
  /** Pairing id minted by the host executor. */
  commandId: CommandId
  /** Command name (run payload's structured field); null when the run fell outside the window. */
  name: string | null
  /**
   * Verbatim rawInput after the name, including separator whitespace; null
   * when omitted by the command or when the run fell outside the window.
   */
  args: string | null
  /** Settlement outcome (done payload); null while the command is still executing. */
  outcome: {
    kind: 'success' | 'error'
    text?: string
    /** Earlier authoritative domain event for a richer client-computed presentation. */
    sourceEventSeq?: number
  } | null
}

/** Finalized conversation node union (kind discriminates; seq is the React key). */
export type ConversationNode =
  | UserMessageNode
  | AssistantMessageNode
  | SteeringMessageNode
  | ContextMessageNode
  | ModelRetryNode
  | TurnErrorNode
  | TurnMaxTokensNode
  | ToolResultNode
  | CommandNode
  | CompactionSummaryNode
  | UnknownSurfaceNode

/** Identity and placement shared by tool preparation and dispatch. */
interface ToolCallHead {
  callId: string
  /** Parent Tool call for a PTC dispatch start; absent on a root Session call. */
  parentCallId?: string
  name: string
  turn: number
  step: number
  /** Unix epoch ms when this stage began. */
  time: number
  /** Host-computed render intent riding the call frame; null = generic JSON card. */
  callView: ToolCallView | null
  /** Child calls owned by this call, in dispatch order. */
  subCalls: readonly ToolCallBlock[]
}

/**
 * A named model call whose arguments are still streaming. Preparation rows
 * carry no dispatched arguments — the partial raw text lives on the owning
 * Step's `assistant-step` Location data, not on this node.
 */
export interface PreparingToolCall extends ToolCallHead {
  readonly phase: 'preparing'
}

/** A dispatched tool call with complete arguments and no result yet. */
export interface StartedToolCall extends ToolCallHead {
  readonly phase: 'start'
  /** Verbatim argument JSON from the tool/call event. */
  readonly argsRaw: string
}

/** A tool still preparing or awaiting its result. */
export type RunningToolCall = PreparingToolCall | StartedToolCall

/** One preparing, dispatched, or settled call, recursively owning its child calls. */
export type ToolCallBlock = RunningToolCall | ToolResultNode

/** One transient inbox occurrence from the authoritative `session/queue` snapshot. */
export interface QueuedMessage {
  readonly id: MessageId
  /** Stable message identity used for transient-to-durable steering handoff. */
  readonly messageId: MessageId
  /** Prompt identity for a browser-submitted occurrence, when present. */
  readonly rpcId?: RpcId
  /** Agent-resolved placement; only queued rows accept queue mutations. */
  readonly placement: 'queued' | 'steering' | 'context'
  /** Complete content used to render pending steering before it becomes durable. */
  readonly content: readonly ContentBlock[]
  readonly preview: string
  /** Complete editable text, or null for attached documents or non-text blocks. */
  readonly text: string | null
  /** Recorded human author, absent for the sole owner of a personal Session. */
  readonly participant?: unknown
}

/** One image displayed by a local submission echo before durable admission. */
export interface PendingSubmissionImage {
  /** Browser-owned preview URL; its lifecycle belongs to the submitter. */
  readonly previewUrl: string
  /** Browser file name, when the file had one. */
  readonly name?: string
  /** Intrinsic pixel width, when known. */
  readonly width?: number
  /** Intrinsic pixel height, when known. */
  readonly height?: number
}

/** Client surface selected when a local submission begins. */
export type PendingSubmissionPlacement = 'transcript' | 'queued' | 'steering'

/** One local prompt-submission echo awaiting durable event or queue observation. */
export interface PendingSubmission {
  /** Prompt identity carried through the host source metadata. */
  readonly requestId: RpcId
  /** Surface fixed at submission time; queue acceptance does not move a Chat echo into the dock. */
  readonly placement: PendingSubmissionPlacement
  /** Set once a managed receipt or the Host inbox confirms this exact submission. */
  readonly received?: true
  /** Client wall-clock ms when the submission began. */
  readonly time: number
  /** Prompt text exactly as sent, possibly empty for attachment-only input. */
  readonly text: string
  /** Ordered image previews matching the prompt's image parts. */
  readonly images: readonly PendingSubmissionImage[]
}

/** In-progress assistant output (chunk accumulator product). */
export interface PartialAssistant {
  turn: number
  step: number
  blocks: readonly AssistantBlock[]
}

/** History-open lifecycle of a Session window. */
export type OpenState = 'cold' | 'loading' | 'open' | 'error'

/**
 * History download gear for the installed window. `'conversation'` omits
 * completed historical chunks (Chat); `'filling'` is an in-flight detail
 * fetch; `'full'` has every event in the current range (Trajectory).
 */
export type HistoryDetailState = 'conversation' | 'filling' | 'full'

/**
 * Retention mode for the browser's event window. A tail is intentionally
 * bounded for a re-entered idle session; an expanding window is being filled
 * in the background for the session currently on stage; a live window has
 * retained every available older page for that stage.
 */
export type HistoryWindowMode = 'tail' | 'expanding' | 'live'

/** Lifecycle of the bounded turn index used by the navigation rail. */
export type HistoryNavigationState = 'idle' | 'loading' | 'ready' | 'error'

/** Snapshot of navigation metadata; event payloads remain outside this value. */
export interface HistoryNavigationItem {
  /** Durable turn number. */
  readonly turn: number
  /** First event sequence in the turn. */
  readonly startSeq: number
  /** Last event sequence in the turn. */
  readonly endSeq: number
  /** Optional bounded prompt preview. */
  readonly prompt?: string
  /** Optional bounded assistant preview. */
  readonly response?: string
}

/** Immutable state published for the full-session turn navigation rail. */
export interface HistoryNavigationSnapshot {
  /** Current indexed-read lifecycle. */
  readonly state: HistoryNavigationState
  /** Last sequence reflected by the index, or -1 before a successful read. */
  readonly asOfSeq: number
  /** Total turns represented by the source, before optional sampling. */
  readonly totalTurns: number
  /** Bounded markers and previews returned by the host. */
  readonly items: readonly HistoryNavigationItem[]
  /** Whether the provider sampled markers to respect its item budget. */
  readonly truncated: boolean
  /** Safe transport error retained for diagnostics; the rail uses loaded data when present. */
  readonly error: RpcError | null
}

/**
 * Input-area shape of an OPEN session, derived at snapshot assembly (the one
 * place that knows the predicate — consumers switch, never re-derive):
 *
 * - `blank`: the authoritative blank bit is still set and no prompt was
 *   attempted — the UI renders the blank-session guidance hero.
 * - `engaging`: a first prompt was attempted, but no visible message or other
 *   authoritative activity signal has arrived — the UI keeps the composer
 *   visible through admission and error frames.
 * - `active`: the session is non-blank beyond its pending first prompt,
 *   contains visible non-command Chat content, is running, or owns a pending
 *   interaction — the ordinary conversation view.
 *
 * A failed first prompt stays `engaging` (composer + error strip — retry
 * semantics; returning to the hero would discard the error context).
 * Sessions whose window is not open (`loading`/`error`) are outside phase
 * jurisdiction: consumers branch on {@link ConversationSnapshot.openState}
 * first.
 */
export type ComposerPhase = 'blank' | 'engaging' | 'active'

/** Send/stop failure surfaced in the input error strip; op picks the user-facing copy (发送失败 vs 停止失败). */
export interface PromptError {
  op: 'send' | 'stop'
  /** Domain `RpcError` while a verb still rides the hand-written catalog; `RemoteFailure` once its path moved to a generated Remote. */
  error: RpcError | RemoteFailure
}

/**
 * Stable live per-key reader. An old ChatSnapshot observes later flushes
 * through this store.
 */
export interface ChatNodeStore {
  /** @param key - stable Conversation Context key. @returns current Node, when visible or hidden. */
  get(key: string): ChatConversationViewNode | undefined
  /** @returns all currently materialized Nodes without imposing render order. */
  values(): readonly ChatConversationViewNode[]
}

/** One loaded Turn projected into the compact Chat navigation rail. */
export interface TurnNavigationItem {
  readonly turn: number
  /** Stable Conversation Context key the rail scrolls to. */
  readonly anchorKey: string
  /** Durable range used to materialize an index-only marker on demand. */
  readonly startSeq?: number
  readonly endSeq?: number
  /** False for a marker whose event range is not currently resident in the browser. */
  readonly loaded?: boolean
  /** Bounded prompt preview; empty when the loaded window starts mid-Turn. */
  readonly prompt: string
  /** Bounded assistant-response preview; empty until the Turn answers. */
  readonly response: string
}

/** Stable live navigation projection of the loaded Turns. */
export interface ChatTurnNavigationIndex {
  /** @returns current navigation items in timeline order. */
  items(): readonly TurnNavigationItem[]
}

/**
 * Stable live Location index. An old ChatSnapshot observes later membership
 * changes through this index.
 */
export interface ChatLocationNodeIndex {
  /** @param turn - owning turn. @returns ordered Chat Node keys in the turn. */
  getTurn(turn: number): readonly string[]
  /** @param turn - owning turn. @param step - owning step. @returns ordered Chat Node keys in the step. */
  getStep(turn: number, step: number): readonly string[]
}

/** Compatibility projection backing StatsLine and the legacy top-level snapshot fields. */
export interface LegacyConversationSlice {
  readonly nodes: readonly ConversationNode[]
  readonly turnTimings: ReadonlyMap<number, { readonly startTime: number; readonly endTime?: number }>
  readonly turnEnds: ReadonlyMap<number, number>
  readonly partial: PartialAssistant | null
  readonly runningCalls: readonly RunningToolCall[]
}

/** One Node or a renderer-owned part of that Node inside a process group. */
export interface ChatGroupMember {
  readonly key: string
  /** When set, only this part of the Node renders for the member seat (reasoning vs reply). */
  readonly groupPart?: 'reasoning' | 'response'
}

/** Stable snapshot of one process group; member Nodes remain in {@link ChatNodeStore}. */
export interface ChatGroupSnapshot {
  readonly key: string
  readonly members: readonly ChatGroupMember[]
  /** Group-owner payload; consumers narrow it to the business data they registered. */
  readonly data: unknown
}

/** Stable live reader over the current process groups. */
export interface ChatGroupStore {
  /** @param key - group identity. @returns the current group snapshot, absent after removal. */
  get(key: string): ChatGroupSnapshot | undefined
}

/**
 * Root render units in presentation order. A `node` entry renders one row
 * (optionally one part of a split Node); a `group` entry renders the process
 * disclosure that owns its member rows.
 */
export type ChatFlowEntry =
  | { readonly kind: 'node'; readonly key: string; readonly groupPart?: 'reasoning' | 'response' }
  | { readonly kind: 'group'; readonly key: string }

/** Incremental Chat publication with immutable order and stable live keyed readers. */
export interface ChatSnapshot {
  readonly order: readonly string[]
  readonly nodes: ChatNodeStore
  readonly locations: ChatLocationNodeIndex
  /** Root flow units in presentation order; covers every key in {@link order} either directly or as a group member. */
  readonly entries: readonly ChatFlowEntry[]
  /** Process groups referenced by {@link entries}; stable live reader like {@link nodes}. */
  readonly groups: ChatGroupStore
  /** Stable live navigation projection for the loaded conversation turns. */
  readonly navigation: ChatTurnNavigationIndex
  readonly timeline: ConversationTimelineSnapshot
  readonly legacy: LegacyConversationSlice
}

const EMPTY_LIST: readonly never[] = []
const EMPTY_TIMELINE: ConversationTimelineSnapshot = { turnOrder: EMPTY_LIST, turns: new Map() }

/** Empty target store used by fixtures and Sessions without registered views. */
export const EMPTY_CONVERSATION_VIEWS: ConversationViewSnapshotStore = {
  get: () => undefined,
}

/** Empty Chat target used before a view builder is registered. */
export const EMPTY_CHAT_SNAPSHOT: ChatSnapshot = {
  order: EMPTY_LIST,
  nodes: {
    get: () => undefined,
    values: () => EMPTY_LIST,
  },
  locations: {
    getTurn: () => EMPTY_LIST,
    getStep: () => EMPTY_LIST,
  },
  entries: EMPTY_LIST,
  groups: {
    get: () => undefined,
  },
  navigation: {
    items: () => EMPTY_LIST,
  },
  timeline: EMPTY_TIMELINE,
  legacy: {
    nodes: EMPTY_LIST,
    turnTimings: new Map(),
    turnEnds: new Map(),
    partial: null,
    runningCalls: EMPTY_LIST,
  },
}

/** The immutable snapshot contract Session hands to uSES (see the web client architecture RFC). */
export interface ConversationSnapshot {
  sessionId: SessionId
  /** Registered target snapshots assembled from Session events. */
  views: ConversationViewSnapshotStore
  /** Final Chat target assembled from independently registered business Definitions. */
  chat: ChatSnapshot
  /** Legacy top-level compatibility field mirrored from the registered Chat Definitions. */
  nodes: readonly ConversationNode[]
  /** Exact in-window `turn/start` time and optional matching `turn/end` time. */
  turnTimings: ReadonlyMap<number, { readonly startTime: number; readonly endTime?: number }>
  /** In-window completed turn number -> its `turn/end` event seq. */
  turnEnds: ReadonlyMap<number, number>
  /** Latest loaded turn while it remains open; undefined when no turn is in flight. */
  openTurn: number | undefined
  /** Last clock correlation for this session, without a per-second snapshot publication. */
  hostClock?: HostClockSample
  partial: PartialAssistant | null
  runningCalls: readonly RunningToolCall[]
  pending: readonly SessionPendingEntry[]
  /** Local prompt-submission echoes not yet observed as durable events or queue occurrences. */
  pendingSubmissions?: readonly PendingSubmission[]
  /** Authoritative transient inbox snapshot, including queued and steering placements. */
  queue: readonly QueuedMessage[]
  running: boolean
  /**
   * Catalog-discovered continuation address. Its parent availability controls
   * human input; null means ordinary session transport.
   */
  subagent: { address: SubagentAddress; parentAvailable: boolean } | null
  /** Input-area shape (see {@link ComposerPhase}); derived here, switched on by consumers. */
  composerPhase: ComposerPhase
  /** Set after host/session-removed; the UI grays out and disables input. */
  removed: boolean
  openState: OpenState
  openError: RpcError | null
  hasMore: boolean
  loadingOlder: boolean
  /** Inclusive lower edge of the resident history, including omission spans. Absent for an empty window. */
  historyStartSeq?: number
  /** Resident transcript coverage, independent of the requested diagnostic detail. */
  historyCoverage?: 'notLoaded' | 'partial' | 'complete'
  /** Verified excerpts stay visible through completion until full rows or a newer turn replace them. */
  historyContext?: SessionProjectionsBlock['historyContext']
  /** The latest attempt to read earlier history failed. Retained rows remain usable during a retry. */
  historyLoadFailed?: boolean
  /**
   * Whether the current stage retains a bounded tail, is expanding it in the
   * background, or has retained the live history. The UI must not expose an
   * older-page control during `'expanding'` or `'live'`.
   */
  historyWindowMode: HistoryWindowMode
  /**
   * Whether historical `assistant/attempt` events for the installed window
   * have been downloaded. Chat stays on `'conversation'`; Trajectory fill
   * is `'filling'` then `'full'`.
   */
  historyDetail: HistoryDetailState
  /** Lightweight full-session turn index; absent only in older external fixtures. */
  historyNavigation?: HistoryNavigationSnapshot
  promptError: PromptError | null
  /**
   * Whether this session still has no visible conversation message.
   * Mirrors the host summary's derived blank bit: seeded from `session.list`
   * / the `host/session-added` frame, converted by the first visible event,
   * and re-aligned by every list re-pull (the summary stays authoritative).
   * Blank sessions are hidden from session lists and reused by Workspace
   * reconnection; a bare New Session mints a fresh one.
   */
  blank: boolean
  lastAgentError: string | null
}
