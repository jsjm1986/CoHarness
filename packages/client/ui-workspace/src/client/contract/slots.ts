/**
 * ui-workspace contracts. Two registrations share this package:
 *
 * - WorkspaceBrowser fills the sidebar shell's `sidebar.workspaces` hole —
 *   the whole browsing region (section header, search, grouped/flat session
 *   list, workspace dialogs). It registers this package's viewing store and
 *   consumes the shell's two-fact owner share (wide / expandSidebar).
 * - WorkspacePicker fills the conversation empty-state hole (menu + error
 *   dialog shared with the browser).
 *
 * Each registration also declares one **directory-flow hole** (`single`
 * kind): the slot a composed picker package's client half fills with its
 * picking interaction — a renderless native-chooser driver or an in-app
 * browsing dialog. ui-workspace owns the trigger (the "Add workspace…"
 * entry, present only while the hole is occupied) and the adoption
 * semantics (`createWorkspace({ path })`, the retryable error dialog,
 * Choose again); the occupant owns everything between `open` and the picked path,
 * including creating a new directory to hand back. That occupant-owned
 * creation is why adding a workspace has a single route: an unoccupied hole
 * leaves the surface with no add affordance at all.
 * Two holes exist because the two menu surfaces are independent slot entries
 * and a hole has exactly one declaring entry — they carry the same owner
 * contract and the same occupant.
 */
import type { HostDescriptionSource } from '@deepseek-ai/dsh-client-connection/client'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace/types'
import type { HostObservable, InjectFace, PropsHooks, PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore, SlotHookFactory } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pull the owner SlotMap merges into programs that resolve the
// runtime shares below.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {
  ConversationViewportSnapshot, DirectoryListing, SessionRuntimeTarget, SessionId, SessionListState, SessionSearchResultItem,
  WorkspaceId, WorkspaceView, SessionSearchProgress,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { createWorkspaceViewStore } from '../stores.ts'
import type { WorkspaceShortcutState } from '../shortcuts.ts'

/**
 * Owner share of the directory-flow holes: the complete conversation between
 * the trigger surface and the picking interaction. The occupant reads `open`
 * to run/render its interaction and reports exactly one outcome per open.
 */
export interface DirectoryFlowOwnerProps {
  /** Exact Runtime captured by the opening gesture; null retains the bootstrap Host. */
  runtimeTarget?: SessionRuntimeTarget | null
  /** True while a picking interaction is requested; flipping back to false withdraws the request. */
  open: boolean
  /** True while the owner adopts a picked path (`createWorkspace` in flight); occupants disable their commit affordances. */
  busy: boolean
  /** The operator picked a directory (absolute host path); the owner adopts it. */
  onPicked: (path: string) => void
  /** The operator dismissed the interaction; the owner just closes the flow. */
  onCancel: () => void
  /** The interaction itself failed (chooser missing, listing denied); the owner shows its error surface. */
  onError: (message: string) => void
}

/** Owner share for the sidebar workbench panel; the region renders no owner data. */
export interface SidebarWorkspacesWorkbenchOwnerProps {
  /** Marker owner share for the workbench panel region. */
  children?: never
}

/** Owner share of the ambient per-row schedule seats. */
export interface SessionRowScheduleOwnerProps {
  /** Session this row shows; the occupant addresses its own data by this id. */
  readonly sessionId: SessionId
}

/** Owner share of the trailing icon list; rendering does not bind the Session. */
export interface SessionRowTrailingOwnerProps {
  /** Session this row shows. */
  readonly sessionId: SessionId
}

/** Owner share of one Session row action occurrence: the row the action belongs to. */
export interface SessionRowOwnerProps {
  /** Session the row shows. */
  sessionId: SessionId
  /** Row display title: persisted title, or empty when the Session has none. */
  displayTitle: string
}

/** The row menu's open state as its owner holds it: the `useState` pair. */
export type MenuOpenState = readonly [open: boolean, setOpen: (open: boolean) => void]

/**
 * Hook every row-menu entry receives. Rows only render while the menu is
 * open, so an entry reads it for the setter: `setOpen(false)` dismisses the
 * menu the entry sits in — the same state the owner's `onClose` sets.
 */
export type UseMenuOpenState = () => MenuOpenState

