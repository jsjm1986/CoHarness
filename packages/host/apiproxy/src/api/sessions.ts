/**
 * sessions domain contract. Method signatures are the source of truth:
 * unary methods take the RpcRequest<P> narrow form and the impl echoes rpcId; everything
 * else references RequestPayload<'session.*'> / ResponseValue<'session.*'>.
 */

import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { ModelModality } from '@deepseek-ai/dsh-llm'
import type { AttachmentIdType, ImageAttachmentLimits, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import type { SessionDraftId, SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
export type { SessionDraftId } from '@deepseek-ai/dsh-session/types'
// The pure-type outlet: api/ is browser-importable, and the package root's
// cordis Context merge (via dsh-agent) must not enter client aggregates.
import type { SessionProjectionMap } from '@deepseek-ai/dsh-session-projection/types'
import type { RpcId, RpcRequest, RpcResponse } from './rpc.ts'
import type { QueuedInboxItem, ToolEventView } from './events.ts'
import type { WorkspaceId, WorkspaceView } from './workspace.ts'
import type { UserDocIdType, UserDocPromptAttachment } from '@deepseek-ai/dsh-userdoc'

/** Status of the turn consuming an authenticated chat task. Cursors carry no message content. */
export interface PromptProgress {
  status: 'queued' | 'running' | 'approval' | 'input' | 'completed' | 'failed' | 'interrupted'
  cursor: string
}

/** Timing category for a Host's durable prompt admission. */
export type PromptAdmissionPhase = 'sessionAuthority' | 'agentReadiness' | 'admissionWait' | 'executionStamp'
  | 'inboxAppend' | 'inboxPublish' | 'inboxWake' | 'flushReceipt' | 'readReceipt'
/** Host carrier observer receiving elapsed milliseconds for completed admission phases. */
export type PromptAdmissionObserver = (phase: PromptAdmissionPhase, durationMs: number) => void

/** Durable attribution for one authenticated human prompt in a shared project. */
export interface AuthenticatedParticipant {
  userId: number
  username: string
  displayName: string
  role: 'admin' | 'user'
  scope:
    | { kind: 'personal' }
    | { kind: 'project'; projectId: number; projectName: string; mode: 'ro' | 'rw' }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Immutable receipt batches, newest first. A null slot has merged into a larger batch. */
    acceptedPromptReceipts: Array<Record<string, { digest: string; seq: number }> | null>
    sessionListMetadata: SessionListMetadata
    imageLimits: null
    queuedInbox: {
      inheritedEventCount: number
      items: QueuedInboxItem[]
    }
    /** Durable model selection already used by a request and still pending for a later request. */
    modelSelection: ModelSelectionProjectionState
  }

  interface SessionProjectionMap {
    /** Durable pending input, reconstructed without activating the Session Agent. */
    queuedInbox: QueuedInboxItem[]
    /**
     * Session-list hints persisted by the projection cache. `blank: false`
     * is monotonic and may suppress a cold-log probe; `blank: true` is only a
     * checkpoint-prefix fact and must not hide a cold Session without direct
     * verification. `lastPromptAt` is the latest human-authored prompt time.
     */
    sessionListMetadata: SessionListMetadata
    /**
     * The deployment's image-intake limits: the attachments service's config
     * as this proxy enforces it at prompt admission, constant per host boot.
     * Clients pre-check count and bytes at intake and show the limits in
     * upload affordances. Key absence means no attachment service is
     * composed — clients skip the pre-check and let the host answer.
     */
    imageLimits: ImageAttachmentLimits
    /** Durable model selection already used and selected for the next request. */
    modelSelection: ModelSelectionProjection
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Complete validated model selection requested for subsequent prompt
     * assembly. Log-only: it never enters derived model history.
     */
    'model/selection': ModelSelection
  }
}

/** Persisted hints used to summarize a cold Session without reading a large log. */
export interface SessionListMetadata {
  /** Whether the checkpoint prefix contains no non-empty conversation message. */
  blank: boolean
  /** Highest event sequence contributing visible conversation content. */
  visibleContentSeq: number | null
  /** Latest source.kind=user message time in the checkpoint prefix. */
  lastPromptAt: number | null
}

/** Browser-owned opaque identity for one unmaterialized draft reservation. */
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * The prompt's rpcId is passed through MessageSource into the `user/message` event
     * (the client uses it to reconcile the optimistically
     * echoed provisional message with the event stream). kind stays `'user'` — the model face
     * carries no transport vocabulary; rpcId and the optional Host-validated browser zone are
     * durable JSON fields passed back to the client with the event.
     */
    'user-rpc': {
      kind: 'user'
      rpcId: RpcId
      clientTimeZone?: string
      /** Digests of the submitter-scoped operation and input used to verify durable admission. */
      admission?: { key: string; digest: string }
      /** Authenticated project participant permanently attributed to this prompt. */
      participant?: AuthenticatedParticipant
      /** Host-admitted snapshots; never accepted from a client as paths or text. */
      documents?: UserDocPromptAttachment[]
    }
  }
}

