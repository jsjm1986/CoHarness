/**
 * The outward sessions-service face — what `ctx.sessions` exposes to feature
 * packages and the renderer host, and therefore exactly what the test
 * runtime's sessions double must implement. Wire-pump entry points
 * (handleMuxEnvelope/handleConnected/refresh) and runtime internals stay on
 * the concrete class; cross-domain consumers keep the narrower
 * [SessionsPort](./sessions-port.ts). Widening this interface is the
 * explicit act of widening what features may do to the sessions domain.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {
  JobView, RpcResult, SessionId, SubagentAddress, WorkspaceView,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { ConnectionRuntimeTarget } from '@deepseek-ai/dsh-client-connection/client'
import type { HostObservable, SessionMaybeProvideInfo, SessionProvideInfo } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionReferenceSource } from '../index.ts'
import type { AgentContext } from '../scope.ts'
import type { SessionSearchResultItem } from '../sessions/manager.ts'
import type {
  SessionBinding, SessionListState, SessionProvideDescriptor,
} from '../sessions/service.ts'
import type { SessionFace } from './session.ts'
import type { ObservableSnapshot } from './store.ts'

export type { AgentContext } from '../scope.ts'

/** Account Gateway target used to bind a workbench pane to one runtime. */
export type SessionRuntimeTarget = ConnectionRuntimeTarget

/** Browser-observed time to read a successful Session list on a verified Runtime and computer. */
export interface SessionListReadTiming {
  readonly nodeId: NonNullable<SessionRuntimeTarget['nodeId']>
  readonly runtimeId: NonNullable<SessionRuntimeTarget['runtimeId']>
  readonly durationMs: number
}

/** Request-local content results and independent outcomes of already connected Runtime searches. */
export interface SessionSearchProgress {
  readonly items: readonly SessionSearchResultItem[]
  readonly hasMore: boolean
  readonly targets: readonly { runtime: SessionRuntimeTarget; status: 'pending' | 'ready' | 'error' }[]
}

/** Known Session identity or durable direct-parent subagent address; an address owns no lifetime. */
export type SessionTarget = SessionId | SubagentAddress

/** One independent use of an exact Client generation, without Host Agent ownership. */
export interface SessionReference extends Disposable {
  readonly sessionId: SessionId
  /** Shared binding; access fails after reference release or generation disposal. */
  readonly binding: SessionBinding
  /** Cancellable initial history settlement, following a reconnect's replacement read.
   * A current read error remains observable in the binding. */
  readonly ready: Promise<SessionBinding>
  /** Release once; the final reference starts local scope and history teardown. */
  release(): void
}

/** Consumer identity and optional cancellation of one acquisition waiter. */
export interface SessionRetainOptions {
  readonly source: SessionReferenceSource
  readonly signal?: AbortSignal | undefined
  /** Use the prepared tail when initial Workspace selection admitted an active root and this document can verify its owner. */
  readonly preferPreparedHistory?: true
}

/** Local ownership counts, independent of catalog membership and never persisted. */
export interface SessionRetainInfo {
  readonly referenceCount: number
  /** Positive source counts only; a source without references is absent. */
  readonly retainedBy: Readonly<Partial<Record<SessionReferenceSource, number>>>
}

