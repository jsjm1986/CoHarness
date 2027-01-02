// Sessions remain resident after creation so they continue consuming mux frames
// off-screen; their browser history window is staged and released separately.

import type { InboxTarget } from '@deepseek-ai/dsh-agent/types'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { AttachmentIdType, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { hasConversationContent as hasSessionConversationContent } from '@deepseek-ai/dsh-session/surface'
import type {
  HistoryEntry, HistoryOmittedSpan, IApiClient, MessageId, MuxFrame, PromptContentPart, QueueAction, RpcError,
  RpcId, RpcResponse, RpcResult, SessionAssistantStreamBaseline, SessionAssistantStreamFrame, SessionId,
  SubagentAddress, SubagentPromptRequestId, ToolEventView,
} from '@deepseek-ai/dsh-api-remotes/client'
import { PromptTargetUnverified } from '../prepare-runtime.ts'
import { ApiTransportError } from '@deepseek-ai/dsh-host-apiproxy/client'
import type { PromptAdmission } from '../rescue-admission.ts'
import type { RequestPayload, SessionProjectionsBlock } from '@deepseek-ai/dsh-host-apiproxy/api'
import { transportError } from '@deepseek-ai/dsh-host-apiproxy/api'
import type {
  BeginSubmissionInput, PendingSubmissionRetirement, SessionFace, SubmissionHandle,
} from '../contract/session.ts'
import { MutableSessionEventSource, sessionEventLikeEntry } from '../contract/events.ts'
import { ClientAssistantStream } from './assistant-stream.ts'
import { ConversationNodeAssembler } from './conversation-assembler.ts'
import type { ConversationRuntime } from './conversation-assembler.ts'
import type { ConversationEventInput, ConversationPublication } from '../contract/conversation.ts'
import type {
  ChatSnapshot, ComposerPhase, ConversationSnapshot, HistoryDetailState, HistoryNavigationSnapshot, HistoryWindowMode,
  OpenState, PendingSubmission, PromptError,
} from './conversation.ts'
import { EMPTY_CHAT_SNAPSHOT } from './conversation.ts'
import type { PendingInteraction, SessionPendingEntry, SessionPublishedInteraction } from './pending.ts'
import { PendingWait } from './pending.ts'
import { Notifier } from './notifier.ts'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionRemotes } from './remotes.ts'
import { ProjectionValueStore } from './projection-store.ts'
import { PromptRecovery, promptInputProof } from '../prompt-recovery.ts'
import { resolvedClientTimeZone } from '../time-zone.ts'
import { SessionQueueMirror } from './queue-mirror.ts'
import { MAX_WARM_TAIL_EVENTS, warmTailLastSeq, type WarmTailSnapshot } from './warm-tail.ts'

/** Messages requested per history page. */
export const PAGE_MESSAGES = 50

/** Cached or in-flight bounded tail page offered to `Session.open()`. */
export type WarmTailHit =
  | { readonly kind: 'snapshot'; readonly snapshot: WarmTailSnapshot }
  | { readonly kind: 'inflight'; readonly promise: Promise<Awaited<ReturnType<IApiClient['sessions']['history']>> | undefined> }

/** Safety bound for one history walk driven by a reader jump, a receipt recovery, or a detail fill. */
const MAX_HISTORY_EXPANSION_PAGES = 64

/**
 * Maximum number of predecessor pages added automatically behind a running
 * session's tail. A reader can extend the resident window beyond this limit.
 */
const LIVE_HISTORY_RETAINED_PAGES = 3

// Stop before requesting another predecessor once the decoded Fetch responses reach
// two standard Web pages. One indivisible message can take the last response over.
const LIVE_HISTORY_BYTES = 512 * 1024
const LIVE_HISTORY_TIMEOUT_MS = 4_000
const MAX_WARM_PREFIX_BYTES = 768 * 1024

/** Delay between completed-turn index refreshes; keeps a streaming session off the RPC hot path. */
const HISTORY_INDEX_REFRESH_DELAY_MS = 750

/** One validated history page used by window mutations. */
interface HistoryPage {
  entries: HistoryEntry[]
  hasMore: boolean
  projections?: SessionProjectionsBlock
  responseBytes?: number
  omittedSpans: HistoryOmittedSpan[]
}

/** Manager-owned observers of a Session object's local state edges. */
export interface SessionOptions {
  /** Current managed or independent rescue admission transport for a root Session. */
  admission?: (forRecovery?: boolean) => PromptAdmission | undefined
  /** Catalog-discovered address selecting non-activating subagent transport. */
  address?: SubagentAddress
  /** Whether the exact direct parent Agent was live at the latest catalog read. */
  parentAvailable?: boolean
  /** Notify the manager after a visible conversation event is observed. */
  onEngaged?(session: Session, visibleContentSeq: number): void
  /** Notify the manager when authorized history confirms this immutable execution restriction. */
  onRecoveryReadOnly?(): void
  /** Forget the persisted tail when the Host withdraws access to its Session. */
  onWarmTailWithdrawn?(): void
  /**
   * Manager-owned projection value store to adopt (frames route through the
   * manager and values outlive instantiation); omitted, the Session owns a
   * private store (bare object-layer construction).
   */
  projections?: ProjectionValueStore
  /** Runtime registries used by this Session-owned Conversation assembler. */
  conversation?: ConversationRuntime
  /** Consume a cached or in-flight warm tail page before issuing a cold history RPC. */
  consumeWarmTail?(): WarmTailHit | undefined
}

/**
 * Whether one persisted event contributes a non-empty model-visible message.
 * Empty turns and usage-only assistant messages must not create a sidebar row.
 * @param event - session event from history or the live mux stream.
 * @returns true when the event contains conversation content.
 */
export function hasConversationContent(event: SessionEvent): boolean {
  return hasSessionConversationContent(event)
}

/**
 * Owns a session's event window, derived conversation state, and observable
 * snapshot. React bindings remain outside this data layer. Features see only
 * the {@link SessionFace} slice (ISession verbs + the snapshot source); the
 * remaining public members are manager/runtime entry points.
 */
export class Session implements SessionFace {
  // ---- Window and derived state (all private; the snapshot is the only read API) ----
  private events: SessionEvent[] = []
  private readonly submissionKeys = new Map<RpcId, string>()
  private uncertain: { id: RpcId; inputKey: string } | undefined
  private disposed = false
  private recovery?: PromptRecovery
  private stagedReceipt: { journal: PromptRecovery; node: string | null } | undefined
  private admissions: Promise<void> = Promise.resolve()

  /** @returns whether this Session's current transport confirms durable acceptance. */
  hasDurableAdmission(): boolean { return this.address === undefined && this.options.admission?.() !== undefined }

  /** Wire views aligned with `events` by index (envelope-level annotations; undefined = no view).
   *  Kept parallel rather than merged so `events` stays the raw log slice (model-visible ⟺ logged). */
  private views: (ToolEventView | undefined)[] = []
  private baseSeq = 0
  private initialTailBaseSeq: number | null = null
  /** Oldest contiguous background page eligible for re-entry. Manual and diagnostic pages stay on stage. */
  private warmBaseSeq: number | null = null
  private lastExecutionRestriction: 'recovery-read-only' | undefined
  private hasMore = false
  private openState: OpenState = 'cold'
  private openError: RpcError | null = null
  private openPromise: Promise<void> | null = null
  private preparedOpen: Promise<void> | null = null
  /** Bumped by resync to invalidate an in-flight doOpen: a reconnect must rebuild, never adopt
   *  a pre-disconnect open whose history request is already doomed. Stale doOpen
   *  passes drop all writes once the generation moves on. */
  private openGeneration = 0
  private loadingOlder = false
  /** Whether this Session is currently the staged conversation surface. */
  private stageActive = false
  /** Tail → background expansion → retained live history lifecycle. */
  private historyWindowMode: HistoryWindowMode = 'tail'
  /** Older pages the live expansion has added to the current window; reset with the window. */
  private liveHistoryPages = 0
  private liveHistoryBytes = 0
  private historyContext: ConversationSnapshot['historyContext']
  private historyLoadFailed = false
  /** One serialized history mutation; detail fills and older-page reads share it. */
  private historyOperation: Promise<void> | null = null
  private expansionController: AbortController | null = null
  private historyAbortController: AbortController | null = null
  /** Full-session turn markers are fetched separately from the event window. */
  private historyNavigation: HistoryNavigationSnapshot = {
    state: 'idle',
    asOfSeq: -1,
    totalTurns: 0,
    items: [],
    truncated: false,
    error: null,
  }
  private historyNavigationPromise: Promise<void> | null = null
  private historyNavigationAbortController: AbortController | null = null
  private historyNavigationRefreshPending = false
  private historyNavigationRefreshTimer: ReturnType<typeof setTimeout> | null = null
  /** Inclusive seq ranges of omitted historical chunks; part of the logical window. */
  private omittedSpans: HistoryOmittedSpan[] = []
  /**
   * Download gear: Web open/loadOlder stay `'conversation'` until Trajectory
   * fill succeeds, then `'full'` so later pages include chunks.
   */
  private historyDetail: HistoryDetailState = 'conversation'
  private fillPromise: Promise<void> | null = null
  private pending = new Map<string, PendingInteraction>()
  /** Plugin-published carriers merged into the pending feed after the wire waits. */
  private publishedPending = new Map<string, SessionPublishedInteraction>()
  private pendingRev = 0
  private pendingCache: { rev: number; value: SessionPendingEntry[] } | null = null
  /** Authoritative stream-only inbox snapshot; pending work never hits history. */
  private readonly queueMirror = new SessionQueueMirror()
  private readonly disposeInboxProjection: () => void
  private readonly disposeTurnProjection: () => void
  /** Session-owned business Context engine over the contiguous raw window. */
  private readonly conversation: ConversationNodeAssembler
  /**
   * Raw event window read seam for inspection-style consumers. It mirrors the
   * same committed conversation inputs (durable events plus transient
   * assistant live chunks), so it publishes exactly when the conversation
   * does, at the same mutation points.
   */
  readonly eventSource = new MutableSessionEventSource()
  private running = false
  private address: SubagentAddress | undefined
  private parentAvailable = false
  /**
   * Sticky send marker, private input of the composerPhase derivation: set
   * synchronously before prompt()'s first await, never reset — the blank →
   * engaging edge of the phase machine (see ComposerPhase).
   */
  private promptAttempted = false
  /** A first accepted prompt stays in the engaging phase until its turn is observable. */
  private firstPromptPendingTurn = false
  /** No-visible-content mirror (see ConversationSnapshot.blank); unknown bare sessions begin conservatively blank. */
  private blankBit = true
  /** Durable evidence that this Session has emitted visible conversation content. */
  private conversationContentObserved = false
  private removed = false
  private promptError: PromptError | null = null
  private lastAgentError: string | null = null
  /** Live items waiting for their initial history or a missing durable prefix. */
  private liveBuffer: (
    | { event: SessionEvent; view: ToolEventView | undefined }
    | { frame: SessionAssistantStreamFrame }
  )[] = []
  /** Gap repair in flight. Consecutive events can still extend the current window. */
  private stitching = false
  /** The in-flight repair, shared with callers that request one while it runs. */
  private repairPromise: Promise<void> | null = null
  /** One bounded backward walk that restores enough history to prove a lost transcript receipt. */
  private receiptRecoveryPromise: Promise<void> | null = null
  /** Highest sequence requested during a read. Infinity requests a fresh tail without a known watermark. */
  private repairRequestedThrough = -1
  private static readonly MAX_REPAIR_RETRIES = 5
  private static readonly REPAIR_RETRY_BASE_MS = 500
  private static readonly REPAIR_RETRY_MAX_MS = 10_000
  private repairRetryCount = 0
  private repairRetryTimer: ReturnType<typeof setTimeout> | null = null
  /** subscribed.lastSeq baseline (gap detection; null when no subscribed frame arrived — degrade to the liveBuffer dedup path). */
  private subscribedLastSeq: number | null = null
  private muxRecovery: { signal: AbortSignal; history: IApiClient['sessions']['history'] } | undefined
  private openedFromPreparedTail = false
  private projectionRefreshPending = false
  /** Cached watermark awaiting the first authoritative tail read. */
  private unverifiedWarmSeq: number | undefined
  /** Fold joining transient assistant-stream frames to their durable settlement; owns the visible window. */
  private readonly assistantStream = new ClientAssistantStream()
  /** Latest `session/subscribed` assistant baseline, consumed by the next window install. */
  private pendingStreamBaseline: SessionAssistantStreamBaseline | undefined
  /** Views of durable assistant settlements the fold stages until their `end` frame. */
  private readonly stagedViews = new Map<number, ToolEventView | undefined>()
  /** Local submission echoes retained until their durable event or queue occurrence is observed. */
  private pendingSubmissions: readonly PendingSubmission[] = []
  /** Settlement latches prevent queue and durable observations retiring one echo twice. */
  private readonly submissionSettlements = new Map<RpcId, {
    readonly placement: PendingSubmission['placement']
    /** Inbox list carrying this identity at last observation. */
    queueTarget?: InboxTarget
    /** Position in that queue at the last carrying observation; null once removed pre-admission. */
    queueIndex?: number | null
    /** Position held into a removal, so a late canceled splice can still fail it. */
    removedIndex?: number
    /** Seq of the observation that set the position; replayed splices at or below it are ignored. */
    queueSeq?: number
    /** Durable admission may precede the queue publication noticing its claim. */
    admitted?: readonly ImageAttachmentRef[]
    readonly onRetire?: ((retirement: PendingSubmissionRetirement) => void) | undefined
    retirement?: { attachments: readonly ImageAttachmentRef[]; cancel?: () => void }
  }>()

  /**
   * Per-session projection value store (push model; see the session-projection
   * subsystem page, docs/subsystems/session-projection.md): finished whole
   * values computed on the host, seeded by the tail page's
   * projections block and updated by `session/projection` frames under the
   * one higher-seq-wins rule. Keys are read via `projections.faceOf(key)`
   * (the useProjection resolution face); the conversation snapshot never
   * carries projection values, and no client-side domain folding exists.
   * Manager-owned when constructed through SessionManager (frames route and
   * the store outlives instantiation, the title-snapshot precedent); a bare
   * construction gets a private store.
   */
  readonly projections: ProjectionValueStore

  private readonly lifetime = new AbortController()

  private snapshotCache: ConversationSnapshot
  private readonly notifier: Notifier
  /**
   * Agent-scoped cordis context, bound once by SessionRuntime when it
   * mints the scope (the client mirror of the host Agent's loopCtx). The
   * Session dispatches its own scoped events through it; undefined means
   * unbound (bare object-layer construction) or already pruned — both skip
   * dispatch-dependent behavior rather than fail.
   */
  private actx: Context | undefined

