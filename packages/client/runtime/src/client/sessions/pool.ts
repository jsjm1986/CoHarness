/** Account-scoped pool of SessionRuntime instances used by the workbench. */
import { clientSessionKey, parseClientSessionKey, runtimeTargetKey } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { ClientComputerId } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { prepareGatewayRuntime, PreparedSessionApi } from '../prepare-runtime.ts'
import { PAGE_MESSAGES } from './session.ts'
import { SessionCreateError, type SessionCreateOptions } from '../contract/session-create.ts'
import type {
  ConnectionHandle,
  ConnectionFailure,
  HostDescription,
  ConnectionRuntimeTarget,
  SessionId,
} from '@deepseek-ai/dsh-client-connection/client'
import type { HostObservable, SessionMaybeProvideInfo, SessionProvideInfo } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConversationRuntime } from './conversation-assembler.ts'
import type { SessionRemotes } from './remotes.ts'
import type {
  SessionReference, SessionTarget, SessionRetainOptions, SessionRetainInfo,
  AgentContext,
  ISessions,
  SessionRuntimeTarget,
  SessionListReadTiming,
  SessionSearchProgress,
} from '../contract/sessions.ts'
import type {
  SessionBinding,
  SessionListState,
  SessionProvideDescriptor,
  SessionSummary,
} from './service.ts'
import { SessionRuntime as Runtime } from './service.ts'
import type { SessionFace } from '../contract/session.ts'
import type { JobView, SubagentAddress } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionSearchResultItem } from './manager.ts'
import type { RpcResult } from '@deepseek-ai/dsh-api-remotes/client'
import { remoteSessionId, mapRemoteSessionIds } from '@deepseek-ai/dsh-host-apiproxy/api'
import { WorkspaceResourceError, workspaceResourceProvider } from '../workspace-resources.ts'
import type { WorkspaceResourceTarget } from '../workspace-resources.ts'
import type { WorkspaceArchiveSnapshot, WorkspaceManager } from '../workspaces/manager.ts'
import { createSnapshotStore, type ObservableSnapshot, type SnapshotStore } from '../contract/store.ts'
import type { RuntimeWorkspaceSnapshot } from '../contract/sessions-port.ts'
import type { ProjectUiPolicyRuntime } from '../project-policy.ts'
import { SessionListReadTimings } from './list-read-timings.ts'

type TargetWorkspaceMirror = Pick<WorkspaceManager,
  'getSnapshot' | 'subscribe' | 'handleHostEnvelope' | 'handleConnected' | 'handleDisconnected' | 'shareRefresh'>

interface RuntimeEntry {
  references?: number
  key: string
  target: ConnectionRuntimeTarget
  readonly runtime: Runtime
  readonly connection?: ConnectionHandle
  readonly fiber?: Fiber
  stop?: () => void
  stopSubscriptions?: () => void
  stopResources?: (() => void) | undefined
  stopListTiming?: () => void
  ready?: Promise<void>
  rejectReady?: (error: unknown) => void
  generation?: number
  archiveRevision?: number
  connectArchive?: {
    generation: number
    lifetime: AbortController
    ready?: boolean
    completion: Promise<boolean>
  } | undefined
  archiveRead?: {
    controller: AbortController
    waiters: number
    completion: Promise<void>
  } | undefined
}

function runtimeScope(): void {}

function targetKey(target: ConnectionRuntimeTarget): string {
  return runtimeTargetKey(target)
}

/**
 * Coordinates one base runtime with lazily opened project runtimes. Every
 * runtime keeps its own transport, event stream, history windows, and scope
 * store; this facade only aggregates list and binding lookups for the renderer.
 * The runtime assembly supplies the Workspace mirror for each target connection.
 */
export class SessionRuntimePool implements ISessions {
  /** Ordered cleanup for the pool and its public service. */
  readonly lifetime: () => Promise<void>
  readonly searchResultLimit: number
  readonly list: SnapshotStore<SessionListState>
  /** Explicit selection commits from this document, independent of transient list projections. */
  readonly committedSelection = createSnapshotStore<{ sessionId?: SessionId; nodeId?: NonNullable<SessionRuntimeTarget['nodeId']> } | undefined>(undefined)
  readonly currentScopeList: SnapshotStore<SessionListState>
  /** Live Workspace metadata for Runtimes already opened by explicit user actions. */
  readonly workspaceSnapshots = createSnapshotStore<readonly RuntimeWorkspaceSnapshot[]>([])
  private readonly readTimings = new SessionListReadTimings()
  /** Session-list reads from the currently verified Runtime generations. */
  readonly listReadTimings: HostObservable<readonly SessionListReadTiming[]> = this.readTimings.view
  private timingAccount: number | undefined
  private timingAccountRevision = 0
  private readonly workspaceManagers = new Map<string, { target: SessionRuntimeTarget; manager: TargetWorkspaceMirror }>()
  readonly currentProvideInfo: HostObservable<SessionMaybeProvideInfo>
  readonly provideInfoRevision: HostObservable<number>
  private readonly entries = new Map<string, RuntimeEntry>()
  private readonly archivedByTarget = new Map<string, ReadonlySet<SessionId>>()
  private readonly sessionOwners = new Map<SessionId, RuntimeEntry>()
  private projections = new WeakMap<RuntimeEntry, {
    source: SessionListState
    target: ConnectionRuntimeTarget
    hidden: ReadonlySet<SessionId> | undefined
    value: SessionListState
  }>()
  private readonly summaryProjections = new WeakMap<SessionSummary, { target: ConnectionRuntimeTarget; value: SessionSummary }>()
  private readonly providers = new Map<SessionProvideDescriptor, Map<RuntimeEntry, () => void>>()
  private stagedIds: readonly SessionId[] = []
  private readonly retentionSources = new Map<SessionId, ObservableSnapshot<SessionRetainInfo>>()
  private readonly runtimeOperations = new Map<string, { references: number }>()
  private readonly lifetimeController = new AbortController()
  private directoryRows: readonly SessionSummary[] = []
  private personalDirectory = false
  private aggregatePersonalDirectory = true
  private activeSession: SessionId | undefined
  private accountInvalidated = false
  private baseGeneration = 0
  private baseTargetEstablished = false
  private baseArchiveRevision = 0
  private readonly provideListeners = new Set<() => void>()
  private currentProvideSnapshot: SessionMaybeProvideInfo
  private provideRevision = 0
  private readonly revisionListeners = new Set<() => void>()

  constructor(
    private readonly rootCtx: Context,
    private readonly base: Runtime,
    private readonly baseConnection: ConnectionHandle,
    private readonly remote: SessionRemotes,
    private readonly createWorkspaceMirror: (api: ConnectionHandle['api']) => TargetWorkspaceMirror,
    private readonly conversation?: ConversationRuntime,
    timingPolicy?: ProjectUiPolicyRuntime,
    provideService = true,
  ) {
    this.searchResultLimit = base.searchResultLimit
    const baseEntry: RuntimeEntry = {
      key: 'personal', target: { kind: 'personal' }, runtime: base, connection: baseConnection,
    }
    this.entries.set(baseEntry.key, baseEntry)
    base.setPresentationKey(id => clientSessionKey(baseEntry.target, id), baseEntry.target)
    this.currentProvideSnapshot = base.currentProvideInfo.getSnapshot()
    this.currentProvideInfo = {
      getSnapshot: () => this.currentProvideSnapshot,
      subscribe: (listener) => {
        this.provideListeners.add(listener)
        return () => { this.provideListeners.delete(listener) }
      },
    }
    this.provideInfoRevision = {
      getSnapshot: () => this.provideRevision,
      subscribe: (listener) => {
        this.revisionListeners.add(listener)
        return () => { this.revisionListeners.delete(listener) }
      },
    }
    this.list = createSnapshotStore<SessionListState>({
      ids: [], byId: {}, archivedById: {}, current: undefined, phase: 'pending', state: 'idle', error: null,
      subagentsByParent: {}, jobsBySession: {}, observedJobs: {}, currentAddress: undefined,
    })
    this.currentScopeList = createSnapshotStore<SessionListState>(this.list.getSnapshot())
    this.subscribeEntry(baseEntry)
    this.rebuild()
    const stopTargets = baseConnection.registerSessionTargetResolver?.(
      id => this.runtimeTargetFor(id), (endpoint, args) => remoteSessionId(endpoint, args, rootCtx),
      id => this.wireSessionId(id),
      (endpoint, args, scopeWire) => {
        let runtime: string | undefined
        return mapRemoteSessionIds(endpoint, args, (id) => {
          const address = parseClientSessionKey(id)
          if (address === undefined) return id
          const key = targetKey(address.runtime)
          if (runtime !== undefined && runtime !== key) throw new Error('Remote request spans different runtimes')
          runtime = key
          return this.wireSessionId(id)
        }, scopeWire, rootCtx)
      },
    )
    const stopRuntime = baseConnection.onRuntimeTarget?.((target) => { this.setBaseRuntimeTarget(target) })
    const updateTimingAccount = (): void => {
      const next = timingPolicy?.getSnapshot().verifiedAccountId
      if (this.timingAccount === next) return
      this.timingAccount = next
      this.timingAccountRevision++
      this.readTimings.clear()
    }
    updateTimingAccount()
    const stopTimingAccount = timingPolicy?.subscribe(updateTimingAccount)
    const stopPool = rootCtx.effect(() => () => {
      this.accountInvalidated = true
      const failure = new Error('Client runtime disposed')
      this.lifetimeController.abort(failure)
      stopRuntime?.()
      stopTargets?.()
      stopTimingAccount?.()
      this.timingAccountRevision++
      this.readTimings.clear()
      for (const entry of this.entries.values()) {
        entry.stopListTiming?.()
        entry.rejectReady?.(failure)
        this.cancelArchiveRead(entry, failure)
        entry.stop?.()
        entry.stopSubscriptions?.()
        entry.stopResources?.()
      }
    }, 'runtime: session runtime pool')
    const withdraw = provideService ? rootCtx.reflect.provide('sessions', this, undefined) : undefined
    this.lifetime = rootCtx.effect(function* () {
      yield base.lifetime
      yield stopPool
      if (withdraw !== undefined) yield withdraw
    }, 'runtime: pooled sessions lifetime')
  }