/** The sessions-service face injected as `ctx.sessions`. */
export interface ISessions {
  /**
   * Begin an asynchronous navigation intent, superseding any earlier intent.
   * Selecting, clearing, scope changes, and owner disposal cancel it.
   * @param options - Optional originating composer to hold until preparation settles.
   * @returns cancellation to check before publishing a late navigation result.
   */
  beginNavigation(options?: { readonly blockInputFor?: SessionId | undefined }): AbortSignal
  /** Release this intent's composer hold; a superseding intent keeps its own hold.
   * @param signal - Original intent returned by beginNavigation.
   */
  finishNavigation(signal: AbortSignal): void
  /**
   * Retain an exact Client generation and start its shared initial history opening.
   * @param target - known identity or durable direct-parent address.
   * @param options - required consumer source and optional independent waiter cancellation.
   * @returns an owned reference immediately; await `reference.ready` when the initial open attempt must settle first.
   */
  retain(target: SessionTarget, options: SessionRetainOptions): SessionReference
  /**
   * Hold one reference through callback settlement, including synchronous and asynchronous failures.
   * @param target - Session to acquire.
   * @param options - source and acquisition cancellation.
   * @param operation - callback using the reference only until its returned value or Promise settles.
   * @returns the callback result after release; acquisition and callback failures propagate unchanged.
   */
  using<T>(target: SessionTarget, options: SessionRetainOptions, operation: (reference: SessionReference) => T | Promise<T>): Promise<T>
  /**
   * Observe local reference counts without retaining, creating a scope, or opening history.
   * The returned source keeps stable identity across same-id generations and remains allocated
   * until the Client root is disposed, even after its final subscriber leaves.
   * @param id - explicit Session identity; Host existence is not implied.
   * @returns a stable read-only source across same-id generations, with zero counts when none is live.
   */
  retainInfo(id: SessionId): ObservableSnapshot<SessionRetainInfo>
  /** The useSessions standard feed (list rows + current selection; read face — writes stay inside the domain). */
  readonly list: ObservableSnapshot<SessionListState>
  /** Current authenticated space list; unlike list, it excludes staged workbench targets. */
  readonly currentScopeList?: ObservableSnapshot<SessionListState>
  /** Recent successful Session-list reads for verified, connected Runtime targets. */
  readonly listReadTimings?: HostObservable<readonly SessionListReadTiming[]>
  /**
   * Refresh the authenticated current space's Session baseline, sharing an in-flight pull.
   * Additional workbench targets are unaffected. Failures remain in list state/error;
   * the arrival phase and previously received rows stay available.
   * @returns completion of the current or newly started attempt; account withdrawal completes without a read.
   */
  refresh(): Promise<void>
  /** Atomic current-session provide projection (the renderer host's `sessions.provideInfo` feed). */
  readonly currentProvideInfo: HostObservable<SessionMaybeProvideInfo>
  /**
   * Monotonic revision after bundle acquisition, final release, provider-roster changes,
   * or runtime ownership changes. Explicit Session selectors reread `provideInfoFor`
   * and retain an unchanged bundle's identity. Older hosts may omit this source.
   */
  readonly provideInfoRevision?: HostObservable<number>
  /** Resolve the standard-props bundle without selecting or staging a Session.
   * @param id - listed or retained Session identity.
   * @returns the bundle, or undefined when the identity cannot be resolved.
   */
  provideInfoFor(id: SessionId): SessionProvideInfo | undefined
  /**
   * The `session.search` result bound the wire schema fixes, exposed to
   * presentation as injected data. Not per-connection state: every transport
   * (fixture included) reports the same number.
   */
  readonly searchResultLimit: number
  /** Change a visible session's reading reminder without activating it.
   * @param id - exact session identity in this list.
   * @param unread - whether to show the reminder.
   */
  markUnread?(id: SessionId, unread: boolean): void
  /**
   * Select a session as current. Explicit selection publishes the Session's
   * live Agent on the Host; automatic selection paths (startup restore,
   * retained panes) pass `activate: false` so their presentations stay cold.
   * @param id - session id (must exist in the list; unknown ids fail loud).
   * @param options - `activate: false` keeps the presented Session cold;
   * `preserveNavigation: true` fills a vacuum without starting a navigation
   * epoch, so an in-flight startup recovery survives a fallback open it would
   * otherwise supersede — reserved for ambient boot restoration, never user
   * gestures.
   */
  open(id: SessionId, options?: { activate?: boolean; preserveNavigation?: boolean }): void
  /**
   * Open a healthy catalog child through its exact direct-parent address.
   * @param address - catalog-derived parent and child ids.
   */
  openSubagent(address: SubagentAddress): void
  /**
   * Resolve an already discovered direct-parent address without opening it.
   * @param id - possible addressed child id.
   * @returns the retained address, when present.
   */
  subagentAddress(id: SessionId): SubagentAddress | undefined
  /**
   * Report one menu opening or closing a catalog. Each open needs a matching close.
   * @param parentSessionId - catalog owner.
   * @param open - current menu state.
   */
  setSubagentCatalogOpen(parentSessionId: SessionId, open: boolean): void
  /**
   * Refresh one direct-child catalog.
   * @param parentSessionId - catalog owner.
   * @returns completion of the current or newly started refresh.
   */
  refreshSubagents(parentSessionId: SessionId): Promise<void>
  /**
   * Observe one background job's live output under `list.observedJobs`;
   * reference-counted, so overlapping viewers share one read channel. The
   * roster row itself keeps converging through `session/jobs` frames.
   * @param sessionId - owning session used for the fenced read; undefined for an unowned job.
   * @param jobId - job to observe.
   * @returns release for this observer's reference; the last release stops the channel.
   */
  observeJob(sessionId: SessionId | undefined, jobId: JobView['id']): () => void
  /**
   * Kill one background job on a human's behalf. Pure passthrough — the row's
   * terminal state converges through `session/jobs`, and the caller owns
   * error presentation.
   * @param sessionId - session whose job list carries the job.
   * @param jobId - the job row's registry id.
   * @returns whether the registry admitted the request.
   */
  killJob(sessionId: SessionId, jobId: JobView['id']): Promise<boolean>

