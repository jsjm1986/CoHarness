/** Workspace baseline, incremental-frame, and unary-action owner. */

import type {
  HostFrame, IApiClient, RpcError, RpcRequest, RpcResult, SessionId, WorkspaceId, WorkspaceView,
} from '@deepseek-ai/dsh-api-remotes/client'
import { transportError, parseClientSessionKey } from '@deepseek-ai/dsh-host-apiproxy/api'
import { Notifier } from '../notifier.ts'
import { Workspace, type WorkspaceCreateInput } from './workspace.ts'

/** Monotone workspace-list arrival lifecycle. */
export type WorkspaceListPhase = 'pending' | 'ready'

/** Archive facts from one successfully installed Workspace baseline. */
export interface WorkspaceArchiveSnapshot {
  archivedSessionIds: readonly SessionId[]
  archiveRevision?: number
}

interface WorkspaceRefresh {
  controller: AbortController
  result: Promise<WorkspaceArchiveSnapshot | undefined>
  completion: Promise<void>
}

/** Immutable workspace-list snapshot. */
export interface WorkspaceListSnapshot {
  items: readonly WorkspaceView[]
  /**
   * Registry-global archive set in Host order (hidden from grouping
   * surfaces; accounting slots retained). A plain array, not a Set: public
   * snapshot state stays in the store engine's plain-data vocabulary
   * (immer drafts reject Sets without the MapSet plugin); membership
   * lookups build their own transient Set where they need one.
   */
  archivedSessionIds: readonly SessionId[]
  /**
   * Registry-global pin set in Host pin order (most recently pinned first):
   * pinned sessions lead their grouping-surface section. Same plain-array
   * posture as `archivedSessionIds`.
   */
  pinnedSessionIds: readonly SessionId[]
  /** Versioned archive snapshot revision; absent on legacy carriers. */
  archiveRevision?: number
  state: 'idle' | 'loading' | 'error'
  phase: WorkspaceListPhase
  error: RpcError | null
}

type WorkspaceDelta =
  | { type: 'upsert'; workspace: WorkspaceView }
  | { type: 'location'; workspace: WorkspaceView }
  | { type: 'remove'; workspaceId: WorkspaceId }
  | { type: 'order'; workspaceIds: readonly WorkspaceId[] }

/** Workspace object cluster driven by one list baseline and changed-frame upserts. */
export class WorkspaceManager {
  private items: Workspace[] = []
  private itemViewsSource: readonly Workspace[] | null = null
  private itemViewsCache: readonly WorkspaceView[] = []
  // Versioned carriers replace the complete archive snapshot; legacy
  // unversioned carriers remain append-only until the first revision arrives.
  private archivedSessionIds: readonly SessionId[] = []
  private archiveRevision = 0
  private hydratedArchive: readonly SessionId[] | undefined
  /** Complete Host-confirmed pin set, most recently pinned first. */
  private pinnedSessionIds: readonly SessionId[] = []
  /** Last pin set confirmed by a Host baseline, frame, or settled write. */
  private committedPinnedSessionIds: readonly SessionId[] = []
  private readonly previews = new Map<(view: WorkspaceListSnapshot) => WorkspaceListSnapshot, string>()
  /** A push arriving during a list pull outranks that pull's older pin baseline. */
  private pinFrameGeneration = 0
  private state: WorkspaceListSnapshot['state'] = 'idle'
  private phase: WorkspaceListPhase = 'pending'
  private error: RpcError | null = null
  private inflight: WorkspaceRefresh | null = null
  private refreshFrames: WorkspaceDelta[] | null = null
  /**
   * Ids this process has seen removed, kept for the connection's lifetime so
   * a late changed frame or a stale baseline row cannot resurrect a deleted
   * row. Correctness rests on Host ids never being reused (the registry mints
   * a fresh `randomUUID` per record, including when the same directory is
   * registered again) — a path-derived id scheme would turn these entries
   * into permanent blindfolds and must clear them instead.
   */
  private readonly removedIds = new Set<WorkspaceId>()
  private snapshotCache: WorkspaceListSnapshot
  private readonly notifier = new Notifier(() => {
    this.snapshotCache = this.buildSnapshot()
  })

