// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clientSessionKey, createSnapshotStore, NavigationController, type ISessions, type SessionId, type SessionListState } from '@deepseek-ai/dsh-client-runtime/client'
import { ConversationViewportController, createConversationViewportStore } from '../src/client/viewport.ts'
import { readWorkbenchRecord, writeWorkbenchRecord } from '../src/client/workbench-persistence.ts'

const id = (value: string) => value as SessionId

function harness() {
  const list = createSnapshotStore<SessionListState>({
    ids: [id('a'), id('b'), id('c'), id('d'), id('e')],
    byId: Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(value => [id(value), {
      id: id(value), displayTitle: value, running: false, blank: false, updatedAt: 0,
    }])),
    archivedById: {},
    current: id('a'), phase: 'ready',
    state: 'idle', error: null, subagentsByParent: {}, jobsBySession: {}, observedJobs: {}, currentAddress: undefined,
  })
  const opened: SessionId[] = []
  const staged: SessionId[][] = []
  const navigation = new NavigationController()
  const clear = vi.fn()
  const sessions = {
    beginNavigation: () => navigation.begin(),
    list,
    open: (sessionId: SessionId) => {
      opened.push(sessionId)
      list.set({ ...list.getSnapshot(), current: sessionId })
    },
    clear,
    setAdditionalStaged: (ids: readonly SessionId[]) => { staged.push([...ids]) },
  } as Partial<ISessions> as ISessions
  return { list, sessions, opened, staged, clear }
}

beforeEach(() => { localStorage.clear() })
afterEach(() => { vi.restoreAllMocks() })

