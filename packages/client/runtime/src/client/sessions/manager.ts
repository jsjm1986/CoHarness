// SessionManager: the instance cluster Map<SessionId, Session> (lazy-built, resident) + the frame
// dispatch entry + list state, constructed and held by SessionRuntime (one per client runtime).
// List data never enters zustand; React connects via subscribe/getListSnapshot.

import type {
  IApiClient, HostFrame, MuxFrame, RpcError, RpcRequest, RpcResult, SessionId,
  SessionSummary as WireSessionSummary, SubagentAddress, SubagentCatalog, JobView, JobOutputValue, WorkspaceId,
} from '@deepseek-ai/dsh-api-remotes/client'
// Value import from the inline-safe wire layer (not the connection plugin):
// plugin-to-plugin value imports are a bundle purity error.
import { transportError } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { SessionCreateOptions } from '../contract/session-create.ts'
import { mergeOrderedBaseline } from '../ordered-baseline.ts'
import type { ConversationRuntime } from './conversation-assembler.ts'
import type { SessionListEntry, TitledSessionSummary } from './lineage.ts'
import { flattenLineage } from './lineage.ts'
import { SessionReading } from './reading.ts'
import type { PendingInteractionStatus } from './pending.ts'
// Type-only merge edge: the title domain's client-namespace outlet declares
// the 'title' projection key this manager projects into list rows (and any
// useProjection('title') consumer reads). Zero value imports by construction.
import type {} from '@deepseek-ai/dsh-session-title/client'
import type { SessionProjectionMap } from '@deepseek-ai/dsh-session-projection/types'
import { Notifier } from './notifier.ts'
import { ProjectionValueStore } from './projection-store.ts'
import { hasConversationContent, PAGE_MESSAGES, Session, type WarmTailHit } from './session.ts'
import { WarmTailCache, warmTailLastSeq, type WarmTailSnapshot } from './warm-tail.ts'
import type { SessionRemotes } from './remotes.ts'
import type { RemoteFailure } from '@deepseek-ai/dsh-typert-protocol'

/**
 * List arrival lifecycle, orthogonal to the pull-activity `state` axis:
 * `pending` (no successful pull yet — an empty items array means "nothing
 * arrived", not "nothing exists") → `ready` (at least one pull landed).
 * Monotone: `ready` never steps back — later pull failures and reconnect
 * re-pulls ride the `state`/`error` axis, which is where failure is modeled
 * (no `error` phase here; that would duplicate `state`).
 */
export type SessionListPhase = 'pending' | 'ready'

/** Request-local content hit returned to sidebar search consumers. */
export interface SessionSearchResultItem {
  sessionId: SessionId
  snippet: string
}

/** Immutable session-list snapshot for useSessionList. */
export interface SessionListSnapshot {
  items: readonly SessionListEntry[]
  /** Selected Session id (validated against items; masked to undefined while its session is off the list). */
  current: SessionId | undefined
  state: 'idle' | 'loading' | 'error'
  /** Arrival lifecycle (see {@link SessionListPhase}); `state` stays the pull-activity axis. */
  phase: SessionListPhase
  error: RpcError | null
  subagentsByParent: Readonly<Record<SessionId, SubagentCatalogSnapshot>>
  /** Background jobs per session; an absent key is an empty set. */
  jobsBySession: Readonly<Record<SessionId, readonly JobView[]>>
  /** Live output observation per expanded job row; an absent key means unobserved. */
  observedJobs: Readonly<Record<string, ObservedJob>>
  currentAddress: SubagentAddress | undefined
}

/** One parent-addressed durable catalog projected through the sessions snapshot. */
export interface SubagentCatalogSnapshot extends SubagentCatalog {
  state: 'loading' | 'ready' | 'error'
  /** Remote refusal once catalog load rides the generated Remote; `RpcError` while a carrier still reports through the domain catalog. */
  error: RpcError | RemoteFailure | null
}

interface CatalogInflight {
  readonly promise: Promise<void>
  readonly expandableRows: Set<SessionId>
  readonly activityRows: Map<SessionId, 'running' | 'inactive'>
  /** Removal-time invalidation replayed over the response this request predates. */
  parentAvailableOverride: false | undefined
}

/** Maximum resident-session history rebuilds admitted after one reconnect. */
const MAX_RESYNC_CONCURRENCY = 4
/** Maximum concurrent hover/pointerdown tail prefetches per Runtime. */
const MAX_PREFETCH_CONCURRENCY = 2
/** Bounded per-job render tail, in UTF-16 code units. */
const JOB_RENDER_TAIL_LIMIT = 128 * 1024

interface PrefetchInflight {
  readonly controller: AbortController
  promise: Promise<Awaited<ReturnType<IApiClient['sessions']['history']>> | undefined>
  maxObservedSeq: number | null
  stale: boolean
}
/** Observation poll cadence for one expanded job row, in milliseconds. */
const JOB_OBSERVE_POLL_MS = 1_000

/** One observed job's live view state: accumulated bounded output tail plus lifecycle. */
export interface ObservedJob {
  readonly jobId: JobView['id']
  /** Accumulated output tail, bounded to the render limit. */
  readonly text: string
  /** True when bytes before {@link text} were dropped (eviction, resume gap, or the render bound). */
  readonly gapBefore: boolean
  /** True while the observation is live and the job has not settled. */
  readonly streaming: boolean
  /** Terminal observation failure, when a read ended abnormally. */
  readonly error?: string
}

/** Mutable observation bookkeeping behind one {@link ObservedJob} view. */
interface ObservedJobState {
  view: ObservedJob
  /** Resume offset for the next read (the last response's `next`). */
  cursor: number | undefined
}

/** Wait out one poll interval, resolving early when the observation is released. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

type SessionListMutation =
  | { kind: 'upsert'; presetSelected?: true; summary: ClientSessionSummary }
  | { kind: 'remove'; sessionId: SessionId }
  | { kind: 'status'; sessionId: SessionId; running: boolean }
  | { kind: 'activity'; sessionId: SessionId; updatedAt: number }
  /** Local first-send flip: the sender clears blank without waiting for a host frame. */
  | { kind: 'engaged'; sessionId: SessionId; seq: number }

/** Wire summary plus the local Workspace hint retained for a blank draft. */
type ClientSessionSummary = WireSessionSummary & { workspaceId?: WorkspaceId }

/** Stable identity of a frame retained until an uninstantiated Session can consume it. */
function bufferedRequestKey(envelope: RpcRequest<MuxFrame>): string | undefined {
  const frame = envelope.payload
  switch (frame.type) {
    case 'approval/requested': return `a:${frame.approvalId}`
    case 'question/requested': return `q:${envelope.rpcId}`
    case 'session/queue': return 'queue'
    /* v8 ignore next -- pendingBuffers contains only the three frame types above. */
    default: return undefined
  }
}

/** Match ui-user-questions's binary plan-review routing at the wire boundary. */
function questionInteractionStatus(
  questions: Extract<MuxFrame, { type: 'question/requested' }>['questions'],
): PendingInteractionStatus {
  if (questions.length !== 1) return 'question'
  const question = questions[0] as typeof questions[number]
  const intent = question.intent
  if (intent?.kind !== 'plan-review' || question.detail === undefined) return 'question'
  if (question.multiSelect === true) return 'question'
  const options = question.options ?? []
  if (options.length > 2) return 'question'
  return options.some(option => option.label === intent.approve) ? 'plan-review' : 'question'
}

/** Instance cluster + frame entry + the session list. */
export class SessionManager {
  private readonly sessions = new Map<SessionId, Session>()
  /** Pre-instantiation buffer for answerable requests and the queued-turn snapshot, which history
   *  cannot reconstruct on open. Live requests remain until resolution; queue and replay duplicates
   *  compact by identity. Instantiation replays and clears it, while removal drops it. */
  private readonly pendingBuffers = new Map<SessionId, RpcRequest<MuxFrame>[]>()
  /** Outstanding answerable interactions per session, keyed by their stable request identity.
   *  Manager-owned rather than read off Session instances because the sidebar must light up for
   *  sessions never instantiated. Cleared per connection generation — the reopen replay re-adds
   *  still-pending requests — and on session-removed. */
  private readonly pendingInteractions = new Map<SessionId, Map<string, PendingInteractionStatus>>()
  private readonly reading: SessionReading
  /** Per-session projection value stores, retained independently of instance arrival (the
   *  title-snapshot precedent, generalized): push frames land here whether or not the Session
   *  is instantiated (list rows read the 'title' key), and an instantiated Session adopts the
   *  same store so history-baseline seeding and frames converge on one row set. */
  private readonly projectionStores = new Map<SessionId, ProjectionValueStore>()
  /** Session ids with durable evidence of non-empty conversation content. */
  private readonly engagedSessions = new Set<SessionId>()
  /** Missing session ids observed on live frames that have already triggered one reconciling list pull. */
  private readonly reconciledMissingIds = new Set<SessionId>()
  /** New identities received after the in-flight list request took its snapshot. */
  private readonly pendingMissingIds = new Set<SessionId>()
  /** Retain local blank Sessions until their first visible message. Null retains a published, ungrouped draft. */
  private readonly draftWorkspaceIds = new Map<SessionId, WorkspaceId | null>()
  private summaries: ClientSessionSummary[] = []
  private listState: 'idle' | 'loading' | 'error' = 'idle'
  /** Arrival phase; the pending → ready edge fires on the first successful pull (see SessionListPhase). */
  private listPhase: SessionListPhase = 'pending'
  private listError: RpcError | null = null
  private listInflight: Promise<void> | null = null
  /** Mutations arriving after a list request starts are replayed over its response. */
  private listMutations: SessionListMutation[] | null = null
  private readonly addresses = new Map<SessionId, SubagentAddress>()
  /** Sessions whose live Agent was published by an explicit open; reconnect re-publishes them. */
  private readonly activated = new Set<SessionId>()
  private readonly recoveryReadOnly = new Set<SessionId>()
  private readonly catalogs = new Map<SessionId, SubagentCatalogSnapshot>()
  private readonly catalogInflight = new Map<SessionId, CatalogInflight>()
  /** Catalog owners whose membership changed while a pull was in flight: one trailing refresh after it settles. */
  private readonly lifetime = new AbortController()
  private readonly catalogStale = new Set<SessionId>()
  private readonly openCatalogs = new Map<SessionId, number>()
  private readonly catalogDebounce = new Map<SessionId, ReturnType<typeof setTimeout>>()
  /** Connection generation used to invalidate queued resync work. */
  private resyncGeneration = 0
  /** Resident sessions waiting for the current generation's rebuild. */
  private resyncQueue: Session[] = []
  private resyncWorkers = 0
  /** One resync per session at a time; a newer generation waits then retries. */
  private readonly resyncInflight = new Map<SessionId, Promise<void>>()
  /** Bounded pure-data LRU cache of off-stage Session tails for instant re-entry. */
  private readonly warmTailCache = new WarmTailCache()
  private readonly persistedTails = new WeakSet<WarmTailSnapshot>()
  /** Single-flight speculative tail prefetches started from hover/pointerdown intent. */
  private readonly prefetchInflight = new Map<SessionId, PrefetchInflight>()
  /** True between disconnect and reconnect so speculative prefetches do not fire into a dead carrier. */
  private disconnected = false
  /** True while `summaries` holds only locally hydrated shell rows awaiting live Host validation. */
  private shellHydratedPending = false
  /** True after an explicit local selection or Host-accepted restore while `listPhase === 'pending'`. */
  private selectionValidated = false
  /** Optional persistent tail cache observer (Tier 2 IndexedDB). */
  private localTailHooks: {
    readonly onTailUpdated: (sessionId: SessionId, snapshot: WarmTailSnapshot) => void
    readonly onSessionRemoved: (sessionId: SessionId) => void
  } | undefined
  /**
   * Background jobs per session, last-wins from `session/jobs`. An empty set
   * is stored as an absent key, so absence and `[]` are one representation.
   */
  private readonly jobsBySession = new Map<SessionId, readonly JobView[]>()
  /** Live output observation state keyed by job id, fed by `jobs.output` reads. */
  private readonly observedJobs = new Map<string, ObservedJobState>()
  /** Reference-counted pollers — two viewers of one job share one observation. */
  private readonly jobObservations = new Map<string, { refs: number; abort: AbortController }>()

