/**
 * The outward workspaces-service face — what `ctx.workspaces` exposes to
 * feature packages and the renderer host, and therefore exactly what the
 * test runtime's workspaces double must implement. Wire-pump entry points
 * (handleHostEnvelope/handleConnected/startInitialSelection) stay on
 * the concrete class. Widening this interface is the explicit act of
 * widening what features may do to the workspaces domain.
 */
import type { DirectoryListing, SessionDraftId, SessionId, WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionCreateOptions } from './session-create.ts'
import type { SessionRuntimeTarget } from './sessions.ts'
import type { WorkspaceListState } from '../workspaces/service.ts'
import type { ObservableSnapshot } from './store.ts'

/**
 * Options for {@link IWorkspaces.startSession}. A shallow copy captures these
 * values before asynchronous creation, so the result addresses only the
 * retained target Session.
 */
export interface StartSessionOptions {
  /** Unsent composer text the new conversation starts with — a prefill only; nothing is sent or executed. */
  readonly prompt?: string
  /** Replace the target Session's draft text; omitted preserves a nonempty draft. Attachments are untouched either way. */
  readonly clearPreviousDraft?: boolean
  /** Observer for the rejected connect/open, for surfaces that turn an explicit New Session click into a notice. */
  readonly onFailure?: (reason: unknown) => void
}

