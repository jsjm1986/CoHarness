/** Test-owned workspaces face: the renderer standard-kit observable plus recorded actions. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type {
  DirectoryListing, IWorkspaces, SessionId, SessionRuntimeTarget, SnapshotStore, StartSessionOptions,
  WorkspaceId, WorkspaceListState, WorkspaceView,
} from '@deepseek-ai/dsh-client-runtime/client'
import { workspaceListState } from './fixtures.ts'
import type { Stabilizer } from './fixtures.ts'

/**
 * Workspaces test double. Implements the same IWorkspaces face features
 * receive as `ctx.workspaces`, so a production face change breaks this
 * double at compile time. Every action records into {@link
 * TestWorkspaces.calls}; defaults are inert echoes — feature tests needing
 * richer behavior replace them via {@link TestWorkspaces.stub}.
 */
export class TestWorkspaces implements IWorkspaces {
  /** The useWorkspaces standard feed. */
  readonly list: SnapshotStore<WorkspaceListState>

  /** Calls observed on the action face, newest last. */
  readonly calls: { method: string; args: unknown[] }[] = []

  /** Replaceable action seat: feature tests may stub richer behavior. */
  private readonly stubs = new Map<string, (...args: unknown[]) => unknown>()

  /**
   * @param stabilize - the owning runtime's act wrapper.
   */
  constructor(private readonly stabilize: Stabilizer) {
    this.list = createSnapshotStore<WorkspaceListState>(workspaceListState())
  }

  /**
   * Update the workspace list state through an immer draft.
   * @param mutate - draft mutator.
   */
  async update(mutate: (draft: WorkspaceListState) => void): Promise<void> {
    await this.stabilize(() => { this.list.update(mutate) })
  }

  /**
   * Replace an action's behavior (the recorded call is still appended first).
   * @param method - action name (e.g. 'connectWorkspace').
   * @param impl - replacement behavior.
   */
  stub(method: string, impl: (...args: unknown[]) => unknown): void {
    this.stubs.set(method, impl)
  }

  /** Record an explicit baseline refresh; an installed stub owns its completion and state. */
  async refresh(): Promise<void> {
    this.calls.push({ method: 'refresh', args: [] })
    await this.stubs.get('refresh')?.()
  }

  /**
   * Connect a workspace to its reusable/new blank session (recorded) — the
   * reconnection arm; a bare `startSession` mints fresh and never lands here.
   * The default resolves the workspace id back as the session id; stub for
   * cross-session flows.
   * @param workspaceId - target workspace.
   * @param options - `agentPreset` names the composition the conversation runs.
   * @returns the connected session id.
   */
  async connectWorkspace(workspaceId: WorkspaceId, options?: { readonly agentPreset?: string }): Promise<SessionId> {
    this.calls.push({ method: 'connectWorkspace', args: options === undefined ? [workspaceId] : [workspaceId, options] })
    const stub = this.stubs.get('connectWorkspace')
    if (stub !== undefined) return await (stub(workspaceId, options) as Promise<SessionId>)
    return `session-of-${workspaceId}` as SessionId
  }

  /**
   * Open a Workspace's most recent historical Session (recorded). The default
   * resolves the workspace id back as the session id; stub for navigation tests.
   * @param workspaceId - target workspace.
   * @param options - forwarded preset options for the fallback connect.
   * @returns the session id selected by the history-first entry flow.
   */
  async openWorkspace(workspaceId: WorkspaceId, options?: { readonly agentPreset?: string }): Promise<SessionId> {
    this.calls.push({ method: 'openWorkspace', args: options === undefined ? [workspaceId] : [workspaceId, options] })
    const stub = this.stubs.get('openWorkspace')
    if (stub !== undefined) return await (stub(workspaceId, options) as Promise<SessionId>)
    return `session-of-${workspaceId}` as SessionId
  }

  /**
   * New-session flow (recorded; stubbed behavior runs when installed). A call
   * without draft options mints a fresh Session+Agent on the real service;
   * draft options ride the reconnect arm.
   * @param workspaceId - optional explicit workspace target.
   * @param options - draft initialization and failure observer for the landed Session.
   */
  startSession(workspaceId?: WorkspaceId, options?: StartSessionOptions): void {
    this.calls.push({ method: 'startSession', args: [workspaceId, options].filter(arg => arg !== undefined) })
    this.stubs.get('startSession')?.(workspaceId, options)
  }

