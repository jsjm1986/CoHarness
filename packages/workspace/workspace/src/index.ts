/**
 * Workspace entity registry (`ctx.workspaceRegistry`): durable workspace records,
 * stable registry order, and header-validated session membership over the
 * domain data form.
 * @module @deepseek-ai/dsh-workspace
 */

import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { Domain, DomainGlobal, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { installArchiveAdmission } from './archive-admission.ts'
import { WorkspaceEntity } from './entity.ts'
import type { WorkspaceEntityHost } from './entity.ts'

export { WorkspaceMoveInvalidError } from './entity.ts'
import { defaultWorkspaceTitle, fullyQualifiedWorkspacePath, resolveWorkspacePath } from './paths.ts'
import { workspaceDomainSpec } from './spec.ts'
import type { WorkspaceDomainState, WorkspaceRecord } from './spec.ts'
import type { SessionActivity, Workspace, WorkspaceId as WorkspaceIdBrand } from './types.ts'

export type {
  SessionActivity, SessionActivityItem, SessionActivityKind, SessionActivityKindMap, Workspace,
} from './types.ts'
export { workspaceDomainState, workspaceRecord, workspaceDomainSpec } from './spec.ts'
export type { WorkspaceDomainState, WorkspaceRecord } from './spec.ts'
export { resolveWorkspacePath } from './paths.ts'

/** Identifies one workspace record (see `src/types.ts` for the brand rationale). */
export type WorkspaceId = WorkspaceIdBrand

/** Keep post-commit warnings reportable even when a provider rejects with an unprintable value. */
function failureText(reason: unknown): string {
  try {
    return String(reason)
  } catch {
    // A rejected value may have no string conversion.
    return 'unknown failure'
  }
}

/**
 * Brand a string as a {@link WorkspaceId}.
 * @param id - Raw workspace id string.
 * @returns the same string, branded at compile time.
 */
export function WorkspaceId(id: string): WorkspaceId {
  return id as WorkspaceId
}

/**
 * An archiveSession or pinSession request named a session neither live nor in
 * session persistence — a definite miss only; storage faults propagate as
 * themselves.
 */
export class WorkspaceUnknownSessionError extends Error {
  /**
   * @param sessionId - The unknown session id.
   * @param verb - The registry operation that named the session.
   */
  constructor(readonly sessionId: SessionId, verb: 'archive' | 'pin') {
    super(`cannot ${verb} session '${sessionId}': live sessions and session persistence hold no such session`)
    this.name = 'WorkspaceUnknownSessionError'
  }
}

/**
 * An archiveSession request named a session that at least one
 * `workspace/session-activity` listener reported active. Nothing was written;
 * `activity` names what must stop before the session can be archived.
 */
export class WorkspaceActiveSessionError extends Error {
  /**
   * @param sessionId - The active session id.
   * @param activity - The reported activity, in listener order.
   */
  constructor(readonly sessionId: SessionId, readonly activity: readonly SessionActivity[]) {
    super(`cannot archive session '${sessionId}': the session is active (${activity.map(entry => entry.kind).join(', ')})`)
    this.name = 'WorkspaceActiveSessionError'
  }
}

/** A pinSession request named a session currently in the archive set; pinning and archival are mutually exclusive. */
export class WorkspaceArchivedSessionPinError extends Error {
  /**
   * @param sessionId - The archived session id.
   */
  constructor(readonly sessionId: SessionId) {
    super(`cannot pin session '${sessionId}': the session is archived`)
    this.name = 'WorkspaceArchivedSessionPinError'
  }
}

/** A workspace reorder named a source or anchor absent from the durable registry order. */
export class WorkspaceOrderInvalidError extends Error {
  /**
   * @param workspaceId - Missing source or anchor id.
   */
  constructor(readonly workspaceId: WorkspaceId) {
    super(`cannot reorder unknown workspace '${workspaceId}'`)
    this.name = 'WorkspaceOrderInvalidError'
  }
}

/** The session an archive request is about to write into the archive set. */
export interface SessionActivityRequest {
  readonly sessionId: SessionId
}

/** Caller choices for {@link WorkspaceRegistry.archiveSession}. */
export interface ArchiveSessionOptions {
  /**
   * Ask the composed providers to stop the session's running work instead of
   * refusing the archive because of it. The archive is written first, then
   * the stops are requested; running work is never awaited to settlement, and
   * a provider failure is logged without undoing the archive.
   */
  readonly stopActivity?: boolean
}

/** Which Workspace rows an observer needs to reread after a registry operation. */
export type WorkspaceCatalogChange =
  | { readonly kind: 'workspace'; readonly workspaceId: WorkspaceId }
  | { readonly kind: 'order' }
  | { readonly kind: 'unchanged' }

/** Versioned registry-global archive snapshot shared with Gateway adapters. */
export interface WorkspaceArchiveSnapshot {
  /** Non-negative safe integer; archive mutations reject instead of wrapping at the maximum. */
  readonly revision: number
  readonly archivedSessionIds: readonly SessionId[]
}

/** Archived session metadata and its retained Workspace placement. */
export interface ArchivedSessionEntry {
  readonly sessionId: SessionId
  /** Root of the persisted parent-session lineage, even when only a child is archived. */
  readonly rootSessionId: SessionId
  readonly header: SessionHeader
  readonly workspace?: { readonly id: WorkspaceId; readonly path: string; readonly title: string; readonly position: number }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    workspaceRegistry: WorkspaceRegistry
  }

  interface Events {
    /**
     * The Workspace catalog has settled and its ordered entities are readable.
     * @param change - affected row, order, or acknowledgment of unchanged rows. Omission requests a complete refresh.
     * @mode emit
     */
    'workspace/catalog-changed'(change?: WorkspaceCatalogChange): void
    /**
     * Complete archive snapshot after a durable archive or restore mutation.
     * @param snapshot - committed registry archive snapshot.
     * @param changedSessionId - Session archived or restored by this mutation, when identified by the publisher.
     * @mode emit
     */
    'workspace/archive-changed': (snapshot: WorkspaceArchiveSnapshot, changedSessionId?: SessionId) => void
    /**
     * Ask the composed providers what still runs for a session before it is
     * archived. A listener prepends its own {@link SessionActivity} entries to
     * the result of `next()`; the registry's innermost callback returns an
     * empty list, so a composition without providers archives freely. Any
     * non-empty result refuses the archive without a write.
     * @param request - the session about to be archived.
     * @param next - delegate to the remaining providers.
     * @mode waterfall
     */
    'workspace/session-activity'(
      request: SessionActivityRequest,
      next: () => Promise<readonly SessionActivity[]>,
    ): Promise<readonly SessionActivity[]>
    /**
     * Stop a session's running work because the caller archived it with
     * `stopActivity`; the archive set is durable when this dispatches. Each
     * provider stops its own families — cancelling a turn, its subagent
     * descendants, owned jobs, or active schedules — through the same cancel
     * paths the user's own stop actions use, so the session log ends every
     * open turn regularly and a later unarchive can continue the
     * conversation. Listeners issue their stop requests without waiting for
     * running work to settle; a listener may await its own durability
     * barrier. A rejection is logged by the registry and does not undo the
     * archive.
     * @param request - the session being archived.
     * @mode parallel
     */
    'workspace/session-stop'(request: SessionActivityRequest): Promise<void> | void
    /**
     * Admit optional follow-up work after durable archival and any stop requests.
     * Dispatched inside the registry's write queue: a listener registers its work
     * and returns, and runs the work and any unbounded I/O afterwards. Listener
     * failures are logged without undoing archival. Listeners own and drain their background work.
     * @param request - newly archived Session; repeated archive requests do not dispatch.
     * @mode parallel
     */
    'workspace/session-archived'(request: SessionActivityRequest): Promise<void> | void
    /**
     * Cancel or settle archive follow-up work before making a Session available again.
     * A rejection retains the archived state.
     * @param request - Session about to leave the archive set.
     * @mode parallel
     */
    'workspace/session-unarchiving'(request: SessionActivityRequest): Promise<void> | void
  }
}

