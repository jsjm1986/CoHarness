/** Workspace command registration and browser-owned opening requests. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { ClientContext, SnapshotStore, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { ShortcutCommand, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'

import type { SessionRenameTarget } from './contract/slots.ts'

/** Transient requests consumed by the existing workspace browser. */
export interface WorkspaceShortcutState {
  readonly searchRequest: number
  readonly addRequested: boolean
  readonly directoryBusy: boolean
  readonly renameTarget: SessionRenameTarget | null
  readonly forkError: { readonly reason: 'unavailable' | 'failed'; readonly seq: number } | null
}

interface WorkspaceShortcutControls {
  state: SnapshotStore<WorkspaceShortcutState>
  search: () => void
  add: () => void
  closeAdd: () => void
  directoryBusy: (busy: boolean) => void
  rename: (sessionId: SessionId, currentTitle: string) => void
  closeRename: (requestId: number) => void
  forkFailed: (reason: 'unavailable' | 'failed') => void
  dismissForkError: () => void
}

/**
 * Create the private browser request source shared by commands and controls.
 * @returns observable state and its complete mutation callbacks.
 */
export function createWorkspaceShortcutControls(): WorkspaceShortcutControls {
  const state = createSnapshotStore<WorkspaceShortcutState>({
    searchRequest: 0, addRequested: false, directoryBusy: false, renameTarget: null, forkError: null,
  })
  let forkErrorSeq = 0
  let renameRequestId = 0
  return {
    state,
    search: () => { state.set({ ...state.getSnapshot(), searchRequest: state.getSnapshot().searchRequest + 1 }) },
    add: () => { state.set(state.getSnapshot().directoryBusy ? state.getSnapshot() : { ...state.getSnapshot(), addRequested: true }) },
    closeAdd: () => { state.set({ ...state.getSnapshot(), addRequested: false }) },
    directoryBusy: (busy: boolean) => { state.set({ ...state.getSnapshot(), directoryBusy: busy }) },
    rename: (sessionId: SessionId, currentTitle: string) => {
      state.set({ ...state.getSnapshot(), renameTarget: { requestId: ++renameRequestId, sessionId, currentTitle } })
    },
    closeRename: (requestId) => {
      const current = state.getSnapshot()
      if (current.renameTarget?.requestId === requestId) state.set({ ...current, renameTarget: null })
    },
    forkFailed: (reason) => {
      forkErrorSeq += 1
      state.set({ ...state.getSnapshot(), forkError: { reason, seq: forkErrorSeq } })
    },
    dismissForkError: () => { state.set({ ...state.getSnapshot(), forkError: null }) },
  }
}

/**
 * Show the same fork failure from a row menu or the keyboard shortcut.
 * @param controls - workspace notice callbacks.
 * @param error - rejection from the navigation service.
 */
export function reportForkFailure(controls: WorkspaceShortcutControls, error: unknown): void {
  // Client plugin bundles do not share error-class identity.
  const unavailable = error instanceof Error && error.name === 'SessionForkError'
    && (error as Error & { rpcError?: { code: string } }).rpcError?.code === 'fork-unavailable'
  controls.forkFailed(unavailable ? 'unavailable' : 'failed')
  if (!unavailable) console.warn('session fork rejected:', error)
}

/**
 * Register navigation commands against the existing workspace owner.
 * @param ctx - plugin context with the shortcut, slot, session, and locale services.
 * @param navigation - session creation and forking from the pointer controls' navigation path.
 * @param controls - browser-owned opening requests.
 * @param archiveSession - shared archive action, including running-work confirmation and notices.
 */
export function installWorkspaceShortcuts(
  ctx: ClientContext,
  navigation: { startSession: () => void; forkSession: (sessionId: SessionId) => Promise<unknown> },
  controls: ReturnType<typeof createWorkspaceShortcutControls>,
  archiveSession: (sessionId: SessionId) => void,
): void {
  const t = ctx.locale.bind('workspace')
  const current = () => {
    const list = ctx.sessions.list.getSnapshot()
    return list.current === undefined ? undefined : list.byId[list.current]
  }
  const addReason = () => ctx.slots.entries('sidebar.workspaces.directoryFlow').length === 0
    ? t('shortcut.noPicker')
    : controls.state.getSnapshot().directoryBusy ? t('shortcut.directoryBusy') : null
  const register = (id: string, label: () => string, aliases: string[], code: string,
    modifiers: ('primary' | 'alt' | 'shift')[], webModifiers: ('primary' | 'alt' | 'shift')[], resolve: ShortcutCommand['resolve']): void => {
    ctx.effect(() => ctx.shortcuts.register({
      id: id as ShortcutCommandId, label, aliases, defaults: {
        'desktop:macos': { code, modifiers }, 'desktop:windows': { code, modifiers }, 'desktop:linux': { code, modifiers },
        'web:macos': { code, modifiers: webModifiers }, 'web:windows': { code, modifiers: webModifiers },
      },
      regions: ['page', 'editable'], modals: [], resolve,
    }), `ui-workspace: ${id}`)
  }
  register('session.new', () => t('session.new'), ['new session', 'new chat'], 'KeyN', ['primary'], ['primary', 'alt'],
    () => ({ status: 'handled', run: () => { navigation.startSession() } }))
  register('session.search', () => t('search.sessions.aria'), ['search sessions'], 'KeyK', ['primary'], ['primary', 'alt'],
    () => ({ status: 'handled', run: controls.search }))
  register('workspace.add', () => t('workspace.add'), ['add workspace', 'open folder'], 'KeyO', ['primary'], ['primary', 'alt'],
    () => {
      const reason = addReason()
      return reason === null ? { status: 'handled', run: controls.add } : { status: 'blocked', reason }
    })
  register('session.rename', () => t('rename.session.title'), ['rename session'], 'KeyR', ['primary', 'alt'], ['primary', 'alt', 'shift'], () => {
    const target = current()
    if (target === undefined) return { status: 'blocked', reason: t('shortcut.noSession') }
    if (target.blank) return { status: 'blocked', reason: t('shortcut.blankSession') }
    return { status: 'handled', run: () => { controls.rename(target.id, target.title?.trim() ?? '') } }
  })
  register('session.fork', () => t('menu.fork'), ['fork session'], 'KeyF', ['primary', 'alt'], ['primary', 'shift'], () => {
    const target = current()
    if (target === undefined) return { status: 'blocked', reason: t('shortcut.noSession') }
    if (target.blank) return { status: 'blocked', reason: t('shortcut.noCompletedTurn') }
    return { status: 'handled', run: () => {
      void navigation.forkSession(target.id).catch((error: unknown) => { reportForkFailure(controls, error) })
    } }
  })
  register('session.archive', () => t('menu.archiveSession'), ['archive session'], 'KeyA', ['primary', 'shift'], ['primary', 'alt'], () => {
    const target = current()
    if (target === undefined) return { status: 'blocked', reason: t('shortcut.noSession') }
    if (target.blank) return { status: 'blocked', reason: t('shortcut.blankSession') }
    return { status: 'handled', run: () => { archiveSession(target.id) } }
  })
}