  /**
   * @param api - shared wire client; session-addressed calls may route to a
   *   foreign runtime while this manager only mirrors the base registry.
   * @param localSession - whether the session owns to the mirrored registry;
   *   whole-set echoes of a foreign mutation must not install locally.
   */
  constructor(private readonly api: IApiClient, private readonly localSession: (id: SessionId) => boolean = () => true) {
    this.snapshotCache = this.buildSnapshot()
  }

  /**
   * Hydrate cached Tier 1 workspaces before the first live Host baseline lands.
   * Keeps `phase === 'pending'` so the first authoritative `workspace.list`
   * replaces the hydrated rows cleanly.
   * @param snapshot - cached workspace list, archive set, and pin set.
   */
  hydrateShell(snapshot: {
    readonly items: readonly WorkspaceView[]
    readonly archivedSessionIds: readonly SessionId[]
    readonly pinnedSessionIds: readonly SessionId[]
    readonly archiveRevision?: number
  }): void {
    if (this.phase !== 'pending' || this.items.length > 0 || snapshot.items.length === 0) return
    this.installViews(snapshot.items)
    this.hydratedArchive = snapshot.archivedSessionIds
    this.pinnedSessionIds = snapshot.pinnedSessionIds
    this.notifier.notifyNow()
  }

  /**
   * Refresh from workspace.list. The first successful response establishes
   * Host order; later responses re-establish the durable order so reconnects
   * adopt reorders committed while this client was offline. Frames arriving
   * during the RPC are replayed over its response.
   * @returns the shared in-flight refresh.
   */
  refresh(): Promise<void> {
    return this.startRefresh().completion
  }

  /**
   * Share the in-flight baseline read (or start one) with per-reader
   * cancellation: aborting withdraws the shared RPC, and an `undefined`
   * resolution defers the cause to `state`/`error`.
   * @param signal - reader-owned cancellation, bound to the shared controller.
   * @returns the settled archive snapshot, or `undefined` on abort or failure.
   */
  shareRefresh(signal: AbortSignal): Promise<WorkspaceArchiveSnapshot | undefined> {
    const refresh = this.startRefresh()
    const abort = (): void => { refresh.controller.abort(signal.reason) }
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    return refresh.result.finally(() => { signal.removeEventListener('abort', abort) })
  }

  private startRefresh(): WorkspaceRefresh {
    // A cancelled reader leaves its RPC promise pending until the wire
    // settles; treat the dead in-flight read as gone so the next caller
    // issues a fresh request instead of waiting on a retired operation.
    if (this.inflight !== null && !this.inflight.controller.signal.aborted) return this.inflight
    const controller = new AbortController()
    this.state = 'loading'
    this.error = null
    const pinGeneration = this.pinFrameGeneration
    const frames: WorkspaceDelta[] = []
    this.refreshFrames = frames
    this.notifier.markDirty()
    const result = (async (): Promise<WorkspaceArchiveSnapshot | undefined> => {
      try {
        const { result } = await this.api.workspace.list({}, controller.signal)
        if (controller.signal.aborted) return undefined
        if (result.ok) {
          let items = result.value.items
          items = items.filter(workspace => !this.removedIds.has(workspace.workspaceId))
          for (const delta of frames) items = applyWorkspaceDelta(items, delta)
          this.installViews(items)
          this.installArchived(result.value.archivedSessionIds, result.value.archiveRevision)
          if (pinGeneration === this.pinFrameGeneration) {
            this.clearPreviews('pin')
            this.installPinned(result.value.pinnedSessionIds)
          }
          this.clearPreviews('order')
          this.state = 'idle'
          this.phase = 'ready'
          return { archivedSessionIds: this.archivedSessionIds, archiveRevision: this.archiveRevision }
        } else {
          this.state = 'error'
          this.error = result.error
        }
      } catch (error) {
        if (controller.signal.aborted) return undefined
        this.state = 'error'
        const folded = transportError<never>(error)
        /* v8 ignore next -- transportError always returns the failure branch. */
        this.error = folded.ok ? null : folded.error
      } finally {
        if (this.refreshFrames === frames) this.refreshFrames = null
        if (controller.signal.aborted && this.state === 'loading' && this.inflight?.controller === controller) {
          this.state = 'idle'
          this.notifier.markDirty()
        } else if (!controller.signal.aborted) {
          this.notifier.markDirty()
        }
      }
    })()
    const operation: WorkspaceRefresh = {
      controller,
      result,
      completion: result.then(() => {
        if (this.inflight === operation) this.inflight = null
      }),
    }
    this.inflight = operation
    return operation
  }