interface BootstrapGroup {
  readonly path: string
  readonly headers: SessionHeader[]
  readonly newestAt: number
}

const sameIds = (left: readonly WorkspaceId[], right: readonly WorkspaceId[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index])

const compareHeaders = (left: SessionHeader, right: SessionHeader): number =>
  right.createdAt - left.createdAt || String(left.id).localeCompare(String(right.id))

function nextArchiveRevision(revision: number): number {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) {
    throw new RangeError('workspace archive revision exhausted the non-negative safe-integer range')
  }
  return revision + 1
}

/**
 * Durable workspace registry. Startup waits for `sessionPersistence` and `fs`, builds
 * one canonical-cwd header index, and completes the one-time history
 * bootstrap before the service becomes active. The persistence dependency is
 * mandatory so an unavailable peer can never be mistaken for an empty
 * history and commit the initialized marker.
 */
export class WorkspaceRegistry extends Service {
  static inject = ['storageDomain', 'sessionPersistence', 'fs']

  private table?: KvTable<WorkspaceId, WorkspaceRecord>
  private global?: DomainGlobal<WorkspaceDomainState>
  private pendingCreate: WorkspaceEntity | undefined
  private readonly entities = new Map<WorkspaceId, WorkspaceEntity>()
  private readonly headers = new Map<SessionId, SessionHeader>()
  private readonly sessionPaths = new Map<SessionId, string>()
  private readonly memberSets = new WeakMap<readonly SessionId[], ReadonlySet<SessionId>>()
  private readonly invalidSessionPaths = new Map<SessionId, { reason: string; unresolved: boolean }>()
  private operationTail: Promise<void> = Promise.resolve()
  private startup: Promise<void> = Promise.resolve()
  private stopping = false

  private readonly host: WorkspaceEntityHost = {
    changed: (workspaceId) => { this.ctx.emit('workspace/catalog-changed', { kind: 'workspace', workspaceId }) },
    table: () => this.requireTable(),
    resolvePath: path => resolveWorkspacePath(path, this.ctx.fs),
    sessionPath: id => this.sessionPaths.get(id),
    unresolvedSessionPath: id => this.invalidSessionPaths.get(id)?.unresolved === true,
    otherOwner: (sessionId, destination) => {
      for (const [id, record] of this.requireTable().entries()) {
        if (id !== destination && this.membersOf(record.sessionIds).has(sessionId)) return id
      }
      return undefined
    },
    readSessionHeader: id => this.readSessionHeader(id),
    rememberSessionPath: (id, path) => {
      const previous = this.sessionPaths.get(id)
      this.sessionPaths.set(id, path)
      this.invalidSessionPaths.delete(id)
      if (previous !== undefined && previous !== path) this.notifyMembershipChanges(new Set([id]))
    },
  }

