/**
 * Workspace plugin, browser half. Two registrations: WorkspaceBrowser fills
 * the sidebar shell's `sidebar.workspaces` hole (the whole browsing region),
 * and WorkspacePicker fills the conversation hero's picker hole
 * (`conversation.hero.workspace` — both hero forms). Both read real Host
 * Workspaces through the global useWorkspaces hook, and each declares its
 * own `single` directory-flow child hole for the composed picker package's
 * client half. WorkspaceBrowser additionally declares the two Session row
 * action lists, and this apply registers the shipped actions — pin, rename,
 * fork, archive — into them the way any client plugin would, each with its
 * own behavior, plus the rename dialog, the stop-and-archive confirmation,
 * and the row-action notice into `shell.overlay` (see the contract module
 * doc). It also declares two Session-row seats: the leading decoration a row
 * renders only while its own primary state is idle, and the section the
 * row's hover card renders between its relative time and its trailing
 * status line. Export discipline: packages/client/AGENTS.md.
 */
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace/types'
import {
  commitSessionNavigation, WorkspaceArchiveError, parseClientSessionKey,
  type ClientContext, type SessionId, type SessionRuntimeTarget, type StartSessionOptions, type WorkspaceId,
} from '@deepseek-ai/dsh-client-runtime/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the layout plugin's Context merge (ctx.layout).
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import {
  menuOpenStateFactory,
  type ArchiveSessionInjected, type ForkSessionInjected, type PinSessionInjected, type ReadingSessionInjected,
  type RenameSessionInjected, type RowToast, type RowToastInjected, type RowToastState,
  type SessionArchiveConfirmInjected, type SessionArchiveConfirmRequest, type SessionIdInjected,
  type SessionRenameDialogInjected,
  type WorkspaceBrowserInjected, type WorkspacePickerInjected,
} from './contract/slots.ts'
import { SessionDropZone } from './SessionDropZone.tsx'
import { archiveIdle } from './archive-idle.ts'
import { pinOrderAccounts, pinOrderSource } from './pin-order.ts'
import { createWorkspaceShortcutControls, installWorkspaceShortcuts, reportForkFailure } from './shortcuts.ts'
import { createWorkspaceViewStore } from './stores.ts'
import { workspaceLabel } from './tree.ts'
import { derive, derivePair } from './session-actions/derived.ts'
import { observeInputDraftSessions } from './draft-sessions.ts'
import { bindStartupDraft } from './startup-draft.ts'
import { ArchiveSessionMenuItem, ArchiveSessionRowButton, SessionArchiveConfirmDialog } from './session-actions/ArchiveSession.tsx'
import { ForkSessionMenuItem } from './session-actions/ForkSession.tsx'
import { PinSessionMenuItem, PinSessionRowButton } from './session-actions/PinSession.tsx'
import { RenameSessionMenuItem, SessionRenameDialog } from './session-actions/RenameSession.tsx'
import { RowActionToast } from './session-actions/RowActionToast.tsx'
import { ReadingSessionMenuItem, SessionIdMenuItem } from './session-actions/SessionId.tsx'
import { WorkspaceBrowser } from './WorkspaceBrowser.tsx'
import { WorkspacePicker } from './WorkspacePicker.tsx'
import { en, zh, type WorkspaceKey } from './locales.ts'

export type {
  DirectoryFlowOwnerProps, DirectoryFlowSlotName, DirectoryPickingHooks, DirectoryPickingInjected,
  MenuOpenState, RowToast, SessionRenameTarget, SessionRowOwnerProps, UseMenuOpenState,
  SidebarWorkspacesWorkbenchOwnerProps,
  WorkspaceBrowserInjected, WorkspaceBrowserProps, WorkspacePickerInjected, WorkspacePickerProps,
} from './contract/slots.ts'
export type { WorkspaceKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The workspace browsing region and pick/create flow copy. */
    workspace: WorkspaceKey
  }
}

/**
 * Draft initialization a New Session flow may hand its landing composer.
 * Failure notification stays with the Workspace UI's notice channel.
 */
export type UiStartSessionOptions = Omit<StartSessionOptions, 'onFailure'>