  /**
   * Record the composition one session now runs. The agent-preset seat calls
   * this after a successful blank-session switch, so the header label moves
   * with the composition instead of waiting for the next full list refresh.
   * @param sessionId - the switched session.
   * @param agentPreset - the preset id the host confirmed.
   */
  noteAgentPreset(sessionId: SessionId, agentPreset: string): void
  /** Clear the current selection into the no-session view state. */
  clear(): void
  /**
   * Speculatively warm a listed Session's bounded tail page before explicit open.
   * No-op when the Session is already staged, warm, blank, archived, or at the
   * concurrent prefetch cap; an explicit open joins any in-flight prefetch.
   * @param id - listed Session identity.
   */
  prefetch?(id: SessionId): void
  /** Replace additional history windows retained alongside the current Session.
   * @param ids - eligible Session identities; duplicates and unknown ids are ignored.
   */
  setAdditionalStaged(ids: readonly SessionId[]): void
  /**
   * Search the Host's visible message-content index. Results stay
   * request-local; the list snapshot remains the metadata authority.
   * @param query - non-blank literal phrase.
   * @param signal - cancellation for a superseded search.
   * @param progress - receives each connected Runtime's outcome without waiting for other computers; omitted keeps one final result.
   * @param archived - include only archived sessions if true, active ones if false, or both if omitted.
   * @returns bounded results, or a business/transport error.
   */
  search(
    query: string,
    signal: AbortSignal,
    progress?: (value: SessionSearchProgress) => void,
    archived?: boolean,
  ): Promise<RpcResult<{ items: SessionSearchResultItem[]; hasMore: boolean }>>
  /**
   * Fork a session from a completed-turn prefix of the source; on resolution
   * the child is in the list store and `open()` can target it.
   * @param opts - source session id, the optional event seq anchoring the
   *   cut (the boundary is the first turn/end at or after it; an in-log
   *   anchor in an open turn is unavailable rather than clipped backward),
   *   and whether to increment an inherited durable title before resolving.
   *   With onRenameFailure, failed naming reports the proposed title and the fork still resolves.
   * @returns the published child session id.
   * @throws when creation fails or a naming failure has no handler.
   */
  fork(opts: {
    /** Require the mounted initializer before publishing the child. */
    forkPurpose?: 'sidechat'
    sessionId: SessionId
    atSeq?: number
    increaseTitle?: boolean
    onRenameFailure?: (proposedTitle: string) => void
  }): Promise<SessionId>
  /**
   * Register a per-session standard-props provider (hooks become `use<Name>`
   * selector hooks on the render side; props spread verbatim).
   * @param descriptor - static member roster plus per-session resolver.
   * @returns disposer removing the provider.
   */
  provide(descriptor: SessionProvideDescriptor): () => void
  /**
   * Borrow an already-retained Agent-scoped context without extending its lifetime.
   * @param id - session id.
   * @returns the live context, or undefined without a retained generation.
   */
  scope(id: SessionId): AgentContext | undefined
  /**
   * Read the Agent scope tag off a context (service-method boundary: fetch
   * bundles must reach scope resolution through ctx.sessions).
   * @param ctx - any client context.
   * @returns the session id, or undefined on root contexts.
   */
  scopeOf(ctx: Context): SessionId | undefined
  /**
   * Resolve the session face behind an Agent-scoped context.
   * @param ctx - an Agent-scoped context.
   * @returns the session face, or undefined when the ctx is untagged or its scope was pruned.
   */
  sessionOf(ctx: Context): SessionFace | undefined
  /**
   * Borrow an already-retained Session binding without extending its lifetime.
   * @param id - session id.
   * @returns the live binding, or undefined without a retained generation.
   */
  binding(id: SessionId): SessionBinding | undefined
  /** Resolve one original Host ID to its runtime-qualified browser key.
   * @param id - original Host Session ID.
   * @param target - explicit runtime, or the verified bootstrap runtime.
   * @returns account-local browser resource key.
   */
  keyFor?(id: SessionId, target?: SessionRuntimeTarget): SessionId
  /** Hold a runtime through discovery, asynchronous work, and synchronous reference adoption.
   * @param target - runtime retained against inactivity cleanup; this grants no access.
   * @param signal - consumer lifetime or navigation cancellation.
   * @param operation - work that adopts any continuing Session references before settling.
   * @returns the operation result or failure; cancellation releases the runtime hold immediately.
   */
  usingRuntime?<T>(target: SessionRuntimeTarget, signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T>
  /** Prepare an explicitly selected Runtime for management without opening or creating a Session.
   * The caller retains it through `usingRuntime` while its view remains mounted.
   * @param target - captured account Runtime; directory browsing never calls this method.
   * @param signal - management-view lifetime or superseding navigation.
   * @returns completion after the exact target's initial connection and Session directory settle.
   */
  prepareRuntime?(target: SessionRuntimeTarget, signal: AbortSignal): Promise<void>
  /** Check whether the verified entry supports prepared Session operations on this allocation.
   * @param target - captured Runtime and personal or project space.
   * @returns whether the versioned operations are available.
   */
  preparedOperationsAvailable?(target: SessionRuntimeTarget): boolean
  /** Create an explicitly addressed Session and return its verified Workspace location.
   * @param target - exact selected allocation.
   * @param options - one intent's fixed Session and draft identifiers, and optional Workspace.
   * @param signal - view owner cancellation.
   * @returns the qualified Session and the Workspace hint for this conversation only.
   */
  createPreparedSession?(target: SessionRuntimeTarget, options: import('./session-create.ts').SessionCreateOptions, signal: AbortSignal): Promise<{ sessionId: SessionId; workspace: WorkspaceView }>
  /** Discover an account-visible Session in its target runtime before retaining history.
   * Concurrent verification shares a pending Workspace read; later calls repull after settlement.
   * @param target - account runtime that owns the session's workbench binding.
   * @param id - listed session identity to materialize.
   * @param signal - cancels only this discovery; absent callers use the runtime lifetime.
   * @returns true for a listed, unarchived Session; metadata or authorization failures reject.
   */
  ensureSession?(target: SessionRuntimeTarget, id: SessionId, signal?: AbortSignal): Promise<boolean>
  /** Create a new conversation in an explicitly selected account runtime.
   * @param target - account runtime that hosts the new session.
   * @param signal - cancels discovery and prevents late selection; an accepted Host creation is not rolled back.
   * @param options - captured Workspace and blank-conversation creation options.
   * @returns the created session identity.
   */
  createSession?(target: SessionRuntimeTarget, signal?: AbortSignal, options?: import('./session-create.ts').SessionCreateOptions): Promise<SessionId>
  /** Reconcile the bootstrap connection with the account's current scope.
   * The first declaration preserves startup navigation; later target changes supersede it.
   * Previously cancelled user navigation remains cancelled.
   * @param target - runtime the account scope now resolves to.
   */
  setBaseRuntimeTarget?(target: SessionRuntimeTarget): void
  /** Resolve the durable runtime identity, including a Session using the base connection.
   * @param id - known Session identity.
   * @returns its account runtime, or undefined when ownership is unknown.
   */
  runtimeIdentityFor?(id: SessionId): SessionRuntimeTarget | undefined
  /** Resolve an alternate transport target for one Session.
   * @param id - session identity to locate.
   * @returns the alternate target; undefined also denotes the existing base connection.
   */
  runtimeTargetFor?(id: SessionId): SessionRuntimeTarget | undefined
}