/**
 * Bind the row's render occurrence into the entries' `useMenuOpenState` hook:
 * the owner supplies its open-state pair as the occurrence's `hookContext`,
 * and the hook hands that pair back.
 * @param _standard - framework standard props (unused).
 * @param state - the menu's open-state pair from the render occurrence.
 * @returns the hook the entry calls.
 */
export const menuOpenStateFactory: SlotHookFactory<'sidebar.workspaces.session.menu.item', UseMenuOpenState> =
  (_standard, state) => () => state

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Directory-flow hole under the conversation empty-state picker (declared by the WorkspacePicker entry). */
    'conversation.hero.workspace.directoryFlow': { kind: 'single'; scope: 'root'; owner: DirectoryFlowOwnerProps }
    /** Directory-flow hole under the sidebar browsing region (declared by the WorkspaceBrowser entry). */
    'sidebar.workspaces.directoryFlow': { kind: 'single'; scope: 'root'; owner: DirectoryFlowOwnerProps }
    /** Workbench panel hole under the sidebar browsing region (declared by the WorkspaceBrowser entry). */
    'sidebar.workspaces.workbench': { kind: 'single'; scope: 'root'; owner: SidebarWorkspacesWorkbenchOwnerProps }
    /**
     * Leading decoration of one Session row, in the 16px cell before the title
     * that the row's own state dot otherwise occupies. A higher-priority state
     * (a pending interaction, live activity) replaces the seat with that dot
     * for the same row, so an occupant here never renders beside a status dot
     * and is mounted only by a row whose primary state is idle.
     */
    'sidebar.session.row.leading': { kind: 'list'; scope: 'root'; owner: SessionRowScheduleOwnerProps }
    /**
     * Non-interactive icons after the row's time label, before its pin marker,
     * in ascending `order`. On hover-capable devices, hidden while the row is
     * hovered, has keyboard focus on itself or its actions, or has an open menu.
     * Hoverless devices keep the icons beside the menu trigger. Blank Sessions
     * omit the slot. Occupants address their own data by Session id; they must not
     * bind or retain the Session.
     */
    'sidebar.session.row.trailing': { kind: 'list'; scope: 'root'; owner: SessionRowTrailingOwnerProps }
    /**
     * Section of the Session row's hover card between its relative time and
     * its trailing status line. Mounted only while that card is open.
     */
    'sidebar.session.row.hover': { kind: 'list'; scope: 'root'; owner: SessionRowScheduleOwnerProps }
    /**
     * The rows of one Session's "..." menu, in ascending `order`. ui-workspace
     * registers the shipped rows here — `pin` (100), `rename` (200), `fork`
     * (300), `archive` (400) — so a plugin row is placed by its own `order`
     * among them. Each entry renders one `role="menuitem"` `<button>` (the
     * shipped rows use ui-primitives' `MenuItemButton`), decides its own
     * visibility from its own state, and dismisses the menu through the
     * injected `useMenuOpenState` hook after acting; the list's keyboard
     * walk and focus return read the DOM, so any such button joins them.
     * Labels come from the contributing package's locale namespace.
     */
    'sidebar.workspaces.session.menu.item': {
      kind: 'list'
      scope: 'root'
      owner: SessionRowOwnerProps
      hookContext: MenuOpenState
      inject: { hooks: {
        menuOpenState: SlotHookFactory<'sidebar.workspaces.session.menu.item', UseMenuOpenState>
        shortcuts: HostObservable<readonly ShortcutCatalogEntry[]>
      } }
    }
    /**
     * The hover buttons at the end of one Session row, in ascending `order`,
     * after the "..." menu trigger. ui-workspace registers `archive` (100) and
     * `pin` (200) here. An entry renders one icon button (or nothing, when its
     * action does not apply to the row) and owns the action it performs. Clicks
     * inside the strip stay in the strip, so the button needs no propagation
     * handling to keep the row from opening.
     */
    'sidebar.workspaces.session.row.action': { kind: 'list'; scope: 'root'; owner: SessionRowOwnerProps }
  }
}

/** The two directory-flow holes; a flow package's client half registers its one component into both. */
export type DirectoryFlowSlotName =
  | 'conversation.hero.workspace.directoryFlow'
  | 'sidebar.workspaces.directoryFlow'