  /**
   * @param sessionId - Host session identity (client sessions are always Host-born).
   * @param api - shared wire client.
   * @param remote - generated Remote namespaces this session calls.
   * @param options - optional manager-owned state observers.
   */
  constructor(
    readonly sessionId: SessionId,
    private readonly api: IApiClient,
    private readonly remote: SessionRemotes,
    private readonly options: SessionOptions = {},
  ) {
    this.projections = options.projections ?? new ProjectionValueStore()
    this.address = options.address
    this.parentAvailable = options.parentAvailable ?? false
    this.conversation = options.conversation === undefined
      ? new ConversationNodeAssembler(
        { entries: () => [], fallbackEntry: () => undefined },
        { entries: () => [] },
      )
      : new ConversationNodeAssembler(options.conversation.events, options.conversation.views)
    this.notifier = new Notifier(() => {
      this.conversation.flush()
      this.snapshotCache = this.buildSnapshot()
    })
    this.snapshotCache = this.buildSnapshot()
    this.disposeTurnProjection = this.projections.faceOf('turnBoundary').subscribe(() => {
      if (this.historyContext !== undefined && this.currentHistoryContext() !== this.snapshotCache.historyContext) {
        this.notifier.markDirty()
      }
    })
    this.disposeInboxProjection = this.projections.faceOf('queuedInbox').subscribe(() => {
      const inbox = this.projections.values().queuedInbox
      if (inbox !== undefined) {
        this.queueMirror.replace(inbox)
        this.observeSubmissionQueue(inbox, this.projections.seqOf('queuedInbox') ?? (this.windowTailSeq() ?? 0))
        this.notifier.markDirty()
      }
    })
    const inbox = this.projections.values().queuedInbox
    if (inbox !== undefined) {
      this.queueMirror.replace(inbox)
      this.snapshotCache = this.buildSnapshot()
    }
  }

  async readCallHistory(callId: ToolCallId, signal?: AbortSignal): Promise<ChatSnapshot> {
    const generation = this.openGeneration
    const readSignal = signal === undefined ? this.lifetime.signal : AbortSignal.any([this.lifetime.signal, signal])
    readSignal.throwIfAborted()
    const response = this.address === undefined
      ? await this.api.sessions.history({ sessionId: this.sessionId, toolCallId: callId, detail: 'full' }, readSignal)
      : await this.api.subagents.history({ ...this.address, toolCallId: callId, detail: 'full' }, readSignal)
    readSignal.throwIfAborted()
    if (generation !== this.openGeneration) throw new DOMException('Session history was superseded', 'AbortError')
    if (!response.result.ok) {
      this.withdrawInaccessibleHistory(response.result.error)
      throw new Error(response.result.error.message)
    }
    const definitions = this.options.conversation
    if (definitions === undefined) throw new Error('Tool history requires Conversation definitions')
    const reader = new ConversationNodeAssembler(definitions.events, definitions.views)
    reader.replaceWindow(response.result.value.events.map(conversationInput), false)
    reader.flush()
    return (reader.snapshot('chat') as ChatSnapshot | undefined) ?? EMPTY_CHAT_SNAPSHOT
  }

  /**
   * Bind the Agent-scoped context minted by SessionRuntime (single write;
   * a second bind is a wiring error and throws). Direction stays one-way at
   * this binding boundary: consumers still reach the Session via `sessions.sessionOf`,
   * while the Session holds its own dispatch point (host Agent.loopCtx
   * mirror).
   * @param actx - the agent's scoped context.
   */
  bindScope(actx: Context): void {
    if (this.actx !== undefined) throw new Error(`session ${this.sessionId} already has a bound scope`)
    this.actx = actx
  }

  /** Release the bound scope at prune time (a later rebind accompanies a freshly minted scope). */
  unbindScope(): void {
    this.actx = undefined
  }

  /**
   * Mark this Session as the staged conversation surface. Re-entering an idle
   * session keeps the bounded tail; an already-running session starts the
   * background expansion after its tail is open.
   * @param prepared - optional initial tail reader authorized for this root in the current generation.
   */
  enterStage(prepared?: Parameters<Session['open']>[0]): void {
    if (this.stageActive) return
    this.stageActive = true
    if (this.openState !== 'open') void this.open(prepared)
    else {
      this.prepareEmptyReceipt()
      this.scheduleHistoryNavigationRead()
      this.recoverSubmissionReceipts()
    }
    if (this.running) this.beginLiveHistory()
    this.notifier.markDirty()
  }

  /**
   * Release the browser history window when the user leaves this Session.
   * Pending stream state, projections, and interactions stay resident; the
   * next stage entry reads a fresh tail and cannot adopt an old request.
   */
  leaveStage(): void {
    if (!this.stageActive) return
    this.stageActive = false
    this.stagedReceipt?.journal.close()
    this.stagedReceipt = undefined
    this.resetOpenWindow()
    this.hasMore = false
    this.loadingOlder = false
    this.historyDetail = 'conversation'
    this.historyWindowMode = 'tail'
    this.liveHistoryPages = 0
    this.muxRecovery = undefined
    this.liveBuffer = []
    this.stitching = false
    this.repairRequestedThrough = -1
    this.conversation.replaceWindow([], false)
    this.eventSource.replace([], false)
    this.notifier.markDirty()
  }

  // ---- Operations ----

  private prepareEmptyReceipt(): void {
    if (!this.stageActive || this.disposed || this.address || this.recovery || this.stagedReceipt || !PromptRecovery.canPrepareEmpty) return
    let source: PromptAdmission | undefined
    try { source = this.options.admission?.() }
    catch { return } // A Session can open before its managed account policy is available.
    if (!source || 'rescueScope' in source) return
    const journal = new PromptRecovery(source.recoveryKey(this.sessionId), source.receiptHandoffTimeoutMs)
    if (journal.prepareEmpty()) this.stagedReceipt = { journal, node: source.receiptNode }
  }

  /**
   * Register one local submission echo before serialization and transport.
   * @param input - echo text, image previews, and settlement callback.
   * @returns prompt identity plus a pre-admission abandon operation.
   */
  beginSubmission(input: BeginSubmissionInput): SubmissionHandle {
    const key = JSON.stringify([input.mode, input.text, input.images, input.documentIds ?? []])
    const requestId = this.uncertain?.inputKey === key ? this.uncertain.id : randomUUID() as RpcId
    this.submissionKeys.set(requestId, key)
    const placement = this.running ? input.mode === 'steer' ? 'steering' : 'queued' : 'transcript'
    this.pendingSubmissions = [...this.pendingSubmissions, {
      requestId,
      placement,
      time: Date.now(),
      text: input.text,
      images: input.images,
    }]
    this.submissionSettlements.set(requestId, { placement, onRetire: input.onRetire })
    this.promptAttempted = true
    this.notifier.markDirty()
    return {
      requestId,
      abandon: () => { this.submissionKeys.delete(requestId); this.retireFailedSubmission(requestId) },
    }
  }

  /**
   * Send (queue/steer passed through 1:1); failures land in the snapshot's promptError.
   * @param content - text plus browser-owned temporary image uploads.
   * @param mode - queue appends after the current turn; steer interrupts it.
   * @returns the prompt result (also mirrored into promptError on failure).
   */
  async prompt(
    content: PromptContentPart[],
    mode: 'queue' | 'steer',
    signal?: AbortSignal,
    requestId?: RpcId,
  ): Promise<RpcResult<{ accepted: true }> | RemoteResult<{ accepted: true }>> {
    this.promptError = null
    this.lastAgentError = null
    // Synchronous, before the first await: the blank → engaging edge must be
    // visible on the session area's very first frame when a caller sends
    // ahead of navigation (first-send flow).
    this.promptAttempted = true
    if (this.blankBit) this.firstPromptPendingTurn = true
    this.notifier.markDirty()
    let result: RpcResult<{ accepted: true }> | RemoteResult<{ accepted: true }>
    let childAttempt: typeof this.uncertain
    try {
      if (this.address === undefined) {
        const payload = { sessionId: this.sessionId, mode, content, clientTimeZone: resolvedClientTimeZone(),
          ...(requestId === undefined ? {} : { requestId }) }
        const source = this.options.admission?.()
        if (source === undefined) {
          const current = this.options.admission?.(true)
          if (this.uncertain || this.recovery && await this.recovery.pending()
            || current && PromptRecovery.exists(current.recoveryKey(this.sessionId))) {
            throw new Error('Cannot verify the original account and Runtime for this draft.')
          }
        }
        if (this.uncertain !== undefined || source !== undefined) {
          const key = requestId === undefined ? JSON.stringify([mode, content]) : this.submissionKeys.get(requestId) ?? requestId
          const id = requestId ?? (this.uncertain?.inputKey === key ? this.uncertain.id : randomUUID() as RpcId)
          const action = this.admissions.then(() => this.admit({ ...payload, requestId: id }, key, source, signal))
          this.admissions = action.then(() => {}, () => {})
          result = await action
        } else result = (await this.api.sessions.prompt(payload, signal)).result
      } else if (this.address.mode === 'one-shot') {
        result = {
          ok: false,
          error: {
            code: 'subagent-not-resumable',
            message: 'one-shot subagent conversations are read-only',
            details: { childSessionId: this.address.childSessionId },
          },
        }
      } else if (content.some(part => part.type === 'document')) {
        result = {
          ok: false,
          error: new RemoteError(
            'subagent/attachment-invalid',
            'subagent continuation does not accept documents',
            { reason: 'SUBAGENT_FILE_UNSUPPORTED' },
          ),
        }
      } else {
        // The preceding branch rejects document parts before the narrower
        // subagent wire type is used; this array is not filtered or reordered.
        const inputKey = requestId === undefined ? JSON.stringify([mode, content]) : this.submissionKeys.get(requestId) ?? requestId
        const id = requestId ?? (this.uncertain?.inputKey === inputKey ? this.uncertain.id : randomUUID() as RpcId)
        childAttempt = { id, inputKey }
        const routed = await this.remote.subagents.prompt({
          requestId: String(id) as SubagentPromptRequestId,
          parentSessionId: this.address.parentSessionId,
          childSessionId: this.address.childSessionId,
          mode: 'continuable',
          delivery: mode,
          content: content as Exclude<PromptContentPart, { readonly type: 'document' }>[],
          clientTimeZone: resolvedClientTimeZone(),
        }, signal)
        result = routed.ok ? { ok: true, value: { accepted: true } } : routed
      }
    } catch (error) {
      result = transportError(error)
    }
    if (childAttempt !== undefined) {
      if (!result.ok && (result.error.code === 'gateway/internal' || result.error.code === 'gateway/cancelled'
        || result.error.code === 'internal')) {
        this.uncertain = childAttempt
      } else if (this.uncertain?.id === childAttempt.id) {
        this.uncertain = undefined
      }
    }
    if (requestId !== undefined) this.submissionKeys.delete(requestId)
    if (!result.ok) {
      if (requestId !== undefined) this.retireFailedSubmission(requestId)
      this.promptError = { op: 'send', error: result.error }
      this.notifier.markDirty()
      return result
    }
    // Acceptance only means the Host admitted a turn. The pre-step pipeline
    // may still reject or empty it, so blankness changes when a visible event
    // actually arrives rather than at the RPC response.
    this.beginLiveHistory()
    return result
  }

  private async admit(
    payload: RequestPayload<'session.prompt'>,
    inputKey: string,
    source: PromptAdmission | undefined,
    callerSignal?: AbortSignal,
  ): Promise<RpcResult<{ accepted: true }>> {
    const echoId = payload.requestId
    if (!echoId || !source) throw new Error('Cannot confirm this submission’s original account and Runtime')
    const lifetime = this.lifetime.signal
    const signal = callerSignal === undefined ? lifetime : AbortSignal.any([lifetime, callerSignal])
    const namespace = source.recoveryKey(this.sessionId)
    const rescueScope = 'rescueScope' in source ? source.rescueScope : undefined
    const managed = 'rescueScope' in source ? undefined : source
    const automatic = payload.mode === 'queue' && managed !== undefined && managed.receiptNode !== null
    const verify = (active: AbortSignal): boolean => {
      active.throwIfAborted()
      let current: PromptAdmission | undefined
      try { current = this.options.admission?.() }
      catch (error) { if (!(error instanceof PromptTargetUnverified)) throw error }
      if (current === undefined) return false
      if (current.recoveryKey(this.sessionId) !== namespace || current.receiptNode !== source.receiptNode
        || ('rescueScope' in current ? current.rescueScope : undefined) !== rescueScope) {
        throw new Error('The message account, computer or Runtime changed.')
      }
      return true
    }
    if (!verify(signal)) throw new PromptTargetUnverified('Cannot verify the original account and Runtime for this draft.')
    if (this.recovery && (this.recovery.key !== namespace || this.recovery.rescueScope !== rescueScope)) {
      throw new Error('This draft belongs to another account or Runtime.')
    }
    const staged = this.stagedReceipt
    this.stagedReceipt = undefined
    if (staged) {
      if (!this.recovery && staged.journal.key === namespace && staged.node === source.receiptNode
        && staged.journal.rescueScope === rescueScope) this.recovery = staged.journal
      else staged.journal.close()
    }
    const recovery = this.recovery ??= new PromptRecovery(namespace, source.receiptHandoffTimeoutMs, rescueScope)
    const prior = await recovery.pending(source.receiptNode, signal)
    const status = async (requestId: RpcId, proof: string, active: AbortSignal) => {
      if (!verify(active)) return undefined
      let response: Awaited<ReturnType<PromptAdmission['status']>>['result']
      try { response = (await source.status({ sessionId: this.sessionId, requestId, confirmInput: true }, active, automatic)).result }
      catch (error) {
        active.throwIfAborted()
        if (automatic && managed.isPromptConnectionPending(error)) return undefined
        throw error
      }
      const verified = verify(active)
      if (!response.ok) return automatic && response.error.code === 'prompt-durability-unavailable' ? undefined : response
      if (!verified) return undefined
      if (response.value.state === 'accepted' && response.value.inputProof !== proof) {
        throw new Error('The Runtime could not confirm this exact input. The draft is still available.')
      }
      return response
    }
    const confirmed = (id: RpcId) => {
      recovery.clear(id)
      this.uncertain = undefined
    }
    const unconfirmed = (): RpcResult<{ accepted: true }> => ({ ok: false, error: {
      code: 'prompt-durability-unavailable', message: 'Message receipt is unconfirmed', details: { sessionId: this.sessionId },
    } })
    let id = echoId
    let replaying = false
    if (prior) {
      const { clientTimeZone: _currentZone, ...input } = payload
      const original: RequestPayload<'session.prompt'> = prior.zone === null ? input : { ...input, clientTimeZone: prior.zone }
      const matches = promptInputProof(prior.id, original) === prior.proof
      const receipt = automatic
        ? await managed.recoverPrompt(signal, active => status(prior.id, prior.proof, active))
        : await status(prior.id, prior.proof, signal)
      if (receipt === undefined) return unconfirmed()
      if (!receipt.ok) return receipt
      if (receipt.value.state === 'accepted') {
        confirmed(prior.id)
        if (matches) {
          this.finishSubmission(echoId, { reason: 'observed', attachments: [] })
          return { ok: true, value: { accepted: true } }
        }
        throw new Error('The previous message was received. Your current draft is different. Review it and send again.')
      } else {
        if (!matches) throw new Error('The prior input is still unconfirmed. Keep the draft and retry the original message.')
        id = prior.id
        payload = original
        replaying = true
      }
    }

    if (!verify(signal)) return unconfirmed()
    const proof = promptInputProof(id, payload)
    const send = async (active: AbortSignal, replay: boolean, afterReconnect = false) => {
      if (!verify(active)) return undefined
      recovery.save(id, proof, payload.clientTimeZone, source.receiptNode)
      let received: RpcResult<{ accepted: true }>
      const input = { ...payload, requestId: id }
      try {
        const response = await (afterReconnect && 'replayPrompt' in source
          ? source.replayPrompt(input, active)
          : source.sessions.prompt(input, active))
        received = response.result
      }
      catch (error) {
        active.throwIfAborted()
        if ('rescueScope' in source) {
          // Separately bundled clients may have their own ApiTransportError constructor.
          const stale = error instanceof Error && error.name === 'ApiTransportError'
            && 'status' in error && error.status === 403
            && 'rescuePromptNotDispatched' in error && error.rescuePromptNotDispatched === true
          // Refusing this attempt cannot settle an earlier ambiguous submission.
          if (stale || error instanceof ApiTransportError && error.status === 413) {
            if (!replay && verify(active)) confirmed(id)
            throw error
          }
          return undefined
        }
        if (source.isPromptConnectionPending(error)) return undefined
        throw error
      }
      const verified = verify(active)
      if (received.ok) {
        if (!verified) return undefined
        confirmed(id)
        if (id !== echoId) this.finishSubmission(echoId, { reason: 'observed', attachments: [] })
        else this.markSubmissionReceived(echoId)
        return received
      }
      if ('rescueScope' in source && (received.error.code === 'internal' || received.error.code === 'cancelled')) return undefined
      if (received.error.code !== 'prompt-durability-unavailable') {
        // A refused replay cannot disprove an earlier in-flight submission.
        if (!replay && verified) confirmed(id)
        return received
      }
      return undefined
    }
    const received = await send(signal, replaying)
    if (received !== undefined) return received
    this.uncertain = { id, inputKey }
    const reconcile = async (active: AbortSignal): Promise<RpcResult<{ accepted: true }> | undefined> => {
      const receipt = await status(id, proof, active)
      if (receipt === undefined || !receipt.ok) return receipt
      if (receipt.value.state === 'accepted') {
        confirmed(id)
        this.finishSubmission(echoId, { reason: 'observed', attachments: [] })
        return { ok: true, value: { accepted: true } }
      }
      return automatic ? send(active, true, true) : undefined
    }
    const settled = automatic ? await managed.recoverPrompt(signal, reconcile) : await reconcile(signal)
    return settled ?? unconfirmed()
  }