/**
 * One history page entry: the raw event plus the optional host-computed render
 * intent (same semantics as the mux frame's `view` slot — a pagination-time
 * derivation, never persisted).
 */
export interface HistoryEntry {
  event: SessionEvent
  view?: ToolEventView
}

/** History download gear: omit superseded historical attempts, or keep every event. */
export type HistoryDetail = 'conversation' | 'full'

/** Inclusive seq range of omitted historical `assistant/attempt` events. */
export interface HistoryOmittedSpan {
  startSeq: number
  endSeq: number
}

/** A read-authorized conversation page and its matching projection and omission cursors. */
export interface SessionHistoryPage {
  /** The exact historical target is readable but cannot resume its prior execution. */
  executionRestriction?: 'recovery-read-only'
  /** The owning Host can restore this active personal root before the Session directory loads. */
  restoredSelection?: SessionSummary
  events: HistoryEntry[]
  hasMore: boolean
  projections?: SessionProjectionsBlock
  omittedSpans?: readonly HistoryOmittedSpan[]
}

/** One bounded turn marker used by the conversation navigation rail. */
export interface SessionHistoryIndexItem {
  /** Durable turn number. */
  turn: number
  /** First event sequence in the turn. */
  startSeq: number
  /** Last event sequence in the turn. */
  endSeq: number
  /** Optional prompt preview, bounded by the response schema. */
  prompt?: string
  /** Optional assistant preview, bounded by the response schema. */
  response?: string
}

/** Bounded navigation metadata independent from the chat event payload. */
export interface SessionHistoryIndex {
  /** Last sequence reflected by this index, or -1 for an empty session. */
  asOfSeq: number
  /** Total turns before any sampling limit. */
  totalTurns: number
  /** Returned markers in ascending sequence order. */
  items: SessionHistoryIndexItem[]
  /** True when the provider sampled markers to stay within the item limit. */
  truncated: boolean
}

interface HistoryExcerpt {
  /** Durable message position. The original row replaces this excerpt once it is in range. */
  seq: number
  /** Plain text for display only, bounded to 240 Unicode code points. */
  text: string
}

/** Positions and display-only excerpts of an open turn and its immediate predecessor. */
export interface HistoryContext {
  turn: number
  startSeq: number
  prompt?: HistoryExcerpt & { rpcId?: RpcId }
  previous?: {
    turn: number
    startSeq: number
    endSeq: number
    prompt?: HistoryExcerpt
    response?: HistoryExcerpt
  }
}

/**
 * The projection baseline riding the history tail page: one synchronous cut
 * over every registered projection unit, read from the registry's watermark
 * cache. `asOfSeq` is the seq of the last committed event every value
 * reflects — the window tail event seq (`-1` for an empty log, mirroring
 * `session/subscribed.lastSeq`), directly comparable with
 * `session/projection` frame seqs under the client's higher-seq-wins rule. A
 * key absent from `values` means the capability is absent (its domain plugin
 * is unmounted).
 */
export interface SessionProjectionsBlock {
  /** Optional excerpts on an authorized conversation tail. Never sent on the list or live feed. */
  historyContext?: HistoryContext
  /** Host wall time sampled for an open turn when sending a history reply. Never cached with the projection. */
  serverNow?: number
  /** Seq of the last event the values reflect; -1 for an empty log. */
  asOfSeq: number
  /** Whole current value per registered projection key. */
  values: Partial<SessionProjectionMap>
}

/** Browser-submitted prompt content; the host promotes image bytes to durable references. */
export type PromptContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: ImageMediaType; data: string; name?: string }
  | { type: 'document'; docId: UserDocIdType }