/**
 * Directory-picking share both trigger surfaces consume. Occupancy rides the
 * inject face's reserved `hooks` compartment: the renderer binds the source
 * into the `useDirectoryFlow` selector hook, so an empty hole hides the
 * "Add workspace…" entry reactively and the surface withdraws an open
 * flow whose occupant unloaded mid-interaction (nobody is left to cancel).
 */
export type DirectoryPickingInjected = {
  hooks: {
    /** True while this surface's directory-flow hole is occupied. */
    directoryFlow: HostObservable<boolean>
  }
  /**
   * List one host directory level. Absent `path` is the browse default
   * (OS home, or grant roots when the host has a grants file). Optional so a
   * composition that never injects it skips the existing-workspace grant check.
   * Native Hosts that inject this and then reject with
   * `directory-picker-unavailable` also skip the check.
   */
  listDirectory?: ((
    path?: string, signal?: AbortSignal, runtimeTarget?: SessionRuntimeTarget | null,
  ) => Promise<DirectoryListing>) | undefined
}

/** Component-side view of the picking share: the bound occupancy selector hook. */
export type DirectoryPickingHooks = PropsHooks<DirectoryPickingInjected['hooks']>

/**
 * Browser-private injected share (arrives via the register inject factory).
 * Data reads use the global framework hooks; these are the Host actions the
 * browsing region drives.
 */
export type WorkspaceBrowserInjected = {
  /** Create in one exact personal Runtime; directory disclosure alone never calls this. */
  startRuntimeSession?: (target: import('@deepseek-ai/dsh-client-runtime/client').SessionRuntimeTarget, workspaceId?: WorkspaceId, signal?: AbortSignal) => Promise<void>
  /** Refresh the granted personal computer directory without opening Runtime connections. */
  refreshComputers?: () => Promise<void>
  /** Maximum expanded groups reading simultaneously within this document’s entry request budget. */
  computerPageConcurrency?: number
  /** Read only one expanded Runtime's passive directory. */
  loadComputerRows?: (target: SessionRuntimeTarget, more?: boolean, signal?: AbortSignal) => Promise<void>
  /** Read the next central page of granted computers. */
  loadMoreComputers?: () => Promise<void>
  hooks: DirectoryPickingInjected['hooks'] & {
    /** Current conversation presentation; workbench mode temporarily replaces the history tree. */
    viewport: HostObservable<ConversationViewportSnapshot>
    /** Session list for the authenticated current space, excluding workbench targets. */
    currentSessions: HostObservable<SessionListState>
    /** Authorized blank Sessions holding this document's composer input. */
    inputDraftSessions: HostObservable<readonly SessionId[]>
    /** Current generation's Host description, bound by the slot renderer. */
    hostDescription: HostDescriptionSource
    /** Browser-owned opening requests published by workspace commands. */
    workspaceShortcuts: HostObservable<WorkspaceShortcutState>
    /** Registered editable-command catalog rows for key labels and aria. */
    shortcuts: HostObservable<readonly ShortcutCatalogEntry[]>
  }
  /**
   * Start a New Session in a Workspace: create a fresh Session+Agent under
   * the current preset definition and open it; without an explicit workspace,
   * inherit the current Session Workspace, then the recent Workspace, or
   * clear into the New Session view.
   */
  startSession: (workspaceId?: WorkspaceId) => void
  /** Open a real Session. */
  open: (sessionId: SessionId) => void | Promise<void>
  /** Speculatively warm a Session's bounded tail on hover or pointerdown intent. */
  prefetch?: (sessionId: SessionId) => void
  /** Retry failed Session and Workspace baselines in the authenticated current space. */
  retryLists: () => void
  /**
   * Search current visible conversation messages. The Host fixes the result
   * bound after the optional archive filter. `hasMore` means the query needs narrowing.
   */
  searchSessions: (
    query: string,
    signal: AbortSignal,
    progress?: (value: SessionSearchProgress) => void,
    archived?: boolean,
  ) => Promise<{ items: readonly SessionSearchResultItem[]; hasMore: boolean }>
  /** Maximum number of merged rows rendered for one search. */
  searchResultLimit: number
  /** Open the Session rename dialog (a row title double-click); the rename action entry raises the same request. */
  requestSessionRename: (sessionId: SessionId, currentTitle: string) => void
  /** Tell the user an archived row cannot be opened (a click on it). */
  notifyArchivedNotOpenable: () => void
  /** Rename a Host Workspace (rejects on name conflict; resolves on durability). */
  renameWorkspace: (workspaceId: WorkspaceId, title: string) => Promise<void>
  /** Delete only a Host Workspace registration; directory and Session logs remain. */
  deleteWorkspace: (workspaceId: WorkspaceId) => Promise<void>
  /** Set or clear the in-document Session drag. Clearing reports whether another surface claimed it. */
  trackDrag?: ((id: SessionId | undefined) => boolean) | undefined
  /** Archive eligible inactive conversations only, leaving busy sessions untouched. */
  archiveIdle?: (workspaceId: WorkspaceId) => Promise<import('../archive-idle.ts').ArchiveResult>
  /**
   * Reorder a Workspace in the durable registry display order.
   * Omitted anchor appends to the end.
   */
  insertWorkspaceBefore: (workspaceId: WorkspaceId, beforeWorkspaceId?: WorkspaceId) => Promise<void>
  /** Restore a search result and report a rejected restore through the Workspace notice. */
  unarchiveSession: (sessionId: SessionId) => Promise<void>
  /**
   * Reorder a session inside its Workspace account (DOM-insertBefore
   * semantics: omitted anchor appends to the end). The view refreshes from
   * the Host response/changed frame; failures leave the order unchanged.
   */
  insertSessionBefore: (workspaceId: WorkspaceId, sessionId: SessionId, beforeSessionId?: SessionId) => Promise<void>
  /** Adopt a picked host directory as a real Workspace before targeting a Session. */
  createWorkspace: (input: { path: string; runtimeTarget?: SessionRuntimeTarget | null }) => Promise<WorkspaceView>
  /** List one host directory level for workspace document management. */
  listDirectory?: ((
    path?: string, signal?: AbortSignal, runtimeTarget?: SessionRuntimeTarget | null,
  ) => Promise<DirectoryListing>) | undefined
  /** Open the browser search and focus its input. */
  requestSearch: () => void
  /** Request the existing directory picker. */
  requestAddWorkspace: () => void
  /** Consume the directory-picker opening request. */
  closeAddWorkspace: () => void
  /** Publish directory interaction occupancy for command availability. */
  setDirectoryBusy: (busy: boolean) => void
  /** Dismiss the command-driven fork-failure notification. */
  dismissForkError: () => void
}