describe('ConversationViewportController', () => {
  it('pane focus, presentation, and layout changes supersede pending navigation', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('local')
    viewport.setEnabled(true)
    viewport.add(id('a'))
    try {
      const focus = h.sessions.beginNavigation()
      viewport.focus(id('a'))
      expect(focus.aborted).toBe(true)
      const mode = h.sessions.beginNavigation()
      viewport.setMode('single')
      expect(mode.aborted).toBe(true)
      const layout = h.sessions.beginNavigation()
      viewport.createWorkbench('Another layout')
      expect(layout.aborted).toBe(true)
    } finally { viewport.dispose() }
  })

  it('does not supersede pending navigation on a bare revocation, still does on account change', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('account:7')
    const pending = h.sessions.beginNavigation()
    viewport.setPersistenceScope(undefined)
    expect(pending.aborted).toBe(false)
    viewport.setPersistenceScope('account:7')
    expect(pending.aborted).toBe(false)
    viewport.setPersistenceScope('account:8')
    expect(pending.aborted).toBe(true)
    viewport.dispose()
  })

  it('bounds panes, focuses duplicates, and stages only workbench panes', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('local')
    expect(viewport.snapshot.getSnapshot().mode).toBe('single')
    viewport.setEnabled(true)
    expect(viewport.add(id('a'))).toEqual({ ok: true })
    expect(viewport.add(id('a'))).toEqual({ ok: false, reason: 'duplicate' })
    expect(viewport.add(id('b'))).toEqual({ ok: true })
    expect(viewport.add(id('c'))).toEqual({ ok: true })
    expect(viewport.add(id('d'))).toEqual({ ok: true })
    expect(viewport.add(id('e'))).toEqual({ ok: false, reason: 'limit' })
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('a'), id('b'), id('c'), id('d')])
    expect(h.staged.at(-1)).toEqual([id('a'), id('b'), id('c'), id('d')])
    viewport.setMode('single')
    expect(h.staged.at(-1)).toEqual([])
    viewport.dispose()
  })

  it('seeds the unnamed sentinel as an empty name and preserves a deliberately saved name', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    // Fresh scopes seed the unnamed sentinel; the display layer renders its
    // localized default label for whichever locale is active.
    viewport.setPersistenceScope('local')
    expect(viewport.currentWorkbench().name).toBe('')
    viewport.setPersistenceScope('account:7')
    expect(viewport.currentWorkbench().name).toBe('')
    viewport.dispose()

    localStorage.setItem('dsh.conversation.workbenches.v3.account%3A7', JSON.stringify({
      version: 3, mode: 'workbench', activeId: 'default',
      workbenches: [{ id: 'default', name: '', paneIds: [], paneRatios: [], updatedAt: 1 }],
    }))
    const restored = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    restored.setPersistenceScope('account:7')
    expect(restored.currentWorkbench().name).toBe('')
    restored.dispose()

    localStorage.setItem('dsh.conversation.workbenches.v3.local', JSON.stringify({
      version: 3, mode: 'workbench', activeId: 'default',
      workbenches: [{ id: 'default', name: '我的工作台', paneIds: [], paneRatios: [], updatedAt: 1 }],
    }))
    const saved = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    saved.setPersistenceScope('local')
    expect(saved.currentWorkbench().name).toBe('我的工作台')
    saved.dispose()
  })

  it('removes the active pane, selects its neighbor, and persists ratios', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('local')
    viewport.setEnabled(true)
    viewport.add(id('a'))
    viewport.add(id('b'))
    viewport.setPaneRatios([2, 1])
    expect(viewport.snapshot.getSnapshot().paneRatios).toEqual([2 / 3, 1 / 3])
    viewport.remove(id('b'))
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('a')])
    expect(viewport.snapshot.getSnapshot().activePaneId).toBe(id('a'))
    expect(h.opened.at(-1)).toBe(id('a'))
    viewport.dispose()
  })

  it.each(['single', 'workbench'] as const)('restores empty version-3 layouts without account directory demand: %s', (mode) => {
    writeWorkbenchRecord('account:7', {
      version: 3, mode, activeId: 'default', workbenches: [
        { id: 'default', name: 'Empty layout', paneIds: [], paneRatios: [], updatedAt: 1 },
        { id: 'another', name: 'Another empty layout', paneIds: [], paneRatios: [], updatedAt: 2 },
      ],
    })
    const h = harness()
    h.sessions.keyFor = (value, target = { kind: 'personal' }) => clientSessionKey(target, value)
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    try {
      viewport.setPersistenceScope('account:7')
      viewport.setEnabled(true)
      expect(viewport.needsCatalogRestore()).toBe(false)
      expect(viewport.snapshot.getSnapshot()).toMatchObject({ mode, paneIds: [] })
      expect(viewport.listWorkbenches().map(row => row.name)).toEqual(['Empty layout', 'Another empty layout'])
      expect(h.opened).toEqual([])
      expect(h.staged.flat()).toEqual([])
    } finally { viewport.dispose() }
  })

  it('keeps directory verification for a nonempty inactive layout beside an empty active layout', () => {
    const saved = clientSessionKey({ kind: 'personal' }, id('not-loaded'))
    writeWorkbenchRecord('account:7', {
      version: 3, mode: 'single', activeId: 'default', workbenches: [
        { id: 'default', name: 'Empty layout', paneIds: [], paneRatios: [], updatedAt: 1 },
        { id: 'another', name: 'Saved layout', paneIds: [saved], paneRatios: [1], updatedAt: 2 },
      ],
    })
    const h = harness()
    h.sessions.keyFor = (value, target = { kind: 'personal' }) => clientSessionKey(target, value)
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    try {
      viewport.setPersistenceScope('account:7')
      viewport.setEnabled(true)
      expect(viewport.needsCatalogRestore()).toBe(true)
      expect(viewport.listWorkbenches()[1]?.paneIds).toEqual([saved])
      expect(h.opened).toEqual([])
    } finally { viewport.dispose() }
  })

  it('keeps version-2 restoration pending even when its layout is empty', () => {
    writeWorkbenchRecord('account:7', { version: 2, mode: 'workbench', activeId: 'default', workbenches: [
      { id: 'default', name: 'Legacy layout', paneIds: [], paneRatios: [], updatedAt: 1 },
    ] })
    const h = harness()
    h.sessions.keyFor = (value, target = { kind: 'personal' }) => clientSessionKey(target, value)
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    try {
      viewport.setPersistenceScope('account:7')
      expect(viewport.needsCatalogRestore()).toBe(true)
      expect(viewport.snapshot.getSnapshot().pendingIdentity).toBe(true)
    } finally { viewport.dispose() }
  })

  it('drops stale persisted ids when the list baseline changes', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('local')
    viewport.setEnabled(true)
    viewport.add(id('a'))
    viewport.add(id('b'))
    viewport.markCatalogReady()
    h.list.set({ ...h.list.getSnapshot(), ids: [id('a')], byId: { [id('a')]: h.list.getSnapshot().byId[id('a')]! } })
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('a')])
    viewport.dispose()
  })
  it('starts empty despite the current Session, and replaces only on a subsequent navigation', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('local')
    viewport.setEnabled(true)
    h.list.set({ ...h.list.getSnapshot(), byId: { ...h.list.getSnapshot().byId } })
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([])
    h.sessions.open(id('b'))
    viewport.replaceActive(id('b'))
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('b')])
    viewport.add(id('c'))
    h.sessions.open(id('d'))
    viewport.replaceActive(id('d'))
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('b'), id('d')])
    h.sessions.open(id('b'))
    viewport.focus(id('b'))
    expect(viewport.snapshot.getSnapshot().activePaneId).toBe(id('b'))
    viewport.dispose()
  })

  it('restores validated layout after the first list baseline without losing it during reconnect', () => {
    localStorage.setItem('dsh.conversation.workbench.v1', JSON.stringify({ mode: 'workbench', paneIds: ['b', 'b', 'missing', 'c'], activePaneId: 'c', paneRatios: [1, -1, 'bad', 3] }))
    const h = harness()
    h.list.set({ ...h.list.getSnapshot(), phase: 'pending', ids: [], byId: {}, current: undefined })
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('local')
    viewport.setEnabled(true)
    expect(h.staged).toEqual([])
    const ready = harness().list.getSnapshot()
    h.list.set(ready)
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('b'), id('c')])
    expect(h.list.getSnapshot().current).toBe(id('c'))
    expect(h.staged.at(-1)).toEqual([id('b'), id('c')])
    viewport.markCatalogReady()
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('b'), id('c')])
    h.list.set({ ...ready, phase: 'pending', current: undefined, byId: {}, ids: [] })
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('b'), id('c')])
    expect(h.staged.at(-1)).toEqual([id('b'), id('c')])
    viewport.dispose()
  })

  it('normalizes invalid persisted state, parks confirmed-absent Sessions as unavailable panes, and retains ratios with reordered panes', () => {
    localStorage.setItem('dsh.conversation.workbench.v1', 'null')
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('local')
    viewport.setEnabled(true)
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([])
    // A catalog-confirmed absent id still lands, parked as an unavailable pane.
    expect(viewport.add(id('unknown'))).toEqual({ ok: true })
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('unknown')])
    h.list.set({ ...h.list.getSnapshot() })
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('unknown')])
    expect(viewport.replaceActive(id('missing'))).toEqual({ ok: true })
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('missing')])
    viewport.remove(id('missing'))
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([])
    viewport.add(id('a')); viewport.add(id('b')); viewport.add(id('c'))
    viewport.setPaneRatios([1, 2, 3])
    viewport.move(id('b'), 'previous')
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('b'), id('a'), id('c')])
    expect(viewport.snapshot.getSnapshot().paneRatios).toEqual([2 / 6, 1 / 6, 3 / 6])
    viewport.move(id('b'), 'previous')
    viewport.remove(id('unknown'))
    viewport.focus(id('unknown'))
    viewport.remove(id('c'))
    viewport.remove(id('a'))
    viewport.remove(id('b'))
    expect(viewport.snapshot.getSnapshot()).not.toHaveProperty('activePaneId')
    expect(h.clear).toHaveBeenCalledTimes(2)
    viewport.dispose()
    viewport.dispose()
    expect(viewport.add(id('a'))).toEqual({ ok: false, reason: 'unknown' })
  })

  it('creates, duplicates, switches, and deletes independent workbench layouts', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('local')
    viewport.setEnabled(true)
    viewport.add(id('a'))
    const created = viewport.createWorkbench?.('Review')
    expect(created).toBeDefined()
    expect(viewport.currentWorkbench?.()).toMatchObject({ name: 'Review', paneIds: [] })
    viewport.add(id('b'))
    const copy = viewport.duplicateWorkbench?.(created, 'Review copy')
    expect(viewport.currentWorkbench?.()).toMatchObject({ id: copy, name: 'Review copy', paneIds: [id('b')] })
    viewport.switchWorkbench?.(created)
    expect(viewport.currentWorkbench?.()).toMatchObject({ id: created, paneIds: [id('b')] })
    viewport.deleteWorkbench?.(created)
    expect(viewport.currentWorkbench?.().id).not.toBe(created)
    viewport.dispose()
  })

  it('restores the saved focus and shortcut target when deleting the active workbench', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    try {
      viewport.setPersistenceScope('local')
      viewport.setEnabled(true)
      viewport.add(id('a'))
      viewport.add(id('b'))
      viewport.setPaneRatios([1, 2])
      viewport.focus(id('b'))
      const fallback = viewport.currentWorkbench().id
      const other = viewport.createWorkbench('Other')
      viewport.add(id('c'))
      expect(h.list.getSnapshot().current).toBe(id('c'))
      viewport.deleteWorkbench(other)
      expect(viewport.currentWorkbench()).toMatchObject({ id: fallback, activePaneId: id('b') })
      expect(viewport.snapshot.getSnapshot()).toMatchObject({
        paneIds: [id('a'), id('b')], activePaneId: id('b'), paneRatios: [1 / 3, 2 / 3],
      })
      expect(h.list.getSnapshot().current).toBe(id('b'))
    } finally { viewport.dispose() }
  })

  it('duplicates the selected pane and ratios without moving focus to the first pane', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    try {
      viewport.setPersistenceScope('local')
      viewport.setEnabled(true)
      const original = viewport.createWorkbench('Preview')
      viewport.add(id('a'))
      viewport.add(id('b'))
      viewport.setPaneRatios([1, 2])
      viewport.focus(id('b'))
      const copy = viewport.duplicateWorkbench(original, 'Preview copy')
      expect(viewport.currentWorkbench().id).toBe(copy)
      expect(viewport.snapshot.getSnapshot()).toMatchObject({
        paneIds: [id('a'), id('b')], activePaneId: id('b'), paneRatios: [1 / 3, 2 / 3],
      })
      expect(h.list.getSnapshot().current).toBe(id('b'))
      viewport.focus(id('a'))
      viewport.switchWorkbench(original)
      expect(viewport.snapshot.getSnapshot().activePaneId).toBe(id('b'))
      expect(h.list.getSnapshot().current).toBe(id('b'))
    } finally { viewport.dispose() }
  })

  it('persists a workbench selection when its panes, focus, and ratios are unchanged', async () => {
    const { clientSessionKey } = await import('@deepseek-ai/dsh-client-runtime/client')
    const h = harness()
    const personal = clientSessionKey({ kind: 'personal' }, id('a'))
    const project = clientSessionKey({ kind: 'project', projectId: 7 }, id('b'))
    h.sessions.keyFor = (value, target = { kind: 'personal' }) => clientSessionKey(target, value)
    h.list.set({
      ...h.list.getSnapshot(), ids: [personal, project], current: personal,
      byId: Object.fromEntries([personal, project].map(key => [key, {
        id: key, displayTitle: key, running: false, blank: false, updatedAt: 1,
      }])),
    })
    writeWorkbenchRecord('account:7', {
      version: 3, mode: 'workbench', activeId: 'B',
      workbenches: ['A', 'B'].map(name => ({
        id: name, name, paneIds: [personal, project], activePaneId: personal, paneRatios: [0.5, 0.5], updatedAt: 1,
      })),
    })
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    const changed = vi.fn()
    const stop = viewport.snapshot.subscribe(changed)
    try {
      viewport.setPersistenceScope('account:7')
      viewport.setEnabled(true)
      expect(viewport.currentWorkbench().id).toBe('B')
      const before = viewport.snapshot.getSnapshot()
      changed.mockClear()
      viewport.switchWorkbench('A')
      expect(viewport.currentWorkbench().id).toBe('A')
      expect(viewport.snapshot.getSnapshot()).toBe(before)
      expect(changed).not.toHaveBeenCalled()
      expect(readWorkbenchRecord('account:7')?.activeId).toBe('A')
    } finally {
      stop()
      viewport.dispose()
    }
    const restored = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    try {
      restored.setPersistenceScope('account:7')
      expect(restored.currentWorkbench()).toMatchObject({
        id: 'A', paneIds: [personal, project], activePaneId: personal, paneRatios: [0.5, 0.5],
      })
    } finally { restored.dispose() }
  })

  it('does not rewrite persistence for the current or an unknown workbench', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    try {
      viewport.setPersistenceScope('local')
      const write = vi.spyOn(Storage.prototype, 'setItem')
      viewport.switchWorkbench(viewport.currentWorkbench().id)
      viewport.switchWorkbench('missing')
      expect(write).not.toHaveBeenCalled()
    } finally { viewport.dispose() }
  })

  it('keeps the persisted active pane when the saved workbench restores its pane set', () => {
    localStorage.setItem('dsh.conversation.workbench.v1', JSON.stringify({ mode: 'workbench', paneIds: ['a', 'b', 'd'], activePaneId: 'd', paneRatios: [], collapsedIds: [] }))
    localStorage.setItem('dsh.conversation.workbenches.v1', JSON.stringify({ activeId: 'default', workbenches: [{ id: 'default', name: '我的工作台', paneIds: ['a', 'b', 'd'], paneRatios: [], updatedAt: 1 }] }))
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('local')
    expect(viewport.snapshot.getSnapshot().activePaneId).toBe(id('d'))
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('a'), id('b'), id('d')])
    viewport.dispose()
  })

  it('restores an added pane after a new viewport instance is created', () => {
    const first = harness()
    const original = new ConversationViewportController(first.sessions, createConversationViewportStore().create())
    original.setPersistenceScope('local')
    original.setEnabled(true)
    original.add(id('b'))
    original.dispose()
    const next = harness()
    const restored = new ConversationViewportController(next.sessions, createConversationViewportStore().create())
    restored.setPersistenceScope('local')
    expect(restored.currentWorkbench?.().paneIds).toEqual([id('b')])
    restored.dispose()
  })

  it('isolates named layouts by verified account and releases panes when proof is lost', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setEnabled(true)
    viewport.setPersistenceScope('account:1')
    viewport.add(id('a'))
    viewport.add(id('b'))
    viewport.setPaneRatios([1, 3])
    viewport.renameWorkbench('default', 'Private project')
    viewport.setPersistenceScope('account:2')
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([])
    expect(viewport.listWorkbenches().map(row => row.name)).not.toContain('Private project')
    expect(h.staged.at(-1)).toEqual([])
    viewport.add(id('c'))
    viewport.setPersistenceScope(undefined)
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([])
    expect(h.staged.at(-1)).toEqual([])
    viewport.setPersistenceScope('account:1')
    expect(viewport.snapshot.getSnapshot()).toMatchObject({ paneIds: ['a', 'b'], activePaneId: 'b', paneRatios: [0.25, 0.75], collapsedIds: [] })
    expect(viewport.currentWorkbench().name).toBe('Private project')
    viewport.dispose()
  })

  it('does not assign an unscoped legacy layout to a Gateway account', () => {
    localStorage.setItem('dsh.conversation.workbench.v1', JSON.stringify({ mode: 'workbench', paneIds: ['a'] }))
    localStorage.setItem('dsh.conversation.workbenches.v1', JSON.stringify({ activeId: 'private', workbenches: [{ id: 'private', name: 'Another account secret', paneIds: ['a'] }] }))
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([])
    viewport.setPersistenceScope('account:3')
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([])
    expect(viewport.listWorkbenches().map(row => row.name)).not.toContain('Another account secret')
    viewport.dispose()
  })

  it('does not cancel initial history loading when the first identity proof arrives', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    const navigation = h.sessions.beginNavigation()
    viewport.setPersistenceScope('local')
    expect(navigation.aborted).toBe(false)
    viewport.setPersistenceScope(undefined)
    expect(navigation.aborted).toBe(false)
    viewport.setPersistenceScope('local')
    expect(navigation.aborted).toBe(false)
    viewport.setPersistenceScope('account:9')
    expect(navigation.aborted).toBe(true)
    viewport.dispose()
    viewport.setPersistenceScope('local')
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([])
  })

  it('reorders a pane to an absolute index while preserving its width ratio', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('local')
    viewport.setEnabled(true)
    viewport.add(id('a')); viewport.add(id('b')); viewport.add(id('c'))
    viewport.setPaneRatios([1, 2, 3])
    viewport.reorder(id('c'), 0)
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('c'), id('a'), id('b')])
    expect(viewport.snapshot.getSnapshot().paneRatios).toEqual([3 / 6, 1 / 6, 2 / 6])
    viewport.reorder(id('c'), 99)
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('a'), id('b'), id('c')])
    viewport.reorder(id('missing'), 0)
    viewport.reorder(id('a'), Number.NaN)
    expect(viewport.snapshot.getSnapshot().paneIds).toEqual([id('a'), id('b'), id('c')])
    viewport.dispose()
  })

  it('collapses panes to identity strips without persisting the posture', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('local')
    viewport.setEnabled(true)
    viewport.add(id('a')); viewport.add(id('b')); viewport.add(id('c'))
    viewport.setCollapsed(id('b'), true)
    expect(viewport.snapshot.getSnapshot().collapsedIds).toEqual([id('b')])
    // The last expanded pane cannot collapse.
    viewport.setCollapsed(id('c'), true)
    viewport.setCollapsed(id('a'), true)
    expect(viewport.snapshot.getSnapshot().collapsedIds).toEqual([id('b'), id('c')])
    // Collapsing the active pane moves focus to a still-expanded neighbor.
    viewport.setCollapsed(id('b'), false)
    viewport.focus(id('a'))
    viewport.setCollapsed(id('a'), true)
    expect(viewport.snapshot.getSnapshot().activePaneId).toBe(id('b'))
    // Focusing a strip expands only that pane; the other strip stays parked.
    viewport.focus(id('a'))
    expect(viewport.snapshot.getSnapshot().collapsedIds).toEqual([id('c')])
    viewport.setCollapsed(id('c'), false)
    expect(viewport.snapshot.getSnapshot().collapsedIds).toEqual([])
    // Collapse posture stays out of the durable record.
    viewport.setCollapsed(id('b'), true)
    const saved = JSON.parse(localStorage.getItem('dsh.conversation.workbenches.v2.local')!) as { workbenches: { paneIds: string[]; collapsedIds?: string[] }[] }
    expect(saved.workbenches[0]?.collapsedIds).toBeUndefined()
    // Removing a pane also removes its strip.
    viewport.remove(id('b'))
    expect(viewport.snapshot.getSnapshot().collapsedIds).toEqual([])
    viewport.dispose()
  })

  it('keeps the collapsed neighbor folded when another pane is already open', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    try {
      viewport.setPersistenceScope('local')
      viewport.setEnabled(true)
      viewport.add(id('a'))
      viewport.add(id('b'))
      viewport.add(id('c'))
      viewport.setCollapsed(id('c'), true)
      viewport.focus(id('b'))
      viewport.remove(id('b'))
      expect(viewport.snapshot.getSnapshot()).toMatchObject({
        paneIds: [id('a'), id('c')], activePaneId: id('a'), collapsedIds: [id('c')],
      })
      expect(h.opened.at(-1)).toBe(id('a'))
    } finally {
      viewport.dispose()
    }
  })

  it.each(['close', 'list update'])('expands only the new active pane after a solo pane disappears by %s', (action) => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    try {
      viewport.setPersistenceScope('local')
      viewport.setEnabled(true)
      viewport.add(id('a'))
      viewport.add(id('b'))
      viewport.add(id('c'))
      viewport.soloPane(id('b'))
      if (action === 'close') {
        viewport.remove(id('b'))
        expect(h.opened.at(-1)).toBe(id('c'))
      } else {
        viewport.markCatalogReady()
        const list = h.list.getSnapshot()
        h.list.set({
          ...list, ids: [id('a'), id('c')], current: id('a'),
          byId: { [id('a')]: list.byId[id('a')]!, [id('c')]: list.byId[id('c')]! },
        })
      }
      expect(viewport.snapshot.getSnapshot()).toMatchObject({
        paneIds: [id('a'), id('c')],
        activePaneId: action === 'close' ? id('c') : id('a'),
        collapsedIds: [action === 'close' ? id('a') : id('c')],
      })
    } finally {
      viewport.dispose()
    }
  })

  it('solos one pane by collapsing the rest and restores them on repeat', () => {
    const h = harness()
    const viewport = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
    viewport.setPersistenceScope('local')
    viewport.setEnabled(true)
    viewport.add(id('a')); viewport.add(id('b')); viewport.add(id('c'))
    viewport.soloPane(id('b'))
    expect(viewport.snapshot.getSnapshot().collapsedIds).toEqual([id('a'), id('c')])
    expect(viewport.snapshot.getSnapshot().activePaneId).toBe(id('b'))
    viewport.soloPane(id('b'))
    expect(viewport.snapshot.getSnapshot().collapsedIds).toEqual([])
    // Soloing a collapsed pane expands it and collapses the rest.
    viewport.setCollapsed(id('c'), true)
    viewport.soloPane(id('c'))
    expect(viewport.snapshot.getSnapshot().collapsedIds).toEqual([id('a'), id('b')])
    expect(viewport.snapshot.getSnapshot().activePaneId).toBe(id('c'))
    viewport.dispose()
  })

})