/** Complete model selection for one session. */
export interface ModelSelection {
  /** Registered provider route. */
  provider: string
  /** Provider-owned model id. */
  model: string
  /** Adapter-owned reasoning effort; absence preserves adapter/provider default behavior. */
  reasoningEffort?: string
}

/** Host fold state for durable model selection. */
export interface ModelSelectionProjectionState {
  /** Selection consumed by the latest recorded model request. */
  readonly lastUsed: ModelSelection | null
  /** Whether the adapter supplied the latest request's reasoning effort. */
  readonly lastEffortDefaulted: boolean
  /** Later user selection not yet consumed by a matching model request. */
  readonly pending: ModelSelection | null
}

/** Client view of the durable model-selection fold. */
export interface ModelSelectionProjection {
  /** Selection consumed by the latest recorded model request. */
  readonly lastUsed: ModelSelection | null
  /** Pending choice or the last request's selection with any adapter-defaulted effort omitted. */
  readonly next: ModelSelection | null
}

/** One adapter-owned reasoning effort displayed for an exact model route. */
export interface ModelReasoningEffort {
  /** Opaque value submitted back to the owning adapter. */
  id: string
  /** Adapter-supplied display name. */
  name: string
  /** Optional adapter-supplied description. */
  description?: string
}

/** Selectable reasoning metadata for one exact model route. */
export interface ModelReasoning {
  /** Efforts in adapter-preferred display order. */
  efforts: ModelReasoningEffort[]
  /** Adapter-configured default; absence preserves the provider default. */
  defaultEffort?: string
}

/** One model displayed inside its provider group. */
export interface ModelCatalogModel {
  /** Provider-owned model id. */
  id: string
  /** Provider-supplied display name. */
  name: string
  /** Optional provider-supplied description. */
  description?: string
  /** Accepted request modalities; absent means the provider did not disclose them. */
  inputModalities?: ModelModality[]
  /** Exact-route reasoning metadata when the adapter exposes it. */
  reasoning?: ModelReasoning
}

/** One provider and the models it advertised successfully. */
export interface ModelProviderGroup {
  /** Provider route id used for requests. */
  id: string
  /** Provider display name. */
  name: string
  /** Models in provider-preferred order. */
  models: ModelCatalogModel[]
}

/** A provider whose asynchronous catalog lookup failed. */
export interface ModelCatalogFailure {
  /** Provider route id. */
  id: string
  /** Provider display name. */
  name: string
  /** Lookup failure diagnostic. */
  message: string
}

/** Detached model-directory snapshot for one session. */
export interface SessionModels {
  /** Model selection for the session's next assembled step. */
  current: ModelSelection
  /**
   * Whether an adapter currently serves `current.provider`, and therefore
   * whether this session can start a turn at all. Deliberately NOT derivable
   * from `groups`: catalog membership is advisory, so a route serving a model
   * it stopped advertising is absent from the groups yet perfectly usable,
   * while a route whose adapter is gone can serve nothing. A surface that
   * blocks input must read this rather than the groups.
   */
  routable: boolean
  /** Successfully loaded provider groups. */
  groups: ModelProviderGroup[]
  /** Provider-local failures; successful groups remain usable. */
  failures: ModelCatalogFailure[]
}

/** A client-requested mutation of one still-pending queue item. */
export type QueueAction =
  | { kind: 'edit'; content: ContentBlock[] }
  | { kind: 'remove' }
  | { kind: 'steer' }

