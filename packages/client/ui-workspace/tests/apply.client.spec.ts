import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import {
  NavigationController, SlotRegistry, WorkspaceArchiveError, clientSessionKey, createSnapshotStore,
  type AddPaneResult, type SessionId, type SessionListState, type SessionSummary,
  type WorkspaceId, type WorkspaceView,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceListState } from '@deepseek-ai/dsh-client-runtime/client'
import { ConversationIntents } from '@deepseek-ai/dsh-client-runtime/src/client/conversation-intents.ts'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { WorkspaceBrowserInjected, WorkspacePickerInjected } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots'
import {
  type ArchiveSessionInjected, type ForkSessionInjected, menuOpenStateFactory, type PinSessionInjected,
  type RenameSessionInjected, type RowToastInjected, type SessionArchiveConfirmInjected, type SessionRenameDialogInjected,
  type WorkspaceViewStoreHandle,
} from '../src/client/contract/slots.ts'
import { WorkspaceBrowser } from '../src/client/WorkspaceBrowser.tsx'
import { ArchiveSessionMenuItem, ArchiveSessionRowButton, SessionArchiveConfirmDialog } from '../src/client/session-actions/ArchiveSession.tsx'
import { ForkSessionMenuItem } from '../src/client/session-actions/ForkSession.tsx'
import { PinSessionMenuItem, PinSessionRowButton } from '../src/client/session-actions/PinSession.tsx'
import { RenameSessionMenuItem, SessionRenameDialog } from '../src/client/session-actions/RenameSession.tsx'
import { SessionDropZone } from '../src/client/SessionDropZone.tsx'
import { RowActionToast } from '../src/client/session-actions/RowActionToast.tsx'
import { SessionIdMenuItem } from '../src/client/session-actions/SessionId.tsx'
import { WorkspacePicker } from '../src/client/WorkspacePicker.tsx'
import { FLAT_SESSION_ORDER_KEY } from '../src/client/stores.ts'
import { runtimeAccountKey } from '../src/client/pin-order.ts'
import { UNGROUPED_KEY } from '../src/client/tree.ts'
import { apply as nodeApply } from '../src/index.ts'

const sid = (id: string) => id as SessionId
const summary = (id: string, updatedAt: number, extra: Partial<SessionSummary> = {}): SessionSummary => ({
  id: sid(id), displayTitle: id, running: false, blank: false, updatedAt, ...extra,
})
const sessionState = (items: readonly SessionSummary[], archived: readonly SessionSummary[] = []): SessionListState => ({
  ids: items.map(item => item.id),
  byId: Object.fromEntries(items.map(item => [item.id, item])),
  archivedById: Object.fromEntries(archived.map(item => [item.id, item])),
  current: undefined,
  phase: 'ready',
  state: 'idle', error: null,
  subagentsByParent: {},
  jobsBySession: {},
  observedJobs: {},
  currentAddress: undefined,
})
const workspace = (id: string, sessionIds: readonly string[]): WorkspaceView => ({
  workspaceId: id as WorkspaceId, path: `/projects/${id}`, title: id,
  sessionIds: sessionIds.map(sid), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
})
const workspaceState = (
  items: readonly WorkspaceView[],
  archivedSessionIds: readonly SessionId[] = [],
  pinnedSessionIds: readonly SessionId[] = [],
): WorkspaceListState => ({
  items, archivedSessionIds, pinnedSessionIds, state: 'idle', phase: 'ready', error: null, baselinesReady: true,
  recentWorkspaceId: items[0]?.workspaceId,
})

async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const create = vi.fn(async (input: { name: string } | { path: string }) => ({
    workspaceId: 'ws-new' as never,
    path: 'name' in input ? `/projects/${input.name}` : input.path,
    title: 'new', sessionIds: [], createdAt: '0', updatedAt: '0',
  }))
  const startSession = vi.fn()
  const createRuntimeSession = vi.fn(async (_target: unknown, _workspaceId: WorkspaceId | undefined, _signal: AbortSignal) => sid('computer-conversation'))
  const refreshPersonalDirectory = vi.fn(async () => {})
  const usingRuntime = vi.fn(async (
    _target: unknown, signal: AbortSignal, operation: (active: AbortSignal) => Promise<void>,
  ) => operation(signal))
  const rename = vi.fn(async () => ({}))
  const insertSessionBefore = vi.fn(async () => ({}))
  const navigation = new NavigationController()
  ctx.effect(() => () => { navigation.dispose() })
  const beginNavigation = () => navigation.begin()
  const open = vi.fn()
  const selectPanel = vi.fn()
  const search = vi.fn(async () => ({
    ok: true as const,
    value: { items: [{ sessionId: 'session' as never, snippet: 'match' }], hasMore: false },
  }))
  const renameSession = vi.fn(async (title: string) => ({ ok: true, value: { title, seq: 1 } }))
  const binding = vi.fn((_id: string) => ({ session: { rename: renameSession } }))
  const retain = vi.fn((target: string) => {
    const resolved = binding(target)
    const release = vi.fn()
    return {
      sessionId: sid(target),
      binding: resolved,
      ready: Promise.resolve({
        ...resolved,
        session: { ...resolved.session, getSnapshot: () => ({ openState: 'open', openError: null }) },
      }),
      release,
      [Symbol.dispose]: release,
    }
  })
  const using = vi.fn(async (
    target: string,
    _options: unknown,
    operation: (reference: ReturnType<typeof retain>) => unknown,
  ) => await operation(retain(target)))
  const fork = vi.fn(async () => sid('forked'))
  const ensureSession = vi.fn(async () => true)
  const archiveSession = vi.fn(async () => undefined)
  const unarchiveSession = vi.fn(async () => undefined)
  const pinSession = vi.fn(async () => undefined)
  const unpinSession = vi.fn(async () => undefined)
  // The Host snapshots the injected hooks derive from and a pin's order write
  // reads at completion; a test replaces them whole, so an unchanged snapshot
  // keeps its identity between reads.
  let workspaceSnapshot = workspaceState([])
  let sessionSnapshot = sessionState([])
  let currentScopeSnapshot: SessionListState | undefined
  const refreshSessions = vi.fn(async () => {})
  const refreshWorkspaces = vi.fn(async () => {})
  const subscribe = () => () => {}
  const workspacesSubscribe = vi.fn(subscribe)
  ctx.provide('workspaces', {
    list: { getSnapshot: () => workspaceSnapshot, subscribe: workspacesSubscribe },
    refresh: refreshWorkspaces,
    create,
    startSession,
    createRuntimeSession,
    refreshPersonalDirectory,
    rename,
    delete: vi.fn(async () => undefined),
    insertBefore: vi.fn(async () => undefined),
    archiveSession,
    unarchiveSession,
    pinSession,
    unpinSession,
    insertSessionBefore,
    listDirectory: vi.fn(async () => ({ entries: [], ancestors: [] })),
  } as never)
  ctx.provide('sessions', {
    retainInfo: () => createSnapshotStore({ referenceCount: 0, retainedBy: {} }),
    list: { getSnapshot: () => sessionSnapshot, subscribe },
    currentScopeList: { getSnapshot: () => currentScopeSnapshot ?? sessionSnapshot, subscribe },
    runtimeIdentityFor: (id: SessionId) => sessionSnapshot.byId[id]?.runtime,
    refresh: refreshSessions,
    beginNavigation,
    open,
    retain,
    using,
    usingRuntime,
    search,
    searchResultLimit: 20,
    binding,
    subagentAddress: vi.fn(() => undefined),
    fork,
    ensureSession,
    preparedOperationsAvailable: vi.fn(() => true),
  } as never)
  const viewportState = { mode: 'single' as 'single' | 'workbench' }
  const replaceActive = vi.fn<(_id: SessionId) => AddPaneResult>(() => ({ ok: true }))
  ctx.provide('conversationViewport', {
    snapshot: {
      getSnapshot: () => ({ mode: viewportState.mode, paneIds: [], paneRatios: [], collapsedIds: [] }),
      subscribe: () => () => {},
    },
    replaceActive, setMode: vi.fn(),
  } as never)
  ctx.provide('connection', {
    hostDescription: { getSnapshot: () => undefined, subscribe: () => () => {} },
  } as never)
  ctx.provide('shortcuts', {
    register: vi.fn(() => () => {}),
    catalog: { getSnapshot: () => EMPTY_CATALOG, subscribe: () => () => {} },
  } as never)
  const locale = new LocaleRuntime(ctx)
  // These specs assert the shipped Chinese copy. There is no jsdom `window`
  // in this lane, so browser-language detection never runs and the locale
  // comes from FALLBACK_LOCALE (en): state the asserted locale explicitly.
  locale.setLocale('zh')
  ctx.provide('layout', { selectPanel } as never)
  ctx.provide('locale', locale)
  return {
    ctx, slots: ctx.get('slots') as SlotRegistry, locale, create, startSession, createRuntimeSession, refreshPersonalDirectory, usingRuntime, rename,
    insertSessionBefore, open, selectPanel, search, renameSession, binding, retain, using, fork, beginNavigation,
    archiveSession, unarchiveSession, pinSession, unpinSession, workspacesSubscribe,
    refreshSessions, refreshWorkspaces, ensureSession,
    viewportState, replaceActive,
    setWorkspaces: (snapshot: WorkspaceListState): void => { workspaceSnapshot = snapshot },
    setSessions: (snapshot: SessionListState): void => { sessionSnapshot = snapshot },
    setCurrentScopeSessions: (snapshot: SessionListState): void => { currentScopeSnapshot = snapshot },
  }
}