it('migrates only catalog-proven legacy identities and persists same-ID panes separately', async () => {
  const { clientSessionKey } = await import('@deepseek-ai/dsh-client-runtime/client')
  const h = harness()
  const personal = clientSessionKey({ kind: 'personal' }, id('same'))
  const project = clientSessionKey({ kind: 'project', projectId: 7 }, id('same'))
  const unique = clientSessionKey({ kind: 'project', projectId: 8 }, id('unique'))
  h.sessions.keyFor = (value, target = { kind: 'personal' }) => clientSessionKey(target, value)
  h.list.set({ ...h.list.getSnapshot(), ids: [personal, project, unique], current: personal,
    byId: Object.fromEntries([personal, project, unique]
      .map(key => [key, { id: key, displayTitle: key, running: false, blank: false, updatedAt: 1 }])),
  })
  localStorage.setItem('dsh.conversation.workbenches.v2.account%3A1', JSON.stringify({ version: 2, mode: 'workbench', activeId: 'default', workbenches: [
    { id: 'default', name: 'Existing', paneIds: ['same', 'unique'], activePaneId: 'same', paneRatios: [0.3, 0.7], updatedAt: 1 },
  ] }))
  const view = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
  try {
    view.setPersistenceScope('account:1')
    view.reconcileSessionKeys(value => value === id('unique') ? unique : undefined)
    expect(view.snapshot.getSnapshot()).toMatchObject({ paneIds: [unique], activePaneId: unique, paneRatios: [1], collapsedIds: [] })
    view.markCatalogReady()
    expect(view.add(personal)).toEqual({ ok: true })
    expect(view.add(project)).toEqual({ ok: true })
    expect(view.snapshot.getSnapshot().paneIds).toEqual([unique, personal, project])
    const saved = JSON.parse(localStorage.getItem('dsh.conversation.workbenches.v3.account%3A1')!) as { version: number; workbenches: { paneIds: string[] }[] }
    expect(saved.version).toBe(3)
    expect(saved.workbenches[0]?.paneIds).toEqual([unique, personal, project])
    view.remove(project)
    expect(view.snapshot.getSnapshot().paneIds).toContain(personal)
  } finally { view.dispose() }
})