/** One Session list entry. */
export interface SessionSummary {
  sessionId: SessionId
  /** Restored history stays readable while its old inbox and execution remain suspended. */
  executionRestriction?: 'recovery-read-only'
  /**
   * The later of creation and the latest human-authored prompt. Attached
   * Sessions fold their live log; cold Sessions use a projection-cache hint or
   * an exact small-artifact read, falling back to creation time.
   */
  updatedAt: number
  /** Status of the attached agent; always false for cold (unattached) sessions. */
  running: boolean
  /**
   * Derived visible-content bit: true while no non-empty conversation message
   * has been recorded. Standalone plugin events and empty/rejected turns do
   * not clear it. Clients hide blank Sessions from lists and reuse them for
   * New Session on the same workspace. A cold Session is true only when a
   * small-artifact read verifies that no non-empty message exists; unavailable
   * or oversized artifacts conservatively report false.
   */
  blank: boolean
  /** Durable content watermark used to reconcile stale client list state. */
  visibleContentSeq?: number
  /** fork/spawn lineage (session.header.parentSession passthrough); absent for root sessions. */
  parentSessionId?: SessionId
  /** Coarse durable origin used by navigation surfaces; never proves resumability. */
  origin?: 'subagent'
  /** Session working directory (header.cwd passthrough); absent when unrecorded. */
  cwd?: string
  /**
   * Agent preset this session's agent was composed from (header passthrough);
   * absent when the deployment composes no presets. A surface offering a
   * switch reads this to show what the session actually runs rather than what
   * the deployment currently defaults to.
   */
  agentPreset?: string
  /**
   * Registered SSH target this session executes on (header passthrough);
   * absent for host-local sessions. Fixed at creation — a resumed session
   * re-authorizes the same target rather than relocalizing its remote paths.
   */
  sshTarget?: number
  /**
   * Projection baseline for this row, with zero log loads: attached sessions
   * read the registry's live watermark cut; cold sessions read the persisted
   * projection cache's stored rows — as stale as that session's last durable
   * checkpoint (`asOfSeq` says exactly how stale), never wrong, and directly
   * seedable into the client's per-session value store under its
   * higher-seq-wins rule (a list baseline can never overwrite a newer push
   * frame). Absent when no value is available (no registry, no cache row for
   * a cold session, or a fail-soft cache read miss); a listing client treats
   * absence as "no title yet", exactly like a blank session.
   */
  projections?: SessionProjectionsBlock
  /**
   * Collaboration visibility for this session in a project runtime. Present
   * only when the session is project-scoped and the collaboration service
   * answered the visibility query; personal-scope sessions omit it.
   */
  visibility?: 'project' | 'private'
  /**
   * Owning project id, when this session belongs to a project runtime.
   * Present only when the collaboration service identified the project.
   */
  projectId?: number
}

/** One session-content search result; display metadata stays owned by `session.list`. */
export interface SessionSearchItem {
  sessionId: SessionId
  /** Plain-text excerpt around the strongest matching visible message. */
  snippet: string
}

/** Session-domain unary methods (the map keys session.* of RpcMethodMap). */
export interface SessionsApi {
  /** Lists persisted sessions (updatedAt descending). v1 returns everything; cursor is a reserved seat, unimplemented. */
  list(request: RpcRequest<{ cursor?: string }>): Promise<RpcResponse<{ items: SessionSummary[] }>>

  /**
   * Searches the current user/assistant/steering message surface across
   * sessions visible to `list`. The optional archived flag selects one archive
   * state before the limit applies. Results contain at most 20 sessions and carry
   * no continuation cursor; `hasMore` asks the client to refine the query.
   */
  search(
    request: RpcRequest<{ query: string; archived?: boolean }>,
    signal: AbortSignal,
  ): Promise<RpcResponse<{ items: SessionSearchItem[]; hasMore: boolean }>>

  /**
   * Creates a real session and its idle agent. At most one of `workspaceId` /
   * `cwd` is accepted; an omitted project uses the Host cwd. A caller may
   * preallocate `sessionId`: retries with the same id and cwd return the same
   * session, while a different cwd fails with `session-conflict`. Workspace
   * creation attaches the session after publication; an attach failure
   * returns `workspace-attach-failed` with the published session id.
   *
   * `agentPreset` names the composition the new session's agent is built
   * from; omitted, the effective default applies — the user's stored choice
   * where one exists, else the deployment's own. The resolved id is stored on
   * the session header, so a later resume rebuilds the same agent. An unknown
   * id fails with `agent-preset-not-found`, and a preset whose composition
   * cannot be mounted fails with `agent-preset-invalid`.
   *
   * `sshTarget` binds the session to a registered managed SSH target: the
   * runtime resolves the caller's authorization, mounts the remote
   * fs/subprocess/sandbox providers into the agent scope, and records the
   * binding on the session header. `cwd` is then a path on that host — the
   * Host does not mkdir it locally. Adoption or resume under a different
   * target fails with `ssh-target-conflict`; losing the grant mid-session
   * disposes the connection.
   */
  create(request: RpcRequest<{
    workspaceId?: WorkspaceId
    cwd?: string
    sessionId?: SessionId
    agentPreset?: string
    sshTarget?: number
    visibility?: 'project' | 'private'
    /** Register the Host's default directory as the workspace for this create. */
    defaultWorkspace?: true
    /** Return the workspace location and only this session's membership. */
    includeWorkspace?: true
    /** Request a bounded, read-authorized tail with a versioned prepared create. */
    includeInitialHistory?: true
    reuseWorkspaceBlank?: true
    draftId?: SessionDraftId
  }>): Promise<RpcResponse<{
    sessionId: SessionId
    agentPreset?: string
    sshTarget?: number
    draft?: true
    workspace?: WorkspaceView
    initialHistory?: SessionHistoryPage
  }>>