  constructor(ctx: Context) {
    super(ctx, 'workspaceRegistry')
  }

  /** Open the domain, finish bootstrap when required, and rebuild the ordered cache. */
  protected [Service.init](): Promise<void> {
    const opening = this.ctx.storageDomain.open(workspaceDomainSpec, async () => {
      this.stopping = true
      // Startup failures are reported by Service.init before releasing its unit.
      await Promise.allSettled([this.startup, this.operationTail])
    })
    this.ctx.effect(() => async () => {
      this.stopping = true
      const [result] = await Promise.allSettled([opening])
      if (result.status === 'fulfilled') await result.value.close()
    }, 'workspace.domainClose')
    this.startup = opening.then(domain => this.initialize(domain))
    return this.startup
  }

  private canFinishStartup(): boolean {
    return !this.stopping && this.ctx.fiber.uid !== null
  }

  private async initialize(domain: Domain<typeof workspaceDomainSpec>): Promise<void> {
    if (!this.canFinishStartup()) return
    this.table = domain.table('workspaces')
    this.global = domain.global
    await this.recoverPendingMutation()
    const state = this.requireState()
    this.validateStoredState(state)
    if (!state.initialized) {
      const headers = await this.listStoredHeaders()
      await this.replaceHeaderIndex(headers)
      await this.bootstrap(headers)
    } else if (this.table.size > 0) {
      await this.replaceHeaderIndex(await this.listStoredHeaders())
    }

    await this.indexLiveSessions()
    this.validateStoredState(this.requireState())
    this.rebuildEntities()
    this.reportFilteredCandidates()
    if (!this.canFinishStartup()) return
    installArchiveAdmission(
      this.ctx,
      sessionId => this.ctx.get('agents')?.get(sessionId),
      sessionId => this.archivedSessionIds.includes(sessionId),
    )
  }

  /**
   * Create or reuse a workspace for an existing directory. The path is
   * canonicalized by the runtime filesystem; missing paths reject with
   * `FS_NOT_FOUND` and non-directories reject. Repeated calls for the same
   * canonical path return the existing entity without changing its title.
   * A newly created workspace is prepended to the durable registry order.
   * Different canonical paths may share a display title.
   * @param path - Existing directory to own, in a fully qualified path spelling.
   * @param title - Display title used only when a new record is created.
   * @returns the existing or newly durable workspace.
   */
  // TODO: `title` lost its last production caller when the gateway's
  // create-by-name branch was deleted
  // (.agents/notes/implemented/simplification/2026-07-31-one-route-to-add-a-workspace.md);
  // drop the parameter with its @param clause and the `create(path, title?)`
  // lines in this package's README pair.
  async create(path: string, title?: string): Promise<Workspace> {
    this.requireTable()
    const { path: canonical, info } = await resolveWorkspacePath(path, this.ctx.fs)
    if (info.type !== 'directory') {
      throw new Error(`cannot create a workspace at '${canonical}': path is not a directory`)
    }
    return await this.enqueueOperation('order', () => this.createCanonical(canonical, title))
  }

  /**
   * Initialize the default Workspace only while both the registry and Session
   * history are empty. Repeated requests reuse its durable identity; deleting
   * that registration permanently disables automatic creation.
   * @param resolveDirectory - resolve the absolute directory; called only for
   * eligible creation, inside the registry mutation queue. Missing directories
   * are created recursively before registration, and the initial title is the
   * requested directory's own final segment — not the canonical one, so a
   * symlink at that path does not retitle the Workspace after its target.
   * After resolution, caller cancellation does not roll back creation or registration.
   * @returns the initialized Workspace, or undefined when automatic creation is ineligible.
   */
  initializeDefault(resolveDirectory: () => Promise<string>): Promise<Workspace | undefined> {
    return this.enqueueOperation('order', async () => {
      const state = this.requireState()
      if (state.defaultWorkspaceId !== undefined) return this.entities.get(state.defaultWorkspaceId)
      const sessions = this.ctx.get('sessions')
      if (sessions === undefined) throw new Error('default Workspace initialization requires the Session store')
      if (state.workspaceIds.length > 0 || state.archivedSessionIds.length > 0
        || sessions.list().length > 0 || (await this.listStoredHeaders()).length > 0) return undefined

      const path = await resolveDirectory()
      if (!fullyQualifiedWorkspacePath(path)) throw new TypeError(`Workspace path is not fully qualified: '${path}'`)
      await mkdir(path, { recursive: true })
      const { path: canonical } = await resolveWorkspacePath(path, this.ctx.fs)
      // A Session can start outside the registry queue while directory preparation awaits I/O.
      if ((await this.listStoredHeaders()).length > 0 || sessions.list().length > 0) return undefined
      return this.createCanonical(canonical, defaultWorkspaceTitle(path), true)
    })
  }

  /**
   * Look up a workspace by id.
   * @param id - Workspace id.
   * @returns the workspace, or `undefined` when unknown.
   */
  get(id: WorkspaceId): Workspace | undefined {
    const entity = this.entities.get(id)
    if (entity !== undefined) return entity
    const pending = this.pendingCreate
    return pending?.id === id && this.requireState().workspaceIds.includes(id) ? pending : undefined
  }