  /**
   * Create a Workspace (recorded). The default echoes a view derived from
   * the input; stub for failure or list-coupled flows.
   * @param input - the Host create payload.
   * @returns the created Workspace view.
   */
  async create(input: { path: string }): Promise<WorkspaceView> {
    this.calls.push({ method: 'create', args: [input] })
    const stub = this.stubs.get('create')
    if (stub !== undefined) return await (stub(input) as Promise<WorkspaceView>)
    return {
      workspaceId: `ws-${input.path}` as WorkspaceId,
      title: input.path,
      path: input.path,
      sessionIds: [],
    } as unknown as WorkspaceView
  }

  /**
   * Record opening a copy or locating its original on the Host.
   * @param path - host-resolvable path.
   * @param runtimeTarget - captured Runtime, or null for the bootstrap Host.
   * @param action - the requested native file operation.
   */
  async openPath(path: string, runtimeTarget?: SessionRuntimeTarget | null, action?: 'open' | 'reveal'): Promise<void> {
    const args = action === undefined && runtimeTarget === undefined ? [path] : [path, runtimeTarget]
    if (action !== undefined) args.push(action)
    this.calls.push({ method: 'openPath', args })
    await (this.stubs.get('openPath')?.(...args) as Promise<void> | undefined)
  }

  /**
   * Directory picker (recorded). The default cancels (null); stub to select.
   * @param runtimeTarget - captured Runtime, or null for the bootstrap Host.
   * @returns the picked path, or null.
   */
  async pickDirectory(runtimeTarget?: SessionRuntimeTarget | null): Promise<string | null> {
    const args = runtimeTarget === undefined ? [] : [runtimeTarget]
    this.calls.push({ method: 'pickDirectory', args })
    const stub = this.stubs.get('pickDirectory')
    if (stub !== undefined) return await (stub(...args) as Promise<string | null>)
    return null
  }

  /**
   * Browse listing (recorded). The default serves an empty home level; stub
   * to shape a tree.
   * @param path - absolute directory to list; absent lists the home level.
   * @param signal - caller cancellation for a superseded scan.
   * @param runtimeTarget - captured Runtime, or null for the bootstrap Host.
   * @returns the level's listing.
   */
  async listDirectory(path?: string, signal?: AbortSignal, runtimeTarget?: SessionRuntimeTarget | null): Promise<DirectoryListing> {
    const args = runtimeTarget === undefined ? [path, signal] : [path, signal, runtimeTarget]
    this.calls.push({ method: 'listDirectory', args })
    const stub = this.stubs.get('listDirectory')
    if (stub !== undefined) return await (stub(...args) as Promise<DirectoryListing>)
    // The chain runs root-to-target inclusive, per the DirectoryListing
    // contract — a bare root crumb would mislabel the level in browsers
    // driven by this double.
    return {
      path: '/home/test',
      home: '/home/test',
      crumbs: [
        { name: '/', path: '/', hidden: false },
        { name: 'home', path: '/home', hidden: false },
        { name: 'test', path: '/home/test', hidden: false },
      ],
      entries: [],
      truncated: false,
    }
  }

  /**
   * Browse child creation (recorded). The default joins parent and name.
   * @param path - absolute existing parent directory.
   * @param name - single path segment.
   * @param runtimeTarget - captured Runtime, or null for the bootstrap Host.
   * @returns the created directory's absolute path.
   */
  async createDirectory(path: string, name: string, runtimeTarget?: SessionRuntimeTarget | null): Promise<string> {
    const args = runtimeTarget === undefined ? [path, name] : [path, name, runtimeTarget]
    this.calls.push({ method: 'createDirectory', args })
    const stub = this.stubs.get('createDirectory')
    if (stub !== undefined) return await (stub(...args) as Promise<string>)
    return `${path}/${name}`
  }

  /**
   * Rename a Workspace (recorded). The default echoes a minimal view.
   * @param workspaceId - target workspace.
   * @param title - new title.
   * @returns the updated view.
   */
  async rename(workspaceId: WorkspaceId, title: string): Promise<WorkspaceView> {
    this.calls.push({ method: 'rename', args: [workspaceId, title] })
    const stub = this.stubs.get('rename')
    if (stub !== undefined) return await (stub(workspaceId, title) as Promise<WorkspaceView>)
    return { workspaceId, title, path: `/${title}`, sessionIds: [] } as unknown as WorkspaceView
  }