  private observeListReads(entry: RuntimeEntry, description: HostDescription | undefined): void {
    entry.stopListTiming?.()
    delete entry.stopListTiming
    const target = description?.runtimeTarget
    if (description?.executionAuthorityRequired !== true || target?.runtimeId === undefined
      || target.nodeId === undefined || targetKey(target) !== entry.key
      || entry.target.nodeId !== undefined && entry.target.nodeId !== target.nodeId) return
    const identity = { runtimeId: target.runtimeId, nodeId: target.nodeId }
    entry.runtime.observeListReads(() => {
      if (this.accountInvalidated || this.timingAccount === undefined) return undefined
      const accountRevision = this.timingAccountRevision
      return (durationMs) => {
        if (this.timingAccountRevision === accountRevision) this.readTimings.record(identity, durationMs)
      }
    })
    entry.stopListTiming = () => {
      entry.runtime.observeListReads()
      this.readTimings.remove(identity)
    }
  }

  private subscribeEntry(entry: RuntimeEntry): void {
    const stopList = entry.runtime.list.subscribe(() => {
      if (this.accountInvalidated || this.entries.get(entry.key) !== entry) return
      this.indexEntry(entry)
      this.rebuild()
    })
    const stopProvide = entry.runtime.currentProvideInfo.subscribe(() => {
      if (this.accountInvalidated || this.entries.get(entry.key) !== entry) return
      if (this.activeOwner()?.key !== entry.key) return
      this.currentProvideSnapshot = entry.runtime.currentProvideInfo.getSnapshot()
      this.notifyProvide()
    })
    const stopRevision = entry.runtime.provideInfoRevision.subscribe(() => {
      if (this.accountInvalidated || this.entries.get(entry.key) !== entry) return
      this.publishProvideRevision()
    })
    entry.stopSubscriptions = () => { stopList(); stopProvide(); stopRevision() }
    this.indexEntry(entry)
  }

  private indexEntry(entry: RuntimeEntry): void {
    const ids = new Set<SessionId>((Object.keys(entry.runtime.list.getSnapshot().byId) as SessionId[])
      .map(id => clientSessionKey(entry.target, id)))
    let changed = false
    for (const [id, owner] of this.sessionOwners) {
      if (owner !== entry || ids.has(id)) continue
      this.sessionOwners.delete(id)
      changed = true
    }
    for (const id of ids) {
      if (this.sessionOwners.get(id) === entry) continue
      this.sessionOwners.set(id, entry)
      changed = true
    }
    if (changed) this.publishProvideRevision()
  }

  private ownerFor(id: SessionId): RuntimeEntry | undefined {
    if (this.accountInvalidated) return undefined
    const exact = this.sessionOwners.get(id)
    if (exact !== undefined) return exact
    if (parseClientSessionKey(id) !== undefined) return undefined
    const candidates = [...this.entries.values()].filter(entry => entry.runtime.list.getSnapshot().byId[id] !== undefined)
    if (candidates.length > 1) throw new Error(`Ambiguous Session ID requires a runtime: ${id}`)
    return candidates[0]
  }

  private originalId(id: SessionId, owner: RuntimeEntry): SessionId {
    const address = parseClientSessionKey(id)
    if (address === undefined) return id
    if (targetKey(address.runtime) !== owner.key) throw new Error('Session address belongs to another runtime')
    return address.sessionId
  }

  /** Browser identity for an original Session ID in an explicit runtime.
   * @param target - owning runtime; omission means the bootstrap runtime.
   * @param id - original Host Session ID.
   * @returns browser identity without changing persisted Host data.
   */
  keyFor(id: SessionId, target?: SessionRuntimeTarget): SessionId {
    const owner = target ?? [...this.entries.values()].find(entry => entry.runtime === this.base)?.target
    if (owner === undefined) throw new Error('Bootstrap runtime identity is unavailable')
    return clientSessionKey(owner, id)
  }

  private activeOwner(): RuntimeEntry | undefined {
    return (this.activeSession === undefined ? undefined : this.ownerFor(this.activeSession))
      ?? [...this.entries.values()].find(entry => entry.runtime === this.base)
  }

  private notifyProvide(): void {
    for (const listener of [...this.provideListeners]) {
      try { listener() } catch (error) { console.error('[web-runtime] pooled provide listener failed:', error) }
    }
  }

  private publishProvideRevision(): void {
    this.provideRevision++
    for (const listener of [...this.revisionListeners]) {
      try { listener() } catch (error) { console.error('[web-runtime] pooled provide revision listener failed:', error) }
    }
  }

  private rebuild(): void {
    if (this.accountInvalidated) return
    const ids: SessionId[] = []
    const byId: Record<SessionId, SessionSummary> = {}
    const archivedById: Record<SessionId, SessionSummary> = {}
    const subagentsByParent: SessionListState['subagentsByParent'] = {}
    const jobsBySession: SessionListState['jobsBySession'] = {}
    const observedJobs: Record<string, SessionListState['observedJobs'][string]> = {}
    const maskedSelections: Runtime[] = []
    const listed = new Set<SessionId>()
    for (const row of this.directoryRows) { ids.push(row.id); listed.add(row.id); byId[row.id] = row }
    for (const entry of this.entries.values()) {
      const state = this.projectEntry(entry)
      for (const id of state.ids) if (!listed.has(id)) { listed.add(id); ids.push(id) }
      for (const [id, live] of Object.entries(state.byId) as Array<[SessionId, SessionSummary]>) {
        const known = byId[id]
        byId[id] = live.title === undefined && known?.title !== undefined
          ? { ...live, title: known.title, displayTitle: known.title } : live
      }
      Object.assign(archivedById, state.archivedById)
      Object.assign(subagentsByParent, state.subagentsByParent)
      Object.assign(jobsBySession, state.jobsBySession)
      // Job ids are per-runtime counters, so the aggregate qualifies each
      // observation with its runtime scope; consumers rebuild the same key
      // from the session's runtime address.
      for (const [jobId, view] of Object.entries(state.observedJobs)) {
        observedJobs[`${entry.key}:${jobId}`] = view
      }
      if (entry.runtime === this.base) this.currentScopeList.set(state)
      const rawCurrent = entry.runtime.list.getSnapshot().current
      if (rawCurrent !== undefined
        && this.archivedByTarget.get(entry.key)?.has(rawCurrent) === true) {
        maskedSelections.push(entry.runtime)
      }
    }
    const current = this.activeSession !== undefined && byId[this.activeSession] !== undefined
      ? this.activeSession
      : this.currentScopeList.getSnapshot().current
    if (this.personalDirectory) {
      const selectedRuntime = current === undefined ? this.bootstrapRuntimeTarget().runtimeId : byId[current]?.runtime?.runtimeId
      const visible = (row: SessionSummary): boolean => row.runtime?.kind === 'personal'
        && (this.aggregatePersonalDirectory || row.runtime.runtimeId === selectedRuntime)
      const personalIds = ids.filter((id) => {
        const row = byId[id]
        return row !== undefined && visible(row)
      })
      const personalSet = new Set(personalIds)
      this.currentScopeList.set({ ...this.currentScopeList.getSnapshot(), ids: personalIds,
        byId: Object.fromEntries(Object.entries(byId).filter(([id]) => personalSet.has(id as SessionId))),
        archivedById: Object.fromEntries(Object.entries(archivedById).filter(([, row]) => visible(row))),
        current: current !== undefined && personalIds.includes(current) ? current : undefined })
    }
    if (current !== undefined && byId[current] === undefined) this.activeSession = undefined
    const owner = current === undefined ? undefined : this.ownerFor(current)
    const nextProvide = owner?.runtime.currentProvideInfo.getSnapshot()
      ?? this.base.currentProvideInfo.getSnapshot()
    if (nextProvide !== this.currentProvideSnapshot) {
      this.currentProvideSnapshot = nextProvide
      this.notifyProvide()
    }
    const baseline = this.base.list.getSnapshot()
    this.list.set({
      ids, byId, archivedById, current: current !== undefined && byId[current] !== undefined ? current : undefined,
      phase: baseline.phase, state: baseline.state, error: baseline.error,
      ...(this.base.list.getSnapshot().navigationBlockedSessionId === undefined ? {}
        : { navigationBlockedSessionId: this.base.list.getSnapshot().navigationBlockedSessionId }),
      subagentsByParent, jobsBySession, observedJobs,
      currentAddress: owner === undefined ? undefined : this.projectEntry(owner).currentAddress,
    })
    // A runtime still selecting an archived id re-publishes it on every
    // rebuild and re-persists it as the startup selection; deselect at the
    // owner so the mask holds instead of remounting a zombie each reload.
    // releaseSelection keeps in-flight navigation intents alive — masking
    // is not a user clear.
    for (const runtime of maskedSelections) runtime.releaseSelection()
  }