  private selected: SessionId | undefined

  private listSnapshotCache: SessionListSnapshot
  /** Entry-identity cache (reference stability): list rebuilds reuse the previous entry
   *  object when every field matches — wire refreshes mint all-new summary objects, so identity
   *  must be recovered by value or every SessionListItem memo misses on every refresh. */
  private entryCache = new Map<SessionId, SessionListEntry>()
  private itemsCache: readonly SessionListEntry[] = []
  private readonly notifier = new Notifier(() => {
    this.listSnapshotCache = this.buildListSnapshot()
  })

  /**
   * @param api - shared wire client.
   * @param restoredSelection - persisted real-Session selection candidate.
   */
  constructor(
    private readonly api: IApiClient,
    private readonly remote: SessionRemotes,
    restoredSelection?: SessionId,
    restoredAddress?: SubagentAddress,
    private readonly conversation?: ConversationRuntime,
    private readonly admission?: (forRecovery?: boolean) => import('../prepare-runtime.ts').PreparedSessionApi | undefined,
    readingScope?: () => string | undefined,
  ) {
    this.reading = new SessionReading(readingScope)
    this.selected = restoredSelection
    if (restoredAddress !== undefined) this.addresses.set(restoredAddress.childSessionId, restoredAddress)
    this.listSnapshotCache = this.buildListSnapshot()
  }

  // ---- Selection ----

  /** Current in-memory selection candidate, even while `listPhase === 'pending'` suppresses `current`. */
  get selectedSessionId(): SessionId | undefined {
    return this.selected
  }

  /**
   * Validate an address and configure its Session without changing view selection.
   * @param target - known identity or direct-parent child address.
   * @returns validated Session identity.
   */
  resolveTarget(target: SessionId | SubagentAddress): SessionId {
    const id = typeof target === 'string' ? target : target.childSessionId
    const address = typeof target === 'string' ? this.navigationAddress(id) : target
    if (typeof target === 'string' && !this.sessions.has(id)
      && !this.summaries.some(summary => summary.sessionId === id) && address === undefined) {
      throw new Error(`sessions.retain: unknown session ${id}`)
    }
    if (address !== undefined) this.addresses.set(id, address)
    this.sessions.get(id)?.configureSubagent(address,
      address === undefined ? false : this.catalogs.get(address.parentSessionId)?.parentAvailable ?? false)
    return id
  }

  /**
   * Select a listed Session or a retained catalog-addressed child.
   * @param sessionId - listed or catalog-addressed Session id.
   */
  select(sessionId: SessionId): void {
    const address = this.navigationAddress(sessionId)
    if (!this.summaries.some(summary => summary.sessionId === sessionId) && address === undefined) {
      throw new Error(`sessions.select: unknown session ${sessionId}`)
    }
    if (address !== undefined) this.addresses.set(sessionId, address)
    this.sessions.get(sessionId)?.configureSubagent(
      address,
      address === undefined
        ? false
        : this.catalogs.get(address.parentSessionId)?.parentAvailable ?? false,
    )
    this.selected = sessionId
    this.selectionValidated = true
    // Looking at the session consumes its completion reminder (dot clears).
    this.markUnread(sessionId, false, false)
    void this.ensureSubagents(sessionId)
    this.notifier.notifyNow()
  }

  /**
   * Publish the live Agent behind an explicitly selected Session on the Host.
   * Presentations that arrived without a user navigation — startup restore of
   * the current Session, retained panes — stay cold; this fires only
   * from the selection boundary the user committed. Idempotent server-side, so
   * re-selecting an already live Session is a no-op. The intent is retained so
   * a reconnect can re-publish the Agent the restart took with it.
   * @param sessionId - the Session just selected through {@link select}.
   */
  activate(sessionId: SessionId): void {
    // Catalog-addressed identities belong to subagent routing; the Host fences
    // their generic activation, so a retained address means never ask.
    if (this.addresses.has(sessionId) || this.recoveryReadOnly.has(sessionId)
      || this.summaries.some(summary => summary.sessionId === sessionId && summary.executionRestriction === 'recovery-read-only')) return
    this.activated.add(sessionId)
    void this.api.sessions.activate({ sessionId }).then(
      () => undefined,
      (error: unknown) => { console.warn('[web-runtime] session activation failed:', error) },
    )
  }

  /**
   * Whether an explicit open published the Session's Agent during this
   * connection lifetime; ambient presentations and restores never qualify.
   * @param sessionId - candidate Session identity.
   * @returns `true` when the Session's Agent was published by an explicit open.
   */
  isActivated(sessionId: SessionId): boolean {
    return this.activated.has(sessionId)
  }

  /** Read a restriction confirmed by history, including catalog-addressed children.
   * @param sessionId - exact historical identity.
   * @returns immutable recovery restriction when confirmed by the data owner.
   */
  executionRestriction(sessionId: SessionId): 'recovery-read-only' | undefined {
    return this.recoveryReadOnly.has(sessionId) ? 'recovery-read-only' : undefined
  }

  /**
   * Select a healthy child through its durable direct-parent address.
   * @param address - catalog-derived parent and child ids.
   */
  selectSubagent(address: SubagentAddress): void {
    const catalog = this.catalogs.get(address.parentSessionId)
    const entry = catalog?.entries.find(candidate => candidate.id === address.childSessionId)
    if (entry === undefined || entry.kind !== 'child' || entry.mode !== address.mode) {
      throw new Error(`sessions.selectSubagent: ${address.childSessionId} is not a healthy catalog child`)
    }
    this.addresses.set(address.childSessionId, address)
    this.sessions.get(address.childSessionId)?.configureSubagent(address, catalog?.parentAvailable ?? false)
    this.selected = address.childSessionId
    this.selectionValidated = true
    this.markUnread(address.childSessionId, false, false)
    void this.ensureSubagents(address.childSessionId)
    this.notifier.notifyNow()
  }

  /** Clear the selection (the layout falls to the no-session view state). */
  clearSelection(): void {
    this.selected = undefined
    this.notifier.notifyNow()
  }

  /** Release reconnect queues, delayed catalog work, and live job observations owned by this manager. */
  dispose(): void {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    this.notifier.dispose()
    this.resyncGeneration++
    this.resyncQueue = []
    this.clearWarmCache()
    this.draftWorkspaceIds.clear()
    for (const timer of this.catalogDebounce.values()) clearTimeout(timer)
    this.catalogDebounce.clear()
    this.openCatalogs.clear()
    this.catalogStale.clear()
    for (const entry of this.jobObservations.values()) entry.abort.abort()
    this.jobObservations.clear()
    this.observedJobs.clear()
    const failures: unknown[] = []
    for (const session of this.sessions.values()) {
      try { session.dispose() } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, 'Failed to release resident Sessions')
  }

  /**
   * Return the durable catalog address retained for one child.
   * @param sessionId - possible addressed child id.
   * @returns The direct-parent address, when navigation discovered one.
   */
  subagentAddress(sessionId: SessionId): SubagentAddress | undefined {
    return this.addresses.get(sessionId)
  }

  /**
   * Resolve an address for breadcrumb navigation without retaining transport authority.
   * @param sessionId - possible child id in an already-loaded catalog.
   * @returns A retained or catalog-derived direct-parent address.
   */
  navigationAddress(sessionId: SessionId): SubagentAddress | undefined {
    const retained = this.addresses.get(sessionId)
    if (retained !== undefined) return retained
    for (const [parentSessionId, catalog] of this.catalogs) {
      const child = catalog.entries.find(entry => entry.kind === 'child' && entry.id === sessionId)
      if (child?.kind === 'child') {
        return { parentSessionId, childSessionId: sessionId, mode: child.mode }
      }
    }
    return undefined
  }

  /**
   * Read cached projection values for a Session that may exist only in a loaded subagent catalog.
   * @param sessionId - Session whose control or history baseline supplied projections.
   * @returns current values, or undefined before any projection store exists.
   */
  projectionValues(sessionId: SessionId): Readonly<Partial<SessionProjectionMap>> | undefined {
    return this.projectionStores.get(sessionId)?.values()
  }

  // ---- Instance management ----

  /**
   * Drop a session instance (scope-prune companion: instance
   * and scope share one lifecycle). The host session log is the durable
   * truth — a later get() lazily rebuilds and open() backfills history.
   * @param sessionId - the session to drop.
   * @param expected - optional instance identity; a mismatched replacement is left untouched.
   */
  drop(sessionId: SessionId, expected?: Session): void {
    if (expected !== undefined && this.sessions.get(sessionId) !== expected) return
    this.sessions.delete(sessionId)
    // A reconnect worker may have queued the instance before its scope was
    // pruned. Remove that stale reference so disposal cannot resurrect history
    // work for an instance no longer owned by the manager.
    this.resyncQueue = this.resyncQueue.filter(session => session.sessionId !== sessionId)
  }

  /**
   * Return or construct the resident instance without opening history.
   * The service owns view acquisitions and a saved root's startup read.
   * @param sessionId - the session to get.
   * @returns the resident instance.
   */
  get(sessionId: SessionId): Session {
    let session = this.sessions.get(sessionId)
    if (session === undefined) {
      session = this.createSession(sessionId)
      this.sessions.set(sessionId, session)
      // Replay approval/question/queued frames buffered before instantiation (rpcId
      // verbatim, same semantics as the subscribed baseline replay). Replay happens
      // BEFORE the running-bit sync: a not-running summary must sweep replayed queue
      // rows the same way a live status flip would (their retirement events dropped
      // while the session was uninstantiated).
      const buffered = this.pendingBuffers.get(sessionId)
      if (buffered !== undefined) {
        this.pendingBuffers.delete(sessionId)
        for (const envelope of buffered) session.handleMuxEnvelope(envelope.rpcId, envelope.payload)
      }
      // Sync the running and blank bits from the list snapshot into the new
      // instance (consistency when the list precedes open).
      const summary = this.summaries.find(s => s.sessionId === sessionId)
      if (summary !== undefined) {
        session.handleBlank(summary.blank)
        session.handleRunning(summary.running)
      } else {
        const address = this.addresses.get(sessionId)
        const child = address === undefined ? undefined : this.catalogs.get(address.parentSessionId)?.entries
          .find(entry => entry.kind === 'child' && entry.id === sessionId)
        if (child?.kind === 'child') {
          // A catalogued child exists only after its delegated session has
          // durable history, even though child rows do not carry `blank`.
          session.handleBlank(false)
          session.handleRunning(child.activity === 'running')
        }
      }
    }
    return session
  }