  /**
   * Resolve one image referenced by this session into browser-consumable bytes.
   * @param attachmentId - opaque id found in the folded session log.
   * @returns the authenticated reference and decoded bytes.
   */
  async readAttachment(
    attachmentId: AttachmentIdType,
  ): Promise<RpcResult<{ attachment: ImageAttachmentRef; data: Uint8Array }>> {
    try {
      const result = (await this.api.sessions.attachment({
        sessionId: this.sessionId,
        attachmentId,
      })).result
      if (!result.ok) return result
      const binary = atob(result.value.data)
      const data = Uint8Array.from(binary, char => char.charCodeAt(0))
      return { ok: true, value: { attachment: result.value.attachment, data } }
    } catch (error) {
      return transportError(error)
    }
  }

  /** Apply one operation to a still-pending queue occurrence. */
  async updateQueue(itemId: MessageId, action: QueueAction): Promise<RpcResult<{ accepted: true }>> {
    try {
      return (await this.api.sessions.updateQueue({ sessionId: this.sessionId, itemId, action })).result
    } catch (error) {
      return transportError(error)
    }
  }

  /**
   * Stop the active turn while the Host preserves pending inbox work; failures
   * land in promptError (same error-strip display slot). A continuable
   * subagent address routes through `subagents/interruptByParent`, whose durable
   * parent-address authority works without a live parent Agent; a one-shot
   * address stays uncancellable (the UI offers no stop action, so this arm is
   * defensive).
   * @returns the cancel result.
   */
  async cancel(): Promise<RpcResult<{ accepted: true }> | RemoteResult<{ accepted: true }>> {
    const address = this.address
    if (address !== undefined && address.mode === 'one-shot') {
      const result: RpcResult<{ accepted: true }> = {
        ok: false,
        error: {
          code: 'subagent-delivery-unavailable',
          message: 'subagent activation cancellation is unavailable',
          details: { childSessionId: address.childSessionId },
        },
      }
      this.promptError = { op: 'stop', error: result.error }
      this.notifier.markDirty()
      return result
    }
    let result: RpcResult<{ accepted: true }> | RemoteResult<{ accepted: true }>
    try {
      result = address !== undefined
        ? await this.remote.subagents.interruptByParent(
          address.childSessionId,
          address.parentSessionId,
          'continuable',
        )
        : (await this.api.sessions.cancel({ sessionId: this.sessionId })).result
    } catch (error) {
      result = transportError(error)
    }
    if (!result.ok) {
      this.promptError = { op: 'stop', error: result.error }
      this.notifier.markDirty()
    }
    return result
  }

  /**
   * Rename: contract session.rename 1:1. On success settle the 'title'
   * projection cell from the response's `{title, seq}` under the store's
   * higher-seq-wins rule (the push frame arriving later is a no-op replay),
   * so the list row and any useProjection('title') reader update without
   * waiting for the mux frame.
   * @param title - raw title text (the host normalizes acceptance).
   * @param options - reserve space for a generated fork number during normalization.
   * @returns the rename result (normalized accepted title + title event seq).
   */
  async rename(title: string, options?: { preserveForkNumber?: boolean }): Promise<RpcResult<{ title: string; seq: number }>> {
    const preview = title.trim().replace(/\s+/g, ' ')
    const rollback = preview === '' ? undefined : this.projections.setOptimistic('title', preview)
    try {
      const { result } = await this.api.sessions.rename({ ...options, sessionId: this.sessionId, title })
      if (result.ok) this.projections.apply('title', result.value.title, result.value.seq)
      return result
    } catch (error) {
      return transportError(error)
    } finally {
      rollback?.()
    }
  }

  /**
   * Execute one slash-command line against this session's agent — pure
   * admission semantics (the host executor durably logs the lifecycle;
   * outcomes render as flow nodes, never as a response echo).
   * @param line - the full command line, leading slash included.
   * @returns the admission result, or the error branch on transport failure.
   */
  async command(line: string): Promise<RemoteResult<{ matched: boolean }>> {
    const result = await this.remote.commands.execute(this.sessionId, line, [])
    if (!result.ok) return result
    return { ok: true, value: { matched: result.value !== undefined } }
  }

  /** Open a retained tail once and keep subsequent frames continuous with that tail.
   * @param prepared - authenticated history from the same Runtime and Session, or its cancellable reader.
   * @returns after the initial tail is available or its failure is recorded.
   */
  open(prepared?: Awaited<ReturnType<IApiClient['sessions']['history']>>
    | ((signal: AbortSignal) => ReturnType<IApiClient['sessions']['history']>)): Promise<void> {
    if (this.openState === 'open') return Promise.resolve()
    if (this.openPromise !== null) return this.openPromise
    let inflightPrefetch: Promise<Awaited<ReturnType<IApiClient['sessions']['history']>> | undefined> | undefined
    if (prepared === undefined && this.address === undefined) {
      const warm = this.options.consumeWarmTail?.()
      if (warm?.kind === 'snapshot' && (this.subscribedLastSeq === null || this.subscribedLastSeq >= (warm.snapshot.tailSeq ?? -1))) {
        this.installWarmTail(warm.snapshot)
        return Promise.resolve()
      }
      if (warm?.kind === 'inflight') inflightPrefetch = warm.promise
    }
    const promise = this.doOpen(this.openGeneration, prepared, inflightPrefetch).finally(() => {
      // Identity-guarded: a superseded open must not null out the promise resync just started.
      if (this.openPromise === promise) this.openPromise = null
      if (this.preparedOpen === promise) this.preparedOpen = null
    })
    this.openPromise = promise
    if (prepared !== undefined) this.preparedOpen = promise
    return promise
  }

  /**
   * Capture the initial tail and, during a live turn, its bounded automatic prefix.
   * User-directed pages do not extend the warm window.
   * @returns bounded tail snapshot, or undefined when the Session is not cacheable.
   */
  captureWarmTail(): WarmTailSnapshot | undefined {
    if (this.openState !== 'open' || this.removed || this.address !== undefined || this.unverifiedWarmSeq !== undefined) return undefined
    const excess = this.events.at(-MAX_WARM_TAIL_EVENTS - 1)
    const retainRecent = this.running || this.historyContext !== undefined
    const cutSeq = retainRecent && this.warmBaseSeq !== null && (excess === undefined || excess.seq < this.warmBaseSeq)
      ? this.warmBaseSeq : this.initialTailBaseSeq
    const entries: HistoryEntry[] = []
    let trimmedOlder = false
    for (let index = 0; index < this.events.length; index++) {
      const event = this.events[index]
      if (event === undefined) continue
      if (cutSeq !== null && event.seq < cutSeq) {
        trimmedOlder = true
        continue
      }
      const view = this.views[index]
      if (entries.length >= MAX_WARM_TAIL_EVENTS) return undefined
      entries.push(view === undefined ? { event } : { event, view })
    }
    const omittedSpans = cutSeq === null
      ? [...this.omittedSpans]
      : this.omittedSpans.filter(span => span.endSeq >= cutSeq)
    if (cutSeq !== null && omittedSpans.length < this.omittedSpans.length) trimmedOlder = true
    const tailSeq = this.windowTailSeq()
    const stale = this.liveBuffer.length > 0
      || this.stitching
      || this.pendingStreamBaseline !== undefined
      || (this.subscribedLastSeq !== null && this.subscribedLastSeq > (tailSeq ?? -1))
    const historyNavigation = !stale
      && this.historyNavigation.state === 'ready'
      && (this.running || this.historyNavigation.asOfSeq >= (tailSeq ?? -1))
      ? this.historyNavigation
      : undefined
    return {
      entries,
      hasMore: this.hasMore || trimmedOlder,
      omittedSpans,
      historyDetail: this.historyDetail,
      ...(retainRecent ? { liveHistory: {
        pages: this.liveHistoryPages, bytes: this.liveHistoryBytes,
        ...(cutSeq !== this.initialTailBaseSeq && this.initialTailBaseSeq !== null ? { initialBase: this.initialTailBaseSeq } : {}),
        ...(stale ? {} : { context: this.historyContext }),
      } } : {}),
      ...(this.lastExecutionRestriction === undefined ? {} : { executionRestriction: this.lastExecutionRestriction }),
      ...(historyNavigation === undefined ? {} : { historyNavigation }),
      tailSeq,
      stale,
    }
  }

  /** Pull one earlier page, preserving the current window when a retry is needed. */
  async loadOlder(): Promise<void> {
    if (this.openState !== 'open' || !this.hasMore || this.loadingOlder) return
    await this.readEarlier(this.baseSeq - 1)
  }

  /**
   * Move toward a durable turn start. A turn starting mid-jump tightens its remaining
   * budget. A pending gap repair takes priority after the current page.
   * @param targetSeq - the marker's durable turn-start sequence.
   * @returns true when the target sequence is now inside the resident window.
   */
  async loadHistoryUntil(targetSeq: number): Promise<boolean> {
    if (!Number.isSafeInteger(targetSeq) || targetSeq < 0) return false
    if (this.openState !== 'open') await this.open()
    if (this.openState !== 'open') return false
    if (this.windowContains(targetSeq)) return true
    if (!this.hasMore) return false
    const generation = this.openGeneration
    this.cancelLiveHistory()
    await this.readEarlier(targetSeq)
    return generation === this.openGeneration && this.windowContains(targetSeq)
  }

  /**
   * Download omitted historical chunks for the installed window. Idempotent
   * once `historyDetail` is `'full'`.
   * @returns when fill settles or is already complete. Loss of access withdraws the window.
   */
  async ensureHistoryDetail(): Promise<void> {
    if (this.historyDetail === 'full') return
    if (this.fillPromise !== null) return this.fillPromise
    if (this.openState !== 'open') await this.open()
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- another caller can start the fill while open() yields.
    if (this.fillPromise !== null) return this.fillPromise
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- open() can settle the mutable detail state while awaited.
    if (this.historyDetail !== 'conversation' && this.historyDetail !== 'filling') return
    const generation = this.openGeneration
    const promise = this.enqueueHistoryOperation(async (signal) => {
      // The operation may have waited behind an older page. Do not start a
      // detail fill after the owning Session scope has been disposed or
      // superseded during that wait.
      if (generation !== this.openGeneration || this.openState !== 'open') return
      await this.fillHistoryDetail(signal)
    }, false)
    this.fillPromise = promise
    try {
      await promise
    } finally {
      if (this.fillPromise === promise) this.fillPromise = null
    }
  }

  /** Reconnect catch-up (manager calls this on onConnected for instances that were opened).
   *  An open window survives the connection generation: durable events never change, so the
   *  resident rows (including retained live-history pages and the reader's position) stay and
   *  only the events the dead stream missed are merged from one tail read; an in-flight page
   *  request is still valid history, so the open generation is not bumped. A window still
   *  loading or in error is reset and reopened: that history request rode the dead connection
   *  and must not settle the fresh generation into 'error'. Pending waits always clear for the
   *  baseline replay.
   * @param firstConnection - no previous stream or disconnect occurred for this Runtime.
   */
  async resync(firstConnection = false): Promise<void> {
    if (firstConnection && this.preparedOpen !== null && this.openPromise === this.preparedOpen) {
      const generation = this.openGeneration
      await this.preparedOpen
      if (generation !== this.openGeneration) return
    }
    // An authenticated HTTP tail can precede the first mux handshake. Its subscribed watermark still repairs any missing events.
    if (firstConnection && this.openState === 'open' && this.openedFromPreparedTail) return
    this.openedFromPreparedTail = false
    // The queue mirror is NOT cleared here: onConnected (which drives resync)
    // races the mux frames — the fresh generation's baseline may have landed
    // already, and the host never resends it. The mirror re-baselines on the
    // session/subscribed frame instead (same stream as the queue snapshot
    // that follows it, so ordering is guaranteed).
    if (this.openState === 'cold') return // never opened: no window to rebuild (doOpen flips to 'loading' synchronously, so cold implies no in-flight open)
    if (this.openState === 'open') {
      this.clearRepairRetry()
      if (this.muxRecovery !== undefined && !this.muxRecovery.signal.aborted && this.subscribedLastSeq !== null) {
        if (this.subscribedLastSeq > (this.windowTailSeq() ?? -1)) await this.repairGap(this.subscribedLastSeq)
        return
      }
      this.muxRecovery = undefined
      // Superseded, not settled: the baseline replay re-sends still-pending requested frames verbatim
      // (same rpcId), re-minting fresh waits; a stale reference's respond() still reaches the host.
      this.pending.clear()
      this.pendingRev++
      this.subscribedLastSeq = null
      this.notifier.markDirty()
      await this.repairGap()
      return
    }
    this.resetOpenWindow()
    if (this.historyDetail !== 'conversation') this.historyDetail = 'full'
    this.fillPromise = null
    // Superseded, not settled: the baseline replay re-sends still-pending requested frames verbatim
    // (same rpcId), re-minting fresh waits; a stale reference's respond() still reaches the host.
    this.pending.clear()
    this.pendingRev++
    this.subscribedLastSeq = null
    this.liveBuffer = []
    this.historyWindowMode = 'tail'
    this.notifier.markDirty()
    await this.open()
  }