/** Session navigation face other plugins consume through `ctx.uiWorkspace`. */
export interface UiWorkspace {
  /**
   * Select a Session and show its Conversation as one UI navigation action.
   * @param sessionId - target Session; the navigation rejects when it was
   * archived meanwhile or is otherwise unavailable.
   */
  openSession(sessionId: SessionId): void
  /**
   * Start a New Session flow and navigate to its Session. A bare call mints
   * a fresh Session+Agent under the current preset definition; draft options
   * keep the Workspace's existing draft or blank instead.
   * @param workspaceId - explicit target; absent inherits the current or most recent Workspace.
   * @param options - draft initialization for the landing composer: `prompt`
   * prefills unsent text (an empty draft only; it never sends or executes),
   * `clearPreviousDraft` discards the draft text first.
   */
  startSession(workspaceId?: WorkspaceId, options?: UiStartSessionOptions): void
  /**
   * Create and open a conversation in an explicitly selected Runtime and Workspace.
   * @param target - captured account Runtime; never replaced by the current conversation.
   * @param workspaceId - optional Workspace on that Runtime; omission registers its default directory.
   * @param signal - optional view lifetime; cancellation prevents late navigation without deleting an accepted Session.
   * @param prompt - optional unsent text for the new draft. In-progress edits survive preparation and retry.
   * @returns completion after creation and navigation; a superseded navigation keeps any accepted Host Session.
   */
  startRuntimeSession(target: SessionRuntimeTarget, workspaceId?: WorkspaceId, signal?: AbortSignal, prompt?: string): Promise<void>
  /**
   * Fork a Session and open its child.
   * @param sessionId - source Session.
   * @param onCreated - observer notified once the child exists, before the open navigation.
   * @returns the child SessionId after the open navigation completes.
   */
  forkSession(sessionId: SessionId, onCreated?: (childId: SessionId) => void): Promise<SessionId>
  /**
   * Archive a Session on the Host.
   * @param sessionId - Session to archive.
   * @param options - `stopActivity` asks the Host to stop the Session's running work instead of refusing.
   */
  archiveSession(sessionId: SessionId, options?: { readonly stopActivity?: boolean }): Promise<void>
  /**
   * Unarchive a Session, restoring it to its recorded Workspace position.
   * @param sessionId - Session to unarchive.
   */
  unarchiveSession(sessionId: SessionId): Promise<void>
  /**
   * Pin a Session on the Host, then lead it in its accounts' saved orders
   * (its Workspace group or Ungrouped, and the flat list). The order write
   * reads the memberships current at completion, so reorders that landed
   * while the Host call was pending keep their positions.
   * @param sessionId - Session to pin.
   */
  pinSession(sessionId: SessionId): Promise<void>
  /**
   * Unpin a Session on the Host; saved positions stay as they are.
   * @param sessionId - Session to unpin.
   */
  unpinSession(sessionId: SessionId): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Cross-plugin Workspace/Session navigation capability. */
    uiWorkspace: UiWorkspace
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'workspace'

/**
 * Required services (cordis fiber inject). The target slots are declared by
 * the ui-sidebar / ui-conversation applies, whose activation order relative
 * to this one is NOT constrained: dsh.client.inject edges are informational
 * (loading/prefetch metadata, never apply sequencing) and neither owner
 * provides a waitable service. apply therefore depends on each slot
 * declaration through `slots.inject()` instead of assuming order.
 */
export const inject = ['slots', 'sessions', 'workspaces', 'locale', 'connection', 'conversationViewport', 'shortcuts', 'layout']

/**
 * Register the browser, the picker, the shipped Session actions, and the
 * overlay surfaces once their slot declarations are on the ledger. Inject
 * factories return plain callbacks; data reads use the framework's global hooks.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  const connection = ctx.get('connection') as ConnectionHandle
  const viewport = ctx.get('conversationViewport')
  const hostDescription = connection.hostDescription
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort() }, 'ui-workspace: navigation lifetime')
  const startupDraft = ctx.get('startupDraft')
  if (startupDraft !== undefined) ctx.inject(['projectUiPolicy'], scope =>
    scope.effect(() => bindStartupDraft(scope, connection, startupDraft), 'ui-workspace: startup draft adoption'))
  const sessionDrag = createSnapshotStore<SessionId | undefined>(undefined)
  let claimed = false
  const trackDrag = (id: SessionId | undefined): boolean => {
    const taken = claimed
    claimed = false
    sessionDrag.set(id)
    return taken
  }
  ctx.on('workspace/take-session', (id) => {
    const source = sessionDrag.getSnapshot()
    if (source === undefined || source !== id) return
    claimed = true
    sessionDrag.set(undefined)
    const row = ctx.sessions.list.getSnapshot().byId[source]
    if (row !== undefined && !row.blank && row.origin !== 'subagent'
      && !ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(source)) return source
  })
  const inputDraftSessions = createSnapshotStore<readonly SessionId[]>([])
  ctx.effect(() => observeInputDraftSessions({
    list: ctx.sessions.currentScopeList ?? ctx.sessions.list,
    retainInfo: id => ctx.sessions.retainInfo(id),
  }, (ids) => { inputDraftSessions.set(ids) }), 'ui-workspace: composer-owned blank rows')
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-workspace: dictionaries')

  const searchSessions: WorkspaceBrowserInjected['searchSessions'] = async (query, signal, progress, archived) => {
    const result = await ctx.sessions.search(query, signal, progress, archived)
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }

  // Stable per-surface occupancy sources (the renderer's hook cache keys by
  // source identity): true while the surface's directory-flow hole is filled.
  const flowSource = (hole: 'sidebar.workspaces.directoryFlow' | 'conversation.hero.workspace.directoryFlow'): HostObservable<boolean> => ({
    getSnapshot: () => ctx.slots.entries(hole).length > 0,
    subscribe: listener => ctx.slots.subscribe(hole, listener),
  })
  const browserFlowSource = flowSource('sidebar.workspaces.directoryFlow')
  const pickerFlowSource = flowSource('conversation.hero.workspace.directoryFlow')
  // Only the first creation attempt inherits the caller’s cancellation. A reopened draft keeps its original preparation.
  type Preparation = Parameters<ClientContext['conversationIntents']['begin']>
  const beginPreparation = (
    intents: ClientContext['conversationIntents'], target: Preparation[0], prepare: Preparation[1],
    { caller, existingKey, prompt }: { caller: AbortSignal | undefined; existingKey?: never; prompt?: string | undefined }
      | { existingKey: SessionId; caller?: never; prompt?: never },
  ): Promise<void> => {
    const completion = Promise.withResolvers<void>()
    let initial = true
    const id = intents.begin(target, (intent, editing, transfer) => {
      if (!initial) return prepare(intent, editing, transfer)
      initial = false
      const cancel = () => {
        if (!editing.aborted && intents.snapshot.getSnapshot().active?.id === intent.id) intents.hide()
      }
      if (caller?.aborted) cancel()
      else caller?.addEventListener('abort', cancel, { once: true, signal: editing })
      const attempt = editing.aborted ? Promise.resolve() : prepare(intent, editing, transfer)
      return attempt.finally(() => { caller?.removeEventListener('abort', cancel) })
    }, existingKey, (attempt, editing) => {
      completion.resolve(attempt.catch((error: unknown) => {
        if (!editing.aborted && !lifetime.signal.aborted) throw error
      }))
    })
    const draft = intents.snapshot.getSnapshot().active
    if (prompt !== undefined && draft?.id === id && draft.text === '') intents.edit(id, prompt)
    return completion.promise
  }
  const openSession = async (
    sessionId: SessionId,
    navigation = AbortSignal.any([ctx.sessions.beginNavigation(), lifetime.signal]),
  ): Promise<void> => {
    if (navigation.aborted) return
    ctx.get('conversationIntents')?.hide()
    const address = parseClientSessionKey(sessionId)
    const ensure = ctx.sessions.ensureSession?.bind(ctx.sessions)
    const intents = ctx.get('conversationIntents')
    if (intents !== undefined && address !== undefined && ensure !== undefined
      && ctx.sessions.preparedOperationsAvailable?.(address.runtime)
      && ctx.sessions.list.getSnapshot().current !== sessionId) {
      const summary = ctx.sessions.list.getSnapshot().byId[sessionId]
      const target = summary?.runtime ?? address.runtime
      const pane = viewport?.snapshot.getSnapshot()
      ctx.layout.selectPanel(null)
      return beginPreparation(intents, { target, label: [summary?.displayTitle, target.nodeName].filter(Boolean).join(' · '),
        ...(pane?.mode === 'workbench' && pane.activePaneId ? { paneId: pane.activePaneId } : {}) },
      async (intent, editing, transferred) => {
        // The intent's own `editing` signal carries its death (hide/clear);
        // ambient navigation supersession — including the session re-open a
        // transport renewal replays — must not kill an in-flight prepare.
        const current = AbortSignal.any([editing, lifetime.signal])
        const perform = async (active: AbortSignal): Promise<void> => {
          if (!ctx.sessions.preparedOperationsAvailable?.(target)) throw new Error('The original managed Runtime is unavailable')
          if (!await ensure(target, address.sessionId, active)) throw new Error('Session is unavailable')
          active.throwIfAborted()
          if (await ctx.bail('conversation/prepare-input', sessionId) !== true) throw new Error('Saved draft is unavailable')
          await commitOpen(sessionId, active, () => {
            const pending = intents.snapshot.getSnapshot().active
            if (pending?.id !== intent.id) return
            if (pending.text !== '' && ctx.bail('conversation/append-input', { sessionId, text: pending.text }) !== true) return
            transferred()
          })
        }
        if (ctx.sessions.usingRuntime === undefined) return perform(current)
        await ctx.sessions.usingRuntime(target, current, perform)
      }, { existingKey: sessionId })
    }
    if (address !== undefined && ctx.sessions.runtimeIdentityFor?.(sessionId) === undefined
      && ctx.sessions.usingRuntime !== undefined && ensure !== undefined) {
      return ctx.sessions.usingRuntime(address.runtime, navigation, async (signal) => {
        if (!await ensure(address.runtime, address.sessionId, signal)) throw new Error('Session is unavailable')
        return commitOpen(sessionId, signal)
      }).catch((error: unknown) => {
        if (!navigation.aborted) throw error
      })
    }
    return commitOpen(sessionId, navigation)
  }
  const commitOpen = async (sessionId: SessionId, navigation: AbortSignal, onCommitted?: () => void): Promise<void> => {
    await commitSessionNavigation(ctx.sessions, sessionId, navigation, () => {
      if (ctx.sessions.list.getSnapshot().archivedById[sessionId] !== undefined
        || ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId)) throw new Error('Session was archived during navigation')
      // A single-mode open must not materialize a workbench pane: on an empty
      // pane list `replaceActive` falls back to `add`, which switches the
      // viewport into workbench mode and collapses the session list. Route
      // through the active pane only while the workbench is actually engaged.
      if (viewport?.snapshot.getSnapshot().mode === 'workbench' && !viewport.replaceActive(sessionId).ok) {
        throw new Error(ctx.locale.bind(NS)('navigation.unavailable'))
      }
      ctx.sessions.open(sessionId)
      onCommitted?.()
      // Opening a Session always reveals its Conversation, including the
      // no-op reselection of the current Session from another main panel.
      ctx.layout.selectPanel(null)
    })
  }
  const withSessionTarget = async <T>(sessionId: SessionId, operation: () => Promise<T>): Promise<T> => {
    const address = parseClientSessionKey(sessionId)
    if (address === undefined || ctx.sessions.usingRuntime === undefined) return operation()
    return ctx.sessions.usingRuntime(address.runtime, lifetime.signal, async (signal) => {
      if (ctx.sessions.runtimeIdentityFor?.(sessionId) === undefined
        && !await ctx.sessions.ensureSession?.(address.runtime, address.sessionId, signal)) throw new Error(ctx.locale.bind(NS)('navigation.unavailable'))
      return operation()
    })
  }
  // Fork resolves only after the child opens so callers can classify the
  // host's fork refusal; the pointer menu swallows it, the command reports it.
  const forkSession = (sessionId: SessionId, onCreated?: (childId: SessionId) => void): Promise<SessionId> => {
    const navigation = AbortSignal.any([ctx.sessions.beginNavigation(), lifetime.signal])
    let retryTitle: string | undefined
    return withSessionTarget(sessionId, () => ctx.sessions.fork({
      sessionId, increaseTitle: true,
      onRenameFailure: (title) => { retryTitle = title },
    })).then(async (childId) => {
      onCreated?.(childId)
      if (!lifetime.signal.aborted && viewInstance.getSnapshot().orderBy === 'manual') saveOrder(sessionId, childId)
      await openSession(childId, navigation)
      if (retryTitle !== undefined && !navigation.aborted) requestSessionRename(childId, retryTitle)
      return childId
    })
  }
  // One viewing-store instance, created here: the browser declares the
  // handle, the pin callback fronts the same instance's saved orders, and
  // the row toast reads the archived filter off it.
  const viewHandle = createWorkspaceViewStore()
  const viewInstance = viewHandle.create()
  const saveOrder = (sessionId: SessionId, childId?: SessionId) => {
    const { items, pinnedSessionIds, archivedSessionIds, computerGroups, workspaceRuntimeIds } = ctx.workspaces.list.getSnapshot()
    const sessions = ctx.sessions.list.getSnapshot()
    const runtimeId = computerGroups === undefined ? undefined
      : ctx.sessions.runtimeIdentityFor?.(sessionId)?.runtimeId ?? sessions.byId[sessionId]?.runtime?.runtimeId
    if (computerGroups !== undefined && runtimeId === undefined) return
    const owned = runtimeId === undefined ? items : items.filter(item => workspaceRuntimeIds?.[item.workspaceId] === runtimeId)
    const keys = pinOrderAccounts(owned, sessionId, runtimeId)
    const source = pinOrderSource(owned, sessions, { pinnedSessionIds, archivedSessionIds }, runtimeId)
    if (childId === undefined) viewInstance.actions.pinSessionOrder(sessionId, keys, source)
    else viewInstance.actions.placeForkOrder(childId, sessionId, keys, source)
  }
  const viewStore: typeof viewHandle = { ...viewHandle, create: () => viewInstance }

  const rowToast = createSnapshotStore<RowToastState | null>(null)
  let toastSeq = 0
  const notify = (toast: RowToast): void => { rowToast.set({ ...toast, seq: ++toastSeq }) }
  // Error classes do not cross plugin bundle boundaries; read the wire code
  // structurally so the notice keeps the stable `code: message` form.
  const createFailureMessage = (reason: unknown): string => {
    if (reason instanceof Error) {
      const rpc = 'rpcError' in reason ? reason.rpcError : undefined
      if (typeof rpc === 'object' && rpc !== null && 'code' in rpc && typeof rpc.code === 'string') {
        const message = 'message' in rpc && typeof rpc.message === 'string' ? rpc.message : reason.message
        return `${rpc.code}: ${message}`
      }
      return reason.message
    }
    return String(reason)
  }
  const startRuntimeSession = async (
    target: SessionRuntimeTarget,
    workspaceId?: WorkspaceId,
    signal?: AbortSignal,
    prompt?: string,
  ): Promise<void> => {
    const intents = ctx.get('conversationIntents')
    if (intents !== undefined && ctx.sessions.preparedOperationsAvailable?.(target)) {
      signal?.throwIfAborted()
      const create = ctx.workspaces.createRuntimeSession?.bind(ctx.workspaces)
      if (create === undefined) throw new Error('Runtime conversation creation is unavailable')
      const workspace = ctx.workspaces.list.getSnapshot().items.find(item => item.workspaceId === workspaceId)
      const pane = viewport?.snapshot.getSnapshot()
      // Keep a view-owned request mounted until commitOpen can switch panels.
      if (signal === undefined) ctx.layout.selectPanel(null)
      return beginPreparation(intents, { target, ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(pane?.mode === 'workbench' && pane.activePaneId !== undefined ? { paneId: pane.activePaneId } : {}),
        label: [workspace?.title, target.nodeName].filter(Boolean).join(' · ') }, async (intent, editing, transferred) => {
        // `editing` owns intent death; a view navigation supersede (renewal
        // re-open included) must not abort the pending create — commitOpen's
        // transfer check decides whether the intent still owns the landing.
        const navigation = AbortSignal.any([editing, lifetime.signal])
        const perform = async (active: AbortSignal): Promise<void> => {
          const id = await create(target, workspaceId, active, intent)
          active.throwIfAborted()
          await commitOpen(id, active, () => {
            const current = intents.snapshot.getSnapshot().active
            if (current?.id !== intent.id) return
            if (current.text !== '') ctx.emit('conversation/draft-initialize', { sessionId: id, prompt: current.text, clearPreviousDraft: true })
            transferred()
          })
        }
        if (ctx.sessions.usingRuntime === undefined) return perform(navigation)
        await ctx.sessions.usingRuntime(target, navigation, perform)
      }, { caller: signal, prompt })
    }
    const navigation = AbortSignal.any([ctx.sessions.beginNavigation(), lifetime.signal, ...signal === undefined ? [] : [signal]])
    const create = ctx.workspaces.createRuntimeSession?.bind(ctx.workspaces)
    if (ctx.sessions.usingRuntime === undefined || create === undefined) throw new Error('Runtime is unavailable')
    await ctx.sessions.usingRuntime(target, navigation, async (signal) => {
      const id = await create(target, workspaceId, signal)
      await commitOpen(id, signal, () => {
        if (prompt !== undefined) ctx.emit('conversation/draft-initialize', { sessionId: id, prompt })
      })
    }).catch((error: unknown) => {
      if (!navigation.aborted) throw error
    })
    if (!navigation.aborted) void ctx.workspaces.refreshPersonalDirectory?.().catch((error: unknown) => {
      console.warn('personal Workspace directory refresh failed:', error)
    })
  }
  ctx.on('workspaces/start-prepared', ({ target, workspaceId }) => {
    void startRuntimeSession(target, workspaceId).catch((reason: unknown) => { notify({ kind: 'createFailed', message: createFailureMessage(reason) }) })
    return true
  })
  const uiWorkspace: UiWorkspace = {
    openSession: (sessionId) => {
      void openSession(sessionId).catch((reason: unknown) => {
        if (reason instanceof Error && reason.name === 'AbortError') return
        console.warn('session navigation failed:', reason)
      })
    },
    startSession: (workspaceId, options) => {
      // Starting a session targets the Conversation surface — the no-workspace
      // clear and a same-session reuse emit no selection change, so the panel
      // reset cannot ride the session-list subscription `openSession` enjoys.
      ctx.layout.selectPanel(null)
      const fresh = options?.prompt === undefined && options?.clearPreviousDraft !== true
      const destination = fresh ? ctx.workspaces.newSessionDestination?.(workspaceId) : undefined
      if (destination?.target !== undefined && ctx.sessions.preparedOperationsAvailable?.(destination.target) === true) {
        void startRuntimeSession(destination.target, destination.workspaceId).catch((reason: unknown) => {
          notify({ kind: 'createFailed', message: createFailureMessage(reason) })
        })
        return
      }
      ctx.get('conversationIntents')?.hide()
      ctx.workspaces.startSession(workspaceId, {
        ...options,
        onFailure: (reason) => {
          notify({ kind: 'createFailed', message: createFailureMessage(reason) })
        },
      })
    },
    startRuntimeSession,
    forkSession,
    archiveSession: (sessionId, options) => withSessionTarget(sessionId, () => ctx.workspaces.archiveSession(sessionId, options)),
    unarchiveSession: sessionId => withSessionTarget(sessionId, () => ctx.workspaces.unarchiveSession(sessionId)),
    pinSession: async (sessionId) => {
      await withSessionTarget(sessionId, () => ctx.workspaces.pinSession(sessionId))
      if (lifetime.signal.aborted) return
      saveOrder(sessionId)
    },
    unpinSession: sessionId => withSessionTarget(sessionId, () => ctx.workspaces.unpinSession(sessionId)),
  }
  ctx.effect(() => ctx.reflect.provide('uiWorkspace', uiWorkspace), 'ui-workspace: navigation service')
  const shortcutControls = createWorkspaceShortcutControls()
  // Registry-global sets as Sets, rebuilt only when the Workspace snapshot changes.
  const pinnedSet = derive(ctx.workspaces.list, snapshot => new Set<SessionId>(snapshot.pinnedSessionIds))
  // The Session list's archived partition merges every pooled runtime's set;
  // the Workspace mirror covers a non-pooled runtime whose sessions list keeps
  // archived rows unpartitioned. The union of both marks membership.
  const archivedSet = derivePair(ctx.sessions.list, ctx.workspaces.list, (sessions, workspaces) => new Set<SessionId>([
    ...(Object.keys(sessions.archivedById) as SessionId[]),
    ...workspaces.archivedSessionIds,
  ]))
  // Plugin-private facts the row actions and their overlay surfaces share:
  // the pending rename request, the pending stop-and-archive confirmation,
  // and the notice on display. Each business writes through its own injected
  // callback and the surface reads through its bound hook.
  const renameRequest = derive(shortcutControls.state, state => state.renameTarget)
  const archiveRequest = createSnapshotStore<SessionArchiveConfirmRequest | null>(null)
  let archiveRequestId = 0
  let latestArchiveRefusal = 0
  const pendingArchives = new Map<number, SessionId>()
  const requestSessionRename = shortcutControls.rename
  const retireArchiveRequests = (sessionId: SessionId, through: number): void => {
    for (const [requestId, target] of pendingArchives) {
      if (target === sessionId && requestId <= through) pendingArchives.delete(requestId)
    }
    const prompt = archiveRequest.getSnapshot()
    if (prompt?.sessionId === sessionId && prompt.requestId <= through) archiveRequest.set(null)
  }
  const restoreArchivedSession = async (sessionId: SessionId): Promise<void> => {
    try {
      await uiWorkspace.unarchiveSession(sessionId)
    } catch (reason) {
      if (lifetime.signal.aborted) return
      console.warn('session unarchive rejected:', reason)
      notify({ kind: 'unarchiveFailed' })
    }
  }
  const unarchiveSession = (sessionId: SessionId): void => { void restoreArchivedSession(sessionId) }
  const renameSession: SessionRenameDialogInjected['renameSession'] = async (sessionId, title) => {
    await withSessionTarget(sessionId, () => ctx.sessions.using(sessionId, { source: 'controllerOperation' }, async (reference) => {
      const result = await reference.binding.session.rename(title)
      if (!result.ok) throw new Error(result.error.message)
    }))
  }
  const pinInjected = (): PinSessionInjected => ({
    hooks: { pinned: pinnedSet, archived: archivedSet },
    // Pin failures surface as a notice: nothing else on the surface moves, so
    // a silent failure would read as a dead action.
    pinSession: (sessionId) => {
      uiWorkspace.pinSession(sessionId).catch(() => { notify({ kind: 'pinFailed' }) })
    },
    unpinSession: (sessionId) => {
      uiWorkspace.unpinSession(sessionId).catch(() => { notify({ kind: 'unpinFailed' }) })
    },
  })
  const archiveInjected = (): ArchiveSessionInjected => ({
    hooks: { archived: archivedSet },
    // Archive preserves the log and the account position, so a quiet Session
    // needs no confirmation; the notice offers undo and the archived filter.
    // The Host's refusal for running work is the one case that asks first:
    // the confirmation names that work and offers to stop it.
    archiveSession: (sessionId) => {
      const requestId = ++archiveRequestId
      pendingArchives.set(requestId, sessionId)
      uiWorkspace.archiveSession(sessionId).then(() => {
        if (lifetime.signal.aborted || !pendingArchives.has(requestId)) return
        retireArchiveRequests(sessionId, requestId)
        notify({ kind: 'archived', sessionId })
      }).catch((reason: unknown) => {
        if (lifetime.signal.aborted || !pendingArchives.has(requestId)) return
        const activity = activeSessionRefusal(reason)
        if (activity === undefined) {
          console.warn('session archive rejected:', reason)
          notify({ kind: 'archiveFailed' })
          return
        }
        if (requestId < latestArchiveRefusal) return
        latestArchiveRefusal = requestId
        const list = ctx.sessions.list.getSnapshot()
        const session = list.byId[sessionId] ?? list.archivedById[sessionId]
        const displayTitle = session?.title?.trim() || workspaceLabel(session?.cwd) || sessionId
        archiveRequest.set({ requestId, sessionId, displayTitle, activity })
      }).finally(() => { pendingArchives.delete(requestId) })
    },
    unarchiveSession,
  })
  installWorkspaceShortcuts(ctx, uiWorkspace, shortcutControls, archiveInjected().archiveSession)
  const archiveConfirmInjected = (): SessionArchiveConfirmInjected => ({
    hooks: { archiveRequest },
    settleSessionArchive: (requestId) => {
      if (archiveRequest.getSnapshot()?.requestId === requestId) archiveRequest.set(null)
    },
    stopAndArchiveSession: async (sessionId) => {
      await uiWorkspace.archiveSession(sessionId, { stopActivity: true })
      if (lifetime.signal.aborted) return
      retireArchiveRequests(sessionId, archiveRequestId)
      notify({ kind: 'stoppedAndArchived', sessionId })
    },
  })
  const forkInjected = (): ForkSessionInjected => ({
    forkSession: (sessionId) => {
      void uiWorkspace.forkSession(sessionId).catch((error: unknown) => { reportForkFailure(shortcutControls, error) })
    },
  })
  const readingInjected = (): ReadingSessionInjected => ({
    hooks: { reading: ctx.sessions.list, archived: archivedSet },
    markUnread: (id, unread) => { ctx.sessions.markUnread?.(id, unread) },
  })
  const sessionIdInjected = (): SessionIdInjected => ({
    copySessionId: async (sessionId) => {
      const copied = await writeClipboard(sessionId)
      notify({ kind: copied ? 'sessionIdCopied' : 'sessionIdCopyFailed' })
    },
  })
  const renameInjected = (): RenameSessionInjected => ({ requestSessionRename })
  const renameDialogInjected = (): SessionRenameDialogInjected => ({
    hooks: { renameRequest },
    settleSessionRename: shortcutControls.closeRename,
    renameSession,
  })
  const rowToastInjected = (): RowToastInjected => ({
    hooks: { toast: rowToast },
    dismissToast: () => { rowToast.set(null) },
    undoArchive: unarchiveSession,
    showArchived: () => { viewInstance.actions.setArchivedFilter('show') },
  })

  const browserInjected = (): WorkspaceBrowserInjected => ({
    // Explicit group actions keep their target; unscoped New Session inherits
    // the current Session Workspace before the recent-Workspace fallback.
    startSession: (workspaceId) => { uiWorkspace.startSession(workspaceId) },
    open: openSession,
    prefetch: (sessionId) => { ctx.sessions.prefetch?.(sessionId) },
    retryLists: () => {
      const sessions = ctx.sessions.currentScopeList ?? ctx.sessions.list
      if (sessions.getSnapshot().state === 'error') void ctx.sessions.refresh()
      if (ctx.workspaces.list.getSnapshot().state === 'error') void ctx.workspaces.refresh()
    },
    searchSessions,
    searchResultLimit: ctx.sessions.searchResultLimit,
    requestSessionRename,
    notifyArchivedNotOpenable: () => { notify({ kind: 'archivedNotOpenable' }) },
    renameWorkspace: async (workspaceId, title) => { await ctx.workspaces.rename(workspaceId, title) },
    deleteWorkspace: async (workspaceId) => { await ctx.workspaces.delete(workspaceId) },
    trackDrag,
    archiveIdle: workspaceId => archiveIdle(workspaceId, {
      workspaces: () => ctx.workspaces.list.getSnapshot(),
      sessions: () => ctx.sessions.list.getSnapshot(),
      drafts: () => inputDraftSessions.getSnapshot(),
      archive: id => uiWorkspace.archiveSession(id),
      signal: lifetime.signal,
    }),
    insertWorkspaceBefore: async (workspaceId, beforeWorkspaceId) => {
      await ctx.workspaces.insertBefore(workspaceId, beforeWorkspaceId)
    },
    unarchiveSession: restoreArchivedSession,
    insertSessionBefore: async (workspaceId, sessionId, beforeSessionId) => {
      await ctx.workspaces.insertSessionBefore(workspaceId, sessionId, beforeSessionId)
    },
    createWorkspace: input => ctx.workspaces.create(input),
    listDirectory: (path, signal, target) => ctx.workspaces.listDirectory(path, signal, target),
    requestSearch: shortcutControls.search,
    requestAddWorkspace: shortcutControls.add,
    closeAddWorkspace: shortcutControls.closeAdd,
    setDirectoryBusy: shortcutControls.directoryBusy,
    dismissForkError: shortcutControls.dismissForkError,
    computerPageConcurrency: Math.max(1, Math.floor((connection.entryRequestLimit ?? 1) / 2)),
    refreshComputers: () => ctx.workspaces.refreshPersonalDirectory?.() ?? Promise.resolve(),
    ...(ctx.workspaces.loadPersonalRows === undefined ? {} : { loadComputerRows: ctx.workspaces.loadPersonalRows }),
    ...(ctx.workspaces.loadMoreComputers === undefined ? {} : { loadMoreComputers: ctx.workspaces.loadMoreComputers }),
    startRuntimeSession,
    hooks: {
      directoryFlow: browserFlowSource,
      hostDescription,
      viewport: viewport?.snapshot ?? { getSnapshot: () => ({ mode: 'single', paneIds: [], paneRatios: [], collapsedIds: [] }), subscribe: () => () => {} },
      currentSessions: ctx.sessions.currentScopeList ?? ctx.sessions.list,
      inputDraftSessions,
      workspaceShortcuts: shortcutControls.state,
      shortcuts: ctx.shortcuts.catalog,
    },
  })
  const pickerInjected = (): WorkspacePickerInjected => ({
    createWorkspace: input => ctx.workspaces.create(input),
    listDirectory: (path, signal, target) => ctx.workspaces.listDirectory(path, signal, target),
    hooks: { directoryFlow: pickerFlowSource },
  })
  // Each registration declares its directory-flow child in the same call;
  // slot injection follows both the owner and declaration HMR lifetimes.
  ctx.slots.inject('sidebar.workspaces', () => ctx.slots.register(
    {
      name: 'sidebar.workspaces',
      children: {
        'sidebar.workspaces.directoryFlow': { kind: 'single', scope: 'root' },
        'sidebar.workspaces.workbench': { kind: 'single', scope: 'root' },
        'sidebar.workspaces.session.menu.item': {
          kind: 'list', scope: 'root',
          inject: { hooks: { menuOpenState: menuOpenStateFactory, shortcuts: ctx.shortcuts.catalog } },
        },
        'sidebar.workspaces.session.row.action': { kind: 'list', scope: 'root' },
        'sidebar.session.row.leading': { kind: 'list', scope: 'root' },
        'sidebar.session.row.trailing': { kind: 'list', scope: 'root' },
        'sidebar.session.row.hover': { kind: 'list', scope: 'root' },
      },
      store: viewStore,
      inject: browserInjected,
      locale: NS,
    },
    WorkspaceBrowser,
  ))
  ctx.slots.inject('sidebar.workspaces.session.menu.item', function* () {
    yield ctx.slots.register(
      {
        name: 'sidebar.workspaces.session.menu.item', id: 'pin', order: 100, locale: NS,
        inject: pinInjected,
      },
      PinSessionMenuItem,
    )
    yield ctx.slots.register(
      {
        name: 'sidebar.workspaces.session.menu.item', id: 'rename', order: 200, locale: NS,
        inject: renameInjected,
      },
      RenameSessionMenuItem,
    )
    yield ctx.slots.register(
      {
        name: 'sidebar.workspaces.session.menu.item', id: 'fork', order: 300, locale: NS,
        inject: forkInjected,
      },
      ForkSessionMenuItem,
    )
    if (ctx.sessions.markUnread !== undefined) yield ctx.slots.register(
      {
        name: 'sidebar.workspaces.session.menu.item', id: 'reading', order: 350, locale: NS,
        inject: readingInjected,
      },
      ReadingSessionMenuItem,
    )
    yield ctx.slots.register(
      {
        name: 'sidebar.workspaces.session.menu.item', id: 'archive', order: 400, locale: NS,
        inject: archiveInjected,
      },
      ArchiveSessionMenuItem,
    )
    yield ctx.slots.register(
      {
        name: 'sidebar.workspaces.session.menu.item', id: 'session-id', order: 450, locale: NS,
        inject: sessionIdInjected,
      },
      SessionIdMenuItem,
    )
  })
  ctx.slots.inject('sidebar.workspaces.session.row.action', function* () {
    yield ctx.slots.register(
      {
        name: 'sidebar.workspaces.session.row.action', id: 'archive', order: 100, locale: NS,
        inject: archiveInjected,
      },
      ArchiveSessionRowButton,
    )
    yield ctx.slots.register(
      {
        name: 'sidebar.workspaces.session.row.action', id: 'pin', order: 200, locale: NS,
        inject: pinInjected,
      },
      PinSessionRowButton,
    )
  })
  ctx.slots.inject('shell.overlay', function* () {
    yield ctx.slots.register(
      {
        name: 'shell.overlay', id: 'workspace.session-rename', locale: NS, inject: renameDialogInjected,
      },
      SessionRenameDialog,
    )
    yield ctx.slots.register(
      {
        name: 'shell.overlay', id: 'workspace.session-archive', locale: NS, inject: archiveConfirmInjected,
      },
      SessionArchiveConfirmDialog,
    )
    yield ctx.slots.register(
      {
        name: 'shell.overlay', id: 'workspace.session-drop', locale: NS,
        inject: () => ({
          hooks: { sessionDrag },
          openAside: (id: SessionId) => {
            const source = ctx.bail('workspace/take-session', id)
            if (source !== undefined) ctx.bail('workspace/open-session-aside', source)
          },
        }),
      },
      SessionDropZone,
    )
    // The toast shares the browser's viewing store: it reads the archived
    // filter to drop the archived notice's filter action once rows are visible.
    yield ctx.slots.register(
      {
        name: 'shell.overlay', id: 'workspace.row-toast', locale: NS, store: viewStore, inject: rowToastInjected,
      },
      RowActionToast,
    )
  })
  ctx.slots.inject('conversation.hero.workspace', () => ctx.slots.register(
    {
      name: 'conversation.hero.workspace',
      children: { 'conversation.hero.workspace.directoryFlow': { kind: 'single', scope: 'root' } },
      inject: pickerInjected,
      locale: NS,
    },
    WorkspacePicker,
  ))
}

/**
 * The activity a Host `session-active` refusal reported, or nothing for any
 * other failure. The class identity check goes by name: client plugin
 * bundles do not share error-class identity.
 */
function activeSessionRefusal(reason: unknown): readonly SessionActivity[] | undefined {
  if (!(reason instanceof Error) || reason.name !== 'WorkspaceArchiveError') return undefined
  const { rpcError } = reason as WorkspaceArchiveError
  return rpcError.code === 'session-active' ? rpcError.details.activity : undefined
}