  private createSession(sessionId: SessionId): Session {
    const address = this.addresses.get(sessionId)
    return new Session(sessionId, this.api, this.remote, {
      ...(this.admission === undefined ? {} : { admission: this.admission }),
      ...(address === undefined ? {} : {
        address,
        parentAvailable: this.catalogs.get(address.parentSessionId)?.parentAvailable ?? false,
      }),
      // The sender's local first-send flip mirrors into the list row so the
      // session surfaces (lists filter on blank) before any host frame lands.
      onEngaged: (engaged, visibleContentSeq) => {
        this.recordMutation({ kind: 'engaged', sessionId: engaged.sessionId, seq: visibleContentSeq })
      },
      onRecoveryReadOnly: () => {
        if (this.recoveryReadOnly.has(sessionId)) return
        this.recoveryReadOnly.add(sessionId)
        this.notifier.markDirty()
      },
      projections: this.projectionStore(sessionId),
      consumeWarmTail: () => this.consumeWarmTail(sessionId),
      onWarmTailWithdrawn: () => {
        this.warmTailCache.delete(sessionId)
        this.cancelPrefetch(sessionId)
        this.localTailHooks?.onSessionRemoved(sessionId)
      },
      ...this.conversation === undefined ? {} : { conversation: this.conversation },
    })
  }

  /**
   * Capture a departing Session's bounded tail page into the warm LRU before
   * its scope and instance are disposed.
   * @param sessionId - Session identity.
   * @param session - resident instance about to leave the stage.
   */
  captureWarmTail(sessionId: SessionId, session: Session): void {
    if (!this.summaries.some(summary => summary.sessionId === sessionId)) return
    const snapshot = session.captureWarmTail()
    if (snapshot !== undefined) {
      this.warmTailCache.set(sessionId, snapshot)
      this.localTailHooks?.onTailUpdated(sessionId, snapshot)
    }
  }

  /**
   * Hydrate cached Tier 1 sidebar summaries before the first live Host baseline lands.
   * Keeps `listPhase === 'pending'` and suppresses unvalidated `current` projection so
   * authoritative Host reconciliation replaces the shell seamlessly.
   * @param items - cached non-blank session summaries.
   * @param titles - cached session titles keyed by session id.
   */
  hydrateShell(items: readonly WireSessionSummary[], titles: Readonly<Record<string, string>>): void {
    if (this.listPhase !== 'pending' || this.summaries.length > 0 || items.length === 0) return
    this.summaries = items.map(item => ({ ...item, running: false }))
    this.shellHydratedPending = true
    for (const [id, title] of Object.entries(titles)) {
      if (title !== '') this.projectionStore(id as SessionId).apply('title', title, -1)
    }
    this.notifier.notifyNow()
  }

  /**
   * Seed one persisted Tier 2 tail snapshot into the warm LRU (always marked `stale: true`
   * so re-entry paints immediately and reconciles via background SWR).
   * @param sessionId - Session identity.
   * @param snapshot - bounded tail snapshot from persistent local storage.
   */
  seedWarmTail(sessionId: SessionId, snapshot: WarmTailSnapshot): void {
    if (this.sessions.has(sessionId) || this.warmTailCache.peek(sessionId) !== undefined) return
    if (this.listPhase === 'ready' && !this.summaries.some(row => row.sessionId === sessionId)) {
      this.localTailHooks?.onSessionRemoved(sessionId)
      return
    }
    const stored = { ...snapshot, stale: true }
    this.persistedTails.add(stored)
    this.warmTailCache.set(sessionId, stored)
  }

  /**
   * Register persistent local-tail persistence callbacks (Tier 2 IndexedDB).
   * @param hooks - callbacks for tail writes and permanent session deletions, or undefined to detach.
   */
  setLocalTailHooks(hooks: {
    readonly onTailUpdated: (sessionId: SessionId, snapshot: WarmTailSnapshot) => void
    readonly onSessionRemoved: (sessionId: SessionId) => void
  } | undefined): void {
    this.localTailHooks = hooks
  }

  /**
   * Export live summaries and titles for Tier 1 shell persistence once the Host baseline is ready.
   * @returns shell data when `listPhase === 'ready'`, or undefined while pending.
   */
  shellPersistenceData(): { readonly items: readonly WireSessionSummary[]; readonly titles: Readonly<Record<string, string>> } | undefined {
    if (this.listPhase !== 'ready') return undefined
    const titles: Record<string, string> = {}
    for (const summary of this.summaries) {
      const title = this.projectionStores.get(summary.sessionId)?.confirmed('title')
      if (typeof title === 'string' && title !== '') titles[summary.sessionId] = title
    }
    return { items: this.summaries, titles }
  }

  /**
   * Persist a live Session's current bounded tail snapshot (e.g. right after open settles).
   * @param sessionId - Session identity whose tail is captured.
   * @param session - Live Session instance supplying the bounded tail.
   */
  persistLiveTail(sessionId: SessionId, session: Session): void {
    if (this.localTailHooks === undefined || !this.summaries.some(summary => summary.sessionId === sessionId)) return
    const snapshot = session.captureWarmTail()
    if (snapshot !== undefined) this.localTailHooks.onTailUpdated(sessionId, snapshot)
  }

  /** Drop every cached off-stage tail and cancel any in-flight speculative prefetches. */
  clearWarmCache(): void {
    this.warmTailCache.clear()
    this.cancelAllPrefetches()
  }

  /**
   * Speculatively fetch one listed Session's bounded tail page before explicit
   * open. Concurrent opens join the same in-flight promise.
   * @param sessionId - listed Session identity.
   */
  prefetch(sessionId: SessionId): void {
    if (this.disconnected || this.sessions.has(sessionId) || this.addresses.has(sessionId)
      || this.prefetchInflight.has(sessionId) || this.prefetchInflight.size >= MAX_PREFETCH_CONCURRENCY) return
    const summary = this.summaries.find(candidate => candidate.sessionId === sessionId)
    if (summary === undefined || summary.blank || summary.origin === 'subagent') return
    const existing = this.warmTailCache.peek(sessionId)
    // A usable stale tail paints immediately and owns the one foreground repair.
    if (existing !== undefined && this.canUseTail(sessionId, existing)) return
    const controller = new AbortController()
    const inflight: PrefetchInflight = {
      controller,
      promise: Promise.resolve(undefined),
      maxObservedSeq: null,
      stale: false,
    }
    this.prefetchInflight.set(sessionId, inflight)
    const promise = this.api.sessions.history(
      { sessionId, maxMessages: PAGE_MESSAGES, detail: 'conversation' },
      controller.signal,
    ).then((response) => {
      if (controller.signal.aborted) return undefined
      if (response.result.ok && !this.sessions.has(sessionId)
        && this.summaries.some(candidate => candidate.sessionId === sessionId)) {
        const value = response.result.value
        if (value.projections?.serverNow !== undefined) this.projectionStore(sessionId).observeTime(value.projections.serverNow)
        const omittedSpans = [...(value.omittedSpans ?? [])]
        const tailSeq = warmTailLastSeq(value.events, omittedSpans)
        const snapshot: WarmTailSnapshot = {
          entries: [...value.events],
          hasMore: value.hasMore,
          omittedSpans,
          ...(value.projections === undefined ? {} : { projections: value.projections }),
          historyDetail: 'conversation',
          ...(value.executionRestriction === undefined ? {} : { executionRestriction: value.executionRestriction }),
          tailSeq,
          stale: inflight.stale || (inflight.maxObservedSeq !== null && inflight.maxObservedSeq > (tailSeq ?? -1)),
        }
        this.warmTailCache.set(sessionId, snapshot)
      }
      return response
    }, () => undefined).finally(() => {
      if (this.prefetchInflight.get(sessionId) === inflight) this.prefetchInflight.delete(sessionId)
    })
    inflight.promise = promise
  }

  private canUseTail(sessionId: SessionId, snapshot: WarmTailSnapshot): boolean {
    return !this.persistedTails.has(snapshot)
      || this.listPhase === 'ready' && this.summaries.some(row => row.sessionId === sessionId)
  }

  private consumeWarmTail(sessionId: SessionId): WarmTailHit | undefined {
    const snapshot = this.warmTailCache.take(sessionId)
    if (snapshot !== undefined && this.canUseTail(sessionId, snapshot)) {
      return { kind: 'snapshot', snapshot }
    }
    const inflight = this.prefetchInflight.get(sessionId)
    if (inflight !== undefined) return { kind: 'inflight', promise: inflight.promise }
    return undefined
  }

  private cancelPrefetch(sessionId: SessionId): void {
    const inflight = this.prefetchInflight.get(sessionId)
    if (inflight === undefined) return
    this.prefetchInflight.delete(sessionId)
    inflight.controller.abort()
  }

  private cancelAllPrefetches(): void {
    for (const inflight of this.prefetchInflight.values()) inflight.controller.abort()
    this.prefetchInflight.clear()
  }

  /** Rebuild every resident Session after one coalesced registry transaction. */
  rebuildConversationRegistry(): void {
    for (const session of this.sessions.values()) session.rebuildConversationRegistry()
  }

  /** Resident per-session projection store (create-on-demand; outlives instantiation). */
  private projectionStore(sessionId: SessionId): ProjectionValueStore {
    let store = this.projectionStores.get(sessionId)
    if (store === undefined) {
      store = new ProjectionValueStore()
      // List rows project off store keys (title); any-key changes re-enter
      // the manager's own batched rebuild channel.
      store.subscribeAny(() => { this.notifier.markDirty() })
      this.projectionStores.set(sessionId, store)
    }
    return store
  }

  /**
   * Ensure one direct-child catalog has been loaded without issuing redundant
   * pulls when a fresh catalog is already cached and uninvalidated.
   * @param parentSessionId - catalog owner.
   */
  ensureSubagents(parentSessionId: SessionId): Promise<void> {
    if (this.catalogs.get(parentSessionId)?.state === 'ready'
      && !this.catalogStale.has(parentSessionId)
      && !this.catalogDebounce.has(parentSessionId)) {
      return Promise.resolve()
    }
    return this.refreshSubagents(parentSessionId)
  }