  /**
   * Refresh projections after the host's registered projection set changes,
   * without resetting pending interactions or conversation rows.
   * @returns resolves after the fresh tail baseline lands, or immediately when no open read is active.
   */
  refreshProjections(): Promise<void> {
    this.projections.invalidateBaseline()
    if (this.openState === 'loading') {
      this.projectionRefreshPending = true
      return Promise.resolve()
    }
    if (this.openState !== 'open') return Promise.resolve()
    return this.repairGap()
  }

  /** Adopt an authenticated subscription for an already displayed root window.
   * @param lastSeq - durable cursor from the replacement Host.
   * @param signal - the replacement Mux generation's lifetime.
   * @param history - exact-node prepared tail reader.
   * @returns whether this window can consume its Mux baseline before Host metadata is ready.
   */
  beginMuxRecovery(lastSeq: number, signal: AbortSignal, history: IApiClient['sessions']['history']): boolean {
    if (this.openState !== 'open' || !this.stageActive || this.address !== undefined || signal.aborted) return false
    if (lastSeq < (this.windowTailSeq() ?? -1)) return false
    if (this.muxRecovery?.signal === signal) return true
    this.muxRecovery = { signal, history }
    this.liveBuffer = []
    this.pending.clear()
    this.pendingRev++
    this.notifier.markDirty()
    return true
  }

  /**
   * Check whether a follow-up frame belongs to the open window's active recovery subscription.
   * @param signal - the Mux generation delivering the frame.
   * @returns whether the window has accepted recovery from that still-live generation.
   */
  followsResumedMux(signal: AbortSignal): boolean {
    return this.openState === 'open' && this.address === undefined && this.muxRecovery?.signal === signal && !signal.aborted
  }

  // ---- Subscription API (useSyncExternalStore direct wiring) ----

  /**
   * uSES subscription entry.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    return this.notifier.subscribe(listener)
  }

  /**
   * Cached conversation snapshot (rebuilt lazily when dirty with no listeners).
   * @returns the cached reference (stable until the next flush).
   */
  getSnapshot(): ConversationSnapshot {
    this.notifier.ensureFresh()
    return this.snapshotCache
  }

  // ---- Manager-only entry points (@internal; never called by the UI) ----

  /**
   * Mux frame arrival (the dispatch switch).
   * @param rpcId - the frame envelope id (the respond backfill key for requested frames).
   * @param frame - the routed frame.
   */
  handleMuxEnvelope(rpcId: RpcId, frame: MuxFrame): void {
    if (this.historyAccessDenied && (frame.type === 'session/queue' || frame.type === 'session/event'
      || frame.type === 'session/assistant-stream' || frame.type === 'session/subscribed')) return
    switch (frame.type) {
      case 'session/event': {
        if (frame.event.type === 'turn/start') this.projections.observeTime(frame.event.time)
        this.acceptLiveEvent(frame.event, frame.view)
        return
      }
      case 'session/assistant-stream': {
        this.acceptStreamFrame(frame.frame)
        return
      }
      case 'session/queue': {
        this.queueMirror.replace(frame.items)
        this.observeSubmissionQueue(frame.items, this.windowTailSeq() ?? 0)
        // Queue baselines ride the stream's per-turn cadence; publish on the
        // frame channel like other hot producers instead of per-envelope
        // microtask flushes.
        this.notifier.markFrameDirty()
        return
      }
      case 'session/subscribed': {
        if (frame.serverNow !== undefined) {
          this.projections.observeTime(frame.serverNow)
          this.notifier.markDirty()
        }
        this.subscribedLastSeq = frame.lastSeq
        this.pendingStreamBaseline = frame.assistantStream
        // New mux-generation baseline: the host pushes this session's queue
        // snapshot AFTER the subscribed frame on the same stream, so the
        // stale mirror clears here — race-free against onConnected/resync
        // timing (clearing there could wipe a baseline that already landed).
        const inbox = this.projections.values().queuedInbox
        if (inbox !== undefined) {
          this.queueMirror.replace(inbox)
          this.notifier.markDirty()
        } else if (this.queueMirror.reset()) this.notifier.markDirty()
        // A baseline past the open window's tail means events landed while no
        // stream was attached; an idle session would otherwise show them only
        // after its next live event exposes the gap.
        if (this.openState === 'open') {
          const tailSeq = this.windowTailSeq()
          if ((tailSeq !== null || this.openedFromPreparedTail || this.muxRecovery?.signal.aborted === false)
            && (frame.lastSeq > (tailSeq ?? -1) || this.unverifiedWarmSeq !== undefined && frame.lastSeq < this.unverifiedWarmSeq)) {
            void this.repairGap(frame.lastSeq)
          }
          else if (frame.lastSeq <= (tailSeq ?? -1) && this.liveBuffer.length === 0) this.publishPendingStreamBaseline()
        }
        return
      }
      case 'approval/requested': {
        // A 'none' carrier never receives this frame from the Host; dropping it
        // here is defense in depth so no answerable object can be minted.
        if (this.api.interactions === 'none') return
        const { type: _type, sessionId: _sid, ...payload } = frame
        this.mint(new PendingWait('approval', rpcId, this.sessionId, payload, m => this.api.respond(m)))
        this.notifier.markDirty()
        return
      }
      case 'approval/resolved': {
        for (const item of this.pending.values()) {
          if (item.kind === 'approval' && item.payload.approvalId === frame.approvalId) this.settle(item)
        }
        this.notifier.markDirty()
        return
      }
      case 'question/requested': {
        // Same 'none' guard as approval/requested above.
        if (this.api.interactions === 'none') return
        const { type: _type, sessionId: _sid, ...payload } = frame
        this.mint(new PendingWait('question', rpcId, this.sessionId, payload, m => this.api.respond(m)))
        this.notifier.markDirty()
        return
      }
      case 'question/resolved': {
        const item = this.pending.get(`q:${frame.questionRpcId}`)
        if (item !== undefined) this.settle(item)
        this.notifier.markDirty()
        return
      }
      default:
        return // stream/error never reaches Session (Controller converges it); unknown frames ignored (documented default)
    }
  }

  /**
   * Running-bit relay from the host stream (list entry and snapshot stay consistent).
   * @param running - the new running state.
   */
  handleRunning(running: boolean): void {
    if (running) this.firstPromptPendingTurn = false
    if (this.running === running) return
    this.running = running
    if (running) this.beginLiveHistory()
    else {
      this.cancelLiveHistory()
      this.scheduleHistoryNavigationRefresh()
    }
    this.notifier.markDirty()
  }

  /**
   * Install or clear the catalog-discovered transport address. A changed
   * address rebuilds an already-open window through its new history route.
   * @param address - direct parent/child address, or undefined for ordinary transport.
   * @param parentAvailable - latest exact-parent availability hint.
   */
  configureSubagent(address: SubagentAddress | undefined, parentAvailable = false): void {
    const same = this.address?.parentSessionId === address?.parentSessionId
      && this.address?.childSessionId === address?.childSessionId
      && this.address?.mode === address?.mode
    this.address = address
    this.parentAvailable = parentAvailable
    if (!same && this.openState !== 'cold') void this.resync()
    else this.notifier.markDirty()
  }

  /**
   * Update only the parent availability hint from a catalog refresh.
   * @param available - whether the exact direct parent is live.
   */
  handleSubagentParentAvailable(available: boolean): void {
    if (this.parentAvailable === available) return
    this.parentAvailable = available
    this.notifier.markDirty()
  }

  /**
   * Blank-bit relay from the authoritative summary source (list baseline and
   * the session-added frame). A stale true cannot re-blank after a visible
   * conversation event has been observed locally.
   * @param blank - the summary's derived no-visible-content bit.
   */
  handleBlank(blank: boolean): void {
    if (!blank) this.conversationContentObserved = true
    if (blank === this.blankBit) return
    if (blank && this.conversationContentObserved) return
    this.blankBit = blank
    this.notifier.markDirty()
  }

  /** host/session-removed relay: flag the snapshot (instance survives — resident-instance rule). */
  handleRemoved(): void {
    this.removed = true
    this.notifier.markDirty()
  }

  /**
   * host/agent-error relay: the only outlet for live failures with no turn position.
   * @param message - the stringified error.
   */
  handleAgentError(message: string): void {
    this.lastAgentError = message
    this.notifier.markDirty()
  }

  /** Stop in-flight history work and release submission observers for this scope. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearRepairRetry()
    this.stagedReceipt?.journal.close()
    this.stagedReceipt = undefined
    this.recovery?.close()
    this.lifetime.abort(new Error('session disposed'))
    this.disposeInboxProjection()
    this.disposeTurnProjection()
    this.openGeneration++
    this.historyAbortController?.abort(new Error('session disposed'))
    this.historyAbortController = null
    this.resetHistoryNavigation()
    this.unverifiedWarmSeq = undefined
    this.cancelLiveHistory()
    this.openPromise = null
    this.fillPromise = null
    const failures: unknown[] = []
    for (const [requestId, settlement] of [...this.submissionSettlements]) {
      settlement.retirement?.cancel?.()
      const attachments = settlement.retirement?.attachments ?? settlement.admitted
      try {
        this.finishSubmission(requestId, attachments === undefined ? { reason: 'failed' } : { reason: 'observed', attachments })
      } catch (error) { failures.push(error) }
    }
    this.notifier.dispose()
    if (failures.length) throw new AggregateError(failures, 'Failed to release Session submissions')
  }

  /** Rebuild the current window after a low-frequency Definition or view registration change. */
  rebuildConversationRegistry(): void {
    this.scheduleConversation(this.conversation.rebuildRegistry())
  }

  // ---- Private ----

  /** Drop every open-window field back to its pre-open baseline before a fresh open or stage exit. */
  private resetOpenWindow(): void {
    this.openGeneration++
    this.historyAbortController?.abort()
    this.historyAbortController = null
    this.resetHistoryNavigation()
    this.unverifiedWarmSeq = undefined
    this.cancelLiveHistory()
    this.historyOperation = null
    this.loadingOlder = false
    this.historyLoadFailed = false
    this.historyContext = undefined
    this.repairPromise = null
    this.clearRepairRetry()
    this.receiptRecoveryPromise = null
    this.projectionRefreshPending = false
    this.stitching = false
    this.openPromise = null
    this.openState = 'cold'
    this.openError = null
    this.events = []
    this.views = []
    this.omittedSpans = []
    this.baseSeq = 0
    this.eventSource.replace([], false)
  }

  /** A rejected history read also invalidates delayed data frames until a fresh open. */
  get historyAccessDenied(): boolean {
    return this.openError !== null && deniesHistory(this.openError)
  }

  /** Apply a current generation's authoritative read refusal to all history views, buffered frames and cached tails. */
  private withdrawInaccessibleHistory(error: RpcError): boolean {
    if (!deniesHistory(error)) return false
    this.resetOpenWindow()
    this.liveBuffer = []
    this.subscribedLastSeq = null
    this.muxRecovery = undefined
    this.pendingStreamBaseline = undefined
    this.stagedViews.clear()
    this.assistantStream.replace([])
    this.queueMirror.reset()
    this.projections.withdraw()
    this.conversation.replaceWindow([], false)
    this.fillPromise = null
    this.historyDetail = 'conversation'
    this.historyWindowMode = 'tail'
    this.hasMore = false
    this.openState = 'error'
    this.openError = error
    this.notifier.markDirty()
    this.options.onWarmTailWithdrawn?.()
    return true
  }

  /** Requested-frame arrival: the wait enters the pending map under its own key. */
  private mint(wait: PendingInteraction): void {
    this.pending.set(wait.key, wait)
    this.pendingRev++
  }

  /** Authoritative resolved-frame settlement: mark, then drop from the pending map. */
  private settle(wait: PendingInteraction): void {
    wait.markSettled()
    this.pending.delete(wait.key)
    this.pendingRev++
  }

  /**
   * Publish one plugin-owned interaction carrier into the pending feed.
   * Republishing a key replaces the earlier entry; the returned disposer
   * withdraws only the entry it installed.
   * @param entry - the publisher's carrier; `key` must not collide with a wire wait.
   * @returns withdrawal for the publisher's hide/dispose path.
   */
  publishInteraction(entry: SessionPublishedInteraction): () => void {
    this.publishedPending.set(entry.key, entry)
    this.pendingRev++
    this.notifier.markDirty()
    return () => {
      if (this.publishedPending.get(entry.key) !== entry) return
      this.publishedPending.delete(entry.key)
      this.pendingRev++
      this.notifier.markDirty()
    }
  }

  /** Schedule the first index read after the initial history page has painted. */
  private scheduleHistoryNavigationRead(): void {
    if (this.address !== undefined || !this.stageActive || this.openState !== 'open') return
    queueMicrotask(() => {
      if (this.address === undefined && this.stageActive && this.openState === 'open') {
        this.beginHistoryNavigation()
      }
    })
  }

  /** Coalesce live turn completions into one bounded index refresh. */
  private scheduleHistoryNavigationRefresh(): void {
    if (this.address !== undefined || !this.stageActive || this.openState !== 'open') return
    if (this.historyNavigationRefreshTimer !== null) return
    this.historyNavigationRefreshTimer = setTimeout(() => {
      this.historyNavigationRefreshTimer = null
      if (this.historyNavigationPromise !== null) this.historyNavigationRefreshPending = true
      else this.beginHistoryNavigation()
    }, HISTORY_INDEX_REFRESH_DELAY_MS)
  }