  /**
   * Create or resolve a real Workspace, then publish its returned snapshot
   * without waiting for the changed frame.
   * @param input - the existing absolute path to adopt.
   * @returns the wire result.
   */
  async create(input: WorkspaceCreateInput): Promise<RpcResult<{ workspace: WorkspaceView; created: boolean }>> {
    const workspace = new Workspace(this.api, input)
    const completion = workspace.materialize()
    if (completion === undefined) throw new Error('a local Workspace must be materializable')
    const result = await completion
    if (result.ok) this.upsert(result.value.workspace, workspace)
    return result
  }

  /**
   * Rename a Workspace optimistically, then publish its returned snapshot
   * without waiting for the changed frame, rolling back on failure.
   * @param workspaceId - target workspace.
   * @param title - new display title.
   * @returns the wire result.
   */
  async rename(workspaceId: WorkspaceId, title: string): Promise<RpcResult<{ workspace: WorkspaceView }>> {
    return this.withPreview(`title:${workspaceId}`, snapshot => ({
      ...snapshot, items: snapshot.items.map(row => row.workspaceId === workspaceId ? { ...row, title } : row),
    }), () => this.api.workspace.rename({ workspaceId, title }), (value) => { this.upsert(value.workspace) })
  }

  /**
   * Delete a Workspace registration optimistically, committing the tombstone
   * from the unary response and restoring the row on failure.
   * @param workspaceId - target workspace.
   * @returns the wire result.
   */
  async delete(workspaceId: WorkspaceId): Promise<RpcResult<{ deleted: true }>> {
    return this.withPreview(`delete:${workspaceId}`, snapshot => ({
      ...snapshot, items: snapshot.items.filter(row => row.workspaceId !== workspaceId),
    }), () => this.api.workspace.delete({ workspaceId }), () => { this.remove(workspaceId, true) })
  }

  /**
   * Move a Workspace within the registry display order and install the full
   * returned order without waiting for the Host frame.
   * @param workspaceId - Workspace to move.
   * @param beforeWorkspaceId - Anchor workspace; omitted appends.
   * @returns the wire result.
   */
  async insertBefore(
    workspaceId: WorkspaceId,
    beforeWorkspaceId?: WorkspaceId,
  ): Promise<RpcResult<{ workspaceIds: WorkspaceId[] }>> {
    const order = insertIdBefore(this.getSnapshot().items.map(row => row.workspaceId), workspaceId, beforeWorkspaceId)
    const rank = new Map(order.map((id, index) => [id, index]))
    return this.withPreview('order', (snapshot) => {
      const items = [...snapshot.items].sort((a, b) =>
        (rank.get(a.workspaceId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.workspaceId) ?? Number.MAX_SAFE_INTEGER))
      return { ...snapshot, items }
    }, () => this.api.workspace.insertBefore({
      workspaceId, ...beforeWorkspaceId === undefined ? {} : { beforeWorkspaceId },
    }), (value) => { this.installOrder(value.workspaceIds) })
  }

  /**
   * Move a session within its Workspace's manual order optimistically, then
   * publish the returned snapshot without waiting for the changed frame.
   * @param workspaceId - owning workspace.
   * @param sessionId - accounted session to move.
   * @param beforeSessionId - accounted anchor to insert before; omitted appends.
   * @returns the wire result.
   */
  async insertSessionBefore(
    workspaceId: WorkspaceId,
    sessionId: SessionId,
    beforeSessionId?: SessionId,
  ): Promise<RpcResult<{ workspace: WorkspaceView }>> {
    return this.withPreview(`members:${workspaceId}`, snapshot => ({
      ...snapshot, items: snapshot.items.map(row => row.workspaceId === workspaceId
        ? { ...row, sessionIds: insertIdBefore(row.sessionIds, sessionId, beforeSessionId) } : row),
    }), () => this.api.workspace.insertSessionBefore({
      workspaceId, sessionId, ...beforeSessionId === undefined ? {} : { beforeSessionId },
    }), (value) => { this.upsert(value.workspace) })
  }