  /**
   * Synchronous workspace projection in durable registry order. Every
   * entity's `sessionIds` getter is already filtered by the startup/live
   * canonical-cwd header index; this method performs no persistence reads.
   * @returns a fresh ordered array of workspace entities.
   */
  list(): Workspace[] {
    return this.requireState().workspaceIds.map((id) => {
      const entity = this.get(id)
      if (entity === undefined) {
        throw new Error(`workspace registry order references missing workspace '${id}'`)
      }
      return entity
    })
  }

  /**
   * Check one Session against the same committed membership and canonical cwd as Workspace.sessionIds.
   * @param workspaceId - Workspace to check.
   * @param sessionId - Session whose membership is requested.
   * @returns whether the Session is visible in the Workspace.
   */
  hasSession(workspaceId: WorkspaceId, sessionId: SessionId): boolean {
    const record = this.requireTable().get(workspaceId)
    return record !== undefined && this.sessionPaths.get(sessionId) === record.path
      && this.membersOf(record.sessionIds).has(sessionId)
  }

  /**
   * Check one Session against the committed archive without scanning the archive order.
   * @param sessionId - Session to check.
   * @returns whether the Session is archived.
   */
  isArchived(sessionId: SessionId): boolean {
    return this.membersOf(this.archivedSessionIds).has(sessionId)
  }

  /**
   * Delete one workspace registration while retaining its directory and every
   * session log. A failed table deletion normally restores the prior order
   * and retains the entity. If restoration also fails, the cache drops the
   * entity and recovery completes deletion. Unknown ids are an idempotent no-op.
   * @param id - Workspace registration to remove.
   * @returns `true` when a record was deleted, `false` when it was unknown.
   */
  delete(id: WorkspaceId): Promise<boolean> {
    return this.enqueueOperation('order', () => this.deleteKnown(id))
  }

  /**
   * Move one workspace within the durable display order, DOM-insertBefore-like.
   * With an anchor it lands before that workspace; without one it appends.
   * @param id - Workspace to move.
   * @param beforeId - Workspace anchor; omitted appends.
   * @returns the complete committed workspace order.
   */
  insertBefore(id: WorkspaceId, beforeId?: WorkspaceId): Promise<readonly WorkspaceId[]> {
    return this.enqueueOperation('order', async () => {
      const state = this.requireState()
      if (!state.workspaceIds.includes(id)) throw new WorkspaceOrderInvalidError(id)
      if (beforeId !== undefined && !state.workspaceIds.includes(beforeId)) {
        throw new WorkspaceOrderInvalidError(beforeId)
      }
      if (beforeId === id) return state.workspaceIds
      const without = state.workspaceIds.filter(workspaceId => workspaceId !== id)
      const at = beforeId === undefined ? without.length : without.indexOf(beforeId)
      const workspaceIds = [...without.slice(0, at), id, ...without.slice(at)]
      if (sameIds(workspaceIds, state.workspaceIds)) return state.workspaceIds
      await this.setState({ ...state, workspaceIds })
      return workspaceIds
    })
  }

  /**
   * The registry-global archive set: sessions hidden from every grouping
   * surface. Archiving never touches workspace accounting — an archived
   * session keeps its `sessionIds` slot so unarchiving restores its position.
   * @returns the archived session ids in archive order.
   */
  get archivedSessionIds(): readonly SessionId[] {
    return this.requireState().archivedSessionIds
  }

  /** Current monotonic archive snapshot revision. */
  get archiveRevision(): number {
    return this.requireState().archiveRevision
  }

  /**
   * Return the complete versioned archive snapshot for synchronization.
   * @returns the current archive revision and ordered ids.
   */
  archiveSnapshot(): WorkspaceArchiveSnapshot {
    const state = this.requireState()
    return { revision: state.archiveRevision, archivedSessionIds: state.archivedSessionIds }
  }

  /**
   * Resolve archived headers and their original Workspace positions for a sync consumer.
   * @returns archived entries with root lineage and retained placement.
   */
  async archivedEntries(): Promise<readonly ArchivedSessionEntry[]> {
    const state = this.requireState()
    const headers = await this.listStoredHeaders()
    const liveHeaders = this.ctx.get('sessions')?.list().map(session => session.header) ?? []
    const persistedIds = new Set(headers.map(header => header.id))
    const allHeaders = [...headers, ...liveHeaders.filter(live => !persistedIds.has(live.id))]
    await this.indexHeaders(allHeaders)
    const byId = new Map(allHeaders.map(header => [header.id, header]))
    const rootCache = new Map<SessionId, SessionId>()
    const rootOf = (id: SessionId): SessionId => {
      const cached = rootCache.get(id)
      if (cached !== undefined) return cached
      const seen = new Set<SessionId>()
      const path: SessionId[] = []
      let current = id
      while (true) {
        if (seen.has(current)) throw new Error(`session lineage cycle at '${String(current)}'`)
        seen.add(current)
        path.push(current)
        const known = rootCache.get(current)
        if (known !== undefined) {
          for (const member of path) rootCache.set(member, known)
          return known
        }
        const parent = byId.get(current)?.parentSession
        if (parent === undefined) {
          for (const member of path) rootCache.set(member, current)
          return current
        }
        current = parent
      }
    }
    const placements = new Map<SessionId, ArchivedSessionEntry['workspace']>()
    for (const workspace of this.list()) {
      for (const [position, sessionId] of workspace.sessionIds.entries()) {
        placements.set(sessionId, { id: workspace.id, path: workspace.path, title: workspace.title, position })
      }
    }
    const result: ArchivedSessionEntry[] = []
    for (const sessionId of state.archivedSessionIds) {
      const header = byId.get(sessionId)
      if (header === undefined) continue
      const placement = placements.get(sessionId)
      result.push({ sessionId, rootSessionId: rootOf(sessionId), header, ...(placement === undefined ? {} : { workspace: placement }) })
    }
    return result
  }