  /** Start one generation-scoped index request without delaying history open. */
  private beginHistoryNavigation(): void {
    if (this.address !== undefined || !this.stageActive || this.openState !== 'open') return
    if (this.historyNavigationPromise !== null) return
    const generation = this.openGeneration
    const controller = new AbortController()
    this.historyNavigationAbortController = controller
    this.updateHistoryNavigation({ state: 'loading', error: null })
    const operation = (async (): Promise<void> => {
      try {
        const response = await this.api.sessions.historyIndex(
          { sessionId: this.sessionId, maxItems: 2_000 },
          controller.signal,
        )
        if (controller.signal.aborted || generation !== this.openGeneration || this.openState !== 'open') return
        if (!response.result.ok) {
          if (!this.withdrawInaccessibleHistory(response.result.error)) {
            this.updateHistoryNavigation({ state: 'error', error: response.result.error })
          }
          return
        }
        const value = response.result.value
        if (value.asOfSeq < this.historyNavigation.asOfSeq) {
          this.updateHistoryNavigation({ state: 'ready' })
          return
        }
        this.updateHistoryNavigation({
          state: 'ready',
          asOfSeq: value.asOfSeq,
          totalTurns: value.totalTurns,
          items: value.items,
          truncated: value.truncated,
          error: null,
        })
      } catch (error: unknown) {
        if (controller.signal.aborted || generation !== this.openGeneration || this.openState !== 'open') return
        const folded = transportError<never>(error)
        this.updateHistoryNavigation({ state: 'error', error: folded.ok ? null : folded.error })
      } finally {
        if (this.historyNavigationAbortController === controller) this.historyNavigationAbortController = null
      }
    })()
    this.historyNavigationPromise = operation
    void operation.finally(() => {
      if (this.historyNavigationPromise !== operation) return
      this.historyNavigationPromise = null
      if (this.historyNavigationRefreshPending) {
        this.historyNavigationRefreshPending = false
        if (this.historyNavigation.asOfSeq < (this.windowTailSeq() ?? -1)) this.beginHistoryNavigation()
      }
    }).catch(() => undefined)
  }

  /** Replace navigation metadata only when a field actually changed. */
  private updateHistoryNavigation(patch: Partial<HistoryNavigationSnapshot>): void {
    const next: HistoryNavigationSnapshot = { ...this.historyNavigation, ...patch }
    if (next.state === this.historyNavigation.state
      && next.asOfSeq === this.historyNavigation.asOfSeq
      && next.totalTurns === this.historyNavigation.totalTurns
      && next.items === this.historyNavigation.items
      && next.truncated === this.historyNavigation.truncated
      && next.error === this.historyNavigation.error) return
    this.historyNavigation = next
    this.notifier.markDirty()
  }

  /** Abort and forget navigation metadata owned by the current stage/generation. */
  private resetHistoryNavigation(): void {
    this.historyNavigationAbortController?.abort()
    this.historyNavigationAbortController = null
    this.historyNavigationPromise = null
    this.historyNavigationRefreshPending = false
    if (this.historyNavigationRefreshTimer !== null) {
      clearTimeout(this.historyNavigationRefreshTimer)
      this.historyNavigationRefreshTimer = null
    }
    this.historyNavigation = {
      state: 'idle',
      asOfSeq: -1,
      totalTurns: 0,
      items: [],
      truncated: false,
      error: null,
    }
  }

  /** Synchronously restore a warm tail page and trigger background SWR catch-up when stale. */
  private installWarmTail(snapshot: WarmTailSnapshot): void {
    this.openError = null
    this.historyDetail = snapshot.historyDetail
    this.unverifiedWarmSeq = snapshot.stale ? snapshot.tailSeq ?? -1 : undefined
    if (snapshot.executionRestriction === 'recovery-read-only') this.options.onRecoveryReadOnly?.()
    this.installWindow(
      [...snapshot.entries],
      snapshot.hasMore,
      snapshot.projections,
      snapshot.omittedSpans,
      snapshot.executionRestriction,
      snapshot.liveHistory,
    )
    this.openState = 'open'
    this.prepareEmptyReceipt()
    this.openedFromPreparedTail = false
    if (snapshot.historyNavigation !== undefined && !snapshot.stale) {
      this.updateHistoryNavigation(snapshot.historyNavigation)
    } else {
      this.scheduleHistoryNavigationRead()
    }
    const tailSeq = this.windowTailSeq()
    const needsRepair = snapshot.stale
      || (this.subscribedLastSeq !== null && this.subscribedLastSeq > (tailSeq ?? -1))
    if (needsRepair) void this.repairGap(this.subscribedLastSeq ?? Number.POSITIVE_INFINITY)
    else {
      this.recoverSubmissionReceipts()
      if (this.running) this.beginLiveHistory()
    }
    this.notifier.markDirty()
  }

  /** @param generation - openGeneration at launch; every await re-checks it and a stale pass
   *  drops all writes (resync superseded this open — its outcome belongs to a dead connection). */
  private async doOpen(
    generation: number,
    prepared: Parameters<Session['open']>[0],
    inflightPrefetch?: Promise<Awaited<ReturnType<IApiClient['sessions']['history']>> | undefined>,
  ): Promise<void> {
    this.openState = 'loading'
    this.openError = null
    this.notifier.markDirty()
    const controller = new AbortController()
    this.historyAbortController = controller
    try {
      const initial = typeof prepared === 'function' ? await prepared(controller.signal) : prepared
      let prefetched: Awaited<ReturnType<IApiClient['sessions']['history']>> | undefined
      if (initial === undefined && inflightPrefetch !== undefined) {
        const candidate = await inflightPrefetch
        if (generation !== this.openGeneration) return
        if (candidate !== undefined && candidate.result.ok) prefetched = candidate
      }
      const { result } = initial ?? prefetched ?? await this.history({ maxMessages: PAGE_MESSAGES }, controller.signal)
      if (generation !== this.openGeneration) return
      if (!result.ok) {
        if (this.withdrawInaccessibleHistory(result.error)) return
        this.openState = 'error'
        this.openError = result.error
        return
      }
      if (result.value.executionRestriction === 'recovery-read-only') this.options.onRecoveryReadOnly?.()
      this.installWindow(
        result.value.events,
        result.value.hasMore,
        result.value.projections,
        result.value.omittedSpans,
        result.value.executionRestriction,
      )
      // An uncovered live event can establish a gap even before a subscription baseline arrives.
      const tailSeq = this.windowTailSeq()
      if (this.liveBuffer.length !== 0 || (this.subscribedLastSeq !== null && (tailSeq !== null || prepared !== undefined)
        && this.subscribedLastSeq > (tailSeq ?? -1))) {
        const page = await this.fetchHistoryPage({ maxMessages: PAGE_MESSAGES }, controller.signal)
        if (generation !== this.openGeneration) return
        if (page !== undefined) {
          const base = logicalBaseSeq(page.entries.map(entry => entry.event), page.omittedSpans)
          if (base !== null && (tailSeq === null || base > tailSeq + 1)) {
            this.installWindow(page.entries, page.hasMore, page.projections, page.omittedSpans, this.lastExecutionRestriction)
          } else {
            this.mergeOverlappingTail(page, tailSeq, base)
          }
        }
      }
      this.openState = 'open'
      if (this.projectionRefreshPending) {
        this.projectionRefreshPending = false
        this.projections.invalidateBaseline()
        void this.repairGap()
      }
      this.prepareEmptyReceipt()
      this.openedFromPreparedTail = prepared !== undefined
      this.scheduleHistoryNavigationRead()
      this.recoverSubmissionReceipts()
      if (this.stageActive && this.running) this.beginLiveHistory()
    } catch (error) {
      if (generation !== this.openGeneration) return
      this.openState = 'error'
      const folded = transportError<never>(error)
      /* v8 ignore next -- the `? null` arm is unreachable: transportError always returns ok:false. */
      this.openError = folded.ok ? null : folded.error
    } finally {
      if (this.historyAbortController === controller) this.historyAbortController = null
      if (generation === this.openGeneration) this.notifier.markDirty()
    }
  }

  /** Install a fresh history window + stitch the liveBuffer (seq is the sole dedup key).
   *  This path is reserved for initial open, a reset resync, and a tail read that no longer
   *  touches the window; ordinary gap repair uses the merge path below. Stitching MUST NOT
   *  route through acceptLiveEvent: openState may still be 'loading' here (doOpen flips it
   *  after install), so recursing would push every buffered event straight back into
   *  liveBuffer where nothing ever drains it — a silent drop loop.
   *  A carried projections block seeds the value store (higher seq wins, so a stale
   *  baseline cannot overwrite a newer push frame); the window events themselves are
   *  never folded — the host is the only computation site. */
  private installWindow(
    entries: HistoryEntry[],
    hasMore: boolean,
    projections?: SessionProjectionsBlock,
    omittedSpans?: readonly HistoryOmittedSpan[],
    executionRestriction?: 'recovery-read-only',
    liveHistory?: WarmTailSnapshot['liveHistory'],
  ): void {
    this.events = entries.map(e => e.event)
    this.views = entries.map(e => e.view)
    this.omittedSpans = [...(omittedSpans ?? [])]
    const initialBase = logicalBaseSeq(this.events, this.omittedSpans)
    this.baseSeq = initialBase ?? 0
    this.initialTailBaseSeq = liveHistory?.initialBase ?? initialBase
    this.warmBaseSeq = initialBase
    this.historyLoadFailed = false
    this.historyContext = this.unverifiedWarmSeq === undefined ? liveHistory?.context ?? projections?.historyContext : undefined
    this.lastExecutionRestriction = executionRestriction
    this.hasMore = hasMore
    this.historyWindowMode = 'tail'
    this.liveHistoryPages = liveHistory?.pages ?? 0
    this.liveHistoryBytes = liveHistory?.bytes ?? 0
    const visible = this.events.findLast(hasConversationContent)
    if (visible !== undefined) this.markConversationContent(visible.seq)
    if (this.events.some(event => event.type === 'turn/start')) this.firstPromptPendingTurn = false
    for (const event of this.events) this.observeSubmissionEvent(event)
    const windowInputs = this.rebuildWindowInputs()
    this.conversation.replaceWindow(windowInputs, hasMore)
    this.eventSource.replace(windowInputs.map(input => sessionEventLikeEntry(input.event)), hasMore)
    if (projections !== undefined) {
      this.projections.seed(projections)
      // A new follow baseline replaces confirmed optimistic inputs with
      // Host-owned rows: identities the Host queue observed at or before the
      // baseline are accepted, not failed, even if their history sits outside
      // this window.
      const inbox = this.projections.values().queuedInbox
      if (inbox !== undefined) {
        this.observeSubmissionQueue(inbox, projections.asOfSeq)
        for (const [requestId, settlement] of this.submissionSettlements) {
          if (settlement.queueIndex !== undefined
            && (settlement.queueSeq ?? 0) <= projections.asOfSeq) {
            this.scheduleObservedRetirement(requestId, settlement.admitted ?? [])
          }
        }
      }
    }
    this.stitchLiveBuffer()
    this.notifier.markDirty()
  }

  /** Rebuild the stream fold over the durable spine and return its visible window as assembler inputs. */
  private rebuildWindowInputs(): ConversationEventInput[] {
    const bySeq = new Map<number, ToolEventView | undefined>()
    this.events.forEach((event, index) => bySeq.set(event.seq, this.views[index]))
    const baseline = (this.subscribedLastSeq ?? -1) <= (this.windowTailSeq() ?? -1) ? this.pendingStreamBaseline : undefined
    if (baseline !== undefined) this.pendingStreamBaseline = undefined
    this.stagedViews.clear()
    return this.assistantStream.replace(this.events, baseline).map(entry => ({
      event: entry.event,
      view: entry.event.type === 'assistant/live-chunk' ? undefined : bySeq.get(entry.event.seq),
    }))
  }

  /** Apply buffered frames up to the first durable gap, retaining arrival order for the remaining suffix. */
  private stitchLiveBuffer(): void {
    let consumed = 0
    for (const item of this.liveBuffer) {
      const tail = this.windowTailSeq()
      if ('frame' in item) {
        if (this.streamDurablePrefix(item.frame) > (tail ?? -1)) break
        this.publishPendingStreamBaseline()
        this.applyStreamFrame(item.frame)
      } else {
        if (tail !== null && item.event.seq > tail + 1) break
        this.appendLive(item.event, item.view)
      }
      consumed++
    }
    this.liveBuffer = this.liveBuffer.slice(consumed)
    this.publishPendingStreamBaseline()
  }

  /** Seq-guarded append shared by stitching and the open-state live path. */
  private appendLive(event: SessionEvent, view?: ToolEventView): ConversationPublication {
    const tailSeq = this.windowTailSeq()
    if (tailSeq !== null && event.seq <= tailSeq) {
      // Input admission remains authoritative after its message leaves the
      // installed window; replayed queue deltas must not change that window.
      if (event.type === 'user/message') this.observeSubmissionEvent(event)
      return 'none'
    }
    this.events.push(event)
    this.views.push(view)
    if (tailSeq === null) this.baseSeq = event.seq
    if (this.historyContext !== undefined && event.type === 'turn/start'
      && event.seq > this.historyContext.startSeq) this.historyContext = undefined
    if (hasConversationContent(event)) this.markConversationContent(event.seq)
    if (event.type === 'turn/start') this.firstPromptPendingTurn = false
    if (event.type === 'turn/end') this.scheduleHistoryNavigationRefresh()
    const queueChanged = this.queueMirror.acceptDurable(event)
    this.observeSubmissionEvent(event)
    const folded = this.assistantStream.acceptDurable(event)
    let publication: ConversationPublication
    switch (folded?.type) {
      case undefined:
        // Staged settlement: the durable spine records it now; the
        // conversation window gains it when the attempt's `end` frame
        // releases it through settleAssistant.
        this.stagedViews.set(event.seq, view)
        publication = 'none'
        break
      case 'rebaseline':
        this.rebaselineAssistantStream()
        publication = 'none'
        break
      default: {
        publication = this.conversation.append({ event, view })
        this.eventSource.append({ type: 'event', event })
        if (folded?.type === 'publish' && folded.retireAttemptId !== undefined) {
          // A successful message published at stream end keeps its transient
          // rows until the Step boundary; this publication is that boundary.
          const retired = this.conversation.settleAssistant(folded.retireAttemptId)
          this.eventSource.settleAssistant(folded.retireAttemptId)
          if (retired === 'immediate') publication = 'immediate'
        }
        break
      }
    }
    return queueChanged ? 'immediate' : publication
  }

  /** Land a stream frame once its durable prefix and preceding buffered frames are in place. */
  private acceptStreamFrame(frame: SessionAssistantStreamFrame): void {
    if (this.openState === 'loading') {
      this.liveBuffer.push({ frame })
      return
    }
    if (this.openState !== 'open') return
    const prefix = this.streamDurablePrefix(frame)
    if (this.liveBuffer.length !== 0 || prefix > (this.windowTailSeq() ?? -1)) {
      this.liveBuffer.push({ frame })
      if (!this.stitching || prefix > (this.windowTailSeq() ?? -1)) void this.repairGap(prefix)
      return
    }
    this.applyStreamFrame(frame)
  }

  private streamDurablePrefix(frame: SessionAssistantStreamFrame): number {
    return Math.max(this.subscribedLastSeq ?? -1, frame.type === 'start' ? frame.startedAfterSeq : -1)
  }