  /** Install authorized personal metadata without opening Runtime connections.
   * @param rows - account-filtered Session metadata with exact Runtime identities.
   * @param enabled - whether the unified personal directory is active.
   * @param aggregate - whether this browser entry aggregates personal Runtimes.
   */
  installPersonalDirectory(rows: readonly SessionSummary[], enabled: boolean, aggregate = true): void {
    if (this.accountInvalidated) return
    this.directoryRows = rows; this.personalDirectory = enabled; this.aggregatePersonalDirectory = aggregate; this.rebuild()
  }

  /** Apply entry visibility to retained metadata without changing a conversation or its draft.
   * @param aggregate - current entry aggregation policy.
   */
  setPersonalDirectoryAggregation(aggregate: boolean): void {
    this.aggregatePersonalDirectory = aggregate
    this.rebuild()
  }

  private projectEntry(entry: RuntimeEntry): SessionListState {
    const state = entry.runtime.list.getSnapshot()
    const key = (id: SessionId): SessionId => clientSessionKey(entry.target, id)
    const hidden = this.archivedByTarget.get(entry.key)
    const previous = this.projections.get(entry)
    if (previous?.source === state && previous.target === entry.target && previous.hidden === hidden) return previous.value
    const archived = hidden ?? new Set<SessionId>()
    const byId: Record<SessionId, SessionSummary> = {}
    const archivedById: Record<SessionId, SessionSummary> = {}
    for (const summary of Object.values(state.byId)) {
      let cached = this.summaryProjections.get(summary)
      if (cached === undefined || cached.target !== entry.target) {
        cached = { target: entry.target, value: {
          ...summary, id: key(summary.id), runtime: entry.target,
          ...(summary.parentId === undefined ? {} : { parentId: key(summary.parentId) }),
          ...(entry.target.kind === 'personal' && entry.runtime !== this.base && summary.workspaceId !== undefined
            ? { workspaceId: `dsh-workspace:${entry.target.runtimeId}:${encodeURIComponent(summary.workspaceId)}` as typeof summary.workspaceId }
            : {}),
          ...(entry.target.kind === 'project' ? { projectId: entry.target.projectId,
            ...(entry.target.projectName === undefined ? {} : { workspaceName: entry.target.projectName }) } : {}),
        } }
        this.summaryProjections.set(summary, cached)
      }
      ;(archived.has(summary.id) ? archivedById : byId)[cached.value.id] = cached.value
    }
    const subagentsByParent = Object.fromEntries(Object.entries(state.subagentsByParent)
      .map(([parent, catalog]) => [key(parent as SessionId), {
        ...catalog, entries: catalog.entries.map(child => child.kind === 'child' ? { ...child, id: key(child.id) } : child),
      }])) as SessionListState['subagentsByParent']
    const jobsBySession = Object.fromEntries(
      Object.entries(state.jobsBySession).map(([id, jobs]) => [key(id as SessionId), jobs]),
    ) as SessionListState['jobsBySession']
    const value: SessionListState = { ...state, ids: state.ids.filter(id => !archived.has(id)).map(key), byId, archivedById,
      current: state.current === undefined ? undefined : key(state.current), subagentsByParent, jobsBySession,
      currentAddress: state.currentAddress === undefined ? undefined : {
        ...state.currentAddress,
        parentSessionId: key(state.currentAddress.parentSessionId), childSessionId: key(state.currentAddress.childSessionId),
      },
    }
    this.projections.set(entry, { source: state, target: entry.target, hidden, value })
    return value
  }

  /** Lazily start and list one target project runtime. */
  private async runtimeForTarget(target: SessionRuntimeTarget,
    signal = this.lifetimeController.signal, prepared = false): Promise<RuntimeEntry | undefined> {
    signal = AbortSignal.any([signal, this.lifetimeController.signal])
    signal.throwIfAborted()
    if (this.accountInvalidated) throw new Error('Client account identity was invalidated')
    const metadata = this.directoryRows.find(row => row.runtime !== undefined && targetKey(row.runtime) === targetKey(target))?.runtime
    if (metadata?.nodeId && target.nodeId && metadata.nodeId !== target.nodeId) {
      throw new WorkspaceResourceError('access-revoked', 'The selected Runtime now belongs to a different computer')
    }
    if (metadata !== undefined) target = { ...metadata, ...target,
      ...(target.nodeId === undefined && metadata.nodeId !== undefined ? { nodeId: metadata.nodeId } : {}),
      ...(target.nodeName === undefined && metadata.nodeName !== undefined ? { nodeName: metadata.nodeName } : {}) }
    const key = targetKey(target)
    // A mid-handshake entry owns itself while an acquisition is in flight;
    // releaseUnused honors runtimeOperations and must not reap it under the
    // caller. Each returned closure drops exactly one claim.
    const holdOpening = (): (() => void) => {
      const owner = this.runtimeOperations.get(key) ?? { references: 0 }
      owner.references++
      this.runtimeOperations.set(key, owner)
      let dropped = false
      return () => {
        if (dropped) return
        dropped = true
        if (--owner.references === 0) this.runtimeOperations.delete(key)
      }
    }
    const currentEntry = (): RuntimeEntry | undefined => {
      const entry = this.entries.get(key)
      const node = entry?.target.nodeId ?? entry?.connection?.hostDescription.getSnapshot()?.runtimeTarget?.nodeId
      if (target.nodeId && node && node !== target.nodeId) {
        throw new WorkspaceResourceError('access-revoked', 'This connection belongs to a different computer')
      }
      return entry
    }
    let entry = currentEntry()
    if (!prepared) {
      await (this.rootCtx.get('gatewayEntryRequests')?.prepare(target, signal) ?? prepareGatewayRuntime(this.baseConnection, target, signal))
      signal.throwIfAborted()
      entry = currentEntry()
    }
    // A later name-bearing descriptor (catalog row, scope-aware create) heals
    // an entry first opened by a nameless target; the key pins projectId, and
    // resource lookups key on {kind, projectId}, never the object identity.
    if (entry !== undefined && entry.target.kind === 'project' && target.kind === 'project'
      && entry.target.projectName === undefined && target.projectName !== undefined) {
      entry.target = target
    }
    if (entry === undefined) {
      const connection = this.baseConnection.forTarget?.(target)
      if (connection === undefined) return undefined
      const fiber = this.rootCtx.plugin(runtimeScope)
      const runtime = new Runtime(fiber.ctx, connection.wireApi ?? connection.api, this.remote, this.conversation, {
        persistSelection: false,
        provideService: false,
        hostDescription: connection.hostDescription, runtimeTarget: target,
      })
      entry = { key, target, runtime, connection, fiber }
      const manager = this.createWorkspaceMirror(connection.api)
      this.workspaceManagers.set(key, { target, manager })
      const publishWorkspaces = (): void => {
        if (this.accountInvalidated) return
        this.workspaceSnapshots.set([...this.workspaceManagers.values()].flatMap(owner => owner.manager.getSnapshot().phase === 'ready'
          ? [{ target: owner.target, state: owner.manager.getSnapshot() }] : []))
      }
      const stopWorkspace = manager.subscribe(publishWorkspaces)
      fiber.ctx.effect(() => () => { stopWorkspace(); manager.handleDisconnected(); this.workspaceManagers.delete(key); publishWorkspaces() }, 'sessions: target Workspace projection')
      runtime.setPresentationKey(id => clientSessionKey(target, id), target)
      this.entries.set(key, entry)
      try {
        for (const [descriptor, disposers] of this.providers) disposers.set(entry, runtime.provide(descriptor))
      } catch (error) {
        this.entries.delete(key)
        for (const disposers of this.providers.values()) {
          disposers.get(entry)?.()
          disposers.delete(entry)
        }
        await fiber.dispose()
        throw error
      }
      const establishedEntry = entry
      this.subscribeEntry(entry)
      let resolveReady: () => void = () => {}
      let rejectReady: (error: unknown) => void = () => {}
      entry.ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
      entry.rejectReady = rejectReady
      // A prepared acquisition returns the entry unproven; keep it out of
      // releaseUnused until its handshake settles or the deadline rejects it.
      if (prepared) {
        const born = holdOpening()
        void entry.ready.then(born, born)
      }
      const loop = connection.start({
        onResumeMuxEnvelope: (envelope, description, signal) => !this.accountInvalidated
          && this.entries.get(establishedEntry.key) === establishedEntry
          && runtime.resumeMuxEnvelope(envelope, description, signal),
        onMuxEnvelope: (envelope: Parameters<Runtime['handleMuxEnvelope']>[0]) => {
          if (this.accountInvalidated || this.entries.get(establishedEntry.key) !== establishedEntry) return
          runtime.handleMuxEnvelope(envelope)
        },
        onHostEnvelope: (envelope: Parameters<Runtime['handleHostEnvelope']>[0]) => {
          if (this.accountInvalidated || this.entries.get(establishedEntry.key) !== establishedEntry) return
          runtime.handleHostEnvelope(envelope)
          manager.handleHostEnvelope(envelope)
          const frame = envelope.payload
          if (frame.type === 'host/archived-sessions-changed') {
            this.installArchive(establishedEntry, frame)
          }
          if (frame.type === 'host/remote-event') {
            this.dispatchRemoteEvent(frame.event, frame.args, establishedEntry.target)
            // The delivering connection's catalog alone repulls; other runtime
            // mirrors keep their own host's value.
            if (frame.event === 'permission-presets/catalog-changed' && establishedEntry.connection !== undefined) {
              this.rootCtx.get('permissionCatalog')?.invalidateFor(establishedEntry.connection)
            }
          }
          if (frame.type === 'host/workspace-file-changed') this.rootCtx.get('workspaceResources')?.handleChange(establishedEntry.target, { ...frame, sessionId: clientSessionKey(establishedEntry.target, frame.sessionId) })
        },
        onConnected: (description) => {
          if (this.accountInvalidated || this.entries.get(establishedEntry.key) !== establishedEntry) return
          if (description.runtimeTarget !== undefined && targetKey(description.runtimeTarget) !== establishedEntry.key) {
            rejectReady(new Error('Target transport connected to another runtime'))
            return
          }
          this.connectResources(establishedEntry, description)
          const generation = establishedEntry.generation = (establishedEntry.generation ?? 0) + 1
          this.cancelArchiveRead(establishedEntry, new Error('Target runtime connection changed'))
          establishedEntry.archiveRevision = 0
          this.observeListReads(establishedEntry, description)
          runtime.handleConnected()
          // Fetch Session and Workspace baselines concurrently so computer switches avoid a serial remote round trip.
          const connectArchive: NonNullable<RuntimeEntry['connectArchive']> = {
            generation,
            lifetime: new AbortController(),
            completion: manager.handleConnected().then((snapshot) => {
              if (this.accountInvalidated || snapshot === undefined || connectArchive.lifetime.signal.aborted) {
                connectArchive.ready = false
                return false
              }
              this.installArchive(establishedEntry, snapshot)
              connectArchive.ready = true
              return true
            }),
          }
          establishedEntry.connectArchive = connectArchive
          void runtime.refresh().then(() => {
            if (this.entries.get(establishedEntry.key) !== establishedEntry || establishedEntry.generation !== generation) return
            if (runtime.list.getSnapshot().phase === 'ready') resolveReady()
            else rejectReady(new Error('target runtime session list unavailable'))
          })
        },
        onFailure: (failure) => {
          if (this.entries.get(establishedEntry.key) === establishedEntry) this.resourceFailure(establishedEntry.target, failure)
        },
        onStateChange: (state: 'connected' | 'reconnecting') => {
          if (state !== 'reconnecting' || this.accountInvalidated || this.entries.get(establishedEntry.key) !== establishedEntry) return
          establishedEntry.generation = (establishedEntry.generation ?? 0) + 1
          establishedEntry.stopListTiming?.()
          this.cancelArchiveRead(establishedEntry, new Error('Target runtime disconnected'))
          this.rootCtx.get('workspaceResources')?.disconnect(establishedEntry.target)
          manager.handleDisconnected()
          runtime.handleDisconnected()
        },
      })
      entry.stop = () => { loop.stop() }
      // The connection loop retries a failed generation with backoff; the
      // ready wait must outlast transient outages or the first handshake
      // failure would release a target whose retry was about to succeed.
      const readyDeadline = setTimeout(() => {
        rejectReady(new Error('target runtime connection unavailable'))
      }, connection.metadataTiming.requestTimeoutMs)
      void entry.ready.then(
        () => { clearTimeout(readyDeadline) },
        () => { clearTimeout(readyDeadline) },
      )
    }
    try {
      if (!prepared) {
        const wait = holdOpening()
        try {
          await this.waitForRuntime(entry, signal)
        } finally {
          wait()
        }
      }
    } catch (error) {
      if (!signal.aborted) this.releaseEntry(entry)
      else this.releaseUnused(this.stagedIds)
      this.rebuild()
      throw error
    }
    if (this.entries.get(key) !== entry) return undefined
    this.indexEntry(entry)
    this.rebuild()
    return entry
  }