  /**
   * Delete a Workspace (recorded; default no-op).
   * @param workspaceId - target workspace.
   */
  async delete(workspaceId: WorkspaceId): Promise<void> {
    this.calls.push({ method: 'delete', args: [workspaceId] })
    await (this.stubs.get('delete')?.(workspaceId) as Promise<void> | undefined)
  }

  /**
   * Move a Workspace in display order (recorded; default no-op).
   * @param workspaceId - Workspace to move.
   * @param beforeWorkspaceId - Anchor; omitted appends.
   */
  async insertBefore(workspaceId: WorkspaceId, beforeWorkspaceId?: WorkspaceId): Promise<void> {
    this.calls.push({ method: 'insertBefore', args: [workspaceId, beforeWorkspaceId] })
    await (this.stubs.get('insertBefore')?.(workspaceId, beforeWorkspaceId) as Promise<void> | undefined)
  }

  /**
   * Move an accounted session (recorded). The default echoes a minimal view.
   * @param workspaceId - target workspace.
   * @param sessionId - session to move.
   * @param beforeSessionId - anchor; omitted appends.
   * @returns the updated view.
   */
  async insertSessionBefore(workspaceId: WorkspaceId, sessionId: SessionId, beforeSessionId?: SessionId): Promise<WorkspaceView> {
    this.calls.push({ method: 'insertSessionBefore', args: [workspaceId, sessionId, beforeSessionId] })
    const stub = this.stubs.get('insertSessionBefore')
    if (stub !== undefined) return await (stub(workspaceId, sessionId, beforeSessionId) as Promise<WorkspaceView>)
    return { workspaceId, title: '', path: '', sessionIds: [sessionId] } as unknown as WorkspaceView
  }

  /**
   * Archive a session (recorded). The default mirrors the production face's
   * observable effect: the id joins the list state's archive set.
   * @param sessionId - session to archive.
   * @param options - whether to stop active work before archiving.
   */
  async archiveSession(sessionId: SessionId, options?: { readonly stopActivity?: boolean }): Promise<void> {
    const args = options === undefined ? [sessionId] : [sessionId, options]
    this.calls.push({ method: 'archiveSession', args })
    const stub = this.stubs.get('archiveSession')
    if (stub !== undefined) {
      await (stub(...args) as Promise<void>)
      return
    }
    await this.update((draft) => {
      draft.archivedSessionIds = [...draft.archivedSessionIds, sessionId]
    })
  }

  /**
   * Restore an archived session (recorded). The default mirrors the
   * production face: the id leaves the list state's archive set.
   * @param sessionId - archived session to restore.
   */
  async unarchiveSession(sessionId: SessionId): Promise<void> {
    this.calls.push({ method: 'unarchiveSession', args: [sessionId] })
    const stub = this.stubs.get('unarchiveSession')
    if (stub !== undefined) {
      await (stub(sessionId) as Promise<void>)
      return
    }
    await this.update((draft) => {
      draft.archivedSessionIds = draft.archivedSessionIds.filter(id => id !== sessionId)
    })
  }

  /**
   * Pin a session (recorded). The default mirrors the production face's
   * observable effect: the id leads the list state's pin set.
   * @param sessionId - session to pin.
   */
  async pinSession(sessionId: SessionId): Promise<void> {
    this.calls.push({ method: 'pinSession', args: [sessionId] })
    const stub = this.stubs.get('pinSession')
    if (stub !== undefined) {
      await (stub(sessionId) as Promise<void>)
      return
    }
    await this.update((draft) => {
      draft.pinnedSessionIds = [sessionId, ...draft.pinnedSessionIds.filter(id => id !== sessionId)]
    })
  }

  /**
   * Unpin a session (recorded). The default mirrors the production face:
   * the id leaves the list state's pin set.
   * @param sessionId - pinned session to unpin.
   */
  async unpinSession(sessionId: SessionId): Promise<void> {
    this.calls.push({ method: 'unpinSession', args: [sessionId] })
    const stub = this.stubs.get('unpinSession')
    if (stub !== undefined) {
      await (stub(sessionId) as Promise<void>)
      return
    }
    await this.update((draft) => {
      draft.pinnedSessionIds = draft.pinnedSessionIds.filter(id => id !== sessionId)
    })
  }
}