  /**
   * Archive one session durably. The session must exist (live or in session
   * persistence); its workspace accounting — or lack of one — is irrelevant.
   * Without `stopActivity` the session must also be inactive: the
   * `workspace/session-activity` waterfall is asked once, and any reported
   * activity rejects with {@link WorkspaceActiveSessionError} before anything
   * is written. With `stopActivity` the archive is written without an
   * activity check, and the `workspace/session-stop` providers are then asked
   * to stop the session's work: the durable archive set is what a provider's
   * `agent/pre-step` gate reads, so every wake the stops induce is already
   * blocked. Archiving drops the session's pin in the same durable write
   * (pinning and archival are mutually exclusive) and bumps the archive
   * revision the Gateway carrier synchronizes on. An already archived id
   * resolves without writing, asking, or stopping.
   * @param sessionId - The session to archive.
   * @param options - Whether running work is stopped instead of refusing.
   * @returns resolution after durability and, with `stopActivity`, after every stop request was issued.
   */
  archiveSession(sessionId: SessionId, options: ArchiveSessionOptions = {}): Promise<void> {
    return this.enqueueOperation('unchanged', async () => {
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with another archive.
      if (this.requireState().archivedSessionIds.includes(sessionId)) return
      if (!(await this.sessionKnown(sessionId))) {
        throw new WorkspaceUnknownSessionError(sessionId, 'archive')
      }
      if (options.stopActivity !== true) {
        const activity = await this.ctx.waterfall(
          'workspace/session-activity', { sessionId }, () => Promise.resolve([]),
        )
        if (activity.length > 0) throw new WorkspaceActiveSessionError(sessionId, activity)
      }
      const state = this.requireState()
      await this.setState({
        ...state,
        archivedSessionIds: [...state.archivedSessionIds, sessionId],
        pinnedSessionIds: state.pinnedSessionIds.filter(id => id !== sessionId),
        archiveRevision: nextArchiveRevision(state.archiveRevision),
      })
      this.emitArchiveSnapshot(sessionId)
      if (options.stopActivity === true) await this.stopSessionActivity(sessionId)
      try {
        await this.ctx.parallel('workspace/session-archived', { sessionId })
      } catch (error) {
        this.ctx.logger.warn('Session archived, but archive follow-up admission failed: %s', error)
      }
    })
  }

  /**
   * Unarchive one session durably by dropping it from the registry-global
   * archive set; the accounting slot was never touched, so the session
   * returns to its recorded position. Unarchiving runs no session-existence
   * check because removing an id cannot introduce an unknown one, so an
   * entry whose session is gone still resolves. An id that is not archived
   * resolves without writing. Each committed write bumps the archive
   * revision and republishes the snapshot.
   * @param sessionId - The session to unarchive.
   * @returns resolution after durability.
   */
  unarchiveSession(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation('unchanged', async () => {
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with a concurrent archive.
      const state = this.requireState()
      if (!state.archivedSessionIds.includes(sessionId)) return
      await this.ctx.parallel('workspace/session-unarchiving', { sessionId })
      await this.setState({
        ...state,
        archivedSessionIds: state.archivedSessionIds.filter(id => id !== sessionId),
        archiveRevision: nextArchiveRevision(state.archiveRevision),
      })
      this.emitArchiveSnapshot(sessionId)
    })
  }

  /**
   * The registry-global pin set: sessions surfaced ahead of every unpinned
   * session on grouping surfaces. Pinning never touches workspace accounting.
   * @returns Session ids in pin order (most recently pinned first).
   */
  get pinnedSessionIds(): readonly SessionId[] {
    return this.requireState().pinnedSessionIds
  }

  /**
   * Pin one session durably, prepending it to the registry-global pin set.
   * The session must exist (live or in session persistence) and must not be
   * archived. An already pinned id resolves without writing or reordering.
   * @param sessionId - The session to pin.
   * @returns resolution after durability.
   */
  pinSession(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation('unchanged', async () => {
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with another pin or archive.
      if (this.requireState().pinnedSessionIds.includes(sessionId)) return
      if (this.requireState().archivedSessionIds.includes(sessionId)) {
        throw new WorkspaceArchivedSessionPinError(sessionId)
      }
      if (!(await this.sessionKnown(sessionId))) {
        throw new WorkspaceUnknownSessionError(sessionId, 'pin')
      }
      const state = this.requireState()
      await this.setState({
        ...state,
        pinnedSessionIds: [sessionId, ...state.pinnedSessionIds],
      })
    })
  }

  /**
   * Unpin one session durably by dropping it from the registry-global pin
   * set. Unpinning runs no session-existence check because removing an id
   * cannot introduce an unknown one, so an entry whose session is gone still
   * resolves. An id that is not pinned resolves without writing.
   * @param sessionId - The session to unpin.
   * @returns resolution after durability.
   */
  unpinSession(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation('unchanged', async () => {
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with a concurrent pin.
      const state = this.requireState()
      if (!state.pinnedSessionIds.includes(sessionId)) return
      await this.setState({
        ...state,
        pinnedSessionIds: state.pinnedSessionIds.filter(id => id !== sessionId),
      })
    })
  }