it('uses the saved v2 encoding for opaque IDs and never stages a lexical v3 lookalike before catalog verification', async () => {
  const { clientSessionKey } = await import('@deepseek-ai/dsh-client-runtime/client')
  const h = harness()
  const lookalike = clientSessionKey({ kind: 'project', projectId: 7 }, id('other'))
  const correct = clientSessionKey({ kind: 'personal' }, lookalike)
  h.sessions.keyFor = (value, target = { kind: 'personal' }) => clientSessionKey(target, value)
  h.list.set({ ...h.list.getSnapshot(), phase: 'pending', ids: [lookalike, correct], current: undefined,
    byId: Object.fromEntries([lookalike, correct].map(key => [key, {
      id: key, displayTitle: key, running: false, blank: false, updatedAt: 1,
    }])),
  })
  const storageKey = 'dsh.conversation.workbenches.v2.local'
  const saved = JSON.stringify({ version: 2, mode: 'workbench', activeId: 'default', workbenches: [
    { id: 'default', name: 'Opaque ID', paneIds: [lookalike], activePaneId: lookalike, paneRatios: [1], updatedAt: 1 },
  ] })
  localStorage.setItem(storageKey, saved)
  const view = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
  try {
    view.setPersistenceScope('local')
    view.setEnabled(true)
    expect(view.sessionKeyVersion()).toBe(2)
    expect(view.snapshot.getSnapshot().paneIds).toEqual([])
    expect(h.opened).toEqual([])
    expect(h.staged.flat()).not.toContain(lookalike)
    expect(localStorage.getItem('dsh.conversation.workbenches.v3.local')).toBeNull()
    expect(localStorage.getItem(storageKey)).toBe(saved)
    view.markCatalogReady()
    expect(view.currentWorkbench().paneIds).toEqual([lookalike])
    h.list.set({ ...h.list.getSnapshot(), phase: 'ready' })
    expect(view.sessionKeyVersion()).toBe(3)
    expect(view.snapshot.getSnapshot().paneIds).toEqual([correct])
    expect(h.staged.at(-1)).toEqual([correct])
    expect(h.opened).not.toContain(lookalike)
    expect(JSON.parse(localStorage.getItem('dsh.conversation.workbenches.v3.local')!)).toMatchObject({
      version: 3, workbenches: [{ paneIds: [correct] }],
    })
  } finally { view.dispose() }
})