  /**
   * Reads a window of history events; page boundaries align to append-origin message
   * boundaries: one page = all raw events owned by a whole number of such messages (including
   * their chunk / tool events), never cut mid-message. Model-only replacement copies consume no
   * `maxMessages`, so a compaction's `compaction/summary` record stays on the page of its replacement. The tail
   * page (beforeSeq absent) additionally carries the in-flight
   * partial — chunk events already emitted for the last unfinalized message.
   * Each entry pairs the raw SessionEvent with the host-computed view (tool events whose
   * presenter produced one, evaluated against the registry at pagination time); the client
   * rebuilds the surface from the events with the shared fold.
   * The tail page — and only the tail page — additionally carries `projections`
   * when the deployment mounts the session-projection registry: every moment
   * the client needs a fresh baseline already pulls the tail page, and
   * loadOlder (the only beforeSeq path) is the only path that never needs one.
   * A deployment without the registry serves histories without the block.
   * Reading history uses an attached Session or a bounded persistence page and
   * never resumes or publishes an Agent. Providers without the page capability
   * may use their compatibility inspection path.
   * `toolCallId` selects the complete turn containing a root or nested call,
   * independently of the chat window, with no projections or older-page cursor.
   * It cannot be combined with pagination or conversation-only detail. Missing
   * calls return an empty window; reads never activate an Agent.
   * `detail` selects the download gear after pagination: `'conversation'`
   * omits `assistant/attempt` records whose turn and step completed with an
   * append-origin `assistant/message` on the same page and reports them as
   * `omittedSpans`; omitted or `'full'` returns every event on the page.
   * Attempts without that message — failed steps, cancellations, the
   * in-flight tail — stay. Persistence and model context are unchanged.
   * @param signal - optional in-process cancellation for the persistence read
   * and presenter derivation; it is never serialized on the wire.
   */
  history(request: RpcRequest<{
    sessionId: SessionId
    /** Require a currently openable conversation when preparing a pane. */
    onlyActive?: true
    /** Request the current root's selection metadata with an active conversation tail. */
    restoreSelection?: true
    toolCallId?: ToolCallId
    beforeSeq?: number
    maxMessages?: number
    detail?: HistoryDetail
  }>, signal?: AbortSignal):
  Promise<RpcResponse<SessionHistoryPage>>

  /**
   * Reads bounded navigation metadata without loading event or chunk payloads.
   * The result is advisory and must be refreshed after the session revision
   * changes; an unavailable index does not make `session.history` unavailable.
   * @param request - session identity and optional marker limit.
   * @param signal - in-process cancellation for the indexed read.
   * @returns turn markers and their bounded previews.
   */
  historyIndex(request: RpcRequest<{
    sessionId: SessionId
    maxItems?: number
  }>, signal?: AbortSignal): Promise<RpcResponse<SessionHistoryIndex>>