/** The workspaces-service face injected as `ctx.workspaces`. */
export interface IWorkspaces {
  /** The useWorkspaces standard feed (read face — writes stay inside the domain). */
  readonly list: ObservableSnapshot<WorkspaceListState>
  /** Refresh metadata for granted personal Runtimes without starting them; absent on standalone Hosts. */
  refreshPersonalDirectory?: () => Promise<void>
  /** Read one expanded personal Runtime's bounded metadata pages. */
  loadPersonalRows?: (target: SessionRuntimeTarget, more?: boolean, signal?: AbortSignal) => Promise<void>
  /** Fetch the next authorized Runtime page after the user requests more computers. */
  loadMoreComputers?: () => Promise<void>
  /** Foreign Runtime to retain through Workspace navigation; undefined uses the bootstrap connection. */
  runtimeForWorkspace?: (workspaceId: WorkspaceId) => import('./sessions.ts').SessionRuntimeTarget | undefined
  /** Resolve the destination shared by the global action and the Workspace row.
   * @param workspaceId - explicit projected Workspace, if selected.
   * @returns verified exact Runtime and optionally a projected Workspace.
   */
  newSessionDestination?(workspaceId?: WorkspaceId): { target?: SessionRuntimeTarget; workspaceId?: WorkspaceId }
  /**
   * Create a fresh conversation in an exact Runtime's Workspace.
   * @param target - captured Runtime; another computer is never substituted.
   * @param workspaceId - selected projected Workspace; omission registers the target Host's default directory.
   * @param signal - cancellation prevents a late navigation after preparation or creation.
   * @param intent - stable identities of a single user action, including its explicit retry.
   * @param options - preset and visibility for this fresh conversation only.
   * @returns the runtime-qualified Session identity, attached to a real Workspace.
   */
  createRuntimeSession?: (target: SessionRuntimeTarget, workspaceId?: WorkspaceId, signal?: AbortSignal,
    intent?: { sessionId: SessionId; draftId: SessionDraftId },
    options?: Pick<SessionCreateOptions, 'agentPreset' | 'visibility'>) => Promise<SessionId>
  /**
   * Refresh this space's Workspace baseline, sharing an in-flight pull.
   * Failures remain in list state/error; cancellation retains the received rows.
   * @returns completion of the current or newly started baseline attempt.
   */
  refresh(): Promise<void>
  /**
   * Connect a Workspace to its reusable or freshly created blank session —
   * the workspace-reconnection arm ({@link openWorkspace} fallback and
   * draft-prepared starts); a bare New Session never lands here and always
   * mints a fresh Session instead.
   * @param workspaceId - target workspace.
   * @param options - `agentPreset` names the composition the conversation
   *   runs; omitted composes the deployment default. A reused blank runs this
   *   choice rather than its recorded preset, and a preset the roster no
   *   longer declares degrades to the default instead of failing the connect.
   * @returns the connected session id.
   */
  connectWorkspace(workspaceId: WorkspaceId, options?: { readonly agentPreset?: string }): Promise<SessionId>
  /**
   * Open the most recent historical conversation in a Workspace.
   * @param workspaceId - target Workspace.
   * @param options - forwarded to {@link connectWorkspace} when the Workspace
   *   has no selectable history.
   * @returns the selected historical or fallback blank Session id.
   */
  openWorkspace(workspaceId: WorkspaceId, options?: { readonly agentPreset?: string }): Promise<SessionId>
  /**
   * The New Session flow: resolve the explicit, current-Session, or recent
   * Workspace, then create a fresh Session+Agent under the current preset
   * definition and open it. Draft-preparation options instead keep the
   * reconnect arm (`connectWorkspace`), so the landed Session may be the
   * Workspace's existing draft or blank. Connect and navigation failures
   * are non-fatal — they log and reach `onFailure` when supplied; the current
   * view stays usable.
   * @param workspaceId - explicit target; omitted inherits the current
   * Session's Workspace before falling back to the recency projection.
   * @param options - draft initialization (`prompt` prefills the target
   * Session's composer without sending; `clearPreviousDraft` discards its
   * draft text first) plus `onFailure`, the observer for the rejected
   * connect/open. A call carrying neither draft option always creates fresh.
   */
  startSession(workspaceId?: WorkspaceId, options?: StartSessionOptions): void
  /**
   * Register an existing path as a Workspace.
   * @param input - directory and captured Runtime; null uses the bootstrap Host, omission uses current selection.
   * @returns the created or idempotently resolved Workspace.
   */
  create(input: { path: string; runtimeTarget?: SessionRuntimeTarget | null }): Promise<WorkspaceView>
  /**
   * Open the Host's native directory picker.
   * @param runtimeTarget - captured Runtime; null uses the bootstrap Host, omission uses current selection.
   * @param signal - withdrawal of this picker request.
   * @returns the selected path, or null when the user cancelled.
   */
  pickDirectory(runtimeTarget?: SessionRuntimeTarget | null, signal?: AbortSignal): Promise<string | null>
  /**
   * List one directory level through the Host's `browse` capability.
   * @param path - absolute directory to list; absent lists the Host home directory.
   * @param signal - aborts the wire request (and the Host's scan) when the caller supersedes it.
   * @param runtimeTarget - captured Runtime; null uses the bootstrap Host, omission uses current selection.
   * @returns the level's listing with breadcrumb ancestry.
   */
  listDirectory(path?: string, signal?: AbortSignal, runtimeTarget?: SessionRuntimeTarget | null): Promise<DirectoryListing>
  /**
   * Create one child directory through the Host's `browse` capability.
   * @param path - absolute existing parent directory.
   * @param name - single non-blank path segment.
   * @param runtimeTarget - captured Runtime; null uses the bootstrap Host, omission uses current selection.
   * @returns the created directory's absolute path.
   */
  createDirectory(path: string, name: string, runtimeTarget?: SessionRuntimeTarget | null): Promise<string>
  /**
   * Open a verified file copy in the default application, or locate the original in its file manager. Directories open in place.
   * @param path - absolute or host-resolvable path.
   * @param runtimeTarget - captured Runtime; null selects the bootstrap Host, omission uses the current selection.
   * @param action - select the original with `reveal`; omission opens a file copy in the default application.
   */
  openPath(path: string, runtimeTarget?: SessionRuntimeTarget | null, action?: 'open' | 'reveal'): Promise<void>
  /**
   * Rename a Workspace.
   * @param workspaceId - target workspace.
   * @param title - the new display title.
   * @returns the updated Workspace view.
   */
  rename(workspaceId: WorkspaceId, title: string): Promise<WorkspaceView>
  /**
   * Delete a Workspace (its sessions fall back to the unaccounted group).
   * @param workspaceId - target workspace.
   */
  delete(workspaceId: WorkspaceId): Promise<void>
  /**
   * Move a Workspace within the registry display order.
   * @param workspaceId - Workspace to move.
   * @param beforeWorkspaceId - Anchor workspace; omitted appends.
   */
  insertBefore(workspaceId: WorkspaceId, beforeWorkspaceId?: WorkspaceId): Promise<void>
  /**
   * Move an accounted session within/into a Workspace's ordered list.
   * @param workspaceId - target workspace.
   * @param sessionId - accounted session to move.
   * @param beforeSessionId - accounted anchor to insert before; omitted appends.
   * @returns the updated Workspace view.
   */
  insertSessionBefore(workspaceId: WorkspaceId, sessionId: SessionId, beforeSessionId?: SessionId): Promise<WorkspaceView>
  /**
   * Archive a session into the registry-global set (hidden from grouping
   * surfaces; session log and accounting slot remain). Archiving the current
   * session clears the selection into the New Session view state.
   * @param sessionId - session to archive.
   * @param options - `stopActivity` asks the Host to stop the session's running work
   *   instead of refusing; without it a session with running work rejects with a
   *   `session-active` error whose details name that activity.
   */
  archiveSession(sessionId: SessionId, options?: { readonly stopActivity?: boolean }): Promise<void>
  /**
   * Drop a session from the registry-global archive set, restoring it to its
   * recorded Workspace position and to every grouping surface. Idempotent:
   * an id that is not archived resolves as a no-op.
   * @param sessionId - archived session to restore.
   */
  unarchiveSession(sessionId: SessionId): Promise<void>
  /**
   * Pin a session so it leads its grouping-surface section in Host pin
   * order (most recently pinned first). The returned complete pin set
   * re-orders every grouping surface on resolution.
   * @param sessionId - session to pin.
   */
  pinSession(sessionId: SessionId): Promise<void>
  /**
   * Drop a session from the registry-global pin set, restoring it to the
   * ordinary part of every grouping-surface section. Idempotent: an id
   * that is not pinned resolves as a no-op.
   * @param sessionId - pinned session to unpin.
   */
  unpinSession(sessionId: SessionId): Promise<void>
}