it('does not adopt the restored active pane before the joint sessions/workspaces baseline resolves', async () => {
  const h = harness()
  const alpha = clientSessionKey({ kind: 'personal' }, id('alpha'))
  const beta = clientSessionKey({ kind: 'project', projectId: 7 }, id('beta'))
  h.sessions.keyFor = (value, target = { kind: 'personal' }) => clientSessionKey(target, value)
  h.list.set({ ...h.list.getSnapshot(), phase: 'pending', current: undefined, ids: [alpha, beta],
    byId: Object.fromEntries([alpha, beta].map(key => [key, {
      id: key, displayTitle: key, running: false, blank: false, updatedAt: 1,
    }])),
  })
  const workspaceList = createSnapshotStore<{ phase: string; archivedSessionIds: SessionId[] }>({ phase: 'pending', archivedSessionIds: [] })
  const workspaces = { list: workspaceList } as never
  localStorage.setItem('dsh.conversation.workbenches.v3.account%3A1', JSON.stringify({ version: 3, mode: 'workbench', activeId: 'default', workbenches: [
    { id: 'default', name: 'Saved', paneIds: [alpha, beta], activePaneId: beta, paneRatios: [0.5, 0.5], updatedAt: 1 },
  ] }))
  const view = new ConversationViewportController(h.sessions, createConversationViewportStore().create(), workspaces)
  try {
    view.setPersistenceScope('account:1')
    view.setEnabled(true)
    // Catalog verification clears while both lists are still pending — the
    // restore-adoption select must wait for the joint baseline, not fire on
    // catalog readiness alone.
    view.setPaneVerification({})
    view.markCatalogReady()
    expect(h.opened).toEqual([])

    h.list.set({ ...h.list.getSnapshot(), phase: 'ready' })
    expect(h.opened).toEqual([])

    workspaceList.set({ phase: 'ready', archivedSessionIds: [] })
    expect(h.opened).toEqual([beta])
    expect(h.list.getSnapshot().current).toBe(beta)
  } finally { view.dispose() }
})