  /**
   * Archive one session in the registry-global set, then install the
   * returned full set without waiting for the changed frame.
   * @param sessionId - session to archive.
   * @param options - `stopActivity` asks the Host to stop the session's running work instead of refusing.
   * @returns the wire result.
   */
  async archiveSession(
    sessionId: SessionId,
    options: { readonly stopActivity?: boolean } = {},
  ): Promise<RpcResult<{ archivedSessionIds: SessionId[]; archiveRevision?: number }>> {
    const { result } = await this.api.workspace.archiveSession(
      options.stopActivity === true ? { sessionId, stopActivity: true } : { sessionId },
    )
    if (result.ok && this.localSession(sessionId)) {
      this.installArchived(result.value.archivedSessionIds, result.value.archiveRevision)
      // The Host drops an archived session's pin in the same durable write;
      // mirror that locally so no frame shows the row both archived and
      // pinned. The stored set carries raw Host ids; a pooled caller passes
      // the qualified key, so compare the de-qualified form.
      const wireId = parseClientSessionKey(sessionId)?.sessionId ?? sessionId
      this.installPinned(this.committedPinnedSessionIds.filter(id => id !== wireId))
    }
    return result
  }

  /**
   * Drop one session from the registry-global archive set optimistically, then
   * install the returned full set without waiting for the changed frame.
   * @param sessionId - archived session to restore.
   * @returns the wire result.
   */
  async unarchiveSession(sessionId: SessionId): Promise<RpcResult<{ archivedSessionIds: SessionId[]; archiveRevision?: number }>> {
    const send = () => this.api.workspace.unarchiveSession({ sessionId })
    if (!this.localSession(sessionId)) return (await send()).result
    const wireId = parseClientSessionKey(sessionId)?.sessionId ?? sessionId
    return this.withPreview(`archive:${wireId}`, snapshot => ({
      ...snapshot, archivedSessionIds: snapshot.archivedSessionIds.filter(id => id !== wireId),
    }), send, (value) => {
      if (value.archiveRevision === undefined && this.archiveRevision === 0) {
        this.archivedSessionIds = this.archivedSessionIds.filter(id => id !== wireId)
      }
      this.installArchived(value.archivedSessionIds, value.archiveRevision)
    })
  }

  /**
   * Pin one session optimistically in the registry-global set, then commit the
   * returned complete pin set or roll back to the last Host-confirmed set.
   * @param sessionId - session to pin.
   * @returns the wire result.
   */
  async pinSession(sessionId: SessionId): Promise<RpcResult<{ pinnedSessionIds: SessionId[] }>> {
    return this.changePin(sessionId, true)
  }

  /**
   * Drop one session optimistically from the registry-global pin set, then
   * commit the returned complete pin set or roll back on failure.
   * @param sessionId - pinned session to unpin.
   * @returns the wire result.
   */
  async unpinSession(sessionId: SessionId): Promise<RpcResult<{ pinnedSessionIds: SessionId[] }>> {
    return this.changePin(sessionId, false)
  }

  private async changePin(sessionId: SessionId, pinned: boolean): Promise<RpcResult<{ pinnedSessionIds: SessionId[] }>> {
    const send = () => pinned ? this.api.workspace.pinSession({ sessionId }) : this.api.workspace.unpinSession({ sessionId })
    if (!this.localSession(sessionId)) return (await send()).result
    const wireId = parseClientSessionKey(sessionId)?.sessionId ?? sessionId
    return this.withPreview('pin', (snapshot) => {
      const rest = snapshot.pinnedSessionIds.filter(id => id !== wireId)
      return { ...snapshot, pinnedSessionIds: pinned ? [wireId, ...rest] : rest }
    }, send, (value) => { this.installPinned(value.pinnedSessionIds) })
  }