  /**
   * Whether a session is live, header-indexed, or present in a fresh
   * persistence listing. Only a definite miss returns false — a failing
   * `sessionPersistence.listHeaders()` propagates so storage faults never
   * masquerade as an unknown session.
   */
  private async sessionKnown(id: SessionId): Promise<boolean> {
    if (this.ctx.get('sessions')?.get(id) !== undefined) return true
    if (this.headers.has(id)) return true
    await this.indexHeaders(await this.listStoredHeaders())
    return this.headers.has(id)
  }

  /** Request every provider's stop; a failing provider is logged, never a reason to keep the session visible. */
  private async stopSessionActivity(sessionId: SessionId): Promise<void> {
    try {
      await this.ctx.parallel('workspace/session-stop', { sessionId })
    } catch (error: unknown) {
      // ctx.parallel settles every listener and rejects with one AggregateError.
      /* v8 ignore next -- the plain arm guards a rethrowing dispatcher. */
      const failures = error instanceof AggregateError ? error.errors : [error]
      for (const failure of failures) {
        this.ctx.logger.warn(`workspace: stopping session '${sessionId}' for archive failed: ${failureText(failure)}`)
      }
    }
  }

  /**
   * Resolve by canonical directory path without creating or mutating a
   * workspace. A missing path rejects during provider resolution; an existing unowned
   * directory returns `undefined`.
   * @param path - Existing directory path in a fully qualified spelling.
   * @returns the workspace owning the canonical path, when one exists.
   */
  async resolveByPath(path: string): Promise<Workspace | undefined> {
    const { path: canonical } = await resolveWorkspacePath(path, this.ctx.fs)
    for (const entity of this.entities.values()) {
      if (entity.path === canonical) return entity
    }
    const pending = this.pendingCreate
    return pending?.path === canonical ? this.get(pending.id) : undefined
  }

  private async createCanonical(canonical: string, title?: string, firstUse = false): Promise<WorkspaceEntity> {
    for (const entity of this.entities.values()) {
      if (entity.path === canonical) return entity
    }

    const workspaceName = title ?? defaultWorkspaceTitle(canonical)
    const table = this.requireTable()
    const state = this.requireState()
    const id = WorkspaceId(randomUUID())
    const now = new Date().toISOString()
    const record: WorkspaceRecord = {
      path: canonical,
      title: workspaceName,
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
    }
    const entity = new WorkspaceEntity(this.host, id, record)
    const pendingState: WorkspaceDomainState = {
      ...state,
      pendingMutation: { operation: 'create', workspaceId: id },
    }
    await this.setState(pendingState)
    try {
      await table.put(id, record)
    } catch (error) {
      try {
        await this.setState(state)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' record write and pending-marker rollback both failed`,
        )
      }
      throw error
    }