  /**
   * Refresh one direct-child catalog, reusing its in-flight request.
   * @param parentSessionId - catalog owner.
   */
  refreshSubagents(parentSessionId: SessionId): Promise<void> {
    if (this.lifetime.signal.aborted) return Promise.resolve()
    const existing = this.catalogInflight.get(parentSessionId)
    if (existing !== undefined) return existing.promise
    this.catalogStale.delete(parentSessionId)
    const previous = this.catalogs.get(parentSessionId)
    const expandableRows = new Set<SessionId>()
    const activityRows = new Map<SessionId, 'running' | 'inactive'>()
    this.catalogs.set(parentSessionId, {
      entries: previous?.entries ?? [],
      parentAvailable: previous?.parentAvailable ?? false,
      state: 'loading',
      error: null,
    })
    this.notifier.markDirty()
    const operation = (async () => {
      try {
        const result = await this.remote.subagents.list(parentSessionId, this.lifetime.signal)
        if (this.lifetime.signal.aborted) return
        if (result.ok) {
          const parentAvailable = this.catalogInflight.get(parentSessionId)?.parentAvailableOverride
            ?? result.value.parentAvailable
          this.catalogs.set(parentSessionId, {
            ...result.value,
            entries: this.withCatalogMutations(result.value.entries, expandableRows, activityRows),
            parentAvailable,
            state: 'ready',
            error: null,
          })
          for (const [childId, address] of this.addresses) {
            if (address.parentSessionId !== parentSessionId) continue
            this.sessions.get(childId)?.handleSubagentParentAvailable(parentAvailable)
          }
        } else {
          this.catalogs.set(parentSessionId, {
            entries: this.withCatalogMutations(
              previous?.entries ?? [], expandableRows, activityRows,
            ),
            parentAvailable: this.catalogInflight.get(parentSessionId)?.parentAvailableOverride
              ?? previous?.parentAvailable ?? false,
            state: 'error',
            error: result.error,
          })
        }
      } catch (error: unknown) {
        if (this.lifetime.signal.aborted) return
        const folded = transportError<never>(error)
        this.catalogs.set(parentSessionId, {
          entries: this.withCatalogMutations(
            previous?.entries ?? [], expandableRows, activityRows,
          ),
          parentAvailable: this.catalogInflight.get(parentSessionId)?.parentAvailableOverride
            ?? previous?.parentAvailable ?? false,
          state: 'error',
          error: folded.ok ? null : folded.error,
        })
      } finally {
        this.catalogInflight.delete(parentSessionId)
        // Re-arm the trailing pull before the dirty notify: the response the
        // caller observed predates the stale-marking change, so the follow-up
        // refresh is the only carrier of that change.
        if (this.catalogStale.delete(parentSessionId)) void this.refreshSubagents(parentSessionId)
        this.notifier.markDirty()
      }
    })()
    this.catalogInflight.set(parentSessionId, {
      promise: operation,
      expandableRows,
      activityRows,
      parentAvailableOverride: undefined,
    })
    return operation
  }

  /**
   * Report one menu opening or closing a catalog. Each open needs a matching close.
   * @param parentSessionId - catalog owner.
   * @param open - current menu state.
   */
  setSubagentCatalogOpen(parentSessionId: SessionId, open: boolean): void {
    const count = this.openCatalogs.get(parentSessionId) ?? 0
    if (open) {
      this.openCatalogs.set(parentSessionId, count + 1)
      if (count === 0) void this.refreshSubagents(parentSessionId)
    } else if (count > 1) {
      this.openCatalogs.set(parentSessionId, count - 1)
    } else if (count === 1) {
      this.openCatalogs.delete(parentSessionId)
      const timer = this.catalogDebounce.get(parentSessionId)
      if (timer !== undefined) {
        clearTimeout(timer)
        this.catalogDebounce.delete(parentSessionId)
      }
    }
  }

  // ---- List API ----

  private listReadStart: (() => ((durationMs: number) => void) | undefined) | undefined

  /**
   * Replace the observer used by subsequent Session-list requests.
   * @param observe - captures the current generation, or omitted to stop observation.
   */
  observeListReads(observe?: () => ((durationMs: number) => void) | undefined): void {
    this.listReadStart = observe
  }

  /** Full refresh via session.list (single-flight: an in-flight call is reused). */
  refreshList(): Promise<void> {
    if (this.lifetime.signal.aborted) return Promise.resolve()
    if (this.listInflight !== null) return this.listInflight
    this.listState = 'loading'
    this.listError = null
    const established = this.summaries
    const mutations: SessionListMutation[] = []
    this.listMutations = mutations
    this.notifier.markDirty()
    this.listInflight = (async () => {
      const observe = this.listReadStart
      const record = observe?.()
      const started = record === undefined ? undefined : performance.now()
      try {
        const { result } = await this.api.sessions.list({}, this.lifetime.signal)
        if (this.lifetime.signal.aborted) return
        if (result.ok) {
          const duration = started === undefined ? undefined : performance.now() - started
          const rawBaseline = this.listPhase === 'pending'
            ? result.value.items
            : mergeOrderedBaseline(established, result.value.items, summary => summary.sessionId)
          const baselineWithDrafts = this.retainDraftSummaries(rawBaseline)
          // Only a durable content watermark is portable evidence. A bare
          // blank=false from an older carrier must not become permanent local
          // state and mask a later authoritative blank baseline.
          for (const summary of baselineWithDrafts) {
            if (!summary.blank) this.draftWorkspaceIds.delete(summary.sessionId)
            if (!summary.blank && summary.visibleContentSeq !== undefined) {
              this.engagedSessions.add(summary.sessionId)
            }
          }
          const baseline = baselineWithDrafts.map((summary) => {
            if (!this.engagedSessions.has(summary.sessionId)) return summary
            const { workspaceId: _workspaceId, ...engaged } = summary
            return summary.blank ? { ...engaged, blank: false } : engaged
          })
          // Seed first observations from the pull-time baseline BEFORE replaying
          // in-flight mutations, then reconcile the reminders after EVERY
          // replayed mutation: an edge that happens entirely between mutations
          // (baseline idle → running → idle) must still arm, which a single
          // sync on the folded result would collapse away.
          this.reading.sync(baseline, this.selected, true)
          let summaries = baseline
          for (const mutation of mutations) {
            summaries = applyMutation(summaries, mutation)
            this.summaries = summaries
            this.syncCompletedNotifications()
          }
          this.summaries = summaries
          const present = new Set(summaries.map(summary => summary.sessionId))
          for (const sessionId of this.warmTailCache.ids()) {
            if (!present.has(sessionId)) {
              this.warmTailCache.delete(sessionId)
              this.localTailHooks?.onSessionRemoved(sessionId)
            }
          }
          for (const sessionId of this.engagedSessions) {
            if (!present.has(sessionId)) this.engagedSessions.delete(sessionId)
          }
          this.listState = 'idle'
          this.listPhase = 'ready'
          this.shellHydratedPending = false
          // Covers the empty-mutations pull (a plain baseline carries no edge).
          this.syncCompletedNotifications()
          // Push running/blank bits down to instantiated Sessions (the list is the authoritative summary source).
          for (const s of this.summaries) {
            const session = this.sessions.get(s.sessionId)
            if (session === undefined) continue
            session.handleBlank(s.blank)
            session.handleRunning(s.running)
          }
          // Seed each row's projection baseline into the per-session value
          // store (cold titles surface without opening the session). Per-key
          // apply, not seed(): the list block is a partial baseline — the
          // cold cache serves only version-matching keys — so an absent key
          // must not clear; higher-seq-wins still keeps a stale list block
          // from overwriting a newer push frame or tail baseline.
          for (const s of result.value.items) {
            const block = s.projections
            if (block === undefined || this.sessions.get(s.sessionId)?.historyAccessDenied) continue
            const store = this.projectionStore(s.sessionId)
            const values = block.values as Record<string, unknown>
            for (const key of Object.keys(values)) store.apply(key, values[key], block.asOfSeq)
          }
          if (duration !== undefined && this.listReadStart === observe) record?.(duration)
        } else {
          this.listState = 'error'
          this.listError = result.error
        }
      } catch (error) {
        if (this.lifetime.signal.aborted) return
        this.listState = 'error'
        const folded = transportError<never>(error)
        /* v8 ignore next -- the `? null` arm is unreachable: transportError always returns ok:false. */
        this.listError = folded.ok ? null : folded.error
      } finally {
        this.listMutations = null
        this.listInflight = null
        this.notifier.markDirty()
        if (this.listState === 'error') this.reconciledMissingIds.clear()
        if (this.pendingMissingIds.size > 0) {
          const pending = new Set(this.pendingMissingIds)
          this.pendingMissingIds.clear()
          for (const row of this.summaries) pending.delete(row.sessionId)
          if (pending.size > 0 && !this.disconnected && !this.lifetime.signal.aborted) {
            for (const id of pending) this.reconciledMissingIds.add(id)
            void this.refreshList()
          }
        }
      }
    })()
    return this.listInflight
  }

  /**
   * Search visible session message content without adding transient query
   * state to the list snapshot.
   * @param query - non-blank literal phrase.
   * @param signal - cancellation for superseded UI queries.
   * @param archived - limit hits to one archive state before counting them.
   * @returns the Host result or a folded transport error.
   */
  async search(
    query: string,
    signal: AbortSignal,
    archived?: boolean,
  ): Promise<RpcResult<{ items: SessionSearchResultItem[]; hasMore: boolean }>> {
    try {
      const payload = archived === undefined ? { query } : { query, archived }
      return (await this.api.sessions.search(payload, signal)).result
    } catch (error: unknown) {
      return transportError(error)
    }
  }