  /**
   * Host-frame entry. Non-workspace frames are ignored so the runtime can
   * fan one host stream out to both object managers.
   * @param envelope - host stream envelope.
   */
  handleHostEnvelope(envelope: RpcRequest<HostFrame>): void {
    if (envelope.payload.type === 'host/workspace-changed') this.upsert(envelope.payload.workspace)
    else if (envelope.payload.type === 'host/workspace-removed') this.remove(envelope.payload.workspaceId)
    else if (envelope.payload.type === 'host/workspace-order-changed') {
      this.clearPreviews('order')
      this.installOrder(envelope.payload.workspaceIds)
    }
    else if (envelope.payload.type === 'host/archived-sessions-changed') {
      this.installArchived(envelope.payload.archivedSessionIds, envelope.payload.archiveRevision)
    }
    else if (envelope.payload.type === 'host/pinned-sessions-changed') {
      // A pushed pin set outranks every in-flight pin/unpin reply.
      this.pinFrameGeneration++
      this.clearPreviews('pin')
      this.installPinned(envelope.payload.pinnedSessionIds)
    }
  }

  /**
   * Re-pull the baseline for a new connection generation.
   * @returns installed archive facts, or undefined after failure or generation cancellation.
   */
  handleConnected(): Promise<WorkspaceArchiveSnapshot | undefined> {
    this.handleDisconnected()
    return this.startRefresh().result
  }

  /** Cancel the current generation's refresh without withdrawing retained rows. */
  handleDisconnected(): void {
    this.inflight?.controller.abort()
    this.inflight = null
    this.refreshFrames = null
    if (this.state === 'loading') {
      this.state = 'idle'
      this.notifier.markDirty()
    }
  }

  /**
   * Subscribe to workspace snapshot invalidation.
   * @param listener - snapshot invalidation callback.
   * @returns unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    return this.notifier.subscribe(listener)
  }

  /**
   * Read the cached workspace snapshot after flushing pending notifications.
   * @returns the cached workspace snapshot.
   */
  getSnapshot(): WorkspaceListSnapshot {
    this.notifier.ensureFresh()
    return this.snapshotCache
  }

  private buildSnapshot(): WorkspaceListSnapshot {
    let snapshot = {
      ...this.confirmedSnapshot(), archivedSessionIds: this.hydratedArchive ?? this.archivedSessionIds,
      pinnedSessionIds: this.pinnedSessionIds,
    }
    for (const preview of this.previews.keys()) snapshot = preview(snapshot)
    return snapshot
  }

  /** Pending edits affect display only. A newer accepted write supersedes older echoes for the same field. */
  private async withPreview<T>(
    key: string,
    preview: (view: WorkspaceListSnapshot) => WorkspaceListSnapshot,
    send: () => Promise<{ result: RpcResult<T> }>,
    commit: (value: T) => void,
  ): Promise<RpcResult<T>> {
    this.previews.set(preview, key)
    this.notifier.markDirty()
    try {
      const { result } = await send()
      if (result.ok && this.previews.has(preview)) {
        for (const [pending, field] of this.previews) {
          if (field === key) this.previews.delete(pending)
          if (pending === preview) break
        }
        this.notifier.markDirty()
        commit(result.value)
      }
      return result
    } finally {
      if (this.previews.delete(preview)) this.notifier.markDirty()
    }
  }

  private clearPreviews(key: string): void {
    for (const [preview, field] of this.previews) {
      if (field === key) {
        this.previews.delete(preview)
        this.notifier.markDirty()
      }
    }
  }

  /** Read the Host-confirmed base registry for persistent shell data.
   * @returns Snapshot in Host ID space.
   */
  confirmedSnapshot(): WorkspaceListSnapshot {
    return {
      items: this.itemViews(),
      archivedSessionIds: this.archivedSessionIds,
      pinnedSessionIds: this.committedPinnedSessionIds,
      archiveRevision: this.archiveRevision,
      state: this.state,
      phase: this.phase,
      error: this.error,
    }
  }

  /**
   * Install an archive snapshot without allowing transport reordering to
   * resurrect a row. A newer revision is a complete reset-aware snapshot;
   * legacy carriers merge only before any versioned snapshot is accepted.
   * @param archivedSessionIds - complete Host archive snapshot.
   */
  private installArchived(archivedSessionIds: readonly SessionId[], revision?: number): void {
    if (this.hydratedArchive !== undefined) {
      this.hydratedArchive = undefined
      this.notifier.markDirty()
    }
    if (revision === undefined && this.archiveRevision > 0) return
    if (revision !== undefined && revision < this.archiveRevision) return
    const next = revision === undefined || revision === this.archiveRevision
      ? mergeArchivedSessionIds(this.archivedSessionIds, archivedSessionIds)
      : [...archivedSessionIds]
    if (next.length === this.archivedSessionIds.length
      && next.every((id, index) => id === this.archivedSessionIds[index])
      && (revision === undefined || revision === this.archiveRevision)) return
    this.archivedSessionIds = next
    if (revision !== undefined) this.archiveRevision = revision
    this.notifier.markDirty()
  }