// A snapshot must keep one identity between changes (uSES polls it).
const EMPTY_CATALOG: readonly never[] = []

type HoleName = 'sidebar.workspaces' | 'conversation.hero.workspace' | 'shell.overlay'

const MENU_ITEM = 'sidebar.workspaces.session.menu.item'
const ROW_ACTION = 'sidebar.workspaces.session.row.action'
type RowListName = typeof MENU_ITEM | typeof ROW_ACTION | 'shell.overlay'

/** Declare any subset of the holes with a single root registration; the overlay is a list. */
function declare(slots: SlotRegistry, ...names: HoleName[]): () => void {
  const children = Object.fromEntries(names.map(name => [
    name, { kind: name === 'shell.overlay' ? 'list' : 'single', scope: 'root' },
  ]))
  return slots.register({ name: 'root', children } as never, () => null)
}

/** The one entry registered under `id` in a list. */
function entry(slots: SlotRegistry, key: RowListName, id: string): StoredEntry {
  const found = slots.entries(key).find(candidate => candidate.options.id === id)
  if (found === undefined) throw new Error(`no ${key} entry ${id}`)
  return found
}

/** An entry's injected face; the shipped factories ignore the positional store actions. */
function faceOf(registration: StoredEntry): object {
  if (registration.inject === undefined) throw new Error(`entry ${String(registration.options.id)} declares no inject face`)
  return registration.inject()
}

/** The viewing-store instance the browser's declared handle hands the renderer. */
function viewInstance(slots: SlotRegistry) {
  const browser = slots.entries('sidebar.workspaces')[0]!
  if (browser.store === undefined) throw new Error('the browser entry declares no viewing store')
  return (browser.store as WorkspaceViewStoreHandle).create()
}

/** Let the injected callbacks' Host-call chains settle: one macrotask drains every pending microtask. */
const settled = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })

describe('ui-workspace apply', () => {
  it('retries only failed lists in the authenticated current space', async () => {
    const b = await bench()
    try {
      declare(b.slots, 'sidebar.workspaces')
      await b.ctx.plugin({ inject: [...inject], apply }).await()
      const injected = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
      const failure = { code: 'internal' as const, message: 'synthetic list failure', details: {} }
      b.setSessions({ ...sessionState([]), state: 'error', error: failure })
      b.setCurrentScopeSessions(sessionState([]))
      injected.retryLists()
      expect(b.refreshSessions).not.toHaveBeenCalled()
      expect(b.refreshWorkspaces).not.toHaveBeenCalled()
      b.setCurrentScopeSessions({ ...sessionState([]), state: 'error', error: failure })
      injected.retryLists()
      expect(b.refreshSessions).toHaveBeenCalledTimes(1)
      expect(b.refreshWorkspaces).not.toHaveBeenCalled()
      b.setCurrentScopeSessions({ ...sessionState([]), state: 'loading' })
      b.setWorkspaces({ ...workspaceState([]), state: 'error', error: failure })
      injected.retryLists()
      expect(b.refreshSessions).toHaveBeenCalledTimes(1)
      expect(b.refreshWorkspaces).toHaveBeenCalledTimes(1)
      b.setCurrentScopeSessions({ ...sessionState([]), state: 'error', error: failure })
      injected.retryLists()
      expect(b.refreshSessions).toHaveBeenCalledTimes(2)
      expect(b.refreshWorkspaces).toHaveBeenCalledTimes(2)
    } finally { await b.ctx.fiber.dispose() }
  })

  it('initializes an unsent task draft after directly opening the selected Runtime session', async () => {
    const b = await bench()
    const draft = vi.fn()
    b.ctx.on('conversation/draft-initialize', draft)
    try {
      await b.ctx.plugin({ inject: [...inject], apply }).await()
      const target = { kind: 'personal' as const, runtimeId: 'computer-b' as never }
      await b.ctx.uiWorkspace.startRuntimeSession(target, undefined, undefined, 'Weekly summary')
      expect(draft).toHaveBeenCalledExactlyOnceWith({ sessionId: 'computer-conversation', prompt: 'Weekly summary' })
    } finally { await b.ctx.fiber.dispose() }
  })

  it('computer creation finishes when its conversation opens without waiting for directory metadata', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces')
    let complete!: () => void
    const directory = new Promise<void>((resolve) => { complete = resolve })
    b.refreshPersonalDirectory.mockImplementation(() => directory)
    try {
      await b.ctx.plugin({ inject: [...inject], apply }).await()
      const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
      const target = { kind: 'personal' as const, runtimeId: 'computer-b' as never }
      await browser.startRuntimeSession!(target, 'workspace-b' as WorkspaceId)
      expect(b.createRuntimeSession).toHaveBeenCalledWith(target, 'workspace-b', expect.any(AbortSignal))
      expect(b.open).toHaveBeenCalledWith('computer-conversation')
      expect(b.refreshPersonalDirectory).toHaveBeenCalledOnce()
      expect(b.usingRuntime).toHaveBeenCalledOnce()
    } finally {
      complete()
      await b.ctx.fiber.dispose()
    }
  })

  it.each(['ambient navigation', 'intent hidden', 'caller aborted', 'caller active'] as const)('waits for prepared creation with %s', async (source) => {
    const b = await bench()
    const intents = new ConversationIntents()
    b.ctx.provide('conversationIntents', intents)
    const creation = Promise.withResolvers<SessionId>()
    b.createRuntimeSession.mockReturnValue(creation.promise)
    const draft = vi.fn()
    b.ctx.on('conversation/draft-initialize', draft)
    try {
      await b.ctx.plugin({ inject: [...inject], apply }).await()
      const target = { kind: 'personal' as const, runtimeId: 'computer-b' as never }
      const caller = source.startsWith('caller') ? new AbortController() : undefined
      const settled = vi.fn()
      const running = b.ctx.uiWorkspace.startRuntimeSession(target, undefined, caller?.signal, 'initial text').finally(settled)
      const editor = intents.snapshot.getSnapshot().active!
      expect(editor.text).toBe('initial text')
      intents.edit(editor.id, 'pending draft')
      await vi.waitFor(() => { expect(b.createRuntimeSession).toHaveBeenCalledOnce() })
      const active = b.createRuntimeSession.mock.calls[0]![2]
      expect(settled).not.toHaveBeenCalled()
      if (caller !== undefined) expect(b.selectPanel).not.toHaveBeenCalled()
      if (source === 'ambient navigation') b.beginNavigation()
      if (source === 'caller aborted') caller!.abort()
      if (source === 'intent hidden') intents.hide()
      const cancelled = source === 'caller aborted' || source === 'intent hidden'
      expect(active.aborted).toBe(cancelled)
      creation.resolve(sid('new-session'))
      await running
      expect(intents.snapshot.getSnapshot().active).toBeUndefined()
      if (cancelled) {
        expect(intents.snapshot.getSnapshot().saved[0]?.text).toBe('pending draft')
        expect(b.open).not.toHaveBeenCalled()
        expect(draft).not.toHaveBeenCalled()
      } else {
        expect(b.open).toHaveBeenCalledWith('new-session')
        expect(b.selectPanel).toHaveBeenCalledWith(null)
        expect(draft).toHaveBeenCalledWith({ sessionId: 'new-session', prompt: 'pending draft', clearPreviousDraft: true })
      }
    } finally {
      creation.resolve(sid('late'))
      await b.ctx.fiber.dispose()
    }
  })

  it('reports creation failure and lets a saved draft retry independently of the previous caller', async () => {
    const b = await bench()
    const intents = new ConversationIntents()
    b.ctx.provide('conversationIntents', intents)
    const caller = new AbortController()
    const retry = Promise.withResolvers<SessionId>()
    b.createRuntimeSession.mockRejectedValueOnce(new Error('Host unavailable')).mockReturnValueOnce(retry.promise)
    try {
      await b.ctx.plugin({ inject: [...inject], apply }).await()
      const creating = b.ctx.uiWorkspace.startRuntimeSession({ kind: 'personal' }, undefined, caller.signal)
      const editor = intents.snapshot.getSnapshot().active!
      intents.edit(editor.id, 'saved text')
      await expect(creating).rejects.toThrow('Host unavailable')
      expect(intents.snapshot.getSnapshot().active).toMatchObject({ phase: 'unavailable', text: 'saved text' })
      expect(b.open).not.toHaveBeenCalled()
      intents.resume(editor.id)
      caller.abort()
      expect(b.createRuntimeSession.mock.calls[1]![2].aborted).toBe(false)
      retry.resolve(sid('retry'))
      await vi.waitFor(() => { expect(b.open).toHaveBeenCalledWith('retry') })
      expect(intents.snapshot.getSnapshot().active).toBeUndefined()
    } finally {
      retry.resolve(sid('late'))
      await b.ctx.fiber.dispose()
    }
  })

  it.each([true, false])('settles a prepared fork after opening or reporting a failed child (available = %s)', async (available) => {
    const b = await bench()
    const intents = new ConversationIntents()
    b.ctx.provide('conversationIntents', intents)
    const child = clientSessionKey({ kind: 'project', projectId: 9 }, sid('child'))
    const ready = Promise.withResolvers<boolean>()
    b.fork.mockResolvedValueOnce(child)
    b.ensureSession.mockReturnValueOnce(ready.promise)
    const appended = vi.fn(() => true as const)
    b.ctx.on('conversation/prepare-input', async () => true)
    b.ctx.on('conversation/append-input', appended)
    try {
      await b.ctx.plugin({ inject: [...inject], apply }).await()
      const created = vi.fn()
      const settled = vi.fn()
      const running = b.ctx.uiWorkspace.forkSession(sid('source'), created).finally(settled)
      await vi.waitFor(() => { expect(b.ensureSession).toHaveBeenCalledOnce() })
      expect(created).toHaveBeenCalledWith(child)
      expect(settled).not.toHaveBeenCalled()
      expect(b.open).not.toHaveBeenCalled()
      intents.edit(intents.snapshot.getSnapshot().active!.id, 'child draft')
      ready.resolve(available)
      if (available) {
        await expect(running).resolves.toBe(child)
        expect(b.open).toHaveBeenCalledWith(child)
        expect(appended).toHaveBeenCalledWith({ sessionId: child, text: 'child draft' })
        expect(intents.snapshot.getSnapshot().active).toBeUndefined()
      } else {
        await expect(running).rejects.toThrow('Session is unavailable')
        expect(b.open).not.toHaveBeenCalled()
        expect(intents.snapshot.getSnapshot().active).toMatchObject({ phase: 'unavailable', text: 'child draft' })
      }
    } finally {
      ready.resolve(true)
      await b.ctx.fiber.dispose()
    }
  })

  it('declares the services it drives', () => {
    expect(inject).toEqual(['slots', 'sessions', 'workspaces', 'locale', 'connection', 'conversationViewport', 'shortcuts', 'layout'])
  })

  it('registers browser and pickers for declarations arriving before or after apply', async () => {
    const before = await bench()
    declare(before.slots, 'sidebar.workspaces')
    await before.ctx.plugin({ inject: [...inject], apply }).await()
    expect(before.slots.entries('sidebar.workspaces')[0]!.component).toBe(WorkspaceBrowser)
    // Copy rides the standard locale seat: the entry declares the namespace
    // and apply registered both dictionaries.
    expect(before.slots.entries('sidebar.workspaces')[0]!.locale).toBe('workspace')
    expect(before.locale.bind('workspace')('session.new')).toBe('新会话')

    const after = await bench()
    await after.ctx.plugin({ inject: [...inject], apply }).await()
    declare(after.slots, 'sidebar.workspaces', 'conversation.hero.workspace', 'shell.overlay')
    await Promise.resolve()
    expect(after.slots.entries('conversation.hero.workspace')[0]!.component).toBe(WorkspacePicker)
    // The row actions follow the browser's own declaration, whenever it lands.
    expect(after.slots.entries(MENU_ITEM)).toHaveLength(5)
    expect(after.slots.entries(ROW_ACTION)).toHaveLength(2)
    expect(after.slots.entries('shell.overlay')).toHaveLength(4)
  })

  it('declares the two Session row lists and registers the shipped actions and overlay surfaces into them', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    // The menu list binds the row's open state into every entry's hook; the
    // hover-button list carries no common face.
    expect(b.slots.spec(MENU_ITEM)).toEqual({
      kind: 'list', scope: 'root', inject: { hooks: { menuOpenState: menuOpenStateFactory, shortcuts: b.ctx.shortcuts.catalog } },
    })
    expect(b.slots.spec(ROW_ACTION)).toEqual({ kind: 'list', scope: 'root' })

    const rows = (key: RowListName) => b.slots.entries(key)
      .map(registration => [registration.options.id, registration.options.order, registration.component, registration.locale])
    expect(rows(MENU_ITEM)).toEqual([
      ['pin', 100, PinSessionMenuItem, 'workspace'],
      ['rename', 200, RenameSessionMenuItem, 'workspace'],
      ['fork', 300, ForkSessionMenuItem, 'workspace'],
      ['archive', 400, ArchiveSessionMenuItem, 'workspace'],
      ['session-id', 450, SessionIdMenuItem, 'workspace'],
    ])
    expect(rows(ROW_ACTION)).toEqual([
      ['archive', 100, ArchiveSessionRowButton, 'workspace'],
      ['pin', 200, PinSessionRowButton, 'workspace'],
    ])
    expect(rows('shell.overlay')).toEqual([
      ['workspace.session-rename', undefined, SessionRenameDialog, 'workspace'],
      ['workspace.session-archive', undefined, SessionArchiveConfirmDialog, 'workspace'],
      ['workspace.session-drop', undefined, SessionDropZone, 'workspace'],
      ['workspace.row-toast', undefined, RowActionToast, 'workspace'],
    ])
    // The browser and the row toast declare the same viewing-store handle,
    // which hands out one instance: the browser's injected callbacks write
    // view state through it and the toast reads the archived filter from it.
    // The row actions and the other overlay surfaces declare none.
    const browser = b.slots.entries('sidebar.workspaces')[0]!
    expect(browser.store).toBeDefined()
    expect(viewInstance(b.slots)).toBe(viewInstance(b.slots))
    const rowToastEntry = entry(b.slots, 'shell.overlay', 'workspace.row-toast')
    expect(rowToastEntry.store).toBe(browser.store)
    for (const registration of [...b.slots.entries(MENU_ITEM), ...b.slots.entries(ROW_ACTION), ...b.slots.entries('shell.overlay')]) {
      if (registration === rowToastEntry) continue
      expect(registration.store).toBeUndefined()
    }
    // Each share raises its own notices inside its callbacks.
    for (const id of ['pin', 'archive']) {
      expect(faceOf(entry(b.slots, MENU_ITEM, id))).not.toHaveProperty('notify')
      expect(faceOf(entry(b.slots, ROW_ACTION, id))).not.toHaveProperty('notify')
    }
  })

  it('admits only a visible in-document Session drag once and suppresses a stale reorder', async () => {
    const b = await bench()
    b.setWorkspaces(workspaceState([workspace('here', ['source'])], [], []))
    b.setSessions(sessionState([summary('source', 1)], []))
    declare(b.slots, 'sidebar.workspaces')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const { trackDrag } = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    expect(b.ctx.bail('workspace/take-session', 'source')).toBeUndefined()
    trackDrag?.(sid('source'))
    expect(b.ctx.bail('workspace/take-session', 'wrong')).toBeUndefined()
    expect(b.ctx.bail('workspace/take-session', 'source')).toBe(sid('source'))
    expect(b.ctx.bail('workspace/take-session', 'source')).toBeUndefined()
    expect(trackDrag?.(undefined)).toBe(true)
    trackDrag?.(sid('source'))
    b.setSessions(sessionState([], []))
    expect(b.ctx.bail('workspace/take-session', 'source')).toBeUndefined()
  })

  it('derives the pinned Set from the Workspace snapshot and the archived Set from the Session list', async () => {
    const b = await bench()
    b.setWorkspaces(workspaceState([workspace('alpha', ['one', 'two'])], [], [sid('one')]))
    b.setSessions(sessionState([summary('one', 1)], [summary('two', 0)]))
    declare(b.slots, 'sidebar.workspaces')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const pin = faceOf(entry(b.slots, MENU_ITEM, 'pin')) as PinSessionInjected
    const pinButton = faceOf(entry(b.slots, ROW_ACTION, 'pin')) as PinSessionInjected
    const archive = faceOf(entry(b.slots, ROW_ACTION, 'archive')) as ArchiveSessionInjected
    const pinned = pin.hooks.pinned.getSnapshot()
    const archived = pin.hooks.archived.getSnapshot()
    expect(pinned).toEqual(new Set(['one']))
    expect(archived).toEqual(new Set(['two']))
    // One source per set, shared by every entry and held while the snapshot stands.
    expect(pin.hooks.pinned.getSnapshot()).toBe(pinned)
    expect(pinButton.hooks.pinned.getSnapshot()).toBe(pinned)
    expect(archive.hooks.archived.getSnapshot()).toBe(archived)
    // The pinned subscription rides the Workspace Controller's list source.
    const listener = vi.fn()
    const unsubscribe = pin.hooks.pinned.subscribe(listener)
    expect(b.workspacesSubscribe).toHaveBeenCalledWith(listener)
    unsubscribe()

    b.setWorkspaces(workspaceState([workspace('alpha', ['one', 'two'])], [], [sid('one'), sid('two')]))
    b.setSessions(sessionState([summary('one', 1), summary('two', 0)]))
    expect(pin.hooks.pinned.getSnapshot()).toEqual(new Set(['one', 'two']))
    expect(pin.hooks.pinned.getSnapshot()).not.toBe(pinned)
    expect(archive.hooks.archived.getSnapshot()).toEqual(new Set())
  })

  it('pins through the navigation service, which fronts the Session in its group and the flat list of the browser view', async () => {
    const b = await bench()
    b.setWorkspaces(workspaceState([workspace('alpha', ['one', 'two', 'three'])]))
    b.setSessions(sessionState([summary('one', 3), summary('two', 2), summary('three', 1)]))
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const view = viewInstance(b.slots)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    expect(view.getSnapshot().sessionOrderByAccount).toEqual({})

    const pin = faceOf(entry(b.slots, MENU_ITEM, 'pin')) as PinSessionInjected
    pin.pinSession(sid('three'))
    expect(b.pinSession).toHaveBeenCalledWith('three')
    await vi.waitFor(() => {
      expect(view.getSnapshot().sessionOrderByAccount).toEqual({
        alpha: ['three', 'one', 'two'],
        [UNGROUPED_KEY]: [],
        [FLAT_SESSION_ORDER_KEY]: ['three', 'one', 'two'],
      })
    })
    // The saved positions lead without leaving Last updated, and a successful pin raises no notice.
    expect(view.getSnapshot().orderBy).toBe('updated')
    expect(toast.hooks.toast.getSnapshot()).toBeNull()

    // The hover button's face is the same behavior.
    const pinButton = faceOf(entry(b.slots, ROW_ACTION, 'pin')) as PinSessionInjected
    pinButton.pinSession(sid('one'))
    expect(b.pinSession).toHaveBeenLastCalledWith('one')
    await vi.waitFor(() => {
      expect(view.getSnapshot().sessionOrderByAccount.alpha).toEqual(['one', 'three', 'two'])
    })

    // Unpin leaves the saved orders as they are.
    const before = view.getSnapshot().sessionOrderByAccount
    pin.unpinSession(sid('one'))
    expect(b.unpinSession).toHaveBeenCalledWith('one')
    await settled()
    expect(view.getSnapshot().sessionOrderByAccount).toBe(before)
    expect(toast.hooks.toast.getSnapshot()).toBeNull()
  })

  it('discards a late pin after the navigation plugin unloads', async () => {
    const b = await bench()
    b.setWorkspaces(workspaceState([workspace('alpha', ['one', 'two'])]))
    b.setSessions(sessionState([summary('one', 1), summary('two', 2)]))
    declare(b.slots, 'sidebar.workspaces')
    const plugin = await b.ctx.plugin({ inject: [...inject], apply })
    const view = viewInstance(b.slots)
    const delayed = Promise.withResolvers<undefined>()
    b.pinSession.mockImplementationOnce(() => delayed.promise)
    const write = b.ctx.uiWorkspace.pinSession(sid('one'))
    await plugin.dispose()
    delayed.resolve(undefined)
    await write
    expect(view.getSnapshot().sessionOrderByAccount).toEqual({})
  })

  it('pins on one computer without rewriting other computers’ workspace and loose orders', async () => {
    const b = await bench()
    const runtime = (id: string) => ({ kind: 'personal' as const, runtimeId: id as never })
    b.setSessions(sessionState([
      summary('a1', 2, { runtime: runtime('a') }), summary('a2', 1, { runtime: runtime('a') }),
      summary('b1', 2, { runtime: runtime('b') }), summary('b2', 1, { runtime: runtime('b') }),
    ]))
    b.setWorkspaces({
      ...workspaceState([workspace('alpha', ['a1', 'a2']), workspace('beta', ['b1', 'b2'])]),
      computerGroups: [], workspaceRuntimeIds: { alpha: 'a', beta: 'b' },
    })
    declare(b.slots, 'sidebar.workspaces')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const view = viewInstance(b.slots)
    const flatA = runtimeAccountKey(FLAT_SESSION_ORDER_KEY, 'a')
    const flatB = runtimeAccountKey(FLAT_SESSION_ORDER_KEY, 'b')
    const looseA = runtimeAccountKey(UNGROUPED_KEY, 'a')
    view.actions.setSessionOrder(flatA, ['a2', 'a1'])
    view.actions.setSessionOrder('alpha', ['a2', 'a1'])
    view.actions.setSessionOrder(looseA, ['saved'])
    await b.ctx.uiWorkspace.pinSession(sid('b2'))
    expect(view.getSnapshot().sessionOrderByAccount).toMatchObject({
      [flatA]: ['a2', 'a1'], [looseA]: ['saved'], alpha: ['a2', 'a1'],
      [flatB]: ['b2', 'b1'], beta: ['b2', 'b1'],
    })
  })

  it('routes a pin for an inactive computer to its own flat and ungrouped accounts', async () => {
    const b = await bench()
    const remote = { kind: 'personal' as const, runtimeId: '11111111-1111-4111-8111-111111111111' as never }
    const local = { kind: 'personal' as const, runtimeId: '22222222-2222-4222-8222-222222222222' as never }
    const selected = clientSessionKey(local, sid('same-id'))
    const target = clientSessionKey(remote, sid('same-id'))
    const other = clientSessionKey(remote, sid('other'))
    b.setSessions({ ...sessionState([
      summary(selected, 3, { runtime: local }), summary(other, 2, { runtime: remote }), summary(target, 1, { runtime: remote }),
    ]), current: selected })
    b.setWorkspaces({ ...workspaceState([]), computerGroups: [], workspaceRuntimeIds: {} })
    declare(b.slots, 'sidebar.workspaces')
    try {
      await b.ctx.plugin({ inject: [...inject], apply }).await()
      const view = viewInstance(b.slots)
      const localFlat = runtimeAccountKey(FLAT_SESSION_ORDER_KEY, local.runtimeId)
      const localLoose = runtimeAccountKey(UNGROUPED_KEY, local.runtimeId)
      view.actions.setSessionOrder(localFlat, [selected])
      view.actions.setSessionOrder(localLoose, [selected])
      await b.ctx.uiWorkspace.pinSession(target)
      expect(b.usingRuntime).toHaveBeenCalledWith(remote, expect.any(AbortSignal), expect.any(Function))
      expect(b.pinSession).toHaveBeenCalledWith(target)
      expect(view.getSnapshot().sessionOrderByAccount).toEqual({
        [localFlat]: [selected], [localLoose]: [selected],
        [runtimeAccountKey(FLAT_SESSION_ORDER_KEY, remote.runtimeId)]: [target, other],
        [runtimeAccountKey(UNGROUPED_KEY, remote.runtimeId)]: [target, other],
      })
    } finally { await b.ctx.fiber.dispose() }
  })

  it('a pin completing after its Workspace vanished reconciles only live accounts', async () => {
    const b = await bench()
    b.setWorkspaces(workspaceState([workspace('alpha', ['s1', 's2'])]))
    b.setSessions(sessionState([summary('s1', 10), summary('s2', 20), summary('s3', 30)]))
    declare(b.slots, 'sidebar.workspaces')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const view = viewInstance(b.slots)
    view.actions.setSessionOrder('alpha', ['s2', 's1'])

    // The Workspace disappears while the pin is in flight; the write lands on
    // the memberships that are live at completion (s1 is now ungrouped).
    let resolvePin: () => void = () => {}
    b.pinSession.mockImplementationOnce(() => new Promise<undefined>((resolve) => {
      resolvePin = () => { resolve(undefined) }
    }))
    const pin = faceOf(entry(b.slots, MENU_ITEM, 'pin')) as PinSessionInjected
    pin.pinSession(sid('s1'))
    b.setWorkspaces(workspaceState([], [], [sid('s1')]))
    resolvePin()
    await vi.waitFor(() => {
      expect(view.getSnapshot().sessionOrderByAccount[FLAT_SESSION_ORDER_KEY]).toEqual(['s1', 's3', 's2'])
    })
    const orders = view.getSnapshot().sessionOrderByAccount
    expect(orders[UNGROUPED_KEY]).toEqual(['s1', 's2', 's3'])
    expect(orders.alpha).toBeUndefined()
  })

  it('raises the pin and unpin failure notices and writes no order', async () => {
    const b = await bench()
    b.setWorkspaces(workspaceState([workspace('alpha', ['one'])]))
    b.setSessions(sessionState([summary('one', 1)]))
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const view = viewInstance(b.slots)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    const pin = faceOf(entry(b.slots, ROW_ACTION, 'pin')) as PinSessionInjected

    b.pinSession.mockRejectedValueOnce(new Error('pin wire down'))
    pin.pinSession(sid('one'))
    await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'pinFailed', seq: 1 }) })
    b.unpinSession.mockRejectedValueOnce(new Error('unpin wire down'))
    pin.unpinSession(sid('one'))
    await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'unpinFailed', seq: 2 }) })
    expect(view.getSnapshot().sessionOrderByAccount).toEqual({})
  })

  it('raises the create failure notice when a New Session connect is refused', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected

    // A Host refusal keeps the stable `code: message` form in the notice.
    b.startSession.mockImplementationOnce((_workspaceId: unknown, options?: { onFailure?: (reason: unknown) => void }) => {
      options?.onFailure?.(Object.assign(new Error('workspace connect failed: workspace-archived: gone'), {
        name: 'WorkspaceConnectError', rpcError: { code: 'workspace-archived', message: 'gone' },
      }))
    })
    b.ctx.uiWorkspace.startSession()
    // The gesture returns the center to the Conversation first — a clear or
    // same-session reuse emits no selection change for the panel to ride.
    expect(b.selectPanel).toHaveBeenLastCalledWith(null)
    await vi.waitFor(() => {
      expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'createFailed', message: 'workspace-archived: gone', seq: 1 })
    })
    // Any other failure reports its own message.
    b.startSession.mockImplementationOnce((_workspaceId: unknown, options?: { onFailure?: (reason: unknown) => void }) => {
      options?.onFailure?.(new Error('plain failure'))
    })
    b.ctx.uiWorkspace.startSession()
    await vi.waitFor(() => {
      expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'createFailed', message: 'plain failure', seq: 2 })
    })
  })

  it('reports ordinary archive and unarchive failures through the row notice', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const archiveSession = vi.spyOn(b.ctx.uiWorkspace, 'archiveSession').mockResolvedValue(undefined)
    const unarchiveSession = vi.spyOn(b.ctx.uiWorkspace, 'unarchiveSession').mockResolvedValue(undefined)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    const archive = faceOf(entry(b.slots, ROW_ACTION, 'archive')) as ArchiveSessionInjected

    archive.archiveSession(sid('one'))
    expect(archiveSession).toHaveBeenCalledWith('one')
    await vi.waitFor(() => {
      expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'archived', sessionId: 'one', seq: 1 })
    })
    // The menu row's face is the same behavior; a restore raises no notice.
    const archiveRow = faceOf(entry(b.slots, MENU_ITEM, 'archive')) as ArchiveSessionInjected
    archiveRow.unarchiveSession(sid('one'))
    expect(unarchiveSession).toHaveBeenCalledWith('one')
    await settled()
    expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'archived', sessionId: 'one', seq: 1 })

    const archiveRejection = new Error('archive exploded')
    const unarchiveRejection = new Error('unarchive exploded')
    archiveSession.mockRejectedValueOnce(archiveRejection)
    unarchiveSession.mockRejectedValueOnce(unarchiveRejection)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      archive.archiveSession(sid('two'))
      await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith('session archive rejected:', archiveRejection) })
      expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'archiveFailed', seq: 2 })
      archiveRow.unarchiveSession(sid('two'))
      await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith('session unarchive rejected:', unarchiveRejection) })
    } finally {
      warn.mockRestore()
    }
    expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'unarchiveFailed', seq: 3 })
  })

  it.each([
    { session: { title: 'Busy session', cwd: '/projects/project' }, displayTitle: 'Busy session' },
    { session: { cwd: '/projects/project/' }, displayTitle: 'project' },
    { session: { cwd: 'C:\\projects\\drafts\\', displayTitle: '' }, displayTitle: 'drafts' },
    { session: {}, displayTitle: 'busy' },
  ])('names $displayTitle in the stop-and-archive confirmation and archives with stopActivity', async ({ session, displayTitle }) => {
    const b = await bench()
    b.setSessions(sessionState([summary('busy', 3, session)]))
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const activity = [{ kind: 'turn' as const }, { kind: 'job' as const, items: [{ id: 'bash-1', label: 'pnpm run build' }] }]
    const refusal = new WorkspaceArchiveError({
      code: 'session-active',
      message: 'active',
      details: { sessionId: sid('busy'), activity },
    })
    const archiveSession = vi.spyOn(b.ctx.uiWorkspace, 'archiveSession')
      .mockRejectedValueOnce(refusal)
      .mockResolvedValueOnce(undefined)
    const archive = faceOf(entry(b.slots, ROW_ACTION, 'archive')) as ArchiveSessionInjected
    const confirm = faceOf(entry(b.slots, 'shell.overlay', 'workspace.session-archive')) as SessionArchiveConfirmInjected
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      archive.archiveSession(sid('busy'))
      await vi.waitFor(() => {
        expect(confirm.hooks.archiveRequest.getSnapshot()).toEqual({ requestId: 1, sessionId: 'busy', displayTitle, activity })
      })
      // The refusal is a question, not a diagnostic, and nothing is archived yet.
      expect(warn).not.toHaveBeenCalled()
      expect(toast.hooks.toast.getSnapshot()).toBeNull()
      expect(archiveSession).toHaveBeenCalledWith('busy')

      // Cancelling settles the request; confirming asks the Host to stop the work.
      confirm.settleSessionArchive(confirm.hooks.archiveRequest.getSnapshot()!.requestId)
      expect(confirm.hooks.archiveRequest.getSnapshot()).toBeNull()
      await confirm.stopAndArchiveSession(sid('busy'))
      expect(archiveSession).toHaveBeenLastCalledWith('busy', { stopActivity: true })
      expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'stoppedAndArchived', sessionId: 'busy', seq: 1 })
    } finally {
      warn.mockRestore()
      await b.ctx.fiber.dispose()
    }
  })

  it('retires activity prompts and late refusals for the same Session when stop and archive commits', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const id = sid('busy')
    const refusal = (label: string) => new WorkspaceArchiveError({ code: 'session-active', message: 'active', details: {
      sessionId: id, activity: [{ kind: 'job', items: [{ id: label, label }] }],
    } })
    const early = Promise.withResolvers<undefined>()
    const stop = Promise.withResolvers<undefined>()
    const duringStop = Promise.withResolvers<undefined>()
    const method = vi.spyOn(b.ctx.uiWorkspace, 'archiveSession')
      .mockReturnValueOnce(early.promise).mockRejectedValueOnce(refusal('first'))
      .mockReturnValueOnce(stop.promise).mockRejectedValueOnce(refusal('newer'))
      .mockReturnValueOnce(duringStop.promise).mockRejectedValueOnce(refusal('after'))
    const archive = faceOf(entry(b.slots, ROW_ACTION, 'archive')) as ArchiveSessionInjected
    const confirm = faceOf(entry(b.slots, 'shell.overlay', 'workspace.session-archive')) as SessionArchiveConfirmInjected
    archive.archiveSession(id)
    archive.archiveSession(id)
    await vi.waitFor(() => { expect(confirm.hooks.archiveRequest.getSnapshot()?.activity).toMatchObject([{ items: [{ label: 'first' }] }]) })
    const first = confirm.hooks.archiveRequest.getSnapshot()!
    const stopping = confirm.stopAndArchiveSession(id).then(() => { confirm.settleSessionArchive(first.requestId) })
    archive.archiveSession(id)
    await vi.waitFor(() => { expect(confirm.hooks.archiveRequest.getSnapshot()?.activity).toMatchObject([{ items: [{ label: 'newer' }] }]) })
    const newer = confirm.hooks.archiveRequest.getSnapshot()!
    archive.archiveSession(id)
    stop.resolve(undefined)
    await stopping
    expect(method).toHaveBeenCalledWith(id, { stopActivity: true })
    expect(confirm.hooks.archiveRequest.getSnapshot()).toBeNull()
    early.reject(refusal('oldest'))
    duringStop.reject(refusal('during'))
    await Promise.allSettled([early.promise, duringStop.promise])
    await settled()
    expect(confirm.hooks.archiveRequest.getSnapshot()).toBeNull()
    archive.archiveSession(id)
    await vi.waitFor(() => { expect(confirm.hooks.archiveRequest.getSnapshot()?.activity).toMatchObject([{ items: [{ label: 'after' }] }]) })
    confirm.settleSessionArchive(newer.requestId)
    expect(confirm.hooks.archiveRequest.getSnapshot()?.sessionId).toBe(id)
    await b.ctx.fiber.dispose()
  })

  it.each([false, true])('a successful archive retires older refusals for that Session only (stop=%s)', async (stop) => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const id = sid('finishing')
    const other = sid('still-running')
    const refusal = (sessionId: SessionId) => new WorkspaceArchiveError({ code: 'session-active', message: 'active',
      details: { sessionId, activity: [{ kind: 'turn' }] } })
    const late = Promise.withResolvers<undefined>()
    const elsewhere = Promise.withResolvers<undefined>()
    vi.spyOn(b.ctx.uiWorkspace, 'archiveSession')
      .mockRejectedValueOnce(refusal(id)).mockReturnValueOnce(late.promise).mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(elsewhere.promise).mockResolvedValueOnce(undefined)
    const archive = faceOf(entry(b.slots, ROW_ACTION, 'archive')) as ArchiveSessionInjected
    const confirm = faceOf(entry(b.slots, 'shell.overlay', 'workspace.session-archive')) as SessionArchiveConfirmInjected
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    archive.archiveSession(id)
    await vi.waitFor(() => { expect(confirm.hooks.archiveRequest.getSnapshot()?.sessionId).toBe(id) })
    archive.archiveSession(id)
    if (stop) await confirm.stopAndArchiveSession(id)
    else archive.archiveSession(id)
    await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()?.kind).toBe(stop ? 'stoppedAndArchived' : 'archived') })
    expect(confirm.hooks.archiveRequest.getSnapshot()).toBeNull()
    late.reject(refusal(id))
    await late.promise.catch(() => {})
    expect(confirm.hooks.archiveRequest.getSnapshot()).toBeNull()
    archive.archiveSession(other)
    if (stop) await confirm.stopAndArchiveSession(id)
    else archive.archiveSession(id)
    await vi.waitFor(() => { expect(toast.hooks.toast.getSnapshot()?.seq).toBe(2) })
    elsewhere.reject(refusal(other))
    await vi.waitFor(() => { expect(confirm.hooks.archiveRequest.getSnapshot()?.sessionId).toBe(other) })
    await b.ctx.fiber.dispose()
  })

  it('the notice share takes the notice down, undoes an archive, and shows the archived rows', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const unarchiveSession = vi.spyOn(b.ctx.uiWorkspace, 'unarchiveSession').mockResolvedValue(undefined)
    const toast = faceOf(entry(b.slots, 'shell.overlay', 'workspace.row-toast')) as RowToastInjected
    const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    const view = viewInstance(b.slots)

    // The browser raises the not-openable notice into the same entry, and the source notifies.
    expect(toast.hooks.toast.getSnapshot()).toBeNull()
    const noticed = vi.fn()
    const unsubscribe = toast.hooks.toast.subscribe(noticed)
    browser.notifyArchivedNotOpenable()
    expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'archivedNotOpenable', seq: 1 })
    expect(noticed).toHaveBeenCalledOnce()
    toast.dismissToast()
    expect(toast.hooks.toast.getSnapshot()).toBeNull()
    unsubscribe()

    expect(view.getSnapshot().archivedFilter).toBe('default')
    toast.showArchived()
    expect(view.getSnapshot().archivedFilter).toBe('show')

    toast.undoArchive(sid('one'))
    expect(unarchiveSession).toHaveBeenCalledWith('one')
    const rejection = new Error('unarchive exploded')
    unarchiveSession.mockRejectedValueOnce(rejection).mockRejectedValueOnce(rejection)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      toast.undoArchive(sid('two'))
      await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith('session unarchive rejected:', rejection) })
      expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'unarchiveFailed', seq: 2 })
      await browser.unarchiveSession(sid('two'))
      expect(toast.hooks.toast.getSnapshot()).toEqual({ kind: 'unarchiveFailed', seq: 3 })
    } finally {
      warn.mockRestore()
    }
  })

  it('opens a published fork and retries only its title in the rename dialog', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    try {
      const create = vi.spyOn(b.ctx.sessions, 'fork').mockImplementationOnce(async (opts) => {
        if (!opts.onRenameFailure) throw new Error('title unavailable')
        opts.onRenameFailure('Roadmap (1)')
        return sid('child')
      })
      await expect(b.ctx.uiWorkspace.forkSession(sid('source'))).resolves.toBe('child')
      expect(b.open).toHaveBeenCalledWith('child')
      const dialog = faceOf(entry(b.slots, 'shell.overlay', 'workspace.session-rename')) as SessionRenameDialogInjected
      const target = dialog.hooks.renameRequest.getSnapshot()!
      expect(target).toMatchObject({ sessionId: 'child', currentTitle: 'Roadmap (1)' })
      await dialog.renameSession(target.sessionId, target.currentTitle)
      expect(b.renameSession).toHaveBeenCalledWith('Roadmap (1)')
      expect(create).toHaveBeenCalledOnce()
    } finally { await b.ctx.fiber.dispose() }
  })


  it('reports an unavailable fork from the row menu in the workspace browser', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const error = Object.assign(new Error('No completed turn'), {
      name: 'SessionForkError', rpcError: { code: 'fork-unavailable' },
    })
    vi.spyOn(b.ctx.uiWorkspace, 'forkSession').mockRejectedValueOnce(error)
    const fork = faceOf(entry(b.slots, MENU_ITEM, 'fork')) as ForkSessionInjected
    const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    fork.forkSession(sid('source'))
    await Promise.resolve()
    expect(browser.hooks.workspaceShortcuts.getSnapshot().forkError?.reason).toBe('unavailable')
  })

  it('routes fork and rename through their shares, the rename dialog, and the browser face', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'shell.overlay')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const unarchiveSession = vi.spyOn(b.ctx.uiWorkspace, 'unarchiveSession').mockResolvedValue(undefined)

    // Fork goes through the navigation service, which opens the child.
    const forkSession = vi.spyOn(b.ctx.uiWorkspace, 'forkSession')
    const fork = faceOf(entry(b.slots, MENU_ITEM, 'fork')) as ForkSessionInjected
    b.retain.mockClear()
    fork.forkSession('session' as never)
    await forkSession.mock.results[0]!.value
    const onRenameFailure: unknown = expect.any(Function)
    expect(b.fork).toHaveBeenCalledWith({ sessionId: 'session', increaseTitle: true, onRenameFailure })
    expect(b.open).toHaveBeenCalledWith('forked')

    // The rename row raises the request the dialog entry reads; settling clears it.
    const rename = faceOf(entry(b.slots, MENU_ITEM, 'rename')) as RenameSessionInjected
    const dialog = faceOf(entry(b.slots, 'shell.overlay', 'workspace.session-rename')) as SessionRenameDialogInjected
    expect(dialog.hooks.renameRequest.getSnapshot()).toBeNull()
    const requested = vi.fn()
    const unsubscribeRequest = dialog.hooks.renameRequest.subscribe(requested)
    rename.requestSessionRename('session' as never, 'Old title')
    expect(dialog.hooks.renameRequest.getSnapshot()).toEqual({ requestId: 1, sessionId: 'session', currentTitle: 'Old title' })
    expect(requested).toHaveBeenCalled()
    unsubscribeRequest()
    const first = dialog.hooks.renameRequest.getSnapshot()!
    rename.requestSessionRename(first.sessionId, 'Newer title')
    dialog.settleSessionRename(first.requestId)
    const next = dialog.hooks.renameRequest.getSnapshot()!
    expect(next.currentTitle).toBe('Newer title')
    expect(next.requestId).not.toBe(first.requestId)
    dialog.settleSessionRename(next.requestId)
    expect(dialog.hooks.renameRequest.getSnapshot()).toBeNull()
    // The dialog's rename hop reaches the Session face and rethrows a business error.
    await dialog.renameSession('session' as never, 'renamed session')
    expect(b.using).toHaveBeenCalledWith('session', { source: 'controllerOperation' }, expect.any(Function))
    expect(b.renameSession).toHaveBeenCalledWith('renamed session')
    b.renameSession.mockResolvedValueOnce({
      ok: false, error: new RemoteError('gateway/internal', 'title write failed', {}),
    } as never)
    await expect(dialog.renameSession('session' as never, 'again')).rejects.toThrow('title write failed')

    // The browser raises the same rename request from a title double-click,
    // restores from its search results, and carries none of the row verbs itself.
    const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    browser.requestSessionRename('session' as never, 'Row title')
    expect(dialog.hooks.renameRequest.getSnapshot()).toEqual({ requestId: 3, sessionId: 'session', currentTitle: 'Row title' })
    for (const verb of ['forkSession', 'archiveSession', 'pinSession', 'unpinSession', 'renameSession', 'undoArchive', 'showArchived']) {
      expect(browser).not.toHaveProperty(verb)
    }
    await browser.unarchiveSession('session' as never)
    expect(unarchiveSession).toHaveBeenCalledWith('session')
  })

  it('routes browser actions and picker creation to the services', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'conversation.hero.workspace')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const startSession = vi.spyOn(b.ctx.uiWorkspace, 'startSession').mockImplementation(() => undefined)

    const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    // The browser share delegates to the shared Session navigation action.
    browser.startSession('ws' as never)
    expect(startSession).toHaveBeenLastCalledWith('ws')
    browser.startSession()
    expect(startSession).toHaveBeenLastCalledWith(undefined)
    await browser.open('session' as never)
    expect(b.retain).toHaveBeenCalledWith('session', { source: 'controllerOperation', signal: expect.any(AbortSignal) as AbortSignal })
    expect(b.open).toHaveBeenCalledWith('session')
    // Opening always reveals the Conversation, even when the target is already
    // selected (the open came from a main-panel surface like the task catalog).
    expect(b.selectPanel).toHaveBeenCalledWith(null)
    // Single-mode opens must not materialize a workbench pane.
    expect(b.replaceActive).not.toHaveBeenCalled()
    b.viewportState.mode = 'workbench'
    await browser.open('session-2' as never)
    expect(b.replaceActive).toHaveBeenCalledWith('session-2')
    b.viewportState.mode = 'single'
    const signal = new AbortController().signal
    await expect(browser.searchSessions('match', signal)).resolves.toEqual({
      items: [{ sessionId: 'session', snippet: 'match' }],
      hasMore: false,
    })
    expect(b.search).toHaveBeenCalledWith('match', signal, undefined, undefined)
    const progress = vi.fn()
    await browser.searchSessions('progress', signal, progress, true)
    expect(b.search).toHaveBeenLastCalledWith('progress', signal, progress, true)
    expect(browser.searchResultLimit).toBe(20)
    await browser.renameWorkspace('ws' as never, 'renamed')
    expect(b.rename).toHaveBeenCalledWith('ws', 'renamed')
    await browser.insertSessionBefore('ws' as never, 's1' as never, 's2' as never)
    expect(b.insertSessionBefore).toHaveBeenCalledWith('ws', 's1', 's2')
    await browser.createWorkspace({ path: '/tmp/browser-project' })
    expect(b.create).toHaveBeenCalledWith({ path: '/tmp/browser-project' })

    const picker = faceOf(b.slots.entries('conversation.hero.workspace')[0]!) as WorkspacePickerInjected
    await picker.createWorkspace({ path: '/tmp/project' })
    expect(b.create).toHaveBeenCalledWith({ path: '/tmp/project' })
  })

  it.each(['success', 'cancel', 'failure'] as const)('waits for the active preparation when reopening a draft with %s', async (outcome) => {
    const b = await bench()
    const intents = new ConversationIntents()
    b.ctx.provide('conversationIntents', intents)
    const remote = { kind: 'personal' as const, runtimeId: '11111111-1111-4111-8111-111111111111' as never }
    const key = clientSessionKey(remote, sid('held'))
    b.setSessions(sessionState([summary(key, 1, { runtime: remote })]))
    const first = Promise.withResolvers<boolean>()
    const next = Promise.withResolvers<boolean>()
    b.ensureSession.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
    const appended = vi.fn(() => true as const)
    b.ctx.on('conversation/prepare-input', async () => true)
    b.ctx.on('conversation/append-input', appended)
    try {
      declare(b.slots, 'sidebar.workspaces', 'conversation.hero.workspace')
      await b.ctx.plugin({ inject: [...inject], apply }).await()
      const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
      const opening = browser.open(key)
      await vi.waitFor(() => { expect(b.ensureSession).toHaveBeenCalledOnce() })
      const id = intents.snapshot.getSnapshot().active!.id
      intents.edit(id, 'unsent')
      intents.hide()
      const settled = vi.fn()
      const reopened = Promise.resolve(browser.open(key)).finally(settled)
      await vi.waitFor(() => { expect(b.ensureSession).toHaveBeenCalledTimes(2) })
      first.resolve(true)
      await opening
      expect(intents.snapshot.getSnapshot().active).toMatchObject({ id, text: 'unsent' })
      expect(settled).not.toHaveBeenCalled()
      expect(appended).not.toHaveBeenCalled()
      if (outcome === 'cancel') intents.hide()
      next.resolve(outcome !== 'failure')
      if (outcome === 'failure') {
        await expect(reopened).rejects.toThrow('Session is unavailable')
        expect(intents.snapshot.getSnapshot().active).toMatchObject({ text: 'unsent', phase: 'unavailable' })
      } else await reopened
      expect(settled).toHaveBeenCalledOnce()
      if (outcome === 'success') {
        expect(appended).toHaveBeenCalledExactlyOnceWith({ sessionId: key, text: 'unsent' })
        expect(b.open).toHaveBeenCalledExactlyOnceWith(key)
      } else {
        expect(appended).not.toHaveBeenCalled()
        expect(b.open).not.toHaveBeenCalled()
        if (outcome === 'cancel') expect(intents.snapshot.getSnapshot().saved).toMatchObject([{ id, text: 'unsent' }])
      }
    } finally {
      first.resolve(false)
      next.resolve(false)
      await b.ctx.fiber.dispose()
    }
  })

  it('keeps the current selection when the workbench refuses the prepared Session', async () => {
    const b = await bench()
    try {
      declare(b.slots, 'sidebar.workspaces', 'conversation.hero.workspace')
      await b.ctx.plugin({ inject: [...inject], apply }).await()
      b.viewportState.mode = 'workbench'
      b.replaceActive.mockReturnValue({ ok: false, reason: 'unknown' })
      const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
      await expect(browser.open('refused' as SessionId)).rejects.toThrow()
      expect(b.open).not.toHaveBeenCalled()
    } finally { await b.ctx.fiber.dispose() }
  })

  it('declares the browser child slots and reports directory-flow occupancy per surface', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'conversation.hero.workspace')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    // Registration declared the child holes (declaration = render authorization).
    expect(b.slots.spec('sidebar.workspaces.directoryFlow')).toMatchObject({ kind: 'single' })
    expect(b.slots.spec('conversation.hero.workspace.directoryFlow')).toMatchObject({ kind: 'single' })

    const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    const picker = faceOf(b.slots.entries('conversation.hero.workspace')[0]!) as WorkspacePickerInjected
    expect(browser.hooks.directoryFlow.getSnapshot()).toBe(false)
    expect(browser.hooks.hostDescription.getSnapshot()).toBeUndefined()
    expect(picker.hooks.directoryFlow.getSnapshot()).toBe(false)
    // A flow occupant flips exactly its own surface, and the source notifies.
    const notified = vi.fn()
    const unsubscribe = browser.hooks.directoryFlow.subscribe(notified)
    const dispose = b.slots.register({ name: 'sidebar.workspaces.directoryFlow' } as never, () => null)
    expect(browser.hooks.directoryFlow.getSnapshot()).toBe(true)
    expect(picker.hooks.directoryFlow.getSnapshot()).toBe(false)
    await Promise.resolve()
    expect(notified).toHaveBeenCalled()
    dispose()
    expect(browser.hooks.directoryFlow.getSnapshot()).toBe(false)
    unsubscribe()
  })

  it('rejects the browser search callback on a runtime business error', async () => {
    const b = await bench()
    b.search.mockImplementationOnce(async () => ({
      ok: false,
      error: new RemoteError('gateway/internal', 'index unavailable', {}),
    }) as never)
    declare(b.slots, 'sidebar.workspaces')
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    const browser = faceOf(b.slots.entries('sidebar.workspaces')[0]!) as WorkspaceBrowserInjected
    await expect(browser.searchSessions('needle', new AbortController().signal))
      .rejects.toThrow('index unavailable')
  })

  it('unregisters every entry on teardown', async () => {
    const b = await bench()
    declare(b.slots, 'sidebar.workspaces', 'conversation.hero.workspace', 'shell.overlay')
    const fiber = b.ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    expect(b.slots.entries(MENU_ITEM)).toHaveLength(5)
    expect(b.slots.entries(ROW_ACTION)).toHaveLength(2)
    expect(b.slots.entries('shell.overlay')).toHaveLength(4)
    await fiber.dispose()
    expect(b.slots.entries('sidebar.workspaces')).toHaveLength(0)
    expect(b.slots.entries('conversation.hero.workspace')).toHaveLength(0)
    // The row lists collapse with the browser declaration; the overlay list
    // (declared by the shell) keeps no ui-workspace entry behind.
    expect(b.slots.spec(MENU_ITEM)).toBeUndefined()
    expect(b.slots.entries(MENU_ITEM)).toHaveLength(0)
    expect(b.slots.entries(ROW_ACTION)).toHaveLength(0)
    expect(b.slots.entries('shell.overlay')).toHaveLength(0)
  })
})

describe('ui-workspace node half', () => {
  it('the node apply is an inert loader seat', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })
})