  private async waitForRuntime(entry: RuntimeEntry, signal: AbortSignal): Promise<void> {
    let handshake = entry.ready === undefined
    let stopList: (() => void) | undefined
    let abort: (() => void) | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        const check = (): void => { if (handshake && entry.runtime.list.getSnapshot().phase === 'ready') resolve() }
        abort = () => {
          reject(signal.reason instanceof Error ? signal.reason : new Error('Runtime discovery cancelled', { cause: signal.reason }))
        }
        signal.addEventListener('abort', abort, { once: true })
        stopList = entry.runtime.list.subscribe(check)
        if (signal.aborted) abort()
        else check()
        void entry.ready?.then(() => { handshake = true; check() }, reject)
      })
      signal.throwIfAborted()
    } finally {
      stopList?.()
      if (abort !== undefined) signal.removeEventListener('abort', abort)
    }
  }

  async usingRuntime<T>(target: SessionRuntimeTarget, signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const active = AbortSignal.any([signal, this.lifetimeController.signal])
    active.throwIfAborted()
    const key = targetKey(target)
    const owner = this.runtimeOperations.get(key) ?? { references: 0 }
    this.runtimeOperations.set(key, owner)
    owner.references++
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      if (--owner.references === 0) this.runtimeOperations.delete(key)
      this.releaseUnused(this.stagedIds)
    }
    active.addEventListener('abort', release, { once: true })
    try {
      return await operation(active)
    } finally { active.removeEventListener('abort', release); release() }
  }

  async prepareRuntime(target: SessionRuntimeTarget, signal: AbortSignal): Promise<void> {
    const entry = await this.runtimeForTarget(target, signal)
    if (entry === undefined || entry.connection === undefined) throw new Error('Target Runtime is unavailable for management')
  }

  /** Check whether a Session exists in the target runtime. */
  async ensureSession(target: SessionRuntimeTarget, id: SessionId, signal?: AbortSignal): Promise<boolean> {
    const active = signal === undefined ? this.lifetimeController.signal : AbortSignal.any([signal, this.lifetimeController.signal])
    if (this.preparedOperationsAvailable(target)) {
      const response = await this.readPreparedHistory(target, id, active)
      active.throwIfAborted()
      if (!response.result.ok) {
        const { code, message } = response.result.error
        if (code === 'session-not-found' || code === 'session-archived') return false
        if (code === 'collaboration-forbidden') throw new WorkspaceResourceError('access-revoked', message)
        throw new Error(message)
      }
      const entry = await this.runtimeForTarget(target, active, true)
      if (entry === undefined) throw new Error('Target Runtime is unavailable')
      await entry.runtime.acceptPrepared(id, {}, response)
      active.throwIfAborted()
      this.indexEntry(entry); this.rebuild()
      return true
    }
    const connecting = this.entries.get(targetKey(target))?.runtime.list.getSnapshot().phase !== 'ready'
    const entry = await this.runtimeForTarget(target, active)
    // An unreached or mid-release runtime cannot report absence; callers
    // classify a thrown failure as unverifiable, never as "not found".
    if (entry === undefined || entry.connection === undefined) throw new Error('target runtime unavailable for Session verification')
    const original = id
    if (!entry.runtime.list.getSnapshot().ids.includes(original)) return false
    const generation = entry.generation
    const connectArchive = entry.connectArchive
    let archiveReady = false
    if (connectArchive !== undefined && connectArchive.generation === generation && (connecting || connectArchive.ready === undefined)) {
      // Session readiness does not transfer ownership of the in-flight Workspace baseline.
      const waiting = AbortSignal.any([active, connectArchive.lifetime.signal])
      archiveReady = connectArchive.ready ?? await this.awaitConnectArchive(connectArchive.completion, waiting)
      waiting.throwIfAborted()
    }
    if (!archiveReady) await this.refreshArchive(entry, active)
    active.throwIfAborted()
    if (this.entries.get(entry.key) !== entry) throw new Error('target runtime was released during Session verification')
    if (entry.generation !== generation) throw new Error('target runtime changed during Session verification')
    return this.archivedByTarget.get(entry.key)?.has(original) !== true
  }

  private async awaitConnectArchive(completion: Promise<boolean>, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted()
    let abort: (() => void) | undefined
    try {
      return await new Promise<boolean>((resolve, reject) => {
        abort = () => {
          reject(signal.reason instanceof Error ? signal.reason : new Error('Workspace archive verification cancelled', { cause: signal.reason }))
        }
        signal.addEventListener('abort', abort, { once: true })
        void completion.then(resolve, reject)
      })
    } finally {
      if (abort !== undefined) signal.removeEventListener('abort', abort)
    }
  }

  /** Share only an outstanding archive repull; each caller owns its cancellation. */
  private async refreshArchive(entry: RuntimeEntry, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    let read = entry.archiveRead
    if (read === undefined) {
      const controller = new AbortController()
      read = { controller, waiters: 0, completion: this.pullArchive(entry, controller.signal) }
      entry.archiveRead = read
      const pending = read
      const clear = (): void => { if (entry.archiveRead === pending) entry.archiveRead = undefined }
      void read.completion.then(clear, clear)
    }
    read.waiters++
    const active = AbortSignal.any([signal, read.controller.signal, this.lifetimeController.signal])
    let abort: (() => void) | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        abort = () => {
          reject(active.reason instanceof Error ? active.reason : new Error('Workspace archive verification cancelled', { cause: active.reason }))
        }
        active.addEventListener('abort', abort, { once: true })
        void read.completion.then(resolve, reject)
        if (active.aborted) abort()
      })
      active.throwIfAborted()
    } finally {
      if (abort !== undefined) active.removeEventListener('abort', abort)
      if (--read.waiters === 0) {
        if (entry.archiveRead === read) entry.archiveRead = undefined
        read.controller.abort(new Error('Workspace archive read has no remaining callers'))
      }
    }
  }

  private async pullArchive(entry: RuntimeEntry, signal: AbortSignal): Promise<void> {
    if (entry.connection === undefined) throw new Error('Target runtime has no Workspace transport')
    const owner = this.workspaceManagers.get(entry.key)
    if (owner === undefined) {
      const { result } = await entry.connection.api.workspace.list({}, AbortSignal.any([signal, this.lifetimeController.signal]))
      signal.throwIfAborted()
      this.lifetimeController.signal.throwIfAborted()
      if (this.entries.get(entry.key) !== entry) throw new Error('Target runtime was released during Workspace read')
      if (!result.ok) {
        if (result.error.code === 'collaboration-forbidden') throw new WorkspaceResourceError('access-revoked', result.error.message)
        throw new Error(result.error.message)
      }
      this.installArchive(entry, result.value)
      return
    }
    const snapshot = await owner.manager.shareRefresh(signal)
    signal.throwIfAborted()
    this.lifetimeController.signal.throwIfAborted()
    if (this.entries.get(entry.key) !== entry) throw new Error('Target runtime was released during Workspace read')
    if (snapshot === undefined) {
      const failure = owner.manager.getSnapshot().error
      if (failure !== null) {
        if (failure.code === 'collaboration-forbidden') throw new WorkspaceResourceError('access-revoked', failure.message)
        throw new Error(failure.message)
      }
      throw new Error('Workspace archive read aborted before settlement')
    }
    this.installArchive(entry, snapshot)
  }

  private cancelArchiveRead(entry: RuntimeEntry, reason: Error): void {
    const { archiveRead, connectArchive } = entry
    entry.archiveRead = undefined
    entry.connectArchive = undefined
    archiveRead?.controller.abort(reason)
    connectArchive?.lifetime.abort(reason)
  }

  private installArchive(entry: RuntimeEntry, snapshot: WorkspaceArchiveSnapshot): void {
    if (entry.runtime === this.base) { this.installBaseArchive(entry.key, snapshot); return }
    const revision = snapshot.archiveRevision
    const current = entry.archiveRevision ?? 0
    if (revision === undefined && current > 0 || revision !== undefined && revision < current) return
    this.archivedByTarget.set(entry.key, new Set(snapshot.archivedSessionIds))
    if (revision !== undefined) entry.archiveRevision = revision
    this.rebuild()
  }

  private preparedApi(target: SessionRuntimeTarget): PreparedSessionApi {
    const account = this.rootCtx.get('projectUiPolicy')?.getSnapshot().verifiedAccountId
    if (account === undefined) throw new Error('Account identity cannot be confirmed')
    return new PreparedSessionApi(this.baseConnection, target, account)
  }

  private readPreparedHistory(target: SessionRuntimeTarget, sessionId: SessionId, signal: AbortSignal) {
    const request = { sessionId, maxMessages: PAGE_MESSAGES, detail: 'conversation' as const }
    return this.rootCtx.get('gatewayEntryRequests')?.history(target, request, signal)
      ?? this.preparedApi(target).sessions.history(request, signal)
  }

  preparedOperationsAvailable(target: SessionRuntimeTarget): boolean {
    const policy = this.rootCtx.get('deploymentContext')?.getSnapshot()
    return !this.accountInvalidated && target.runtimeId !== undefined && policy?.phase === 'ready'
      && policy.context?.mode === 'multi' && this.rootCtx.get('projectUiPolicy')?.getSnapshot().verifiedAccountId !== undefined
      && this.baseConnection.hostDescription.getSnapshot()?.executionAuthorityRequired === true
  }

  async createPreparedSession(target: SessionRuntimeTarget, options: SessionCreateOptions, signal: AbortSignal) {
    if (!this.preparedOperationsAvailable(target)) throw new Error('Target Runtime preparation is unavailable')
    const active = AbortSignal.any([signal, this.lifetimeController.signal])
    const scoped = { ...options, runtimeTarget: target }
    const ready = await this.rootCtx.waterfall('sessions/prepare-create', scoped, () => Promise.resolve(scoped))
    active.throwIfAborted()
    const { runtimeTarget: _runtime, reuseWorkspaceBlank: _reuse, ...payload } = ready
    const request = { ...payload, includeInitialHistory: true as const, ...(payload.workspaceId === undefined
      ? { defaultWorkspace: true as const } : { includeWorkspace: true as const }) }
    const { rpcId, result } = await (this.rootCtx.get('gatewayEntryRequests')?.create(target, request, active)
      ?? this.preparedApi(target).sessions.create(request, active))
    active.throwIfAborted()
    if (!result.ok) throw new SessionCreateError(result.error, options.sessionId)
    const { sessionId, workspace, agentPreset, sshTarget, initialHistory } = result.value
    if (sessionId !== options.sessionId || workspace === undefined
      || options.workspaceId !== undefined && workspace.workspaceId !== options.workspaceId) {
      throw new Error('Prepared Session did not confirm its requested destination')
    }
    const history = initialHistory === undefined ? await this.readPreparedHistory(target, sessionId, active)
      : { rpcId, result: { ok: true as const, value: initialHistory } }
    active.throwIfAborted()
    if (!history.result.ok) throw new SessionCreateError(history.result.error, sessionId)
    const entry = await this.runtimeForTarget(target, active, true)
    if (entry === undefined) throw new Error('Target Runtime is unavailable')
    await entry.runtime.acceptPrepared(sessionId, { workspaceId: workspace.workspaceId, cwd: workspace.path,
      ...(agentPreset === undefined ? {} : { agentPreset }), ...(sshTarget === undefined ? {} : { sshTarget }) },
    history, true)
    active.throwIfAborted()
    this.indexEntry(entry); this.rebuild()
    return { sessionId: clientSessionKey(entry.target, sessionId), workspace }
  }

  /** Create a Session in the target runtime and index its owner. */
  async createSession(target: SessionRuntimeTarget, signal?: AbortSignal, options?: Parameters<Runtime['create']>[0]): Promise<SessionId> {
    const active = signal === undefined ? this.lifetimeController.signal : AbortSignal.any([signal, this.lifetimeController.signal])
    const entry = await this.runtimeForTarget(target, active)
    if (entry === undefined) throw new Error('target runtime transport unavailable')
    const id = await entry.runtime.create(options)
    active.throwIfAborted()
    if (this.entries.get(entry.key) !== entry) throw new Error('target runtime was released during session creation')
    this.indexEntry(entry)
    this.rebuild()
    return clientSessionKey(entry.target, id)
  }

  /** Create or reuse a blank Session in the bootstrap Workspace runtime.
   * @param opts - draft/session creation options.
   * @param reusableSessionIds - blank Session identities eligible for reuse.
   * @returns the selected Session identity.
   */
  createOrReuse(
    opts: Parameters<Runtime['createOrReuse']>[0],
    reusableSessionIds: readonly SessionId[],
  ): Promise<SessionId> {
    if (opts.runtimeTarget !== undefined) {
      const target = opts.runtimeTarget
      return this.usingRuntime(target, this.lifetimeController.signal, async (signal) => {
        const owner = await this.runtimeForTarget(target, signal)
        if (owner === undefined) throw new Error('Target Runtime is unavailable')
        const id = await owner.runtime.createOrReuse({ ...opts,
          ...(opts.sessionId === undefined ? {} : { sessionId: this.originalId(opts.sessionId, owner) }) },
        reusableSessionIds.map(id => this.originalId(id, owner)))
        this.indexEntry(owner); this.rebuild()
        return clientSessionKey(owner.target, id)
      })
    }
    const owner = [...this.entries.values()].find(entry => entry.runtime === this.base)
    if (owner === undefined) throw new Error('Bootstrap runtime is unavailable')
    return this.base.createOrReuse(opts, reusableSessionIds.map(id => this.originalId(id, owner)))
      .then(id => clientSessionKey(owner.target, id))
  }

  /**
   * Create or adopt a Session the request names directly in the bootstrap
   * Workspace runtime, translating the pooled identity both ways.
   * @param opts - caller-selected create options; `sessionId` is a pooled key.
   * @returns the resolved pooled Session identity.
   */
  create(opts?: Parameters<Runtime['create']>[0]): Promise<SessionId> {
    const target = opts?.runtimeTarget
    if (target !== undefined) {
      return this.usingRuntime(target, this.lifetimeController.signal,
        signal => this.createSession(target, signal, opts))
    }
    const owner = [...this.entries.values()].find(entry => entry.runtime === this.base)
    if (owner === undefined) return Promise.reject(new Error('Bootstrap runtime is unavailable'))
    const options = opts?.sessionId === undefined
      ? opts
      : { ...opts, sessionId: this.originalId(opts.sessionId, owner) }
    return this.base.create(options).then(id => clientSessionKey(owner.target, id))
  }

  /**
   * Refresh the authenticated current space, reusing its in-flight Session baseline.
   * @returns completion of the baseline attempt, or an immediate completion after account withdrawal.
   */
  refresh(): Promise<void> {
    if (this.accountInvalidated) return Promise.resolve()
    return this.base.refresh()
  }

  /** Withdraw every visible Session before asynchronous account-change teardown begins. */
  invalidateAccount(): void {
    if (this.accountInvalidated) return
    this.accountInvalidated = true
    this.timingAccountRevision++
    this.readTimings.clear()
    this.committedSelection.set(undefined)
    this.directoryRows = []
    this.sessionOwners.clear()
    this.projections = new WeakMap()
    this.activeSession = undefined
    this.currentProvideSnapshot = this.base.unboundProvideInfo()
    const empty: SessionListState = { ids: [], byId: {}, archivedById: {}, current: undefined,
      phase: 'pending', state: 'idle', error: null,
      subagentsByParent: {}, jobsBySession: {}, observedJobs: {}, currentAddress: undefined }
    this.list.set(empty)
    this.currentScopeList.set(empty)
    this.notifyProvide()
    this.publishProvideRevision()
    this.beginNavigation()
    const invalidatedError = new Error('Client account identity was invalidated')
    this.lifetimeController.abort(invalidatedError)
    this.archivedByTarget.clear()
    this.workspaceSnapshots.set([])
    for (const owner of this.workspaceManagers.values()) owner.manager.handleDisconnected()
    for (const entry of this.entries.values()) {
      entry.rejectReady?.(invalidatedError)
      this.cancelArchiveRead(entry, invalidatedError)
      entry.stopSubscriptions?.()
      entry.runtime.clearWarmCache()
      entry.runtime.clear()
    }
  }

  /** Forward authenticated reconnect frames to the bootstrap conversation owner.
   * @param envelope - next Mux frame.
   * @param description - verified replacement Host description.
   * @param signal - generation lifetime.
   * @returns whether the existing window consumed this frame.
   */
  resumeMuxEnvelope(envelope: Parameters<Runtime['handleMuxEnvelope']>[0], description: HostDescription, signal: AbortSignal): boolean {
    return !this.accountInvalidated && this.base.resumeMuxEnvelope(envelope, description, signal)
  }

  /** Route a mux frame to the base runtime.
   * @param envelope - decoded mux envelope.
   */
  handleMuxEnvelope(envelope: Parameters<Runtime['handleMuxEnvelope']>[0]): void {
    if (this.accountInvalidated) return
    this.base.handleMuxEnvelope(envelope)
  }
  /** Deliver application events with the owning runtime's browser Session addresses.
   * @param event - forwarded event name.
   * @param args - unchanged wire values except declared Session address positions.
   * @param target - source runtime, or bootstrap runtime.
   */
  dispatchRemoteEvent(event: string, args: readonly unknown[], target?: SessionRuntimeTarget): void {
    let projected = args
    if (event === 'agent-preset/selected' && typeof args[0] === 'string') {
      projected = [this.keyFor(args[0] as SessionId, target), ...args.slice(1)]
    } else if (event === 'goal/activation-changed') {
      const first = args[0]
      if (first !== null && typeof first === 'object' && !Array.isArray(first)
        && Object.hasOwn(first, 'sessionId') && typeof Reflect.get(first, 'sessionId') === 'string') {
        projected = [{ ...first, sessionId: this.keyFor(Reflect.get(first, 'sessionId') as SessionId, target) }, ...args.slice(1)]
      }
    } else if (/^(?:@deepseek-ai\/)?cordis\/(?:request-run|inspect-query)$/u.test(event)) {
      const first = args[0]
      if (first !== null && typeof first === 'object' && !Array.isArray(first)
        && Object.hasOwn(first, 'agentId') && typeof Reflect.get(first, 'agentId') === 'string') {
        projected = [{ ...first, agentId: this.keyFor(Reflect.get(first, 'agentId') as SessionId, target) }, ...args.slice(1)]
      }
    }
    const remote = target === undefined ? this.rootCtx.remote : this.rootCtx.remote.$forTarget(target)
    remote.$dispatch(event, projected)
  }

  /** Route a host frame to the base runtime.
   * @param envelope - decoded host envelope.
   */
  handleHostEnvelope(envelope: Parameters<Runtime['handleHostEnvelope']>[0]): void {
    if (this.accountInvalidated) return
    this.base.handleHostEnvelope(envelope)
    if (envelope.payload.type === 'host/archived-sessions-changed') {
      const entry = [...this.entries.values()].find(candidate => candidate.runtime === this.base)
      this.installBaseArchive(entry?.key ?? 'personal', envelope.payload)
    }
    if (envelope.payload.type === 'host/workspace-file-changed') this.rootCtx.get('workspaceResources')?.handleChange({ kind: 'base' }, { ...envelope.payload, sessionId: this.keyFor(envelope.payload.sessionId) })
  }
  /** Mark the base runtime connection as ready.
   * @param description - Host capabilities from the completed handshake.
   * @param workspaceBaseline - this generation's installed Workspace archive facts;
   *   absent callers rely on archive frames and do not issue a separate Workspace request.
   */
  handleConnected(description?: HostDescription, workspaceBaseline?: Promise<WorkspaceArchiveSnapshot | undefined>): void {
    if (this.accountInvalidated) return
    if (description?.runtimeTarget !== undefined) this.setBaseRuntimeTarget(description.runtimeTarget)
    else if (description?.executionAuthorityRequired === true) throw new Error('Gateway runtime did not declare its Session identity')
    this.baseTargetEstablished = true
    const entry = [...this.entries.values()].find(candidate => candidate.runtime === this.base)
    if (entry !== undefined) this.cancelArchiveRead(entry, new Error('Base runtime connection changed'))
    if (entry !== undefined && description !== undefined) this.connectResources(entry, description)
    if (entry !== undefined) this.observeListReads(entry, description)
    this.base.handleConnected()
    const generation = ++this.baseGeneration
    const key = entry?.key ?? 'personal'
    void workspaceBaseline?.then((snapshot) => {
      if (snapshot === undefined || generation !== this.baseGeneration || this.lifetimeController.signal.aborted
        || entry !== undefined && entry.key !== key) return
      this.installBaseArchive(key, snapshot)
    }, (error: unknown) => { console.error('[web-runtime] shared Workspace baseline failed:', error) })
  }

  /** Keep base archive frames and the shared baseline under the Workspace owner's revision rules. */
  private installBaseArchive(key: string, snapshot: WorkspaceArchiveSnapshot): void {
    const revision = snapshot.archiveRevision
    if (revision === undefined && this.baseArchiveRevision > 0
      || revision !== undefined && revision < this.baseArchiveRevision) return
    const next = revision === undefined || revision === this.baseArchiveRevision
      ? new Set([...(this.archivedByTarget.get(key) ?? []), ...snapshot.archivedSessionIds])
      : new Set(snapshot.archivedSessionIds)
    if (revision !== undefined) this.baseArchiveRevision = revision
    this.archivedByTarget.set(key, next)
    this.rebuild()
  }
  /** Mark the base runtime connection as unavailable. */
  handleDisconnected(): void {
    this.baseGeneration++
    const entry = [...this.entries.values()].find(candidate => candidate.runtime === this.base)
    if (entry !== undefined) {
      entry.stopListTiming?.()
      this.cancelArchiveRead(entry, new Error('Base runtime disconnected'))
    }
    this.rootCtx.get('workspaceResources')?.disconnect({ kind: 'base' })
    this.base.handleDisconnected()
  }

  /** Invalidate bootstrap resources when the connection reports authorization loss.
   * @param failure - current-generation RPC or transport failure.
   */
  handleConnectionFailure(failure: ConnectionFailure): void {
    this.resourceFailure({ kind: 'base' }, failure)
  }

  private resourceFailure(target: WorkspaceResourceTarget, failure: ConnectionFailure): void {
    const denied = failure.kind === 'rpc' ? failure.error.code === 'collaboration-forbidden'
      : failure.error instanceof Error
        && typeof (failure.error as unknown as { status?: unknown }).status === 'number'
        && ((failure.error as unknown as { status: number }).status === 401
          || (failure.error as unknown as { status: number }).status === 403)
    if (denied) {
      this.beginNavigation()
      this.rootCtx.get('workspaceResources')?.disconnect(target,
        new WorkspaceResourceError('access-revoked', 'Workspace access has expired or been revoked'))
      if (target.kind === 'base') {
        this.invalidateAccount()
        this.baseConnection.invalidatePrincipal?.()
      } else {
        const entry = this.entries.get(targetKey(target))
        if (entry !== undefined) this.releaseEntry(entry, new WorkspaceResourceError('access-revoked', 'Workspace access was revoked'))
        this.rebuild()
      }
    }
  }

  private connectResources(entry: RuntimeEntry, description: HostDescription): void {
    const registry = this.rootCtx.get('workspaceResources')
    if (registry === undefined || entry.connection === undefined) return
    const target: WorkspaceResourceTarget = entry.runtime === this.base ? { kind: 'base' } : entry.target
    if (description.workspaceFiles === undefined) {
      entry.stopResources?.()
      entry.stopResources = undefined
      return
    }
    if (entry.stopResources === undefined) {
      entry.stopResources = registry.register(
        target, workspaceResourceProvider(entry.connection.api), description.workspaceFiles.maxResources,
      )
    }
    registry.connected(target)
  }

  /** Prepare the exact saved personal Session from a verified remote startup document. */
  prefetchStartupHistory(): void {
    const document = this.baseConnection.documentIdentity
    const target = document?.runtimeTarget
    const entry = this.rootCtx.get('startupDraft')
    if (document === undefined || target?.kind !== 'personal' || target.runtimeId === undefined
      || entry?.savedSessionId === undefined || entry.scope !== 'personal' || entry.principalId !== document.principalId
      || entry.runtimeId !== target.runtimeId || target.nodeId !== undefined && entry.nodeId !== target.nodeId) return
    // The remote entry parser verified this computer's UUID before mounting the startup draft.
    const owner = { ...target, nodeId: entry.nodeId as ClientComputerId }
    this.setBaseRuntimeTarget(owner)
    this.base.prefetchStartupHistory(this.baseConnection, owner, document.principalId)
  }

  private addressOwner(id: SessionId): RuntimeEntry | undefined {
    if (this.accountInvalidated) throw new Error('Client account identity was invalidated')
    const address = parseClientSessionKey(id)
    if (address === undefined) return this.ownerFor(id)
    const owner = this.entries.get(targetKey(address.runtime))
    if (owner === undefined) throw new Error('Session runtime is not retained or authorized')
    return owner
  }

  private wireSessionId(id: SessionId): SessionId {
    const owner = this.addressOwner(id)
    if (owner === undefined) return id
    return this.originalId(id, owner)
  }

  runtimeIdentityFor(id: SessionId): SessionRuntimeTarget | undefined {
    return this.ownerFor(id)?.target
  }

  /**
   * Read the bootstrap transport's verified identity before restoring a foreign selection.
   * @returns the current handshake target; Runtime UUID remains absent until verification.
   */
  bootstrapRuntimeTarget(): SessionRuntimeTarget {
    const base = [...this.entries.values()].find(entry => entry.runtime === this.base)
    if (base === undefined) throw new Error('Bootstrap runtime is unavailable')
    return base.target
  }

  runtimeTargetFor(id: SessionId): SessionRuntimeTarget | undefined {
    const owner = this.addressOwner(id)
    // The base runtime's sessions ride the base connection; a target here
    // would reroute every session-addressed Remote call (commands/list,
    // goals/*, …) to a fresh transport instead of the one that serves them.
    if (owner === undefined || owner.runtime === this.base) return undefined
    return owner.target
  }

  setBaseRuntimeTarget(target: SessionRuntimeTarget): void {
    const baseEntry = [...this.entries.values()].find(entry => entry.runtime === this.base)
    if (baseEntry === undefined) return
    const established = this.baseTargetEstablished
    if (targetKey(baseEntry.target) === targetKey(target)) {
      // Host descriptions can omit the node. The account directory supplies the current location.
      if (target.nodeId === undefined && baseEntry.target.nodeId !== undefined) return
      if (baseEntry.target.nodeId !== target.nodeId || baseEntry.target.nodeName !== target.nodeName
        || target.kind === 'project' && target.projectName !== undefined && (baseEntry.target.kind !== 'project' || baseEntry.target.projectName !== target.projectName)) {
        if (baseEntry.target.nodeId !== target.nodeId) baseEntry.stopListTiming?.()
        baseEntry.target = target
        baseEntry.runtime.setRuntimeLocation(target)
        this.rebuild()
      }
      return
    }
    // Boot-time target resolution is progressive: the bootstrap placeholder,
    // the connection layer's resolution, and the handshake description can
    // arrive as separate declarations before the first authority completes.
    // None of them can invalidate a navigation — no Session opens before the
    // first connection exists — so supersession arms only once handleConnected
    // establishes the target; a genuine later change still supersedes.
    if (established) this.beginNavigation()
    this.cancelArchiveRead(baseEntry, new Error('Base runtime target changed'))
    this.baseGeneration++
    this.baseArchiveRevision = 0
    const collision = this.entries.get(targetKey(target))
    if (collision !== undefined && collision !== baseEntry) throw new Error('Bootstrap target already has a live runtime')
    // The fence call can throw; apply it before mutating the presentation key
    // so a rejected retarget never leaves a half-applied entry.
    this.baseConnection.setBaseTarget?.(target)
    baseEntry.stopListTiming?.()
    baseEntry.runtime.setPresentationKey(id => clientSessionKey(target, id), target)
    const archived = this.archivedByTarget.get(baseEntry.key)
    this.entries.delete(baseEntry.key)
    this.archivedByTarget.delete(baseEntry.key)
    baseEntry.target = target
    baseEntry.key = targetKey(target)
    this.entries.set(baseEntry.key, baseEntry)
    if (archived !== undefined) this.archivedByTarget.set(baseEntry.key, archived)
    this.indexEntry(baseEntry)
    this.rebuild()
  }

  /** Observe the current document intent without starting a navigation. */
  get navigationSignal(): AbortSignal { return this.base.navigationSignal }

  beginNavigation(options?: { readonly blockInputFor?: SessionId | undefined }): AbortSignal {
    return this.base.beginNavigation(options)
  }

  finishNavigation(signal: AbortSignal): void {
    this.base.finishNavigation(signal)
  }

  /**
   * Retain a validated Gateway identity synchronously, without history or catalog I/O.
   * The id is the pooled browser identity the session face publishes; its embedded runtime
   * names the owner even before the Session is catalogued.
   * @param id - Session identity received through the Typert client-context adapter.
   * @returns a Gateway-source reference owned by the invocation.
   */
  retainAgentScope(id: SessionId): SessionReference {
    const owner = this.addressOwner(id)
    if (owner === undefined) throw new Error(`sessions.retainAgentScope: unknown session ${id}`)
    return this.retainInEntry(owner, () => owner.runtime.retainAgentScope(this.originalId(id, owner)), false)
  }

  retain(target: SessionTarget, options: SessionRetainOptions): SessionReference {
    const id = typeof target === 'string' ? target : target.childSessionId
    const owner = typeof target === 'string' ? this.ownerFor(id) : this.ownerFor(target.parentSessionId)
    if (owner === undefined) throw new Error(`sessions.retain: unknown session ${id}`)
    return this.retainInEntry(owner, () => owner.runtime.retain(typeof target === 'string' ? this.originalId(target, owner) : {
      ...target,
      parentSessionId: this.originalId(target.parentSessionId, owner), childSessionId: this.originalId(target.childSessionId, owner),
    }, options), true)
  }

  private retainInEntry(owner: RuntimeEntry, acquire: () => SessionReference, presentationKey: boolean): SessionReference {
    owner.references = (owner.references ?? 0) + 1
    let reference: SessionReference
    try {
      reference = acquire()
    } catch (error) {
      owner.references--
      this.releaseUnused(this.stagedIds)
      throw error
    }
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      owner.references = (owner.references ?? 1) - 1
      try { reference.release() } finally { this.releaseUnused(this.stagedIds) }
    }
    const owned: SessionReference = {
      sessionId: presentationKey ? clientSessionKey(owner.target, reference.sessionId) : reference.sessionId,
      get binding() { return reference.binding },
      ready: reference.ready,
      release,
      [Symbol.dispose]: release,
    }
    return owned
  }

  async using<T>(
    target: SessionTarget,
    options: SessionRetainOptions,
    operation: (reference: SessionReference) => T | Promise<T>,
  ): Promise<T> {
    const reference = this.retain(target, options)
    try {
      await reference.ready
      return await operation(reference)
    } finally {
      reference.release()
    }
  }

  retainInfo(id: SessionId): ObservableSnapshot<SessionRetainInfo> {
    const existing = this.retentionSources.get(id)
    if (existing !== undefined) return existing
    const empty: SessionRetainInfo = Object.freeze({ referenceCount: 0, retainedBy: Object.freeze({}) })
    const ownerSource = (): ObservableSnapshot<SessionRetainInfo> | undefined => {
      const owner = this.ownerFor(id)
      return owner?.runtime.retainInfo(this.originalId(id, owner))
    }
    const source: ObservableSnapshot<SessionRetainInfo> = {
      getSnapshot: () => ownerSource()?.getSnapshot() ?? empty,
      subscribe: (listener) => {
        let current = ownerSource()
        let stop = current?.subscribe(listener)
        const stopList = this.list.subscribe(() => {
          const next = ownerSource()
          if (next === current) return
          stop?.()
          current = next
          stop = next?.subscribe(listener)
          listener()
        })
        return () => { stopList(); stop?.() }
      },
    }
    this.retentionSources.set(id, source)
    return source
  }

  markUnread(id: SessionId, unread: boolean): void {
    if (this.accountInvalidated || this.list.getSnapshot().byId[id] === undefined) return
    const owner = this.ownerFor(id)
    if (owner !== undefined) owner.runtime.markUnread(this.originalId(id, owner), unread)
  }

  open(id: SessionId, options?: { activate?: boolean; preserveNavigation?: boolean }): void {
    if (options?.preserveNavigation !== true) this.beginNavigation()
    const owner = this.ownerFor(id)
    if (owner === undefined) throw new Error(`sessions.select: unknown session ${id}`)
    this.activeSession = clientSessionKey(owner.target, this.originalId(id, owner))
    owner.runtime.open(this.originalId(id, owner), options)
    if (options?.activate !== false) {
      this.committedSelection.set({ sessionId: this.activeSession, ...(owner.target.nodeId ? { nodeId: owner.target.nodeId } : {}) })
    }
    this.currentProvideSnapshot = owner.runtime.currentProvideInfo.getSnapshot()
    this.rebuild()
    this.notifyProvide()
    if (this.personalDirectory) this.releaseUnused(this.stagedIds)
  }

  /**
   * Speculatively warm a listed Session's bounded tail page when its owning
   * Runtime is already retained. Never wakes idle remote computers on hover.
   * @param id - runtime-qualified Session identity.
   */
  prefetch(id: SessionId): void {
    if (this.accountInvalidated) return
    if (this.list.getSnapshot().archivedById[id] !== undefined) return
    const owner = this.ownerFor(id)
    if (owner === undefined) return
    owner.runtime.prefetch(this.originalId(id, owner))
  }

  /**
   * Whether the given Session was selected through an explicit open during
   * this connection lifetime; ambient restores use it to yield a selection
   * the user committed rather than superseding it.
   * @param id - runtime-qualified Session identity.
   * @returns `true` when the Session's Agent was published by an explicit open.
   */
  isActivated(id: SessionId | undefined): boolean {
    if (id === undefined) return false
    const owner = this.ownerFor(id)
    return owner !== undefined && owner.runtime.isActivated(this.originalId(id, owner))
  }

  clear(): void {
    this.activeSession = undefined
    this.base.clear()
    this.committedSelection.set({})
    this.currentProvideSnapshot = this.base.currentProvideInfo.getSnapshot()
    this.rebuild()
    this.notifyProvide()
    this.releaseUnused([])
  }

  setAdditionalStaged(ids: readonly SessionId[]): void {
    this.stagedIds = ids.map((id) => {
      const owner = this.ownerFor(id)
      return owner === undefined ? id : clientSessionKey(owner.target, this.originalId(id, owner))
    })
    const grouped = new Map<RuntimeEntry, SessionId[]>()
    for (const id of ids) {
      const owner = this.ownerFor(id)
      if (owner === undefined) continue
      const list = grouped.get(owner) ?? []
      list.push(this.originalId(id, owner))
      grouped.set(owner, list)
    }
    for (const entry of this.entries.values()) entry.runtime.setAdditionalStaged(grouped.get(entry) ?? [])
    this.releaseUnused(this.stagedIds)
  }

  private releaseUnused(ids: readonly SessionId[]): void {
    const retained = new Set(ids)
    // An active pane is retained only while it is explicitly staged. When
    // the workbench closes or the page changes scope, releasing every
    // non-base target prevents its sessions from leaking into the ordinary
    // current-space navigation list.
    for (const entry of [...this.entries.values()]) {
      if (entry.runtime === this.base || (entry.references ?? 0) > 0
        || this.personalDirectory && this.activeSession !== undefined && this.ownerFor(this.activeSession) === entry
        || this.runtimeOperations.has(entry.key)
        || [...retained].some(id => this.ownerFor(id) === entry)) continue
      this.releaseEntry(entry)
    }
  }

  private releaseEntry(entry: RuntimeEntry, failure = new Error('target runtime was released before it became ready')): void {
    if (entry.runtime === this.base || this.entries.get(entry.key) !== entry) return
    this.entries.delete(entry.key)
    entry.stopListTiming?.()
    this.cancelArchiveRead(entry, failure)
    this.archivedByTarget.delete(entry.key)
    for (const [id, owner] of this.sessionOwners) if (owner === entry) this.sessionOwners.delete(id)
    this.rebuild()
    this.publishProvideRevision()
    entry.stop?.()
    entry.stopSubscriptions?.()
    entry.stopResources?.()
    entry.rejectReady?.(failure)
    for (const disposers of this.providers.values()) {
      disposers.get(entry)?.()
      disposers.delete(entry)
    }
    void Promise.resolve(entry.fiber?.dispose()).catch((error: unknown) => {
      console.error('[web-runtime] target runtime disposal failed:', error)
    })
  }

  provide(descriptor: SessionProvideDescriptor): () => void {
    const disposers = new Map<RuntimeEntry, () => void>()
    try {
      for (const entry of this.entries.values()) disposers.set(entry, entry.runtime.provide(descriptor))
    } catch (error) {
      for (const disposer of disposers.values()) disposer()
      throw error
    }
    this.providers.set(descriptor, disposers)
    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      for (const disposer of disposers.values()) disposer()
      this.providers.delete(descriptor)
    }
    return dispose
  }

  scope(id: SessionId): AgentContext | undefined {
    const owner = this.ownerFor(id)
    return owner?.runtime.scope(this.originalId(id, owner))
  }
  scopeOf(ctx: Context): SessionId | undefined {
    for (const entry of this.entries.values()) {
      const id = entry.runtime.scopeOf(ctx)
      if (id !== undefined) return clientSessionKey(entry.target, id)
    }
    return undefined
  }
  sessionOf(ctx: Context): SessionFace | undefined {
    const id = this.scopeOf(ctx)
    return id === undefined ? undefined : this.ownerFor(id)?.runtime.sessionOf(ctx)
  }
  binding(id: SessionId): SessionBinding | undefined {
    const owner = this.ownerFor(id)
    return owner?.runtime.binding(this.originalId(id, owner))
  }
  provideInfoFor(id: SessionId): SessionProvideInfo | undefined {
    const owner = this.ownerFor(id)
    return owner?.runtime.provideInfoFor(this.originalId(id, owner))
  }
  subagentAddress(id: SessionId): SubagentAddress | undefined {
    const owner = this.ownerFor(id)
    const address = owner?.runtime.subagentAddress(this.originalId(id, owner))
    return address === undefined || owner === undefined ? undefined : { ...address,
      parentSessionId: clientSessionKey(owner.target, address.parentSessionId),
      childSessionId: clientSessionKey(owner.target, address.childSessionId),
    }
  }
  openSubagent(address: SubagentAddress): void {
    this.beginNavigation()
    const owner = this.ownerFor(address.parentSessionId)
    if (owner === undefined) throw new Error(`sessions.selectSubagent: unknown session ${address.childSessionId}`)
    owner.runtime.openSubagent({ ...address,
      parentSessionId: this.originalId(address.parentSessionId, owner), childSessionId: this.originalId(address.childSessionId, owner),
    })
    this.activeSession = clientSessionKey(owner.target, this.originalId(address.childSessionId, owner))
    this.committedSelection.set({ sessionId: this.activeSession, ...(owner.target.nodeId ? { nodeId: owner.target.nodeId } : {}) })
    this.currentProvideSnapshot = owner.runtime.currentProvideInfo.getSnapshot()
    this.rebuild(); this.notifyProvide()
  }
  /** Set whether one parent Session's child catalog is expanded.
   * @param parent - parent Session identity.
   * @param open - whether the catalog is expanded.
   */
  setSubagentCatalogOpen(parent: SessionId, open: boolean): void {
    const owner = this.ownerFor(parent)
    owner?.runtime.setSubagentCatalogOpen(this.originalId(parent, owner), open)
  }
  /** Refresh the child catalog for one parent Session.
   * @param parent - parent Session identity.
   */
  refreshSubagents(parent: SessionId): Promise<void> {
    const owner = this.ownerFor(parent)
    return owner?.runtime.refreshSubagents(this.originalId(parent, owner)) ?? Promise.resolve()
  }

  observeJob(sessionId: SessionId | undefined, jobId: JobView['id']): () => void {
    if (this.accountInvalidated) throw new Error('Client account identity was invalidated')
    // Unowned jobs answer on the base runtime; an owned job whose owner is not
    // yet indexed also resolves there — the fenced read then answers
    // job-not-found instead of dead-ending the observation.
    const owner = sessionId === undefined ? undefined : this.sessionOwners.get(sessionId)
    const runtime = owner?.runtime ?? this.base
    // An owned job unwraps to its wire Session ID; an unindexed owner keeps
    // the pooled key so the fenced read answers job-not-found.
    return runtime.observeJob(owner === undefined ? sessionId : this.originalId(sessionId as SessionId, owner), jobId)
  }

  killJob(sessionId: SessionId, jobId: JobView['id']): Promise<boolean> {
    if (this.accountInvalidated) return Promise.reject(new Error('Client account identity was invalidated'))
    const owner = this.sessionOwners.get(sessionId)
    if (owner === undefined) return this.base.killJob(sessionId, jobId)
    return owner.runtime.killJob(this.originalId(sessionId, owner), jobId)
  }
  /** Record the preset observed for one Session.
   * @param id - Session identity.
   * @param preset - preset identifier.
   */
  noteAgentPreset(id: SessionId, preset: string): void {
    const owner = this.ownerFor(id)
    owner?.runtime.noteAgentPreset(this.originalId(id, owner), preset)
  }
  async search(
    query: string, signal: AbortSignal, progress?: (value: SessionSearchProgress) => void,
    archived?: boolean,
  ): Promise<RpcResult<{ items: SessionSearchResultItem[]; hasMore: boolean }>> {
    const active = AbortSignal.any([signal, this.lifetimeController.signal])
    active.throwIfAborted()
    const entries = [...this.entries.values()]
    const results = new Map<RuntimeEntry, Awaited<ReturnType<Runtime['search']>>>()
    const snapshot = (): SessionSearchProgress => {
      const available = entries.filter(entry => !this.accountInvalidated && this.entries.get(entry.key) === entry)
      return {
        items: available.flatMap((entry) => {
          const result = results.get(entry)
          return result?.ok ? result.value.items.map(item => ({ ...item, sessionId: clientSessionKey(entry.target, item.sessionId) })) : []
        }),
        hasMore: available.some((entry) => { const result = results.get(entry); return result?.ok && result.value.hasMore }),
        targets: available.map(entry => ({ runtime: entry.target, status: results.has(entry) ? results.get(entry)?.ok ? 'ready' : 'error' : 'pending' })),
      }
    }
    progress?.(snapshot())
    await Promise.all(entries.map(async (entry) => {
      const result = await entry.runtime.search(query, active, undefined, archived)
      active.throwIfAborted()
      results.set(entry, result)
      progress?.(snapshot())
    }))
    active.throwIfAborted()
    const { items, hasMore } = snapshot()
    const failure = [...results.values()].find(result => !result.ok)
    if (items.length === 0 && !hasMore && failure !== undefined) return failure
    return { ok: true, value: { items: [...items], hasMore } }
  }
  fork(opts: Parameters<ISessions['fork']>[0]): Promise<SessionId> {
    const owner = this.ownerFor(opts.sessionId)
    if (owner === undefined) return Promise.reject(new Error(`unknown session ${opts.sessionId}`))
    return owner.runtime.fork({ ...opts, sessionId: this.originalId(opts.sessionId, owner) }).then(id => clientSessionKey(owner.target, id))
  }
}