  /**
   * Install one complete Host-confirmed pin set. The pin set is fully
   * replaced (unlike the revisioned archive merge): every carrier — unary
   * echo, changed frame, list baseline — already carries the complete
   * ordered set.
   * @param pinnedSessionIds - complete pin set, most recently pinned first.
   */
  private installPinned(pinnedSessionIds: readonly SessionId[]): void {
    this.committedPinnedSessionIds = [...pinnedSessionIds]
    if (pinnedSessionIds.length === this.pinnedSessionIds.length
      && pinnedSessionIds.every((id, index) => id === this.pinnedSessionIds[index])) return
    this.pinnedSessionIds = [...pinnedSessionIds]
    this.notifier.markDirty()
  }

  /** Install the complete Host order and replay it over any in-flight baseline. */
  private installOrder(workspaceIds: readonly WorkspaceId[]): void {
    this.refreshFrames?.push({ type: 'order', workspaceIds })
    const rank = new Map(workspaceIds.map((id, index) => [id, index]))
    const items = [...this.items].sort((left, right) => {
      const leftId = left.getSnapshot().view?.workspaceId
      const rightId = right.getSnapshot().view?.workspaceId
      return (leftId === undefined ? Number.MAX_SAFE_INTEGER : rank.get(leftId) ?? Number.MAX_SAFE_INTEGER)
        - (rightId === undefined ? Number.MAX_SAFE_INTEGER : rank.get(rightId) ?? Number.MAX_SAFE_INTEGER)
    })
    if (items.every((item, index) => item === this.items[index])) return
    this.items = items
    this.notifier.markDirty()
  }

  /** Merge the membership of one prepared conversation without discarding unseen siblings.
   * @param view - verified location and membership for the prepared Session only.
   */
  acceptLocation(view: WorkspaceView): void {
    this.upsert(view, undefined, true)
  }

  /** Upsert one Host view, optionally retaining the local object that materialized it. */
  private upsert(view: WorkspaceView, identity?: Workspace, location = false): void {
    if (this.removedIds.has(view.workspaceId)) return
    const delta: WorkspaceDelta = { type: location ? 'location' : 'upsert', workspace: view }
    const index = this.items.findIndex(item => item.getSnapshot().view?.workspaceId === view.workspaceId)
    // Mutation responses and changed frames race (two carriers, no ordering):
    // reject a snapshot strictly older than the installed projection so a
    // late unary response cannot roll back a newer frame.
    const installed = index === -1 ? undefined : this.items[index]?.getSnapshot().view
    if (location && installed !== undefined) view = mergeWorkspaceLocation(installed, view)
    if (installed !== undefined && Date.parse(view.updatedAt) < Date.parse(installed.updatedAt)) return
    this.refreshFrames?.push(delta)
    if (identity !== undefined) {
      this.items = index === -1
        ? [identity, ...this.items]
        : this.items.map((item, position) => position === index ? identity : item)
    } else if (index === -1) {
      this.items = [new Workspace(this.api, view), ...this.items]
    } else {
      this.items[index]?.adopt(view)
      this.items = [...this.items]
    }
    this.notifier.markDirty()
  }

  /** Remove one id idempotently and retain a tombstone against late echoes. */
  private remove(workspaceId: WorkspaceId, direct = false): void {
    this.refreshFrames?.push({ type: 'remove', workspaceId })
    this.removedIds.add(workspaceId)
    const items = this.items.filter(item =>
      item.getSnapshot().view?.workspaceId !== workspaceId)
    if (items.length === this.items.length) {
      // The Host frame may have removed the row first but left its batched
      // notification pending. A successful unary echo still flushes that
      // committed state before the user action resolves.
      if (direct) this.notifier.notifyNow()
      return
    }
    this.items = items
    if (direct) this.notifier.notifyNow()
    else this.notifier.markDirty()
  }