it('preserves hidden layout identities when unused runtimes unload and verifies them again before re-entry', async () => {
  const { clientSessionKey } = await import('@deepseek-ai/dsh-client-runtime/client')
  const h = harness()
  const personal = clientSessionKey({ kind: 'personal' }, id('same'))
  const project = clientSessionKey({ kind: 'project', projectId: 7 }, id('same'))
  h.sessions.keyFor = (value, target = { kind: 'personal' }) => clientSessionKey(target, value)
  const byId = Object.fromEntries([personal, project].map(key => [key, {
    id: key, displayTitle: key, running: false, blank: false, updatedAt: 1,
  }]))
  h.list.set({ ...h.list.getSnapshot(), ids: [personal, project], byId, current: personal })
  const view = new ConversationViewportController(h.sessions, createConversationViewportStore().create())
  try {
    view.setPersistenceScope('account:1')
    view.setEnabled(true)
    view.add(personal)
    view.add(project)
    view.markCatalogReady()
    view.setMode('single')
    h.list.set({ ...h.list.getSnapshot(), ids: [personal], byId: { [personal]: byId[personal]! }, current: personal })
    expect(view.currentWorkbench().paneIds).toEqual([personal, project])
    expect(h.staged.at(-1)).toEqual([])
    view.setMode('workbench')
    expect(view.needsCatalogRestore()).toBe(true)
    expect(view.snapshot.getSnapshot().paneIds).toEqual([personal, project])
    h.opened.length = 0
    expect(() => { view.focus(project) }).not.toThrow()
    expect(h.opened).toEqual([])
    h.list.set({ ...h.list.getSnapshot(), ids: [personal, project], byId })
    view.reconcileSessionKeys(value => value)
    view.markCatalogReady()
    expect(h.staged.at(-1)).toEqual([personal, project])
    expect(h.opened.at(-1)).toBe(project)
  } finally { view.dispose() }
})