  /** Apply the current mux baseline once its durable prefix is available. */
  private publishPendingStreamBaseline(): void {
    const baseline = this.pendingStreamBaseline
    if (baseline === undefined || (this.subscribedLastSeq ?? -1) > (this.windowTailSeq() ?? -1)) return
    if (baseline.activeAttempt === undefined && !this.assistantStream.hasTransientState) {
      this.pendingStreamBaseline = undefined
      return
    }
    const inputs = this.rebuildWindowInputs()
    this.conversation.replaceWindow(inputs, this.hasMore)
    this.eventSource.replace(inputs.map(input => sessionEventLikeEntry(input.event)), this.hasMore)
    this.notifier.markDirty()
  }

  /** Apply one stream frame's fold decision to the conversation window. */
  private applyStreamFrame(frame: SessionAssistantStreamFrame): void {
    const result = this.assistantStream.acceptFrame(frame)
    switch (result?.type) {
      case 'transient':
        this.scheduleConversation(this.conversation.append({ event: result.entry.event, view: undefined }))
        this.eventSource.append(sessionEventLikeEntry(result.entry.event))
        return
      case 'publish': {
        const view = this.stagedViews.get(result.entry.event.seq)
        this.stagedViews.delete(result.entry.event.seq)
        this.scheduleConversation(this.conversation.append({ event: result.entry.event, view }))
        this.eventSource.append(sessionEventLikeEntry(result.entry.event))
        return
      }
      case 'settlement': {
        const view = this.stagedViews.get(result.entry.event.seq)
        this.stagedViews.delete(result.entry.event.seq)
        const pub = this.conversation.settleAssistant(result.attemptId, { event: result.entry.event, view })
        this.eventSource.settleAssistant(result.attemptId, { type: 'event', event: result.entry.event })
        this.scheduleConversation(pub)
        return
      }
      case 'abandonment':
        this.scheduleConversation(this.conversation.settleAssistant(result.attemptId))
        this.eventSource.settleAssistant(result.attemptId)
        return
      case 'rebaseline':
        this.rebaselineAssistantStream()
        return
      default:
        return
    }
  }

  /**
   * Recover from an unreconcilable stream state: drop the fold's transient
   * rows and staged settlements, republish the durable spine, and repair the
   * tail so the attempt's durable settlement lands through the append path.
   */
  private rebaselineAssistantStream(): void {
    const inputs = this.rebuildWindowInputs()
    this.conversation.replaceWindow(inputs, this.hasMore)
    this.eventSource.replace(inputs.map(input => sessionEventLikeEntry(input.event)), this.hasMore)
    this.notifier.markDirty()
    void this.repairGap()
  }

  /** Observe durable events carrying a browser submission identity or settling a removed one. */
  private observeSubmissionEvent(event: SessionEvent): void {
    if (this.submissionSettlements.size === 0) return
    if (event.type === 'agent/inbox/spliced') {
      this.observeSubmissionSplice(event)
      return
    }
    if (event.type === 'request/context' || event.type === 'turn/end') {
      // A removed-before-admission echo fails once the log moves past its
      // disappearance: the removal was observed earlier, and no durable
      // admission arrived to claim it.
      for (const [requestId, settlement] of this.submissionSettlements) {
        if (settlement.queueIndex === null && settlement.admitted === undefined
          && (settlement.queueSeq ?? 0) < event.seq) {
          this.retireFailedSubmission(requestId)
        }
      }
      return
    }
    if (event.type === 'user/message') {
      const source = event.data.source
      if (source.kind !== 'user' || !('rpcId' in source) || typeof source.rpcId !== 'string') return
      const settlement = this.submissionSettlements.get(source.rpcId)
      if (settlement === undefined || settlement.retirement !== undefined) return
      settlement.admitted = imageRefsIn(event.data.content)
      this.retireAdmittedSubmission(source.rpcId)
    }
  }

  /** Apply one inbox splice's position deltas to the tracked submission identities. */
  private observeSubmissionSplice(event: SessionEvent<'agent/inbox/spliced'>): void {
    const { target, start, removedCount = 0, inserted, outcome } = event.data
    for (const [requestId, settlement] of this.submissionSettlements) {
      if (settlement.queueTarget !== target
        || (settlement.queueSeq !== undefined && event.seq <= settlement.queueSeq)) continue
      settlement.queueSeq = event.seq
      const index = settlement.queueIndex ?? null
      if (index !== null) {
        const removed = index >= start && index < start + removedCount
        if (removed) {
          settlement.removedIndex = index
          settlement.queueIndex = null
          if (outcome === 'canceled') {
            this.retireFailedSubmission(requestId)
            continue
          }
        } else if (index >= start) {
          settlement.queueIndex = index + inserted.length - removedCount
        }
      } else if (settlement.removedIndex !== undefined
        && settlement.removedIndex >= start && settlement.removedIndex < start + removedCount) {
        // A queue publication can report the removal before its splice lands;
        // the splice still owns the removal's outcome.
        delete settlement.removedIndex
        if (outcome === 'canceled') {
          this.retireFailedSubmission(requestId)
          continue
        }
      }
    }
    for (const [index, message] of inserted.entries()) {
      const source = message.source
      if (source.kind !== 'user' || !('rpcId' in source)) continue
      const settlement = this.submissionSettlements.get(source.rpcId)
      if (settlement === undefined || settlement.retirement !== undefined
        || (settlement.queueSeq !== undefined && event.seq < settlement.queueSeq)) continue
      settlement.queueTarget = target
      settlement.queueIndex = start + index
      settlement.queueSeq = event.seq
      delete settlement.removedIndex
      if (settlement.placement !== 'transcript' && settlement.admitted === undefined) {
        this.scheduleObservedRetirement(source.rpcId, imageRefsIn(message.content))
      }
    }
  }

  /** Observe queue publications that carry or drop a browser submission identity. */
  private observeSubmissionQueue(
    items: readonly {
      readonly rpcId?: RpcId
      readonly placement: 'queued' | 'steering' | 'context'
      readonly message: { readonly content: unknown }
    }[],
    seq: number,
  ): void {
    if (this.submissionSettlements.size === 0) return
    const positions = new Map<RpcId, { target: InboxTarget; index: number; item: (typeof items)[number] }>()
    const counts: Record<InboxTarget, number> = { 'next-turn': 0, 'next-step': 0 }
    for (const item of items) {
      const target = item.placement === 'queued' ? 'next-turn' : 'next-step'
      if (item.rpcId !== undefined) positions.set(item.rpcId, { target, index: counts[target], item })
      counts[target] += 1
    }
    for (const [requestId, settlement] of this.submissionSettlements) {
      const found = positions.get(requestId)
      if (found === undefined) {
        if (settlement.queueIndex !== undefined && settlement.queueIndex !== null) {
          settlement.removedIndex = settlement.queueIndex
          settlement.queueIndex = null
          settlement.queueSeq = seq
        }
        continue
      }
      settlement.queueTarget = found.target
      settlement.queueIndex = found.index
      settlement.queueSeq = seq
      delete settlement.removedIndex
      this.markSubmissionReceived(requestId)
      // Accepted follow-ups remain visible in the queue or pending steering projection.
      if (settlement.placement !== 'transcript' && settlement.admitted === undefined) {
        this.scheduleObservedRetirement(requestId, imageRefsIn(found.item.message.content))
      }
    }
    for (const requestId of this.submissionSettlements.keys()) this.retireAdmittedSubmission(requestId)
  }

  private markSubmissionReceived(requestId: RpcId): void {
    const index = this.pendingSubmissions.findIndex(item => item.requestId === requestId)
    const item = this.pendingSubmissions[index]
    if (item === undefined || item.received) return
    const submissions = this.pendingSubmissions.slice()
    submissions[index] = { ...item, received: true }
    this.pendingSubmissions = submissions
    this.notifier.markDirty()
  }