  private installViews(views: readonly WorkspaceView[]): void {
    const existing = new Map(
      this.items.flatMap((workspace) => {
        const view = workspace.getSnapshot().view
        return view === undefined ? [] : [[view.workspaceId, workspace] as const]
      }),
    )
    const installed = new Map<WorkspaceView['workspaceId'], Workspace>()
    for (const view of views) {
      const duplicate = installed.get(view.workspaceId)
      if (duplicate !== undefined) {
        duplicate.adopt(view)
        continue
      }
      const workspace = existing.get(view.workspaceId) ?? new Workspace(this.api, view)
      workspace.adopt(view)
      installed.set(view.workspaceId, workspace)
    }
    this.items = [...installed.values()]
  }

  private itemViews(): readonly WorkspaceView[] {
    if (this.itemViewsSource === this.items) return this.itemViewsCache
    this.itemViewsSource = this.items
    this.itemViewsCache = this.items.flatMap((workspace) => {
      const view = workspace.getSnapshot().view
      return view === undefined ? [] : [view]
    })
    return this.itemViewsCache
  }
}

/** Known ids retain their position; a newly created Workspace enters first. */
function upsertWorkspace(items: readonly WorkspaceView[], workspace: WorkspaceView): WorkspaceView[] {
  const index = items.findIndex(item => item.workspaceId === workspace.workspaceId)
  return index === -1
    ? [workspace, ...items]
    : items.map((item, position) => {
      if (position !== index || Date.parse(workspace.updatedAt) < Date.parse(item.updatedAt)) return item
      return workspace
    })
}

/** Preserve complete Workspace membership when applying a single-session location.
 * @param previous - existing Workspace directory row.
 * @param location - authenticated partial Workspace from session preparation.
 * @returns the newer location and all known members.
 */
export function mergeWorkspaceLocation(previous: WorkspaceView, location: WorkspaceView): WorkspaceView {
  const newest = Date.parse(previous.updatedAt) > Date.parse(location.updatedAt) ? previous : location
  return { ...newest, sessionIds: [...new Set([...previous.sessionIds, ...location.sessionIds])] }
}

/** Replay one ordered delta over a baseline: upsert in place, or drop the removed id. */
function applyWorkspaceDelta(items: readonly WorkspaceView[], delta: WorkspaceDelta): WorkspaceView[] {
  if (delta.type === 'location') {
    const previous = items.find(item => item.workspaceId === delta.workspace.workspaceId)
    return upsertWorkspace(items, previous === undefined ? delta.workspace : mergeWorkspaceLocation(previous, delta.workspace))
  }
  if (delta.type === 'upsert') return upsertWorkspace(items, delta.workspace)
  if (delta.type === 'remove') {
    return items.filter(workspace => workspace.workspaceId !== delta.workspaceId)
  }
  const rank = new Map(delta.workspaceIds.map((id, index) => [id, index]))
  return [...items].sort((left, right) =>
    (rank.get(left.workspaceId) ?? Number.MAX_SAFE_INTEGER)
    - (rank.get(right.workspaceId) ?? Number.MAX_SAFE_INTEGER))
}

/**
 * Merge two legacy unversioned archive snapshots while preserving the newest
 * known order. Versioned snapshots bypass this helper and replace the set.
 * @param current - archive ids already installed locally.
 * @param incoming - a complete snapshot from a list, unary response, or frame.
 * @returns the merged archive ids.
 */
function mergeArchivedSessionIds(
  current: readonly SessionId[],
  incoming: readonly SessionId[],
): SessionId[] {
  const currentSet = new Set(current)
  const incomingSet = new Set(incoming)
  if (current.every(id => incomingSet.has(id))) return [...incoming]
  if (incoming.every(id => currentSet.has(id))) return [...current]
  return [...current, ...incoming.filter(id => !currentSet.has(id))]
}

/** Move one known id before an optional anchor; unknown ids leave the order unchanged. */
function insertIdBefore<Id extends string>(
  ids: readonly Id[],
  id: Id,
  beforeId?: Id,
): Id[] {
  if (!ids.includes(id) || (beforeId !== undefined && !ids.includes(beforeId)) || beforeId === id) {
    return [...ids]
  }
  const without = ids.filter(candidate => candidate !== id)
  const at = beforeId === undefined ? without.length : without.indexOf(beforeId)
  return [...without.slice(0, at), id, ...without.slice(at)]
}