    // The domain publishes its committed order before the write promise settles.
    this.pendingCreate = entity
    try {
      await this.setState({
        ...state,
        pendingMutation: undefined,
        initialized: true,
        ...(firstUse ? { defaultWorkspaceId: id } : {}),
        workspaceIds: [id, ...state.workspaceIds],
      })
      this.entities.set(id, entity)
    } catch (error) {
      try {
        await table.delete(id)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' order write and record rollback both failed; the pending marker remains recoverable`,
        )
      }
      try {
        await this.setState(state)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' order write and pending-marker rollback both failed`,
        )
      }
      throw error
    } finally {
      this.pendingCreate = undefined
    }
    return entity
  }

  private async deleteKnown(id: WorkspaceId): Promise<boolean> {
    const entity = this.entities.get(id)
    if (entity === undefined) return false
    const state = this.requireState()
    const nextState = {
      ...state,
      pendingMutation: undefined,
      initialized: true,
      workspaceIds: state.workspaceIds.filter(workspaceId => workspaceId !== id),
    }
    await this.setState({
      ...nextState,
      pendingMutation: { operation: 'delete', workspaceId: id },
    })
    this.entities.delete(id)
    try {
      await this.requireTable().delete(id)
    } catch (error) {
      this.entities.set(id, entity)
      try {
        await this.setState(state)
      } catch (rollbackError) {
        // The durable marker still says to finish deletion, so the cache must
        // agree with that recoverable direction rather than republish a row
        // absent from the persisted order.
        this.entities.delete(id)
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' record deletion and registry-order rollback both failed`,
        )
      }
      throw error
    }
    try {
      await this.setState(nextState)
    } catch (error) {
      // The deletion committed at the table write and was already published
      // to Host streams. Keep the durable marker for startup recovery rather
      // than reporting failure after the requested state became true.
      this.ctx.logger.warn(
        `workspace '${id}' was deleted but its pending marker could not be cleared: ${failureText(error)}`,
      )
    }
    return true
  }

  /**
   * Complete the one mutation explicitly named by durable state. Unexplained
   * order/table divergence still reaches {@link validateStoredState} and
   * fails loud; this path never guesses which operation created a row from its shape alone.
   */
  private async recoverPendingMutation(): Promise<void> {
    const state = this.requireState()
    const pending = state.pendingMutation
    if (pending === undefined) return
    if (state.workspaceIds.includes(pending.workspaceId)) {
      throw new Error(
        `workspace domain is inconsistent: pending ${pending.operation} workspace `
        + `'${pending.workspaceId}' is still present in registry order`,
      )
    }
    await this.requireTable().delete(pending.workspaceId)
    await this.setState({ ...state, pendingMutation: undefined })
  }

  private async bootstrap(headers: readonly SessionHeader[]): Promise<void> {
    const table = this.requireTable()
    const state = this.requireState()
    const groupsByPath = new Map<string, SessionHeader[]>()
    for (const header of headers) {
      const path = this.sessionPaths.get(header.id)
      if (path === undefined) continue
      const group = groupsByPath.get(path)
      if (group === undefined) groupsByPath.set(path, [header])
      else group.push(header)
    }
    const groups: BootstrapGroup[] = [...groupsByPath].map(([path, groupHeaders]) => {
      groupHeaders.sort(compareHeaders)
      const newest = groupHeaders[0] as SessionHeader
      return { path, headers: groupHeaders, newestAt: newest.createdAt }
    }).sort((left, right) =>
      right.newestAt - left.newestAt || left.path.localeCompare(right.path))

    const byPath = new Map<string, WorkspaceId>()
    const accounted = new Map<SessionId, WorkspaceId>()
    for (const [id, record] of table.entries()) {
      byPath.set(record.path, id)
      for (const sessionId of record.sessionIds) accounted.set(sessionId, id)
    }

    for (const group of groups) {
      let id = byPath.get(group.path)
      if (id === undefined) {
        const sessionIds = group.headers
          .map(header => header.id)
          .filter(sessionId => !accounted.has(sessionId))
        if (sessionIds.length === 0) continue
        id = WorkspaceId(randomUUID())
        const createdAt = new Date(group.newestAt).toISOString()
        const record: WorkspaceRecord = {
          path: group.path,
          title: defaultWorkspaceTitle(group.path),
          sessionIds,
          createdAt,
          updatedAt: createdAt,
        }
        await table.put(id, record)
        byPath.set(group.path, id)
        for (const sessionId of sessionIds) accounted.set(sessionId, id)
        continue
      }

      const current = table.get(id) as WorkspaceRecord
      const historical = group.headers
        .map(header => header.id)
        .filter(sessionId => accounted.get(sessionId) === undefined || accounted.get(sessionId) === id)
      const historicalSet = new Set(historical)
      const sessionIds = [
        ...historical,
        ...current.sessionIds.filter(sessionId => !historicalSet.has(sessionId)),
      ]
      if (sameSessionIds(current.sessionIds, sessionIds)) continue
      await table.update(id, record => ({
        ...record,
        sessionIds,
        updatedAt: new Date().toISOString(),
      }))
      for (const sessionId of historical) accounted.set(sessionId, id)
    }

    const groupRank = new Map(groups.map(group => [group.path, group.newestAt]))
    const priorRank = new Map(state.workspaceIds.map((id, index) => [id, index]))
    const workspaceIds = [...table.entries()]
      .sort(([leftId, left], [rightId, right]) => {
        const leftTime = groupRank.get(left.path) ?? Date.parse(left.createdAt)
        const rightTime = groupRank.get(right.path) ?? Date.parse(right.createdAt)
        return rightTime - leftTime
          || (priorRank.get(leftId) ?? Number.MAX_SAFE_INTEGER)
            - (priorRank.get(rightId) ?? Number.MAX_SAFE_INTEGER)
          || String(leftId).localeCompare(String(rightId))
      })
      .map(([id]) => id)

    if (!sameIds(state.workspaceIds, workspaceIds)) {
      await this.setState({ ...state, workspaceIds })
    }
    await this.setState({ ...state, initialized: true, workspaceIds })
  }

  private validateStoredState(state: WorkspaceDomainState): void {
    const table = this.requireTable()
    const order = new Set<WorkspaceId>()
    for (const id of state.workspaceIds) {
      if (order.has(id)) {
        throw new Error(`workspace domain is inconsistent: registry order repeats workspace '${id}'`)
      }
      if (table.get(id) === undefined) {
        throw new Error(`workspace domain is inconsistent: registry order references missing workspace '${id}'`)
      }
      order.add(id)
    }
    if (state.initialized && order.size !== table.size) {
      const orphan = [...table.keys()].find(id => !order.has(id))
      throw new Error(
        `workspace domain is inconsistent: workspace '${orphan as WorkspaceId}' is absent from registry order`,
      )
    }

    const paths = new Map<string, WorkspaceId>()
    const accounted = new Map<SessionId, WorkspaceId>()
    for (const [id, record] of table.entries()) {
      const pathHolder = paths.get(record.path)
      if (pathHolder !== undefined) {
        throw new Error(
          `workspace domain is inconsistent: path '${record.path}' is claimed `
          + `by both workspace '${pathHolder}' and workspace '${id}'`,
        )
      }
      paths.set(record.path, id)
      for (const sessionId of record.sessionIds) {
        const holder = accounted.get(sessionId)
        if (holder !== undefined) {
          throw new Error(
            `workspace domain is inconsistent: session '${sessionId}' is accounted `
            + `by both workspace '${holder}' and workspace '${id}'`,
          )
        }
        accounted.set(sessionId, id)
      }
    }
  }

  private rebuildEntities(): void {
    this.entities.clear()
    for (const id of this.requireState().workspaceIds) {
      const record = this.requireTable().get(id) as WorkspaceRecord
      this.entities.set(id, new WorkspaceEntity(this.host, id, record))
    }
  }

  private async replaceHeaderIndex(headers: readonly SessionHeader[]): Promise<void> {
    this.headers.clear()
    this.sessionPaths.clear()
    this.invalidSessionPaths.clear()
    await this.indexHeaders(headers)
  }

  private async indexHeaders(headers: readonly SessionHeader[]): Promise<void> {
    const changed = new Set<SessionId>()
    for (const header of headers) {
      const previous = this.sessionPaths.get(header.id)
      await this.indexHeader(header)
      if (this.entities.size > 0 && previous !== this.sessionPaths.get(header.id)) changed.add(header.id)
    }
    if (changed.size > 0) this.notifyMembershipChanges(changed)
  }

  /** A membership or archive write replaces the committed array and invalidates its index. */
  private membersOf(ids: readonly SessionId[]): ReadonlySet<SessionId> {
    let members = this.memberSets.get(ids)
    if (members === undefined) {
      members = new Set(ids)
      this.memberSets.set(ids, members)
    }
    return members
  }

  private notifyMembershipChanges(changed: ReadonlySet<SessionId>): void {
    for (const workspaceId of this.entities.keys()) {
      const record = this.requireTable().get(workspaceId)
      if (record?.sessionIds.some(id => changed.has(id))) {
        this.ctx.emit('workspace/catalog-changed', { kind: 'workspace', workspaceId })
      }
    }
  }

  private async indexHeader(header: SessionHeader): Promise<void> {
    this.headers.set(header.id, header)
    if (header.cwd === undefined) {
      this.sessionPaths.delete(header.id)
      this.invalidSessionPaths.set(header.id, { reason: 'header has no cwd', unresolved: false })
      return
    }
    try {
      const { path, info } = await resolveWorkspacePath(header.cwd, this.ctx.fs)
      if (info.type !== 'directory') {
        this.sessionPaths.delete(header.id)
        this.invalidSessionPaths.set(header.id, { reason: `cwd '${header.cwd}' is not a directory`, unresolved: false })
        return
      }
      this.sessionPaths.set(header.id, path)
      this.invalidSessionPaths.delete(header.id)
    } catch {
      this.sessionPaths.delete(header.id)
      this.invalidSessionPaths.set(header.id, { reason: `cwd '${header.cwd}' does not resolve`, unresolved: true })
    }
  }

  /** Every stored session's header, projected from the persistence listing. */
  private async listStoredHeaders(): Promise<SessionHeader[]> {
    return await this.ctx.sessionPersistence.listHeaders()
  }

  private async indexLiveSessions(): Promise<void> {
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined) return
    await this.indexHeaders(sessions.list().map(session => session.header))
  }

  private reportFilteredCandidates(): void {
    for (const entity of this.entities.values()) {
      const record = this.requireTable().get(entity.id) as WorkspaceRecord
      for (const sessionId of record.sessionIds) {
        const path = this.sessionPaths.get(sessionId)
        if (path === record.path) continue
        const reason = this.invalidSessionPaths.get(sessionId)?.reason
          ?? (this.headers.has(sessionId)
            ? `canonical cwd '${path}' differs from workspace path '${record.path}'`
            : 'session header is missing')
        this.ctx.logger.warn(
          `workspace '${entity.id}' filtered session '${sessionId}' from membership: ${reason}`,
        )
      }
    }
  }

  private async readSessionHeader(id: SessionId): Promise<SessionHeader> {
    const live = this.ctx.get('sessions')?.get(id)
    if (live !== undefined) {
      this.headers.set(id, live.header)
      return live.header
    }
    const cached = this.headers.get(id)
    if (cached !== undefined) return cached

    const headers = await this.listStoredHeaders()
    await this.indexHeaders(headers)
    const header = this.headers.get(id)
    if (header === undefined) {
      throw new Error(`cannot validate session '${id}': session persistence holds no such session`)
    }
    return header
  }

  private requireTable(): KvTable<WorkspaceId, WorkspaceRecord> {
    if (this.table === undefined) throw new Error('workspace registry is not started yet')
    return this.table
  }

  private requireGlobal(): DomainGlobal<WorkspaceDomainState> {
    if (this.global === undefined) throw new Error('workspace registry is not started yet')
    return this.global
  }

  private requireState(): WorkspaceDomainState {
    return this.requireGlobal().get()
  }

  private setState(state: WorkspaceDomainState): Promise<void> {
    return this.requireGlobal().set(state)
  }

  private emitArchiveSnapshot(sessionId: SessionId): void {
    this.ctx.emit('workspace/archive-changed', this.archiveSnapshot(), sessionId)
  }

  private enqueueOperation<T>(kind: 'order' | 'unchanged', operation: () => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(new Error('Workspace registry is stopping'))
    const result = this.operationTail.then(async () => {
      // A committed delete may leave only its marker cleanup pending. Retry
      // recovery before another create/delete can overwrite that pending operation record.
      await this.recoverPendingMutation()
      const value = await operation()
      this.ctx.emit('workspace/catalog-changed', { kind })
      return value
    })
    this.operationTail = result.then(() => {}, () => {})
    return result
  }
}

const sameSessionIds = (left: readonly SessionId[], right: readonly SessionId[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index])

export default WorkspaceRegistry