  /**
   * Contract session.create; on success merge into summaries immediately (no
   * wait for the next refresh). A created session is blank by definition
   * (entity birth precedes the first message).
   * @param opts - target workspace or working directory, plus an optional caller-owned id.
   * @param reuseWorkspaceBlank - reuse the existing blank session for the workspace when one is available.
   * @returns the create result.
   */
  async create(
    opts: SessionCreateOptions = {},
    reuseWorkspaceBlank = false,
  ): Promise<RpcResult<{ sessionId: SessionId }>> {
    try {
      const shared = {
        ...(opts.sessionId === undefined ? {} : { sessionId: opts.sessionId }),
        ...(opts.draftId === undefined ? {} : { draftId: opts.draftId }),
        ...(opts.visibility === undefined ? {} : { visibility: opts.visibility }),
        ...(opts.sshTarget === undefined ? {} : { sshTarget: opts.sshTarget }),
        ...(opts.agentPreset === undefined ? {} : { agentPreset: opts.agentPreset }),
        ...(reuseWorkspaceBlank ? { reuseWorkspaceBlank: true as const } : {}),
      }
      const payload = opts.workspaceId !== undefined
        ? { workspaceId: opts.workspaceId, ...shared }
        : { ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }), ...shared }
      const { result } = await this.api.sessions.create(payload)
      if (result.ok) {
        if (opts.workspaceId !== undefined) {
          this.draftWorkspaceIds.set(result.value.sessionId, opts.workspaceId)
        }
        this.recordMutation({ kind: 'upsert', summary: {
          sessionId: result.value.sessionId, updatedAt: Date.now(), running: false, blank: true,
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts.workspaceId === undefined ? {} : { workspaceId: opts.workspaceId }),
          ...(result.value.agentPreset !== undefined ? { agentPreset: result.value.agentPreset } : {}),
          ...(result.value.sshTarget !== undefined ? { sshTarget: result.value.sshTarget } : {}),
        } })
      } else {
        const publishedSessionId = workspaceAttachSessionId(result.error)
        // Publication precedes attachment. The error's id is a real Session,
        // so expose it immediately as Ungrouped while the caller keeps the
        // prompt buffer and decides whether to retry attachment.
        if (publishedSessionId !== undefined) {
          this.draftWorkspaceIds.set(publishedSessionId, null)
          this.recordMutation({ kind: 'upsert', summary: {
            sessionId: publishedSessionId,
            updatedAt: Date.now(),
            running: false,
            blank: true,
          } })
        }
      }
      return result
    } catch (error) {
      return transportError(error)
    }
  }

  /**
   * Contract session.fork; on success merge the child into summaries
   * immediately (same synchronous-addressability guarantee as create). The
   * child carries the source's history, so it is never blank; lineage rides
   * parentSessionId so the list nests it under its source, and any returned
   * list-level projections land synchronously ahead of mux delivery. A child
   * published before Workspace attachment fails is also reconciled into the list.
   * @param opts - source session and the optional seq anchoring the cut.
   * @returns the fork result (the child session id and optional projections).
   */
  async fork(
    opts: { sessionId: SessionId; atSeq?: number; forkPurpose?: 'sidechat' },
  ): Promise<RpcResult<{ sessionId: SessionId; projections?: WireSessionSummary['projections'] }>> {
    try {
      const source = this.summaries.find(s => s.sessionId === opts.sessionId)
      const { result } = await this.api.sessions.fork({
        sessionId: opts.sessionId,
        ...opts.atSeq === undefined ? {} : { atSeq: opts.atSeq },
        ...opts.forkPurpose === undefined ? {} : { forkPurpose: opts.forkPurpose },
      })
      const childId = result.ok
        ? result.value.sessionId
        : workspaceAttachSessionId(result.error)
      if (childId !== undefined) {
        const block = result.ok ? result.value.projections : undefined
        if (block !== undefined) {
          const store = this.projectionStore(childId)
          const values = block.values as Record<string, unknown>
          for (const key of Object.keys(values)) store.apply(key, values[key], block.asOfSeq)
        }
        this.recordMutation({ kind: 'upsert', summary: {
          sessionId: childId, updatedAt: Date.now(), running: false, blank: false,
          parentSessionId: opts.sessionId,
          ...(source?.cwd !== undefined ? { cwd: source.cwd } : {}),
          ...(source?.visibility !== undefined ? { visibility: source.visibility } : {}),
          ...(source?.projectId !== undefined ? { projectId: source.projectId } : {}),
        } })
      }
      return result
    } catch (error) {
      return transportError(error)
    }
  }

  /** Add the exact Session whose creation or authorized history the target just confirmed.
   * @param sessionId - original Host identity.
   * @param blank - whether creation reserved an empty draft.
   * @param options - optional returned Workspace and preset metadata.
   * @param restriction - execution restriction supplied by authorized history.
   */
  acceptPrepared(sessionId: SessionId, blank: boolean, options: SessionCreateOptions,
    restriction?: WireSessionSummary['executionRestriction']): void {
    if (blank && options.workspaceId !== undefined) this.draftWorkspaceIds.set(sessionId, options.workspaceId)
    this.mergeSummary({ sessionId, updatedAt: Date.now(), running: false, blank,
      ...(restriction === undefined ? {} : { executionRestriction: restriction }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
      ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
      ...(options.sshTarget === undefined ? {} : { sshTarget: options.sshTarget }) })
  }

  /**
   * Present the selected, active root certified by the owning Host before the first list arrives.
   * @param summary - exact selection returned with its prepared history.
   */
  acceptRestoredSelection(summary: WireSessionSummary): void {
    if (this.listPhase !== 'pending' || this.selected !== summary.sessionId || this.addresses.has(summary.sessionId)) return
    const existingIndex = this.summaries.findIndex(item => item.sessionId === summary.sessionId)
    if (existingIndex !== -1) {
      if (!this.shellHydratedPending) return
      const next = [...this.summaries]
      next[existingIndex] = summary
      this.summaries = next
    } else {
      this.summaries = [...this.summaries, summary]
    }
    this.selectionValidated = true
    this.sessions.get(summary.sessionId)?.handleRunning(summary.running)
    this.notifier.notifyNow()
  }

  /**
   * Insert-or-enrich a locally synthesized summary: a new id prepends; an
   * existing entry only gains fields it lacks (the session-added frame and the
   * create() echo race — whichever lands second must fill the placeholder's
   * missing cwd/parentSessionId, never overwrite list-refresh data).
   */
  private mergeSummary(summary: Omit<ClientSessionSummary, 'visibility' | 'projectId'>): void {
    this.recordMutation({ kind: 'upsert', summary })
  }

  /**
   * Record a host-confirmed composition switch (see ISessions.noteAgentPreset).
   * @param sessionId - the switched session.
   * @param agentPreset - the preset id the host confirmed.
   */
  noteAgentPreset(sessionId: SessionId, agentPreset: string): void {
    this.recordMutation({ kind: 'upsert', presetSelected: true, summary: {
      sessionId, updatedAt: Date.now(), running: false, blank: true, agentPreset,
    } })
  }

  /** Schedule one single-flight list pull when live traffic references a Session absent from the list baseline. */
  private reconcileMissingSummary(sessionId: SessionId): void {
    if (this.listPhase !== 'ready' || this.disconnected || this.addresses.has(sessionId)) return
    if (this.reconciledMissingIds.has(sessionId) || this.summaries.some(summary => summary.sessionId === sessionId)) return
    if (this.listInflight !== null) {
      this.pendingMissingIds.add(sessionId)
      return
    }
    this.reconciledMissingIds.add(sessionId)
    void this.refreshList()
  }

  /** Apply immediately and retain for replay when a list response is in flight. */
  private recordMutation(mutation: SessionListMutation): void {
    if (mutation.kind === 'engaged') {
      this.engagedSessions.add(mutation.sessionId)
      this.draftWorkspaceIds.delete(mutation.sessionId)
    } else if (mutation.kind === 'upsert' && !mutation.summary.blank) {
      this.draftWorkspaceIds.delete(mutation.summary.sessionId)
    } else if (mutation.kind === 'remove') {
      this.engagedSessions.delete(mutation.sessionId)
      this.draftWorkspaceIds.delete(mutation.sessionId)
    }
    this.listMutations?.push(mutation)
    this.summaries = applyMutation(this.summaries, mutation)
    // Eager edge reconciliation — a snapshot-build-time pass would miss consecutive status frames.
    this.syncCompletedNotifications()
    // Frame-batched: mutations arrive once per streamed event during bursts
    // (engaged/status/upsert), and per-envelope microtask flushes leave React
    // commits permanently behind — the designed stream cadence is one
    // publication per frame (see Notifier.markFrameDirty).
    this.notifier.markFrameDirty()
  }

  /** Keep a locally created blank Session through list refreshes that omit it from the Host baseline. */
  private retainDraftSummaries(baseline: readonly ClientSessionSummary[]): ClientSessionSummary[] {
    if (this.draftWorkspaceIds.size === 0) return [...baseline]
    const present = new Set(baseline.map(summary => summary.sessionId))
    const retained = baseline.map((summary) => {
      const workspaceId = this.draftWorkspaceIds.get(summary.sessionId)
      return workspaceId == null || !summary.blank ? summary : { ...summary, workspaceId }
    })
    for (const summary of this.summaries) {
      const workspaceId = this.draftWorkspaceIds.get(summary.sessionId)
      if (workspaceId === undefined || present.has(summary.sessionId) || !summary.blank) continue
      retained.push(workspaceId === null ? summary : { ...summary, workspaceId })
      present.add(summary.sessionId)
    }
    return retained
  }

  // ---- Subscription API (for useSessionList) ----

  /**
   * uSES subscription entry for useSessionList.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    return this.notifier.subscribe(listener)
  }

  /**
   * Cached list snapshot (rebuilt lazily when dirty with no listeners).
   * @returns the cached reference (stable until the next flush).
   */
  getListSnapshot(): SessionListSnapshot {
    this.notifier.ensureFresh()
    return this.listSnapshotCache
  }

  /** Add or refresh one stable pending-interaction identity. */
  private trackPending(sessionId: SessionId, key: string, status: PendingInteractionStatus): void {
    let interactions = this.pendingInteractions.get(sessionId)
    if (interactions === undefined) {
      interactions = new Map()
      this.pendingInteractions.set(sessionId, interactions)
    }
    if (interactions.get(key) === status) return
    interactions.set(key, status)
    this.notifier.markDirty()
  }

  /** Settle one pending-interaction identity without disturbing sibling waits. */
  private resolvePending(sessionId: SessionId, key: string): void {
    const interactions = this.pendingInteractions.get(sessionId)
    if (interactions === undefined || !interactions.delete(key)) return
    if (interactions.size === 0) this.pendingInteractions.delete(sessionId)
    this.notifier.markDirty()
  }

  // ---- ConnectionController sinks (wired by boot) ----

  /**
   * Mux frame entry: sessionId-bearing frames go only to instantiated sessions
   * (no lazy build; non-pending frames for uninstantiated sessions drop —
   * history backfills them on open).
   * @param envelope - the frame with its wire rpcId.
   */
  handleMuxEnvelope(envelope: RpcRequest<MuxFrame>): void {
    const frame = envelope.payload
    if (frame.type === 'stream/error') return // Controller already treats this as stream failure
    if (frame.type === 'session/event' && frame.event.type === 'turn/end') {
      this.reading.finish(frame.sessionId, frame.event.data.reason.kind === 'error')
      if (this.reading.unread.has(frame.sessionId)) this.notifier.notifyNow()
    }
    if (
      frame.type === 'session/event'
      && hasConversationContent(frame.event)
    ) {
      // A mux event is the first cross-client proof that a turn produced
      // visible content. It also advances recency for human-authored prompts;
      // max keeps replayed or repaired older events from moving the row back.
      this.recordMutation({ kind: 'engaged', sessionId: frame.sessionId, seq: frame.event.seq })
      this.reconcileMissingSummary(frame.sessionId)
      if (frame.event.type === 'user/message' && frame.event.data.source.kind === 'user') {
        this.recordMutation({ kind: 'activity', sessionId: frame.sessionId, updatedAt: frame.event.time })
      }
    }
    if (frame.type === 'session/projection') {
      if (this.sessions.get(frame.sessionId)?.historyAccessDenied) return
      // Finished host-computed value: land it in the resident store whether or
      // not the Session is instantiated (list rows read the 'title' key).
      // Frame-batched like the store's own per-key channel: projections arrive
      // once per streamed unit, so the list publication follows stream
      // cadence rather than microtask-per-frame.
      this.projectionStore(frame.sessionId).apply(frame.key, frame.value, frame.seq)
      this.notifier.markFrameDirty()
      return
    }
    if (frame.type === 'session/jobs') {
      // Whole-set snapshot, so last-wins with no reconciliation. The Host omits
      // the baseline for an empty set, which is the same fact an emptying change
      // reports as `[]` — both land as an absent key.
      if (frame.jobs.length === 0) this.jobsBySession.delete(frame.sessionId)
      else this.jobsBySession.set(frame.sessionId, frame.jobs)
      this.notifier.markFrameDirty()
      return
    }
    if (frame.type === 'session/subscribed') {
      // Rows past the host's durable baseline rode state a restart lost; drop
      // them so last-wins cannot pin a phantom value over recomputed truth.
      this.projectionStores.get(frame.sessionId)?.truncate(frame.lastSeq)
      // Same re-baseline reasoning as the queue below: this generation sends a
      // task baseline only when the set is non-empty, so a mirror kept from the
      // previous generation would survive as a phantom list.
      this.jobsBySession.delete(frame.sessionId)
      this.notifier.markDirty()
      // New mux-generation baseline: discard the previous queue snapshot.
      // The host omits session/queue when the live queue is empty, so retaining
      // it could replay stale work when the Session is instantiated later.
      // This is the same re-baseline signal Session uses for its own mirror.
      const buffered = this.pendingBuffers.get(frame.sessionId)
      if (buffered !== undefined) {
        const kept = buffered.filter(item => item.payload.type !== 'session/queue')
        if (kept.length !== buffered.length) {
          if (kept.length === 0) this.pendingBuffers.delete(frame.sessionId)
          else this.pendingBuffers.set(frame.sessionId, kept)
        }
      }
      if (!this.sessions.has(frame.sessionId)) {
        this.warmTailCache.onSubscribed(frame.sessionId, frame.lastSeq)
        const inflight = this.prefetchInflight.get(frame.sessionId)
        if (inflight !== undefined) {
          inflight.maxObservedSeq = inflight.maxObservedSeq === null
            ? frame.lastSeq
            : Math.max(inflight.maxObservedSeq, frame.lastSeq)
        }
      }
    }
    // List-level pending-interaction status (the sidebar amber dot): tracked
    // for every session, instantiated or not; stable keys make replays idempotent.
    if (frame.type === 'approval/requested') {
      this.trackPending(frame.sessionId, `a:${frame.approvalId}`, 'approval')
    } else if (frame.type === 'approval/resolved') {
      this.resolvePending(frame.sessionId, `a:${frame.approvalId}`)
    } else if (frame.type === 'question/requested') {
      this.trackPending(
        frame.sessionId,
        `q:${envelope.rpcId}`,
        questionInteractionStatus(frame.questions),
      )
    } else if (frame.type === 'question/resolved') {
      this.resolvePending(frame.sessionId, `q:${frame.questionRpcId}`)
    }
    const session = this.sessions.get(frame.sessionId)
    if (session === undefined) {
      // Answerable requests never hit history: retain each live identity until
      // instantiation, compacting replay duplicates and resolutions so list
      // status cannot outlive the PendingWait the user would need to answer.
      // Queue is a latest-value snapshot; everything else drops because open
      // backfills it from history.
      switch (frame.type) {
        case 'approval/requested':
        case 'question/requested':
        case 'session/queue': {
          const buffer = this.pendingBuffers.get(frame.sessionId) ?? []
          const key = frame.type === 'approval/requested'
            ? `a:${frame.approvalId}`
            : frame.type === 'question/requested' ? `q:${envelope.rpcId}` : 'queue'
          const prior = buffer.findIndex(item => bufferedRequestKey(item) === key)
          if (prior === -1) buffer.push(envelope)
          else buffer[prior] = envelope
          this.pendingBuffers.set(frame.sessionId, buffer)
          return
        }
        case 'approval/resolved':
        case 'question/resolved': {
          const buffer = this.pendingBuffers.get(frame.sessionId)
          if (buffer === undefined) return
          const key = frame.type === 'approval/resolved'
            ? `a:${frame.approvalId}`
            : `q:${frame.questionRpcId}`
          const prior = buffer.findIndex(item => bufferedRequestKey(item) === key)
          if (prior !== -1) buffer.splice(prior, 1)
          if (buffer.length === 0) this.pendingBuffers.delete(frame.sessionId)
          return
        }
        case 'session/subscribed':
          if (frame.serverNow !== undefined) this.projectionStore(frame.sessionId).observeTime(frame.serverNow)
          return
        case 'session/event': {
          if (frame.event.type === 'turn/start') this.projectionStore(frame.sessionId).observeTime(frame.event.time)
          this.warmTailCache.applyMuxEvent(frame.sessionId, frame.event, frame.view)
          const inflight = this.prefetchInflight.get(frame.sessionId)
          if (inflight !== undefined) {
            inflight.maxObservedSeq = inflight.maxObservedSeq === null
              ? frame.event.seq
              : Math.max(inflight.maxObservedSeq, frame.event.seq)
          }
          return
        }
        case 'session/assistant-stream': {
          this.warmTailCache.markStale(frame.sessionId)
          const inflight = this.prefetchInflight.get(frame.sessionId)
          if (inflight !== undefined) inflight.stale = true
          return
        }
        default:
          return
      }
    }
    session.handleMuxEnvelope(envelope.rpcId, frame)
  }

  /** Offer early conversation frames only to a resident open root window.
   * @param envelope - authenticated Mux frame.
   * @param signal - generation lifetime.
   * @param history - create a prepared reader for this generation's exact Runtime, when accepting a baseline.
   * @returns whether normal replay can skip the frame.
   */
  resumeMuxEnvelope(envelope: RpcRequest<MuxFrame>, signal: AbortSignal, history?: () => IApiClient['sessions']['history']): boolean {
    const frame = envelope.payload
    if (frame.type !== 'session/subscribed' && frame.type !== 'session/event' && frame.type !== 'session/assistant-stream') return false
    const session = this.sessions.get(frame.sessionId)
    if (session === undefined) return false
    const accepted = frame.type === 'session/subscribed'
      ? history !== undefined && session.beginMuxRecovery(frame.lastSeq, signal, history())
      : session.followsResumedMux(signal)
    if (accepted) this.handleMuxEnvelope(envelope)
    return accepted
  }

  /**
   * Host frame entry: list upkeep + per-instance running/removed/agent-error relay.
   * @param envelope - the frame with its wire rpcId.
   */
  handleHostEnvelope(envelope: RpcRequest<HostFrame>): void {
    const frame = envelope.payload
    switch (frame.type) {
      case 'host/session-added': {
        this.reconciledMissingIds.delete(frame.sessionId)
        this.pendingMissingIds.delete(frame.sessionId)
        this.mergeSummary({
          sessionId: frame.sessionId, updatedAt: Date.now(), running: false, blank: frame.blank,
          ...(frame.parentSessionId !== undefined ? { parentSessionId: frame.parentSessionId } : {}),
          ...(frame.origin !== undefined ? { origin: frame.origin } : {}),
          ...(frame.cwd !== undefined ? { cwd: frame.cwd } : {}),
          ...(frame.agentPreset !== undefined ? { agentPreset: frame.agentPreset } : {}),
          ...(frame.sshTarget !== undefined ? { sshTarget: frame.sshTarget } : {}),
        })
        this.sessions.get(frame.sessionId)?.handleBlank(frame.blank)
        if (frame.origin === 'subagent' && frame.parentSessionId !== undefined) {
          this.markCatalogParentExpandable(frame.parentSessionId)
        }
        if (frame.parentSessionId !== undefined) {
          if (this.selected === frame.parentSessionId || this.openCatalogs.has(frame.parentSessionId)) {
            this.scheduleCatalogRefresh(frame.parentSessionId)
          } else if (this.catalogs.has(frame.parentSessionId)) {
            this.catalogStale.add(frame.parentSessionId)
          }
        }
        return
      }
      case 'host/session-removed': {
        this.reconciledMissingIds.delete(frame.sessionId)
        this.pendingMissingIds.delete(frame.sessionId)
        const summary = this.summaries.find(candidate => candidate.sessionId === frame.sessionId)
        const durableSubagent = summary?.origin === 'subagent' || this.addresses.has(frame.sessionId)
        this.recordMutation(durableSubagent
          ? { kind: 'status', sessionId: frame.sessionId, running: false }
          : { kind: 'remove', sessionId: frame.sessionId })
        this.updateCatalogActivity(frame.sessionId, false)
        if (durableSubagent) {
          // An Activation detaching is not durable child deletion:
          // keep its lineage and conversation while returning it to idle.
          this.sessions.get(frame.sessionId)?.handleRunning(false)
        } else {
          this.reading.remove(frame.sessionId)
          this.warmTailCache.delete(frame.sessionId)
          this.cancelPrefetch(frame.sessionId)
          this.localTailHooks?.onSessionRemoved(frame.sessionId)
          this.sessions.get(frame.sessionId)?.handleRemoved()
        }
        this.pendingBuffers.delete(frame.sessionId) // a removed session's buffered frames must not replay on a future instantiation
        this.pendingInteractions.delete(frame.sessionId) // a removed session cannot wait on anyone
        // Owner disposal already dropped these registry-side, but that lands on
        // the mux stream while this frame rides the host stream, so the two have
        // no relative order. Clearing here makes a detached Activation's rows
        // disappear whichever arrives first.
        this.jobsBySession.delete(frame.sessionId)
        if (!durableSubagent) this.projectionStores.delete(frame.sessionId)
        // A pull already in flight was requested before this removal and can
        // carry the pre-removal parentAvailable:true, which would resurrect
        // the writable editor this invalidation just closed. Replay false over
        // that response and queue one trailing refresh so the post-removal
        // host truth converges.
        const inflightCatalog = this.catalogInflight.get(frame.sessionId)
        if (inflightCatalog !== undefined) {
          inflightCatalog.parentAvailableOverride = false
          this.catalogStale.add(frame.sessionId)
        }
        // The removed session can no longer be the delivery owner of its
        // catalog: invalidate availability immediately. Removal schedules no
        // catalog refresh, and without this an addressed child keeps a
        // writable editor against a dead continuation owner until an
        // unrelated refresh (or forever, for a closed menu).
        const ownedCatalog = this.catalogs.get(frame.sessionId)
        if (ownedCatalog !== undefined && ownedCatalog.parentAvailable) {
          this.catalogs.set(frame.sessionId, { ...ownedCatalog, parentAvailable: false })
        }
        for (const [childId, address] of this.addresses) {
          if (address.parentSessionId !== frame.sessionId) continue
          this.sessions.get(childId)?.handleSubagentParentAvailable(false)
        }
        return
      }
      case 'host/session-status': {
        this.recordMutation({ kind: 'status', sessionId: frame.sessionId, running: frame.running })
        this.sessions.get(frame.sessionId)?.handleRunning(frame.running)
        this.updateCatalogActivity(frame.sessionId, frame.running)
        return
      }
      case 'host/agent-error': {
        this.sessions.get(frame.sessionId)?.handleAgentError(frame.message)
        return // not reflected in the list
      }
      case 'host/workspace-changed': {
        for (const sessionId of frame.workspace.sessionIds) this.reconcileMissingSummary(sessionId)
        return
      }
      case 'host/projections-changed': {
        this.cancelAllPrefetches()
        this.warmTailCache.clear()
        for (const store of this.projectionStores.values()) store.invalidateBaseline()
        void this.refreshList()
        this.scheduleProjectionRefresh()
        return
      }
      default:
        return // stream/error ignored; unknown frames ignored (documented default)
    }
  }

  /**
   * The moment a connection generation dies, drop generation-scoped live
   * state. ConnectionController holds the replacement generation's frames
   * until after the connected callback, so stale statuses and buffered
   * answerable frames cannot race this sweep; mux-open replay then re-adds
   * every still-pending request with its live rpcId.
   */
  handleDisconnected(): void {
    // Drop work that has not started on the dead carrier generation. An
    // in-flight Session.resync owns its own history AbortController and will
    // settle against the transport's disconnect; a later connected generation
    // waits for that promise before retrying the same session.
    this.disconnected = true
    this.reconciledMissingIds.clear()
    this.pendingMissingIds.clear()
    this.resyncGeneration++
    this.resyncQueue = []
    this.cancelAllPrefetches()
    this.warmTailCache.markAllStale()
    for (const parentSessionId of this.catalogs.keys()) this.catalogStale.add(parentSessionId)
    if (this.pendingInteractions.size > 0) {
      this.pendingInteractions.clear()
      this.notifier.markDirty()
    }
    for (const [sessionId, buffer] of [...this.pendingBuffers]) {
      const kept = buffer.filter(item =>
        item.payload.type !== 'approval/requested' && item.payload.type !== 'question/requested')
      if (kept.length === buffer.length) continue
      if (kept.length === 0) this.pendingBuffers.delete(sessionId)
      else this.pendingBuffers.set(sessionId, kept)
    }
  }

  /** After each connection generation: refresh the session baseline and rebuild opened windows. */
  handleConnected(): void {
    this.disconnected = false
    void this.refreshList()
    const selectedAddress = this.selected === undefined ? undefined : this.addresses.get(this.selected)
    if (selectedAddress !== undefined) void this.refreshSubagents(selectedAddress.parentSessionId)
    if (this.selected !== undefined) void this.refreshSubagents(this.selected)
    for (const parentSessionId of this.openCatalogs.keys()) void this.refreshSubagents(parentSessionId)
    // Re-publish the Agent a restart took: only identities that already went
    // through explicit activation, so a session restored cold stays cold.
    if (this.selected !== undefined && this.activated.has(this.selected)) this.activate(this.selected)
    this.scheduleResync()
  }

  /** Refresh projections for resident sessions after a host registration change, prioritizing the selected session. */
  private scheduleProjectionRefresh(): void {
    const ordered: Session[] = []
    const active = this.selected === undefined ? undefined : this.sessions.get(this.selected)
    if (active !== undefined) ordered.push(active)
    for (const session of this.sessions.values()) {
      if (session !== active) ordered.push(session)
    }
    const run = async (): Promise<void> => {
      for (;;) {
        const session = ordered.shift()
        if (session === undefined) return
        await session.refreshProjections()
      }
    }
    const workers = Math.min(MAX_RESYNC_CONCURRENCY, ordered.length)
    for (let index = 0; index < workers; index++) void run()
  }

  /** Start at most four resident history rebuilds, prioritizing the visible session. */
  private scheduleResync(): void {
    const generation = ++this.resyncGeneration
    const selected = this.selected
    this.resyncQueue = [...this.sessions.values()].sort((left, right) => {
      if (left.sessionId === selected) return -1
      if (right.sessionId === selected) return 1
      return 0
    })
    const workers = Math.min(MAX_RESYNC_CONCURRENCY, this.resyncQueue.length)
    for (let index = 0; index < workers; index++) void this.drainResyncQueue(generation)
  }

  private async drainResyncQueue(generation: number): Promise<void> {
    this.resyncWorkers++
    try {
      while (generation === this.resyncGeneration) {
        const session = this.resyncQueue.shift()
        if (session === undefined) return
        const existing = this.resyncInflight.get(session.sessionId)
        if (existing !== undefined) await existing.catch(() => undefined)
        if (generation !== this.resyncGeneration) return
        // A sibling worker may have started this session while we awaited an
        // older generation. Reuse that promise instead of issuing a duplicate
        // history request.
        const current = this.resyncInflight.get(session.sessionId)
        if (current !== undefined) {
          await current.catch(() => undefined)
          continue
        }
        const operation = (async (): Promise<void> => {
          try {
            await session.resync(generation === 1)
          } catch (error: unknown) {
            if (!(error instanceof Error && error.name === 'AbortError')) {
              console.error(`[web-runtime] session resync failed for ${session.sessionId}:`, error)
            }
          }
        })()
        this.resyncInflight.set(session.sessionId, operation)
        try {
          await operation
        } finally {
          if (this.resyncInflight.get(session.sessionId) === operation) this.resyncInflight.delete(session.sessionId)
        }
      }
    } finally {
      this.resyncWorkers--
    }
  }

  /** Debounce membership refetches while one parent catalog is selected or open. */
  private scheduleCatalogRefresh(parentSessionId: SessionId): void {
    if (this.catalogDebounce.has(parentSessionId)) return
    const timer = setTimeout(() => {
      this.catalogDebounce.delete(parentSessionId)
      // The in-flight response predates the membership frame that scheduled
      // this callback. Queue one post-settlement pull instead of treating an
      // ordinary overlapping read as evidence that catalog membership changed.
      if (this.catalogInflight.has(parentSessionId)) {
        this.catalogStale.add(parentSessionId)
        return
      }
      void this.refreshSubagents(parentSessionId)
    }, 50)
    this.catalogDebounce.set(parentSessionId, timer)
  }

  /** Apply one Agent-driver transition to loaded and in-flight catalogs. */
  private updateCatalogActivity(childSessionId: SessionId, running: boolean): void {
    const activity = running ? 'running' as const : 'inactive' as const
    for (const inflight of this.catalogInflight.values()) {
      inflight.activityRows.set(childSessionId, activity)
    }
    let changed = false
    for (const [parentSessionId, catalog] of this.catalogs) {
      if (!catalog.entries.some(entry =>
        entry.kind === 'child' && entry.id === childSessionId && entry.activity !== activity)) continue
      const entries = catalog.entries.map((entry) => {
        if (entry.kind !== 'child' || entry.id !== childSessionId) return entry
        return { ...entry, activity }
      })
      changed = true
      this.catalogs.set(parentSessionId, { ...catalog, entries })
    }
    if (changed) this.notifier.markDirty()
  }

  /** Preserve and project a positive expandability hint after one direct subagent publishes. */
  private markCatalogParentExpandable(parentSessionId: SessionId): void {
    this.applyCatalogParentExpandable(parentSessionId)
    for (const inflight of this.catalogInflight.values()) inflight.expandableRows.add(parentSessionId)
  }

  /** Apply one positive expandability hint to every loaded catalog containing that unique row id. */
  private applyCatalogParentExpandable(parentSessionId: SessionId): void {
    let changed = false
    for (const [catalogParentId, catalog] of this.catalogs) {
      if (!catalog.entries.some(entry =>
        entry.kind === 'child' && entry.id === parentSessionId && !entry.hasChildren)) continue
      const entries = catalog.entries.map((entry) => {
        if (entry.kind !== 'child' || entry.id !== parentSessionId || entry.hasChildren) return entry
        return { ...entry, hasChildren: true }
      })
      changed = true
      this.catalogs.set(catalogParentId, { ...catalog, entries })
    }
    if (changed) this.notifier.markDirty()
  }

  /** Fold request-local row mutations into one catalog result before publication. */
  private withCatalogMutations(
    entries: readonly SubagentCatalog['entries'][number][],
    expandableRows: ReadonlySet<SessionId>,
    activityRows: ReadonlyMap<SessionId, 'running' | 'inactive'>,
  ): SubagentCatalog['entries'] {
    return entries.map((entry) => {
      if (entry.kind !== 'child') return entry
      const activity = activityRows.get(entry.id)
      if (!expandableRows.has(entry.id) && activity === undefined) return entry
      return {
        ...entry,
        ...expandableRows.has(entry.id) ? { hasChildren: true } : {},
        ...activity === undefined ? {} : { activity },
      }
    })
  }

  /** Mark a listed session without changing the open view.
   * @param id - runtime-local session.
   * @param unread - reminder state.
   * @param notify - publish now when the caller does not already publish a selection.
   */
  markUnread(id: SessionId, unread: boolean, notify = true): void {
    const row = this.summaries.find(item => item.sessionId === id)
    if (row === undefined || (unread && row.running)) return
    this.reading.mark(row, unread)
    if (notify) this.notifier.notifyNow()
  }

  private syncCompletedNotifications(): void {
    this.reading.sync(this.summaries, this.selected)
  }

  /**
   * Start observing one job's live output; reference-counted, so overlapping
   * viewers of the same job share one poller. The roster itself keeps flowing
   * through `session/jobs` frames — this channel only carries the ring's
   * bytes. Resumption is cursor-driven: the next read passes the previous
   * response's `next`, so a transport retry or a reconnect loses nothing.
   * @param sessionId - owning session used for the fenced read; undefined for an unowned job.
   * @param jobId - job to observe.
   * @returns release for this observer's reference; the last release stops the poller.
   */
  observeJob(sessionId: SessionId | undefined, jobId: JobView['id']): () => void {
    const key = String(jobId)
    const existing = this.jobObservations.get(key)
    if (existing !== undefined && !existing.abort.signal.aborted) {
      existing.refs += 1
      // Release closures bind the exact entry they were minted for, never the
      // map's current occupant: a re-acquire on the same key may already hold
      // a newer controller.
      return () => { this.releaseJobObservation(key, existing.abort) }
    }
    const abort = new AbortController()
    this.jobObservations.set(key, { refs: 1, abort })
    void this.runJobObservation(sessionId, jobId, abort.signal)
    return () => { this.releaseJobObservation(key, abort) }
  }

  /**
   * Kill one background job from a session's job list. Pure RPC passthrough:
   * row state converges through the `session/jobs` frames, and the caller
   * (the job-list control) owns error presentation.
   * @param sessionId - session whose job list carries the job.
   * @param jobId - the job row's registry id.
   * @returns whether the registry admitted the request (`requested` or `already-finished`).
   */
  async killJob(sessionId: SessionId, jobId: JobView['id']): Promise<boolean> {
    const { result } = await this.api.jobs.kill({ sessionId, jobId })
    return result.ok
  }

  /**
   * Poll `jobs.output` on the observe cadence until the job settles drained,
   * the read fails, or the last observer releases. Transport failures retry on
   * the next tick — the cursor makes a reconnect idempotent — while a
   * business refusal (`job-not-found` when the row vanished) is terminal.
   */
  private async runJobObservation(
    sessionId: SessionId | undefined,
    jobId: JobView['id'],
    signal: AbortSignal,
  ): Promise<void> {
    const key = String(jobId)
    const record: ObservedJobState = {
      view: { jobId, text: '', gapBefore: false, streaming: true },
      cursor: undefined,
    }
    this.observedJobs.set(key, record)
    this.notifier.markDirty()
    while (!signal.aborted) {
      let value: JobOutputValue
      try {
        const { result } = await this.api.jobs.output({
          jobId,
          ...sessionId === undefined ? {} : { sessionId },
          ...record.cursor === undefined ? {} : { from: record.cursor },
        }, signal)
        if (!result.ok) {
          record.view = { ...record.view, streaming: false, error: `${result.error.code}: ${result.error.message}` }
          this.notifier.markDirty()
          return
        }
        value = result.value
      } catch {
        // A release-driven abort rejects the fetch as a transport failure;
        // the sleep resolves at once for it, so both abort and retry funnel
        // through the loop guard.
        await abortableSleep(JOB_OBSERVE_POLL_MS, signal)
        continue
      }
      // A first read anchored past offset zero starts after an evicted head,
      // so it owes the same gap mark a live observer earns from lossy reads.
      const firstRead = record.cursor === undefined
      let text = record.view.text + value.chunks.map(chunk => chunk.text).join('')
      let gapBefore = record.view.gapBefore || value.lossy === true
        || (firstRead && value.output.earliest > 0)
        || value.chunks.some(chunk => chunk.gapBefore === true)
      if (text.length > JOB_RENDER_TAIL_LIMIT) {
        let cut = text.length - JOB_RENDER_TAIL_LIMIT
        // Never split a surrogate pair at the render bound.
        const unit = text.charCodeAt(cut)
        if (unit >= 0xDC00 && unit <= 0xDFFF) cut += 1
        text = text.slice(cut)
        gapBefore = true
      }
      record.cursor = value.next
      record.view = { ...record.view, text, gapBefore }
      this.notifier.markFrameDirty()
      // Settled and drained: the roster row already carries the terminal
      // projection, so the observation closes without a separate status read.
      if (value.job.status !== 'running' && value.job.status !== 'stopping' && value.next >= value.output.total) {
        record.view = { ...record.view, streaming: false }
        this.notifier.markDirty()
        return
      }
      await abortableSleep(JOB_OBSERVE_POLL_MS, signal)
    }
  }

  private releaseJobObservation(key: string, abort: AbortController): void {
    const entry = this.jobObservations.get(key)
    if (entry === undefined || entry.abort !== abort) return
    entry.refs -= 1
    if (entry.refs > 0) return
    this.jobObservations.delete(key)
    abort.abort()
    if (this.observedJobs.delete(key)) this.notifier.markDirty()
  }

  private buildListSnapshot(): SessionListSnapshot {
    const merged: TitledSessionSummary[] = this.summaries.map((summary) => {
      // List rows read the generic 'title' projection key (host-computed unit
      // value; there is no dedicated title frame).
      const projectionStore = this.projectionStores.get(summary.sessionId)
      const title = projectionStore?.get('title')
      const projectionValues = projectionStore?.values()
      return {
        ...summary,
        ...(this.recoveryReadOnly.has(summary.sessionId) ? { executionRestriction: 'recovery-read-only' as const } : {}),
        ...(typeof title === 'string' && title !== '' ? { title } : {}),
        ...(projectionValues === undefined ? {} : { projectionValues }),
      }
    })
    const pendingInteractions = new Map<SessionId, PendingInteractionStatus>()
    for (const [sessionId, interactions] of this.pendingInteractions) {
      const statuses = [...interactions.values()]
      // The composer selects the first question ahead of approval. Mirror that
      // answer order so the sidebar names the interaction the user can act on.
      const status = statuses.find(candidate => candidate !== 'approval') ?? statuses[0]
      if (status !== undefined) pendingInteractions.set(sessionId, status)
    }
    const fresh = flattenLineage(merged, pendingInteractions, this.reading.unread, { failures: this.reading.failed })
    const items = fresh.map((entry) => {
      const prev = this.entryCache.get(entry.sessionId)
      if (
        prev !== undefined && prev.updatedAt === entry.updatedAt && prev.running === entry.running
        && prev.blank === entry.blank && prev.agentPreset === entry.agentPreset
        && prev.visibleContentSeq === entry.visibleContentSeq
        && prev.parentSessionId === entry.parentSessionId && prev.cwd === entry.cwd
        && prev.workspaceId === entry.workspaceId && prev.sshTarget === entry.sshTarget
        && prev.visibility === entry.visibility && prev.projectId === entry.projectId
        && prev.executionRestriction === entry.executionRestriction
        && prev.origin === entry.origin && prev.title === entry.title && prev.depth === entry.depth
        && prev.pendingInteraction === entry.pendingInteraction
        && prev.projectionValues === entry.projectionValues
        && prev.completed === entry.completed
        && prev.completionFailed === entry.completionFailed
      ) return prev
      this.entryCache.set(entry.sessionId, entry)
      return entry
    })
    // Evict in one pass over the new list. A nested `some()` made every
    // refresh quadratic as the number of session rows grew.
    const itemIds = new Set(items.map(item => item.sessionId))
    for (const id of this.entryCache.keys()) {
      if (!itemIds.has(id)) this.entryCache.delete(id)
    }
    const sameOrder = items.length === this.itemsCache.length && items.every((e, i) => e === this.itemsCache[i])
    if (!sameOrder) this.itemsCache = items
    const selected = this.selected
    const current = selected !== undefined
      && (!this.shellHydratedPending || this.selectionValidated)
      && (items.some(item => item.sessionId === selected) || this.addresses.has(selected))
      ? selected
      : undefined
    return {
      items: this.itemsCache,
      current,
      state: this.listState,
      phase: this.listPhase,
      error: this.listError,
      subagentsByParent: Object.fromEntries(this.catalogs),
      jobsBySession: Object.fromEntries(this.jobsBySession),
      observedJobs: Object.fromEntries([...this.observedJobs].map(([id, state]) => [id, state.view])),
      currentAddress: current === undefined ? undefined : this.addresses.get(current),
    }
  }
}