/** Props of one shipped row-menu entry: owner share + locale seat + the entry's own injected share. */
export type SessionMenuItemProps<Injected extends object = object> =
  PropsRuntime<'sidebar.workspaces.session.menu.item'>
  & PropsLocale<'workspace'>
  & InjectFace<Injected>

/** Props of one shipped row hover button: owner share + locale seat + the entry's own injected share. */
export type SessionRowActionProps<Injected extends object = object> =
  PropsRuntime<'sidebar.workspaces.session.row.action'>
  & PropsLocale<'workspace'>
  & InjectFace<Injected>

/** One transient Workspace notice rendered by the overlay toast entry. */
export type RowToast =
  | { kind: 'archived'; sessionId: SessionId }
  | { kind: 'stoppedAndArchived'; sessionId: SessionId }
  | { kind: 'archiveFailed' }
  | { kind: 'unarchiveFailed' }
  | { kind: 'sessionIdCopied' }
  | { kind: 'sessionIdCopyFailed' }
  | { kind: 'pinFailed' }
  | { kind: 'unpinFailed' }
  | { kind: 'archivedNotOpenable' }
  | { kind: 'defaultWorkspaceFailed' }
  /**
   * An explicit New Session request that failed. `message` is untranslated:
   * a Host refusal as `code: message` — the stable code stays in the copy so
   * a report can be searched by it — and any other failure's own message.
   */
  | { kind: 'createFailed'; message: string }

/** The notice on display; `seq` keys remounts so a repeated notice restarts its hold. */
export type RowToastState = RowToast & { seq: number }