  /**
   * Reads a fresh advisory model directory for an ordinary session. Provider
   * lookups run independently; subagents reject with `agent-busy`.
   */
  models(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<SessionModels>>

  /**
   * Selects the complete model selection for this session. Exact model metadata
   * validates an optional reasoning effort, while catalog membership remains
   * advisory. Session-backed subagents reject with `agent-busy`. The response
   * acknowledges the Session-local selection without waiting for the default
   * save to settle; default saves run in the background in submission order
   * and a failure logs a warning while leaving the Session selection intact.
   */
  selectModel(request: RpcRequest<{
    sessionId: SessionId
    provider: string
    model: string
    reasoningEffort?: string
  }>):
  Promise<RpcResponse<{ selected: ModelSelection }>>

  /**
   * Renames a session: appends a `session/title` event with the `user`
   * source, which pins the title against automatic regeneration. The
   * normalized accepted title and the title event's seq return so the caller
   * can settle its projection cell without waiting for the push frame. A
   * title that normalizes to empty fails with `title-invalid`. With
   * `preserveForkNumber`, a trailing fork number must fit in full.
   * Session-backed subagents reject with `agent-busy`.
   */
  rename(request: RpcRequest<{ sessionId: SessionId; title: string; preserveForkNumber?: boolean }>):
  Promise<RpcResponse<{ title: string; seq: number }>>

  /**
   * Forks a new session from a completed-turn prefix of the source. `atSeq`
   * anchors the cut: the boundary is the first `turn/end` at or after it
   * (a message's fork button passes the message seq, so the fork includes
   * that whole turn); a boundary past the log end, or an omitted `atSeq`,
   * falls back to the source's last completed turn. An in-log anchor whose
   * turn is still open fails with `fork-unavailable` instead of clipping to
   * an earlier turn. The child inherits the source cwd, latest logged model
   * target and `parentSessionId` lineage; the seed prefix carries the source
   * title. When the host mounts `sessionProjections`, the response carries the
   * child's list-level `projections` block so clients observe child-specific
   * markers such as `sideConversation` without racing the mux stream. Reading
   * the source uses attached state or persistence inspection without acquiring
   * an Agent. Workspace attachment follows the source directly, or the nearest
   * workspace-owning ancestor when the source is a subagent.
   */
  fork(request: RpcRequest<{ sessionId: SessionId; atSeq?: number; forkPurpose?: 'sidechat' }>):
  Promise<RpcResponse<{ sessionId: SessionId; projections?: SessionProjectionsBlock }>>

  /**
   * Sends text, temporary image bytes, and document ids to an ordinary session Agent after durable host admission.
   * Only image and document parts require their corresponding storage services; text-only prompts require neither.
   * Browser callers attach their current IANA zone;
   * the Host validates, canonicalizes, and records it on that exact user message. Omission remains
   * valid for non-browser callers. Session-backed subagents reject with `agent-busy` and use
   * the `subagents/prompt` Remote.
   * @param request - authorized Session's exact prompt, carrier identity, and receipt option.
   * @param observe - optional metadata-only observer owned by the Host carrier.
   * @returns the prompt acceptance or a refusal with no new acceptance receipt.
   */
  prompt(request: RpcRequest<{
    sessionId: SessionId
    mode: 'queue' | 'steer'
    content: PromptContentPart[]
    clientTimeZone?: string
    /** Optional browser-owned identity used to reconcile an optimistic submission echo. */
    requestId?: RpcId
    /** Require a recoverable, durably flushed admission receipt. */
    durable?: true
    /** Authorize a separate, read-only consultation fork at this source. */
    consultFrom?: SessionId
  }>, observe?: PromptAdmissionObserver):
  Promise<RpcResponse<{ accepted: true }>>

  /** Read the original submitter's receipt. A watch observes a live chat delivery without reading stored history. */
  promptStatus(request: RpcRequest<{
    sessionId: SessionId
    requestId: RpcId
    confirmInput?: true
    watch?: { timeoutMs: number; afterCursor?: string }
  }>, signal?: AbortSignal):
  Promise<RpcResponse<{ state: 'accepted' | 'unknown'; inputProof?: string; progress?: PromptProgress }>>

  /** Reads one durable image after proving that this session's log references its id. */
  attachment(request: RpcRequest<{ sessionId: SessionId; attachmentId: AttachmentIdType }>):
  Promise<RpcResponse<{ attachment: ImageAttachmentRef; data: string }>>

  /**
   * Edits, removes, or strictly steers one pending queued occurrence on an
   * ordinary session, resuming a cold Agent first so restored Inbox rows are
   * readable. Session-backed subagents reject with `agent-busy`.
   */
  updateQueue(request: RpcRequest<{ sessionId: SessionId; itemId: MessageId; action: QueueAction }>):
  Promise<RpcResponse<{ accepted: true }>>

  /**
   * Stops an ordinary session's active turn, preserving pending inbox work
   * that resumes in FIFO order after cancellation settles. Session-backed
   * subagents reject with `agent-busy`.
   */
  cancel(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<{ accepted: true }>>

  /**
   * Publish the session's live Agent because the client now presents it.
   * Presentation is the open-intent boundary: ambient scopes, startup
   * prefetch, and read-only catalog loads stay cold, while a rendered
   * conversation resolves the Agent so opened sessions meet the
   * open-publishes-Agent contract. Session-backed subagents reject with
   * `agent-busy`; archived sessions reject like other mutating entry points.
   */
  activate(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<{ accepted: true }>>

}