/** Apply one list mutation without deriving display order. */
function applyMutation(summaries: readonly ClientSessionSummary[], mutation: SessionListMutation): ClientSessionSummary[] {
  switch (mutation.kind) {
    case 'upsert': {
      const existing = summaries.find(summary => summary.sessionId === mutation.summary.sessionId)
      if (existing === undefined) {
        if (!mutation.summary.blank && mutation.summary.workspaceId !== undefined) {
          const { workspaceId: _workspaceId, ...engaged } = mutation.summary
          return [engaged, ...summaries]
        }
        return [mutation.summary, ...summaries]
      }
      const filled: ClientSessionSummary = {
        ...existing,
        // Blank only lowers: a stale true (session-added racing the local
        // first send) never re-hides an already-surfaced session.
        blank: existing.blank && mutation.summary.blank,
        ...(Math.max(existing.visibleContentSeq ?? -1, mutation.summary.visibleContentSeq ?? -1) < 0
          ? {}
          : { visibleContentSeq: Math.max(existing.visibleContentSeq ?? -1, mutation.summary.visibleContentSeq ?? -1) }),
        ...(existing.cwd === undefined && mutation.summary.cwd !== undefined ? { cwd: mutation.summary.cwd } : {}),
        ...(existing.workspaceId === undefined && mutation.summary.workspaceId !== undefined
          ? { workspaceId: mutation.summary.workspaceId } : {}),
        ...(existing.parentSessionId === undefined && mutation.summary.parentSessionId !== undefined
          ? { parentSessionId: mutation.summary.parentSessionId } : {}),
        ...(existing.origin === undefined && mutation.summary.origin !== undefined
          ? { origin: mutation.summary.origin } : {}),
        ...(existing.sshTarget === undefined && mutation.summary.sshTarget !== undefined
          ? { sshTarget: mutation.summary.sshTarget } : {}),
        ...(existing.visibility === undefined && mutation.summary.visibility !== undefined
          ? { visibility: mutation.summary.visibility } : {}),
        ...(existing.projectId === undefined && mutation.summary.projectId !== undefined
          ? { projectId: mutation.summary.projectId } : {}),
        // Creation receipts can arrive after a confirmed selection, including during list replay.
        ...(mutation.summary.agentPreset !== undefined && (existing.agentPreset === undefined || mutation.presetSelected)
          ? { agentPreset: mutation.summary.agentPreset } : {}),
        ...(mutation.summary.executionRestriction === undefined ? {} : { executionRestriction: mutation.summary.executionRestriction }),
      }
      if (!filled.blank && filled.workspaceId !== undefined) {
        const { workspaceId: _workspaceId, ...engaged } = filled
        return summaries.map(summary => summary.sessionId === mutation.summary.sessionId ? engaged : summary)
      }
      if (filled.cwd === existing.cwd && filled.workspaceId === existing.workspaceId
        && filled.parentSessionId === existing.parentSessionId
        && filled.origin === existing.origin && filled.blank === existing.blank
        && filled.visibleContentSeq === existing.visibleContentSeq
        && filled.agentPreset === existing.agentPreset
        && filled.executionRestriction === existing.executionRestriction
        && filled.sshTarget === existing.sshTarget
        && filled.visibility === existing.visibility
        && filled.projectId === existing.projectId) return [...summaries]
      return summaries.map(summary => summary.sessionId === mutation.summary.sessionId ? filled : summary)
    }
    case 'remove':
      return summaries.filter(summary => summary.sessionId !== mutation.sessionId)
    case 'status':
      // Running is independent of blankness: an empty or rejected turn may
      // still report a running edge before it closes without a message.
      return summaries.map(summary => summary.sessionId === mutation.sessionId
        && summary.running !== mutation.running
        ? { ...summary, running: mutation.running }
        : summary)
    case 'activity':
      return summaries.map(summary => summary.sessionId === mutation.sessionId
        && mutation.updatedAt > summary.updatedAt
        ? { ...summary, updatedAt: mutation.updatedAt }
        : summary)
    case 'engaged':
      return summaries.map(summary => summary.sessionId === mutation.sessionId
        ? (() => {
          const { workspaceId: _workspaceId, ...engaged } = summary
          return {
            ...engaged,
            blank: false,
            visibleContentSeq: Math.max(summary.visibleContentSeq ?? -1, mutation.seq),
          }
        })()
        : summary)
  }
}

/** Temporary source-plane bridge while the Host contract and client project build independently. */
function workspaceAttachSessionId(error: RpcError): SessionId | undefined {
  const candidate = error as unknown as { code: string; details: { sessionId?: SessionId } }
  return candidate.code === 'workspace-attach-failed' ? candidate.details.sessionId : undefined
}