  /** Retire an admitted echo once no queue publication can still surface its row. */
  private retireAdmittedSubmission(requestId: RpcId): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement?.admitted === undefined) return
    if (settlement.queueIndex !== undefined && settlement.queueIndex !== null) return
    this.scheduleObservedRetirement(requestId, settlement.admitted)
  }

  /** Latch an observed settlement and retire one frame later. */
  private scheduleObservedRetirement(requestId: RpcId, attachments: readonly ImageAttachmentRef[]): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement === undefined || settlement.retirement !== undefined) return
    settlement.retirement = { attachments }
    settlement.retirement.cancel = scheduleFrame(() => { this.finishSubmission(requestId, { reason: 'observed', attachments }) })
  }

  /** Retire one local echo immediately after a failed prompt or pre-admission abort. */
  private retireFailedSubmission(requestId: RpcId): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement === undefined || settlement.retirement !== undefined || settlement.admitted !== undefined) return
    this.finishSubmission(requestId, { reason: 'failed' })
  }

  /** Single removal point for local submission echoes. */
  private finishSubmission(requestId: RpcId, retirement: PendingSubmissionRetirement): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement === undefined) return
    this.submissionSettlements.delete(requestId)
    this.pendingSubmissions = this.pendingSubmissions.filter(item => item.requestId !== requestId)
    this.notifier.markDirty()
    settlement.onRetire?.(retirement)
  }

  /** Land consecutive events while a reconnect tail read is in flight. Buffer gaps and events
   *  that follow them until their durable prefix can be stitched. The window stays one contiguous
   *  raw range, which lets Conversation Definitions correlate every recorded event between its
   *  ends and lets a compaction checkpoint resolve its cited summary event. */
  private acceptLiveEvent(event: SessionEvent, view?: ToolEventView): void {
    if (this.openState === 'loading') {
      this.liveBuffer.push({ event, view })
      return
    }
    if (this.openState !== 'open') return // cold/error: no window upkeep (history fully backfills on open)
    const tailSeq = this.windowTailSeq()
    if (this.liveBuffer.length !== 0 || (tailSeq !== null || this.stitching) && event.seq > (tailSeq ?? -1) + 1) {
      this.liveBuffer.push({ event, view })
      if (!this.stitching || event.seq > (tailSeq ?? -1) + 1) void this.repairGap(event.seq - 1)
      return
    }
    this.scheduleConversation(this.appendLive(event, view))
    this.publishPendingStreamBaseline()
  }

  /** Route assembler cadence into the Session's existing microtask/RAF notifier. */
  private scheduleConversation(publication: ConversationPublication): void {
    if (publication === 'immediate') this.notifier.markDirty()
    else if (publication === 'animation-frame') this.notifier.markFrameDirtyThrottled()
  }

  /** Mark durable non-empty content and report its latest sequence to the list owner. */
  private markConversationContent(visibleContentSeq: number): void {
    this.conversationContentObserved = true
    if (this.blankBit) {
      this.blankBit = false
      this.notifier.markDirty()
    }
    this.options.onEngaged?.(this, visibleContentSeq)
  }

  /** A superseded or unverified tail never contributes a preview. */
  private currentHistoryContext(): ConversationSnapshot['historyContext'] {
    const context = this.historyContext
    if (context === undefined || !this.hasMore || this.openState !== 'open' || this.removed
      || this.unverifiedWarmSeq !== undefined || this.baseSeq <= (context.previous?.startSeq ?? context.startSeq)) return
    const timing = this.projections.values().turnBoundary
    if (timing?.startSeq === context.startSeq && timing.turn === context.turn) return context
  }

  /** The first turn has no preceding exchange, even when setup events precede its opening. */
  private liveHistoryGoal(): number | undefined {
    const context = this.currentHistoryContext()
    if (context !== undefined) return context.previous?.startSeq ?? context.startSeq
    const timing = this.projections.values().turnBoundary
    return this.running && timing?.turn === 1 && timing.endedAt === undefined ? timing.startSeq : undefined
  }

  /** When both turns are readable, spend one page share on process details before yielding to the reader. */
  private liveHistoryBudget(): number {
    const context = this.currentHistoryContext()
    return context?.prompt !== undefined && context.previous?.response !== undefined
      ? LIVE_HISTORY_BYTES / LIVE_HISTORY_RETAINED_PAGES : LIVE_HISTORY_BYTES
  }

  /** A queued initial check can be satisfied by a reader jump or receipt recovery before its turn. */
  private needsLiveHistory(): boolean {
    if (this.historyLoadFailed || this.liveHistoryPages >= LIVE_HISTORY_RETAINED_PAGES
      || this.liveHistoryBytes >= this.liveHistoryBudget()) {
      return false
    }
    // A restored full-detail tail without any of its previously read pages would
    // immediately request the dropped diagnostic data again. Manual reads can resume there.
    if (this.historyDetail === 'full' && this.liveHistoryPages > 0 && this.baseSeq === this.initialTailBaseSeq) return false
    const goal = this.liveHistoryGoal()
    return goal === undefined ? this.conversation.loadedTurnStarts() < 2 : this.baseSeq > goal
  }

  /** Start only from an installed window. A pending open or repair schedules its own expansion on completion. */
  private beginLiveHistory(): void {
    if (!this.stageActive || this.openState !== 'open' || this.stitching || this.liveBuffer.length !== 0 || this.unverifiedWarmSeq !== undefined
      || this.expansionController !== null) return
    if (!this.hasMore) {
      this.historyWindowMode = 'live'
      this.notifier.markDirty()
      return
    }
    if (!this.needsLiveHistory()) return
    this.historyWindowMode = 'expanding'
    const controller = new AbortController()
    this.expansionController = controller
    this.notifier.markDirty()
    void this.readEarlier(undefined, controller).finally(() => {
      if (this.expansionController !== controller) return
      this.expansionController = null
      this.historyWindowMode = this.hasMore ? 'tail' : 'live'
      this.notifier.markDirty()
    })
  }

  /** Cancel only the automatic read, even when it is queued behind a different operation. */
  private cancelLiveHistory(): void {
    if (this.expansionController === null) return
    this.expansionController.abort()
    this.expansionController = null
    this.historyWindowMode = 'tail'
    this.notifier.markDirty()
  }

  /** Automatic reads have their own deadline. A reader-directed operation owns its transport timeout. */
  private async readEarlier(targetSeq: number | undefined, controller = new AbortController()): Promise<void> {
    const generation = this.openGeneration
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await this.enqueueHistoryOperation(async (signal) => {
        if (!this.hasMore || (targetSeq === undefined ? !this.needsLiveHistory() : this.windowContains(targetSeq))) return
        this.historyLoadFailed = false
        if (targetSeq === undefined) {
          timeout = setTimeout(() => {
            if (controller.signal.aborted) return
            this.historyLoadFailed = true
            controller.abort()
          }, LIVE_HISTORY_TIMEOUT_MS)
        }
        await this.walkHistory(signal, targetSeq)
      }, true, controller)
    } catch (error) {
      if (generation === this.openGeneration && !controller.signal.aborted) {
        this.historyLoadFailed = true
        console.error('[web-runtime] earlier history read failed:', error)
      }
    } finally {
      clearTimeout(timeout)
      if (generation === this.openGeneration) this.notifier.markDirty()
    }
  }

  /**
   * Serialize history mutations so automatic pages, detail fills, and gap
   * repairs cannot install competing windows. Queued work belongs to one generation.
   */
  private enqueueHistoryOperation(
    operation: (signal: AbortSignal) => Promise<void>,
    olderBusy: boolean,
    controller = new AbortController(),
  ): Promise<void> {
    const generation = this.openGeneration
    const previous = this.historyOperation
    const current = (async () => {
      if (previous !== null) await previous.catch(() => undefined)
      if (generation !== this.openGeneration || controller.signal.aborted) return
      this.historyAbortController = controller
      if (olderBusy) {
        this.loadingOlder = true
        this.notifier.markDirty()
      }
      try {
        await operation(controller.signal)
      } finally {
        if (this.historyAbortController === controller) this.historyAbortController = null
        if (olderBusy && generation === this.openGeneration) {
          this.loadingOlder = false
          this.notifier.markDirty()
        }
      }
    })()
    this.historyOperation = current
    return current.finally(() => {
      if (this.historyOperation === current) this.historyOperation = null
    })
  }

  /** Read one page. Only a current denial of access may withdraw the installed window. */
  private async fetchHistoryPage(
    payload: { beforeSeq?: number; maxMessages?: number },
    signal: AbortSignal,
    history?: IApiClient['sessions']['history'],
  ): Promise<HistoryPage | undefined> {
    const generation = this.openGeneration
    const { result, responseBytes } = history === undefined ? await this.history(payload, signal)
      : await history({ sessionId: this.sessionId, ...payload,
        detail: this.historyDetail === 'conversation' ? 'conversation' : 'full' }, signal)
    if (signal.aborted || generation !== this.openGeneration) return undefined
    if (!result.ok) {
      this.withdrawInaccessibleHistory(result.error)
      return undefined
    }
    if (result.value.executionRestriction === 'recovery-read-only') {
      this.lastExecutionRestriction = result.value.executionRestriction
      this.options.onRecoveryReadOnly?.()
    }
    return {
      entries: result.value.events,
      hasMore: result.value.hasMore,
      ...(responseBytes === undefined ? {} : { responseBytes }),
      ...(result.value.projections === undefined ? {} : { projections: result.value.projections }),
      omittedSpans: [...(result.value.omittedSpans ?? [])],
    }
  }

  /**
   * Find the opening of the current and previous turns or a reader's explicit target.
   * Publish the first useful prefix promptly, then batch remaining pages. Keep every
   * verified prefix on failure so a retry resumes from its own oldest sequence.
   * A disjoint repair supplies its already fetched predecessors, newest first, for
   * one synchronous prepend under the same retention limits.
   */
  private async walkHistory(signal: AbortSignal, targetSeq: number | undefined, recovered?: readonly HistoryPage[]): Promise<void> {
    const generation = this.openGeneration
    const automatic = targetSeq === undefined
    const isCurrent = () => generation === this.openGeneration && !signal.aborted
    const goal = targetSeq ?? this.liveHistoryGoal()
    const maxPages = automatic ? LIVE_HISTORY_RETAINED_PAGES - this.liveHistoryPages : MAX_HISTORY_EXPANSION_PAGES
    const maxBytes = automatic ? this.liveHistoryBudget() : Infinity
    let runningJump = this.running
    let bytes = automatic ? this.liveHistoryBytes : 0
    let beforeSeq = this.baseSeq
    let hasMore = this.hasMore
    let resident = this.events.length
    let starts = this.conversation.loadedTurnStarts()
    let published = false
    const pages: HistoryPage[] = []
    const publish = (): void => {
      if (pages.length === 0 && this.hasMore === hasMore) return
      this.applyOlderPages(pages, hasMore)
      if (automatic) {
        this.liveHistoryPages += pages.length
        this.liveHistoryBytes = bytes
      }
      pages.length = 0
      this.notifier.markDirty()
    }
    try {
      for (let count = 0; count < maxPages && bytes < maxBytes && hasMore; count++) {
        if (!isCurrent()) return
        if (!automatic) {
          runningJump ||= this.running
          if (count > 0 && this.stitching) break
          if (runningJump && (count >= 2 * LIVE_HISTORY_RETAINED_PAGES || bytes >= 2 * LIVE_HISTORY_BYTES)) break
        }
        const page = recovered === undefined
          ? await this.fetchHistoryPage({ beforeSeq, maxMessages: PAGE_MESSAGES }, signal)
          : recovered[count]
        if (!isCurrent()) return
        if (page === undefined) {
          this.historyLoadFailed = true
          return
        }
        const events = page.entries.map(entry => entry.event)
        const oldest = logicalBaseSeq(events, page.omittedSpans)
        const tail = logicalTailSeq(events, page.omittedSpans)
        if (oldest === null && !page.hasMore) {
          hasMore = false
          break
        }
        if (oldest === null || oldest >= beforeSeq || tail !== beforeSeq - 1) {
          console.error(`[web-runtime] history page discontinuous before seq ${String(beforeSeq)}`)
          this.historyLoadFailed = true
          break
        }
        pages.push(page)
        bytes += page.responseBytes ?? 0
        resident += page.entries.length
        if (automatic && this.warmBaseSeq === beforeSeq && page.responseBytes !== undefined
          && bytes <= MAX_WARM_PREFIX_BYTES && resident <= MAX_WARM_TAIL_EVENTS) this.warmBaseSeq = oldest
        beforeSeq = oldest
        hasMore = page.hasMore
        if (goal === undefined) {
          for (const event of events) if (event.type === 'turn/start') starts++
          if (starts >= 2) break
        } else if (oldest <= goal) break
        if (automatic && recovered === undefined && !published && events.length > 0) {
          publish()
          published = true
        }
        if (automatic && recovered === undefined && hasMore && count + 1 < maxPages && bytes < maxBytes) {
          await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
        }
      }
    } finally {
      if (generation === this.openGeneration) publish()
    }
  }

  /** Merge a batch of contiguous older pages and publish one prepend. */
  private applyOlderPages(pages: readonly HistoryPage[], hasMore: boolean): void {
    const existing = new Set(this.events.map(event => event.seq))
    const fresh = pages.flatMap(page => page.entries)
      .filter(entry => !existing.has(entry.event.seq))
      .sort((left, right) => left.event.seq - right.event.seq)
    this.events = [...fresh.map(entry => entry.event), ...this.events]
    this.views = [
      ...fresh.map(entry => entry.view),
      ...this.views,
    ]
    this.omittedSpans = [
      ...pages.flatMap(page => page.omittedSpans),
      ...this.omittedSpans,
    ]
    this.baseSeq = logicalBaseSeq(this.events, this.omittedSpans) ?? this.baseSeq
    this.dropCoveredSpans()
    this.hasMore = hasMore
    this.conversation.prepend(fresh.map(conversationInput), this.hasMore)
    this.eventSource.prepend(fresh.map(entry => sessionEventLikeEntry(entry.event)), this.hasMore)
    for (const { event } of fresh) {
      if (event.type === 'user/message') this.observeSubmissionEvent(event)
    }
  }

  /**
   * A recovery read must never turn an active conversation into a bounded tail;
   * events with missing predecessors wait in the live buffer. A watermark
   * requested during a repair requires another read only if it is still uncovered.
   * Requests without a watermark require a fresh read.
   */
  private clearRepairRetry(resetCount = true): void {
    if (this.repairRetryTimer !== null) {
      clearTimeout(this.repairRetryTimer)
      this.repairRetryTimer = null
    }
    if (resetCount) this.repairRetryCount = 0
  }

  private repairGap(requiredThrough = Number.POSITIVE_INFINITY): Promise<void> {
    this.clearRepairRetry(false)
    if (this.repairPromise !== null) {
      this.repairRequestedThrough = Math.max(this.repairRequestedThrough, requiredThrough)
      return this.repairPromise
    }
    this.cancelLiveHistory()
    this.stitching = true
    // runRepair awaits before it can settle, so the promise is registered before its finally runs.
    const repair = this.runRepair(this.openGeneration)
    this.repairPromise = repair
    return repair
  }

  /** The repair loop body: one tail merge per request, with bounded backoff retries if a gap remains uncovered. */
  private async runRepair(generation: number): Promise<void> {
    try {
      do {
        this.repairRequestedThrough = -1
        await this.enqueueHistoryOperation(signal => this.mergeTail(signal), false)
        if (generation !== this.openGeneration) return
      } while (this.repairRequestedThrough > (this.windowTailSeq() ?? -1))
      this.clearRepairRetry()
      this.recoverSubmissionReceipts()
    } catch (error) {
      // A repair in flight when the scope disposes rejects with the lifetime
      // abort reason — teardown, not a repair failure.
      if (generation === this.openGeneration) {
        console.error('[web-runtime] gap repair failed:', error)
        const hasGap = this.liveBuffer.length > 0
          || (this.subscribedLastSeq !== null && this.subscribedLastSeq > (this.windowTailSeq() ?? -1))
        if (hasGap && this.repairRetryCount < Session.MAX_REPAIR_RETRIES) {
          this.repairRetryCount += 1
          const delay = Math.min(Session.REPAIR_RETRY_MAX_MS, Session.REPAIR_RETRY_BASE_MS * 2 ** (this.repairRetryCount - 1))
          this.repairRetryTimer = setTimeout(() => {
            this.repairRetryTimer = null
            void this.repairGap()
          }, delay)
        }
      }
    } finally {
      if (generation === this.openGeneration) {
        this.repairRequestedThrough = -1
        this.stitching = false
        this.repairPromise = null
        if (this.running) this.beginLiveHistory()
      }
    }
  }

  /** Whether any transcript echo still needs durable admission evidence. */
  private hasUnadmittedTranscriptSubmission(): boolean {
    for (const settlement of this.submissionSettlements.values()) {
      if (settlement.placement === 'transcript' && settlement.admitted === undefined && settlement.retirement === undefined) return true
    }
    return false
  }

  /** Whether one page carries the durable receipt of a still-pending transcript echo. */
  private pageHasTranscriptReceipt(page: HistoryPage): boolean {
    for (const { event } of page.entries) {
      if (event.type !== 'user/message') continue
      const source = event.data.source
      if (source.kind !== 'user' || !('rpcId' in source) || typeof source.rpcId !== 'string') continue
      const settlement = this.submissionSettlements.get(source.rpcId)
      if (settlement?.placement === 'transcript' && settlement.admitted === undefined && settlement.retirement === undefined) return true
    }
    return false
  }

  /**
   * Recover a transcript echo whose live receipt and first repair page were both
   * lost. The walk stays behind other history mutations, prepends only the
   * contiguous pages needed to reach the receipt, and discards its reads when
   * the receipt is absent (a queued or rejected input must not unbounded-grow
   * the resident window).
   */
  private recoverSubmissionReceipts(): void {
    if (this.receiptRecoveryPromise !== null || this.openState !== 'open' || this.baseSeq <= 1
      || !this.hasUnadmittedTranscriptSubmission()) return
    const operation = this.enqueueHistoryOperation(signal => this.walkSubmissionReceipts(signal), true)
    this.receiptRecoveryPromise = operation
    void operation.catch((error: unknown) => {
      if (!(error instanceof Error && error.name === 'AbortError')) {
        console.error('[web-runtime] submission receipt recovery failed:', error)
      }
    }).finally(() => {
      if (this.receiptRecoveryPromise === operation) this.receiptRecoveryPromise = null
    })
  }

  /** Walk contiguous older pages until the pending transcript receipt enters the resident window. */
  private async walkSubmissionReceipts(signal: AbortSignal): Promise<void> {
    const generation = this.openGeneration
    if (this.openState !== 'open') return
    const pages: HistoryPage[] = []
    let beforeSeq = this.baseSeq
    let previousOldest = Number.POSITIVE_INFINITY
    for (let guard = 0; guard < MAX_HISTORY_EXPANSION_PAGES; guard++) {
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- the queued operation may be superseded while a page awaits.
      if (generation !== this.openGeneration || this.openState !== 'open' || signal.aborted
        || !this.hasUnadmittedTranscriptSubmission()) return
      const page = await this.fetchHistoryPage({ beforeSeq, maxMessages: PAGE_MESSAGES }, signal)
      if (page === undefined) return
      const oldest = logicalBaseSeq(page.entries.map(entry => entry.event), page.omittedSpans)
      const pageTail = logicalTailSeq(page.entries.map(entry => entry.event), page.omittedSpans)
      if (oldest === null || pageTail === null || pageTail + 1 !== beforeSeq
        || oldest >= beforeSeq || oldest >= previousOldest) {
        console.error(`[web-runtime] submission receipt recovery stopped at seq ${String(oldest)}`)
        return
      }
      pages.push(page)
      if (this.pageHasTranscriptReceipt(page)) {
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- leaveStage/resync may run during the final page merge.
        if (generation !== this.openGeneration || this.openState !== 'open' || signal.aborted) return
        this.applyOlderPages(pages, page.hasMore)
        this.liveHistoryPages += pages.length
        this.notifier.markDirty()
        return
      }
      if (!page.hasMore) return
      previousOldest = oldest
      beforeSeq = oldest
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    }
  }

  /**
   * A successful join returns one continuous page. Otherwise the verified
   * predecessors follow the tail in fetch order so live retention can reuse them.
   * An incomplete list with more history available marks a failed read.
   */
  private async readTailBridge(
    tail: HistoryPage,
    beforeSeq: number,
    signal: AbortSignal,
    history: IApiClient['sessions']['history'] | undefined,
  ): Promise<{ page: HistoryPage; predecessors?: HistoryPage[] }> {
    const pages = [tail]
    let earliest = tail
    for (let remaining = LIVE_HISTORY_RETAINED_PAGES; remaining > 0 && earliest.hasMore; remaining--) {
      const predecessor = await this.fetchHistoryPage({ beforeSeq, maxMessages: PAGE_MESSAGES }, signal, history)
      if (predecessor === undefined) break
      const events = predecessor.entries.map(entry => entry.event)
      const base = logicalBaseSeq(events, predecessor.omittedSpans)
      const end = logicalTailSeq(events, predecessor.omittedSpans)
      if (base === null || base >= beforeSeq || end !== beforeSeq - 1) break
      pages.push(predecessor)
      if (base <= (this.windowTailSeq() ?? -1) + 1) {
        pages.reverse()
        return { page: {
          ...tail,
          hasMore: predecessor.hasMore,
          entries: pages.flatMap(page => page.entries),
          omittedSpans: pages.flatMap(page => page.omittedSpans),
        } }
      }
      earliest = predecessor
      beforeSeq = base
    }
    return { page: tail, predecessors: pages.slice(1) }
  }

  /** Merge a recovered tail, with a bounded backward bridge for the staged window. */
  private async mergeTail(signal: AbortSignal): Promise<void> {
    const generation = this.openGeneration
    if (this.openState !== 'open') return
    const recovery = this.muxRecovery
    const active = recovery === undefined ? signal : AbortSignal.any([signal, recovery.signal])
    const isCurrent = () => !active.aborted && generation === this.openGeneration && this.openState === 'open'
    let page: HistoryPage | undefined
    try { page = await this.fetchHistoryPage({ maxMessages: PAGE_MESSAGES }, active, recovery?.history) }
    catch (error) {
      if (!active.aborted) throw error
      return
    }
    if (page === undefined || !isCurrent()) return
    if (this.unverifiedWarmSeq !== undefined) {
      const rewound = (warmTailLastSeq(page.entries, page.omittedSpans) ?? -1) < this.unverifiedWarmSeq
      this.unverifiedWarmSeq = undefined
      if (rewound) {
        this.installWindow(page.entries, page.hasMore, page.projections, page.omittedSpans, this.lastExecutionRestriction)
        this.notifier.markDirty()
        return
      }
    }
    let pageBase = logicalBaseSeq(page.entries.map(entry => entry.event), page.omittedSpans)
    let tailSeq = this.windowTailSeq()
    let predecessors: HistoryPage[] | undefined
    if (this.stageActive && pageBase !== null && tailSeq !== null && pageBase > tailSeq + 1) {
      try {
        const bridge = await this.readTailBridge(page, pageBase, active, recovery?.history)
        page = bridge.page
        predecessors = bridge.predecessors
      } catch (error) {
        if (!active.aborted) throw error
        return
      }
      if (!isCurrent()) return
      pageBase = logicalBaseSeq(page.entries.map(entry => entry.event), page.omittedSpans)
      tailSeq = this.windowTailSeq()
    }
    if (pageBase !== null && (tailSeq === null || pageBase > tailSeq + 1)) {
      this.installWindow(page.entries, page.hasMore, page.projections, page.omittedSpans, this.lastExecutionRestriction)
      if (predecessors !== undefined && this.running && this.liveBuffer.length === 0 && this.needsLiveHistory()) {
        await this.walkHistory(active, undefined, predecessors)
      }
      return
    }
    this.mergeOverlappingTail(page, tailSeq, pageBase)
  }

  /** A smaller catch-up or a projection-only reply cannot revoke earlier transcript coverage. */
  private mergeOverlappingTail(page: HistoryPage, tailSeq: number | null, pageBase: number | null): void {
    const appendOnly = tailSeq !== null
      && (pageBase === null || pageBase >= this.baseSeq)
      && this.omittedSpans.every(span => pageBase === null || span.endSeq < pageBase)
      && page.omittedSpans.every(span => span.startSeq > tailSeq)
    // A nonempty complete window already contains every predecessor it overlaps.
    const previousHasMore = this.hasMore
    if (pageBase !== null && pageBase <= this.baseSeq) this.hasMore = page.hasMore && (previousHasMore || tailSeq === null)
    if (this.hasMore && this.historyWindowMode === 'live') this.historyWindowMode = 'tail'
    if (page.projections !== undefined) this.projections.seed(page.projections)
    if (page.projections?.historyContext !== undefined) this.historyContext = page.projections.historyContext
    if (appendOnly) {
      // The ordinary reconnect case: everything missed lies past the tail, so
      // the resident rows keep their node identity and only new rows assemble.
      for (const entry of page.entries) {
        if (entry.event.seq > tailSeq) this.appendLive(entry.event, entry.view)
      }
      this.omittedSpans = [...this.omittedSpans, ...page.omittedSpans]
      if (this.hasMore !== previousHasMore) {
        this.conversation.prepend([], this.hasMore)
        this.eventSource.prepend([], this.hasMore)
      }
    } else {
      this.mergeHistoryEntries(page.entries)
      this.omittedSpans = [...this.omittedSpans, ...page.omittedSpans]
      this.dropCoveredSpans()
      this.baseSeq = logicalBaseSeq(this.events, this.omittedSpans) ?? this.baseSeq
      const inputs = this.rebuildWindowInputs()
      this.conversation.replaceWindow(inputs, this.hasMore)
      this.eventSource.replace(inputs.map(input => sessionEventLikeEntry(input.event)), this.hasMore)
    }
    this.stitchLiveBuffer()
    this.notifier.markDirty()
  }

  private windowTailSeq(): number | null {
    return logicalTailSeq(this.events, this.omittedSpans)
  }

  /** Whether a durable sequence is represented by the current contiguous window. */
  private windowContains(seq: number): boolean {
    const tail = this.windowTailSeq()
    return tail !== null && seq >= this.baseSeq && seq <= tail
  }

  private buildSnapshot(): ConversationSnapshot {
    if (this.pendingCache === null || this.pendingCache.rev !== this.pendingRev) {
      this.pendingCache = { rev: this.pendingRev,
        value: [...this.pending.values(), ...this.publishedPending.values()] }
    }
    const chat = (this.conversation.snapshot('chat') as ChatSnapshot | undefined) ?? EMPTY_CHAT_SNAPSHOT
    const legacy = chat.legacy
    const context = this.currentHistoryContext()
    return {
      sessionId: this.sessionId,
      views: this.conversation,
      chat,
      nodes: legacy.nodes,
      turnTimings: legacy.turnTimings,
      turnEnds: legacy.turnEnds,
      openTurn: this.conversation.openTurn(),
      ...this.projections.hostClock === undefined ? {} : { hostClock: this.projections.hostClock },
      partial: legacy.partial,
      runningCalls: legacy.runningCalls,
      pending: this.pendingCache.value,
      pendingSubmissions: this.pendingSubmissions,
      queue: this.queueMirror.snapshot(),
      running: this.running,
      subagent: this.address === undefined
        ? null
        : { address: this.address, parentAvailable: this.parentAvailable },
      composerPhase: derivePhase(
        hasVisibleConversationContent(chat)
          || (!this.blankBit && !this.firstPromptPendingTurn)
          || this.running
          || this.pendingCache.value.length > 0,
        this.promptAttempted,
      ),
      removed: this.removed,
      openState: this.openState,
      openError: this.openError,
      hasMore: this.hasMore,
      historyCoverage: this.openState !== 'open' ? 'notLoaded'
        : this.hasMore || this.omittedSpans.length > 0 ? 'partial' : 'complete',
      loadingOlder: this.loadingOlder,
      ...(this.events.length || this.omittedSpans.length ? { historyStartSeq: this.baseSeq } : {}),
      ...(context === undefined ? {} : { historyContext: context }),
      historyLoadFailed: this.historyLoadFailed,
      historyWindowMode: this.historyWindowMode,
      historyDetail: this.historyDetail,
      historyNavigation: this.historyNavigation,
      promptError: this.promptError,
      blank: this.blankBit,
      lastAgentError: this.lastAgentError,
    }
  }

  /** Select ordinary or addressed history transport from the stored browser fact. */
  private history(
    payload: { beforeSeq?: number; maxMessages?: number },
    signal?: AbortSignal,
  ): Promise<RpcResponse<{
    executionRestriction?: 'recovery-read-only'
    events: HistoryEntry[]
    hasMore: boolean
    projections?: SessionProjectionsBlock
    omittedSpans?: readonly HistoryOmittedSpan[]
  }>> {
    const detail = this.historyDetail === 'conversation' ? 'conversation' as const : 'full' as const
    return this.address === undefined
      ? this.api.sessions.history({ sessionId: this.sessionId, ...payload, detail }, signal)
      : this.api.subagents.history({ ...this.address, ...payload, detail }, signal)
  }

  /**
   * Walk `detail: 'full'` pages from the tail until every omitted span in the
   * current window is present as an event. The live stream owns new arrivals
   * and the release of staged messages throughout the fill.
   */
  private async fillHistoryDetail(signal: AbortSignal): Promise<void> {
    if (this.openState !== 'open') return
    this.historyDetail = 'filling'
    this.notifier.markDirty()
    const generation = this.openGeneration
    const windowBase = this.baseSeq
    try {
      const windowTail = this.windowTailSeq()
      if (windowTail === null || this.omittedSpans.length === 0) {
        if (generation === this.openGeneration) this.historyDetail = 'full'
        return
      }
      let beforeSeq: number | undefined
      let previousOldest = Number.POSITIVE_INFINITY
      for (let guard = 0; guard < MAX_HISTORY_EXPANSION_PAGES; guard++) {
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- later iterations follow an awaited history request.
        if (generation !== this.openGeneration || this.openState !== 'open') return
        if (this.omittedSpans.length === 0) break
        const page = await this.fetchHistoryPage({
          ...beforeSeq === undefined ? {} : { beforeSeq },
          maxMessages: PAGE_MESSAGES,
        }, signal)
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- a read denial can withdraw the window while the page awaits.
        if (generation !== this.openGeneration || this.openState !== 'open') return
        if (page === undefined || page.entries.length === 0) break
        const oldest = page.entries.reduce(
          (min, entry) => Math.min(min, entry.event.seq),
          Number.POSITIVE_INFINITY,
        )
        this.mergeHistoryEntries(page.entries.filter(({ event }) => event.seq >= windowBase && event.seq <= windowTail))
        this.dropCoveredSpans()
        const detailInputs: ConversationEventInput[] = []
        for (const [index, event] of this.events.entries()) {
          if (!this.stagedViews.has(event.seq)) detailInputs.push({ event, view: this.views[index] })
        }
        // A full page has no live chunks. Keep those still visible at response
        // time, including a committed answer awaiting the end of its step.
        for (const entry of this.eventSource.getSnapshot().entries) {
          if (entry.type === 'transient') detailInputs.push({ event: entry.event, view: undefined })
        }
        detailInputs.sort((left, right) => left.event.seq - right.event.seq)
        this.conversation.replaceWindow(detailInputs, this.hasMore)
        this.eventSource.replace(detailInputs.map(input => sessionEventLikeEntry(input.event)), this.hasMore)
        this.notifier.markDirty()
        if (oldest <= windowBase || !page.hasMore || oldest >= previousOldest) break
        previousOldest = oldest
        beforeSeq = oldest
      }
      if (generation === this.openGeneration) {
        this.historyDetail = this.omittedSpans.length === 0 ? 'full' : 'conversation'
      }
    } catch (error) {
      // A transport/dependency failure must leave the retryable conversation
      // tier visible; retaining `filling` would make the control look busy
      // after the request has already settled.
      if (generation === this.openGeneration) {
        this.historyDetail = 'conversation'
      }
      throw error
    } finally {
      if (generation === this.openGeneration) this.notifier.markDirty()
    }
  }

  /** Merge incoming rows by seq; already-loaded events keep their view. */
  private mergeHistoryEntries(incoming: readonly HistoryEntry[]): void {
    const bySeq = new Map<number, { event: SessionEvent; view: ToolEventView | undefined }>()
    for (const [index, event] of this.events.entries()) {
      bySeq.set(event.seq, { event, view: this.views[index] })
    }
    for (const entry of incoming) {
      if (bySeq.has(entry.event.seq)) continue
      // Rows restored inside an automatic prefix were absent from its measured
      // responses. Only the original tail remains eligible for warm re-entry.
      if (this.warmBaseSeq !== null && this.initialTailBaseSeq !== null
        && entry.event.seq >= this.warmBaseSeq && entry.event.seq < this.initialTailBaseSeq) {
        this.warmBaseSeq = this.initialTailBaseSeq
      }
      bySeq.set(entry.event.seq, { event: entry.event, view: entry.view })
    }
    const sorted = [...bySeq.entries()].sort((left, right) => left[0] - right[0])
    this.events = sorted.map(([, row]) => row.event)
    this.views = sorted.map(([, row]) => row.view)
    this.baseSeq = logicalBaseSeq(this.events, this.omittedSpans) ?? this.baseSeq
  }

  /** Drop omitted spans whose seqs are now present as loaded events. */
  private dropCoveredSpans(): void {
    if (this.omittedSpans.length === 0) return
    const missing: HistoryOmittedSpan[] = []
    let index = 0
    let through = -1
    for (const span of this.omittedSpans.sort((a, b) => a.startSeq - b.startSeq)) {
      let start = Math.max(span.startSeq, through + 1)
      if (start > span.endSeq) continue
      through = span.endSeq
      while (index < this.events.length) {
        const event = this.events[index]
        if (event === undefined || event.seq > through) break
        index++
        if (event.seq < start) continue
        if (event.seq > start) missing.push({ startSeq: start, endSeq: event.seq - 1 })
        start = event.seq + 1
      }
      if (start <= through) missing.push({ startSeq: start, endSeq: through })
    }
    this.omittedSpans = missing
  }
}