/**
 * Pin action share (menu row and hover button). The callbacks carry the whole
 * behavior: the Host call, fronting the Session in its saved orders after a
 * pin, and the failure notice. The hooks are the registry-global sets as
 * Sets, so a row reads its own membership with one lookup.
 */
export interface PinSessionInjected {
  hooks: {
    /** Pinned Session ids. */
    pinned: HostObservable<ReadonlySet<SessionId>>
    /** Archived Session ids (pin does not apply to an archived row). */
    archived: HostObservable<ReadonlySet<SessionId>>
  }
  /** Pin a Session; on success it leads its accounts' saved orders, on failure the notice says so. */
  pinSession: (sessionId: SessionId) => void
  /** Unpin a Session; saved positions stay as they are. */
  unpinSession: (sessionId: SessionId) => void
}

/**
 * Archive action share (menu row and hover button). The callbacks carry the
 * whole behavior: the Host call, the notice a success raises, the
 * stop-and-archive confirmation a Host refusal for running work raises, and
 * the warning shown for any other rejection.
 */
export interface ArchiveSessionInjected {
  hooks: {
    /** Archived Session ids. */
    archived: HostObservable<ReadonlySet<SessionId>>
  }
  /**
   * Archive a Session into the registry-global set: the row keeps its
   * account position and shows per the archived filter; archiving the
   * current session clears the selection into the New Session view state.
   * A Session with running work is not archived by this call: the Host's
   * refusal opens the stop-and-archive confirmation instead.
   */
  archiveSession: (sessionId: SessionId) => void
  /** Remove a Session from the registry-global archived set. */
  unarchiveSession: (sessionId: SessionId) => void
}

/**
 * A stop-and-archive confirmation the archive action asked for: the Host
 * refused the plain archive because this work still runs.
 */
export interface SessionArchiveConfirmRequest {
  /** Identifies this opening, including another request for the same Session. */
  readonly requestId: number
  /** Session to stop and archive. */
  sessionId: SessionId
  /** The Session title, working directory name, or Session id shown in the dialog. */
  displayTitle: string
  /** What the Host reported running, in family order. */
  activity: readonly SessionActivity[]
}

/**
 * Stop-and-archive dialog share: the pending confirmation, its settlement,
 * and the archive hop that asks the Host to stop the work first.
 */
export interface SessionArchiveConfirmInjected {
  hooks: {
    /** The confirmation asked for, until the dialog consumes or cancels it. */
    archiveRequest: HostObservable<SessionArchiveConfirmRequest | null>
  }
  /** Consume or cancel the pending confirmation. */
  settleSessionArchive: (requestId: number) => void
  /**
   * Archive a Session after the Host stops its running work; resolves once
   * the archive set is durable (the stops settle in the background) and
   * dismisses outstanding activity prompts for this Session and raises the stopped-and-archived notice.
   */
  stopAndArchiveSession: (sessionId: SessionId) => Promise<void>
}

/** Fork action share. */
export interface ForkSessionInjected {
  /** Fork a Session at its last completed turn; the child arrives through the Host list. */
  forkSession: (sessionId: SessionId) => void
}

/** Rename action share: the row only raises the request; the dialog entry answers it. */
export interface RenameSessionInjected {
  /** Ask for the rename dialog, seeded with the row's current title. */
  requestSessionRename: (sessionId: SessionId, currentTitle: string) => void
}

/** A Session rename the rename action asked for; the dialog entry opens on it. */
export interface SessionRenameTarget {
  /** Identifies this opening, including another request for the same Session. */
  readonly requestId: number
  /** Session to rename. */
  sessionId: SessionId
  /** Title the dialog seeds its draft from. */
  currentTitle: string
}

/** Rename dialog share: the pending request, its settlement, and the rename hop the dialog confirms with. */
export interface SessionRenameDialogInjected {
  hooks: {
    /** The rename asked for, until the dialog consumes or cancels it. */
    renameRequest: HostObservable<SessionRenameTarget | null>
  }
  /** Consume or cancel the pending request. */
  settleSessionRename: (requestId: number) => void
  /** Rename a Session (explicit user title; resolves on host acceptance). */
  renameSession: (sessionId: SessionId, title: string) => Promise<void>
}