/** Inclusive min seq over loaded events and omitted spans. */
function logicalBaseSeq(
  events: readonly SessionEvent[],
  spans: readonly HistoryOmittedSpan[],
): number | null {
  let base: number | null = events[0]?.seq ?? null
  for (const span of spans) {
    if (base === null || span.startSeq < base) base = span.startSeq
  }
  return base
}

/** Inclusive max seq over loaded events and omitted spans. */
function logicalTailSeq(
  events: readonly SessionEvent[],
  spans: readonly HistoryOmittedSpan[],
): number | null {
  let tail: number | null = events[events.length - 1]?.seq ?? null
  for (const span of spans) {
    if (tail === null || span.endSeq > tail) tail = span.endSeq
  }
  return tail
}

/** Convert one wire history row into the assembler's transport-neutral input. */
function conversationInput(entry: HistoryEntry): ConversationEventInput {
  return { event: entry.event, view: entry.view }
}

function deniesHistory(error: RpcError): boolean {
  return error.code === 'session-not-found' || error.code === 'collaboration-forbidden'
    || error.code === 'subagent-not-found' || error.code === 'subagent-unauthorized'
}

/** A generic command row alone remains control-plane content; every other visible Chat Node activates the conversation. */
function hasVisibleConversationContent(chat: ChatSnapshot): boolean {
  return chat.order.some(key => chat.nodes.get(key)?.kind !== 'command')
}

/** Read durable image references from a model content list without trusting wire data. */
function imageRefsIn(content: unknown): readonly ImageAttachmentRef[] {
  if (!Array.isArray(content)) return []
  const refs: ImageAttachmentRef[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const candidate = block as { readonly type?: unknown; readonly attachment?: unknown }
    if (candidate.type !== 'image' || typeof candidate.attachment !== 'object' || candidate.attachment === null) continue
    refs.push(candidate.attachment as ImageAttachmentRef)
  }
  return refs
}

/** Run one callback on the next animation frame, or a macrotask in non-visual tests. */
function scheduleFrame(fn: () => void): () => void {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    const frame = globalThis.requestAnimationFrame(fn)
    return () => {
      if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(frame)
    }
  }
  const timer = setTimeout(fn, 0)
  return () => { clearTimeout(timer) }
}

/**
 * The composerPhase judgment — the single site that knows the predicate
 * (consumers switch on the result, never re-derive). A failed first prompt
 * stays engaging until an authoritative accepted-turn, running, or pending
 * signal arrives (retry semantics — see ComposerPhase).
 * @param hasContent - authoritative non-blank activity beyond a pending first
 *   prompt, visible non-command Chat content, a running turn, or a pending interaction.
 * @param promptAttempted - a prompt was initiated on this session object.
 * @returns the derived phase.
 */
function derivePhase(hasContent: boolean, promptAttempted: boolean): ComposerPhase {
  if (hasContent) return 'active'
  return promptAttempted ? 'engaging' : 'blank'
}