/** Per-user reading action for an idle row in the authorized list. */
export interface ReadingSessionInjected {
  hooks: {
    /** Current list including transient completion reminders. */
    reading: HostObservable<SessionListState>
    /** Archived rows do not offer reading actions. */
    archived: HostObservable<ReadonlySet<SessionId>>
  }
  /** Change only the caller's reading reminder. */
  markUnread: (sessionId: SessionId, unread: boolean) => void
}

/** Session ID action share; copying does not open the Session. */
export interface SessionIdInjected {
  /** Copy the complete id and report acceptance or failure through the global toast. */
  copySessionId: (sessionId: SessionId) => Promise<void>
}

/** Row toast share: the notice on display, its dismissal, and the two actions the archived notice offers. */
export interface RowToastInjected {
  hooks: {
    /** The notice on display, or none. */
    toast: HostObservable<RowToastState | null>
  }
  /** Take the notice down. */
  dismissToast: () => void
  /** Undo an archive from its notice. */
  undoArchive: (sessionId: SessionId) => void
  /** Switch the archived filter to "show" so the archived row is back in view. */
  showArchived: () => void
}

/** Props of the rename dialog entry in `shell.overlay`. */
export type SessionRenameDialogProps =
  PropsRuntime<'shell.overlay'>
  & PropsLocale<'workspace'>
  & Omit<SessionRenameDialogInjected, 'hooks'>
  & PropsHooks<SessionRenameDialogInjected['hooks']>

/** Props of the stop-and-archive dialog entry in `shell.overlay`. */
export type SessionArchiveConfirmProps =
  PropsRuntime<'shell.overlay'>
  & PropsLocale<'workspace'>
  & Omit<SessionArchiveConfirmInjected, 'hooks'>
  & PropsHooks<SessionArchiveConfirmInjected['hooks']>

/**
 * Props of the row toast entry in `shell.overlay`. The declared viewing store
 * carries the archived filter; the archived notice omits its filter action
 * when archived rows are already visible.
 */
export type RowToastProps =
  PropsRuntime<'shell.overlay'>
  & PropsLocale<'workspace'>
  & PropsStore<WorkspaceViewStoreHandle>
  & Omit<RowToastInjected, 'hooks'>
  & PropsHooks<RowToastInjected['hooks']>

/** The browser's declared viewing store handle, shared with the row actions that write view state. */
export type WorkspaceViewStoreHandle = ReturnType<typeof createWorkspaceViewStore>

/** Child slots registered by the workspace browser for each Session row. */
export type SessionRowSlotName =
  | 'sidebar.workspaces.session.menu.item'
  | 'sidebar.workspaces.session.row.action'
  | 'sidebar.session.row.leading'
  | 'sidebar.session.row.trailing'
  | 'sidebar.session.row.hover'

/** Full browser props: shell owner share + viewing store + injected actions + the locale seat. */
export type WorkspaceBrowserProps =
  PropsRuntime<'sidebar.workspaces'>
  & PropsRenderSlots<
    | 'sidebar.workspaces.directoryFlow'
    | 'sidebar.workspaces.workbench'
    | SessionRowSlotName
  >
  & PropsStore<ReturnType<typeof createWorkspaceViewStore>>
  & Omit<WorkspaceBrowserInjected, 'hooks'>
  & PropsHooks<WorkspaceBrowserInjected['hooks']>
  & PropsLocale<'workspace'>

/**
 * Picker-private injected share. Pick semantics remain in the owner's onPick
 * callback; this callback creates only the real Host Workspace. A type alias
 * supplies the implicit index signature required by the registry.
 */
export type WorkspacePickerInjected = DirectoryPickingInjected & {
  /** Adopt a picked host directory as a real Workspace before targeting a Session. */
  createWorkspace: (input: { path: string; runtimeTarget?: SessionRuntimeTarget | null }) => Promise<WorkspaceView>
}

/**
 * Full picker props: the owner share plus the creation callback and the
 * locale seat. The two picker holes (blank-session hero / New-Session view)
 * share one owner currency, so one composed type serves both registrations.
 */
export type WorkspacePickerProps =
  PropsRuntime<'conversation.hero.workspace'>
  & PropsRenderSlots<'conversation.hero.workspace.directoryFlow'>
  & Omit<WorkspacePickerInjected, 'hooks'>
  & DirectoryPickingHooks
  & PropsLocale<'workspace'>
