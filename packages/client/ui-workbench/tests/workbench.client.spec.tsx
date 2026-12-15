// @vitest-environment jsdom
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { clientSessionKey, createSnapshotStore, type ConversationViewportSnapshot, type DeploymentContextSnapshot, type ProjectUiPolicySnapshot, type SessionListState, type SessionRuntimeTarget, type SessionId, type WorkspaceListState } from '@deepseek-ai/dsh-client-runtime/client'
import { SessionId as brandSessionId } from '@deepseek-ai/dsh-session/types'
import { WorkbenchEmpty } from '../src/client/components/WorkbenchEmpty.tsx'
import { WorkbenchPaneHeader } from '../src/client/components/WorkbenchPaneHeader.tsx'
import type { ShortcutCatalogEntry, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import { WorkbenchSidebar } from '../src/client/components/WorkbenchSidebar.tsx'
import { paneIdentity, ScopeTile } from '../src/client/components/ScopeTile.tsx'
import { WorkbenchToolbar } from '../src/client/components/WorkbenchToolbar.tsx'
import { createWorkbenchStore } from '../src/client/stores.ts'
import { parseWorkbenchCatalog } from '../src/client/catalog.ts'
import type { LegacyWorkbenchRestore, WorkbenchRestoreOptions } from '../src/client/layout-restore.ts'
import { zh } from '../src/client/locales.ts'

const SID_A = 'a' as SessionId
const SID_B = 'b' as SessionId
const t = makeTranslate(zh, {}) as never

function props() {
  const sessions = createSnapshotStore<SessionListState>({
    ids: [SID_A, SID_B],
    byId: {
      [SID_A]: { id: SID_A, displayTitle: 'Alpha', cwd: '/work/alpha', running: false, blank: false, updatedAt: 0 },
      [SID_B]: { id: SID_B, displayTitle: 'Beta', cwd: '/work/beta', running: true, blank: false, updatedAt: 0 },
    },
    archivedById: {},
    current: SID_A,
    phase: 'ready',
    state: 'idle', error: null,
    subagentsByParent: {},
    jobsBySession: {}, observedJobs: {},
    currentAddress: undefined,
  })
  const workspaces = createSnapshotStore<WorkspaceListState>({ items: [{ workspaceId: 'wa' as never, title: 'Workspace A', createdAt: '2026-09-08', updatedAt: '2026-09-08', path: '/work/alpha', sessionIds: [SID_A] }], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null, baselinesReady: true, recentWorkspaceId: undefined })
  const store = createWorkbenchStore().create()
  const policy = createSnapshotStore<ProjectUiPolicySnapshot>({
    scope: 'personal', theme: 'follow-user', revision: 0, accountPermissions: 'standard',
  })
  const deployment = createSnapshotStore<DeploymentContextSnapshot>({ phase: 'ready', showComputer: false, aggregateComputers: false })
  return {
    sessionsStore: sessions, workspacesStore: workspaces, deploymentStore: deployment,
    useStore: bindSnapshotSelector(store), actions: store.actions,
    useSessions: bindSnapshotSelector(sessions), useWorkspaces: bindSnapshotSelector(workspaces),
    useProjectPolicy: bindSnapshotSelector(policy),
    useDeployment: bindSnapshotSelector(deployment),
    usePanelInfo: bindSnapshotSelector(createSnapshotStore({ activePanelId: null })),
    useRemoteAccess: () => true,
  }
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('cross-computer personal conversation picker', () => {
  const a = { kind: 'personal' as const, runtimeId: '11111111-1111-4111-8111-111111111111',
    nodeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', nodeName: 'Mac' } as Extract<SessionRuntimeTarget, { kind: 'personal' }>
  const b = { kind: 'personal' as const, runtimeId: '22222222-2222-4222-8222-222222222222',
    nodeId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', nodeName: 'Ubuntu' } as Extract<SessionRuntimeTarget, { kind: 'personal' }>
  const row = (runtime: typeof a  ) => ({ sessionId: 'same-id', runtime,
    title: 'Same conversation', cwd: '/home/me', visibility: 'personal', creatorUserId: 1,
    creatorDisplayName: 'Me', updatedAt: 1, blank: false, canWrite: true })
  const serve = (targets: readonly (typeof a  )[] = [a, b]) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ personal: { id: 1, name: 'Me' },
      personalComplete: false, activeRuntime: a, projects: [], items: targets.map(row),
      personalWorkspaces: targets.map(runtime => ({ runtime, items: [], syncedAt: null })) })))
  }
  const toolbar = (p = props(), createSession = vi.fn(), chooseSession = vi.fn()) => {
    p.deploymentStore.set({ phase: 'ready', aggregateComputers: true, showComputer: true })
    render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench', paneIds: [], paneRatios: [], collapsedIds: [] }}
      tabbed={false} chooseSession={chooseSession} focusSession={vi.fn()} createSession={createSession} setMode={vi.fn()} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    return p
  }
  it('clears authorized results and disables the selected destination before a revoked directory can reload', async () => {
    const p = props(), revision = createSnapshotStore(0)
    const initial = parseWorkbenchCatalog({ personal: { id: 1, name: 'Me' }, activeRuntime: a, personalComplete: false,
      projects: [], paged: true, scopePartial: true, personalWorkspaces: [a, b].map(runtime => ({ runtime, items: [] })),
      items: [{ ...row(b), title: 'Private on Ubuntu' }] })
    const held = Promise.withResolvers<typeof initial>()
    const readCatalog = vi.fn(() => revision.getSnapshot() === 0 ? Promise.resolve(initial) : held.promise)
    p.deploymentStore.set({ phase: 'ready', aggregateComputers: true, showComputer: true })
    render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench', paneIds: [], paneRatios: [], collapsedIds: [] }}
      tabbed={false} chooseSession={vi.fn()} focusSession={vi.fn()} createSession={vi.fn()} setMode={vi.fn()} t={t}
      readCatalog={readCatalog} catalogAuthority={revision} />)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByRole('button', { name: /Private on Ubuntu/ })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Ubuntu/ }))
    const create = screen.getByRole('button', { name: '新建对话' })
    expect(create.hasAttribute('disabled')).toBe(false)
    await act(async () => { revision.set(1) })
    expect(screen.queryByRole('button', { name: /Private on Ubuntu/ })).toBeNull()
    expect(create.hasAttribute('disabled')).toBe(true)
    await act(async () => { held.reject(new Error('Revoked')) })
    expect(screen.queryByRole('button', { name: /Alpha|Private on Ubuntu/ })).toBeNull()
    expect(await screen.findByText('会话目录暂时不可用。')).toBeTruthy()
  })
  it('keeps identical raw ids on two computers selectable and filters all personal histories', async () => {
    serve()
    const choose = vi.fn(async () => ({ ok: true as const }))
    toolbar(props(), vi.fn(), choose)
    await screen.findByRole('button', { name: 'Same conversation /home/me Ubuntu' })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /个人空间.*Me/ }))
    expect(screen.getByRole('button', { name: 'Same conversation /home/me Mac' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '新建对话' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Same conversation /home/me Ubuntu' }))
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'same-id', runtime: b }), false, expect.any(AbortSignal))
  })
  it('offers authorized conversations before their selected project name finishes loading', async () => {
    const p = props()
    p.deploymentStore.set({ phase: 'ready', aggregateComputers: true, showComputer: true })
    const pending = Promise.withResolvers<{ projectId: number; name: string } | undefined>()
    const project = { ...b, kind: 'project', projectId: 9, projectName: '#9' }
    const catalog = parseWorkbenchCatalog({ personal: { id: 1, name: 'Me' }, personalComplete: false, activeRuntime: a,
      projects: [{ ...project, name: '#9', mode: 'rw' }], paged: true,
      items: [{ ...row(b), runtime: project, visibility: 'project', title: 'Authorized conversation' }] })
    const read = vi.fn(async (scope: string) => scope === '9' ? pending.promise : undefined)
    render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench', paneIds: [], paneRatios: [], collapsedIds: [] }}
      tabbed={false} chooseSession={vi.fn()} focusSession={vi.fn()} createSession={vi.fn()} setMode={vi.fn()} t={t}
      readCatalog={async () => catalog} readProjectDisplay={read} />)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByRole('button', { name: /Authorized conversation/ })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /#9/ }))
    await waitFor(() =>{  expect(read).toHaveBeenCalledWith('9', expect.any(AbortSignal)) })
    expect(screen.getByRole('button', { name: /Authorized conversation/ }).hasAttribute('disabled')).toBe(false)
    expect(screen.queryByText('From owner')).toBeNull()
    await act(async () => { pending.resolve({ projectId: 9, name: 'From owner' }) })
    expect(await screen.findByText('From owner', { exact: true })).toBeTruthy()
  })

  it('bounds rendered rows for a large granted catalog while searching every computer without starting work', async () => {
    const targets = Array.from({ length: 20 }, (_, index) => ({ ...a,
      runtimeId: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      nodeId: `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`, nodeName: `Computer ${index}` }))
    const items = targets.flatMap((runtime, computer) => Array.from({ length: 80 }, (_, index) => ({
      ...row(runtime as typeof a), sessionId: `conversation-${index}`, title: computer === 19 && index === 79
        ? 'Last conversation' : `Conversation ${computer}-${index}`,
    })))
    const fetcher = vi.fn(async () => Response.json({ personal: { id: 1, name: 'QA' }, personalComplete: true,
      activeRuntime: targets[0], projects: [], items, personalWorkspaces: targets.map(runtime => ({ runtime, items: [] })) }))
    vi.stubGlobal('fetch', fetcher)
    const choose = vi.fn(), create = vi.fn()
    toolbar(props(), create, choose)
    await screen.findByRole('button', { name: /显示更多对话/ })
    const rows = () => screen.getAllByRole('button').filter(button => button.textContent?.includes('Conversation '))
    expect(rows()).toHaveLength(50)
    fireEvent.click(screen.getByRole('button', { name: /显示更多对话/ }))
    expect(rows()).toHaveLength(100)
    const requests = fetcher.mock.calls.length
    fireEvent.change(screen.getByPlaceholderText('搜索会话或路径'), { target: { value: 'Last conversation' } })
    expect(screen.getByRole('button', { name: /Last conversation/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /显示更多对话/ })).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(requests)
    expect(choose).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })
  it('creates on the explicitly selected personal computer without changing another pane', async () => {
    serve()
    const create = vi.fn(async () => ({ ok: true as const }))
    toolbar(props(), create)
    await screen.findByRole('button', { name: 'Same conversation /home/me Ubuntu' })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Ubuntu.*个人空间/ }))
    expect(screen.queryByRole('button', { name: 'Same conversation /home/me Mac' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    expect(create).toHaveBeenCalledWith(b, false, expect.any(AbortSignal))
  })
  it('adds newly loaded personal summaries only while their exact Runtime remains allocated', async () => {
    serve([a])
    const p = props(), local = clientSessionKey(a, SID_A), revoked = clientSessionKey(b, SID_B)
    p.sessionsStore.set({ ...p.sessionsStore.getSnapshot(), ids: [local, revoked], byId: {
      [local]: { id: local, runtime: a, displayTitle: 'New local conversation', blank: false, updatedAt: 2, running: false },
      [revoked]: { id: revoked, runtime: b, displayTitle: 'Revoked conversation', blank: false, updatedAt: 2, running: false },
    } })
    toolbar(p)
    await screen.findByRole('button', { name: 'Same conversation /home/me Mac' })
    expect(screen.getByRole('button', { name: 'New local conversation Mac' })).toBeTruthy()
    expect(screen.queryByText('Revoked conversation')).toBeNull()
  })
  it('keeps single-computer labels simple while creating on the exact local Runtime', async () => {
    serve([a])
    const create = vi.fn(async () => ({ ok: true as const })), p = toolbar(props(), create)
    act(() => { p.deploymentStore.set({ phase: 'ready', aggregateComputers: false, showComputer: false }) })
    await screen.findByRole('button', { name: 'Same conversation /home/me' })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    expect(screen.queryByRole('menuitem', { name: /Mac/ })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: /个人空间.*Me/ }))
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    expect(create).toHaveBeenCalledWith(a, false, expect.any(AbortSignal))
  })
  it('blocks a previously selected remote Runtime when aggregation becomes unavailable', async () => {
    serve()
    const create = vi.fn(), p = toolbar(props(), create)
    await screen.findByRole('button', { name: 'Same conversation /home/me Ubuntu' })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Ubuntu.*个人空间/ }))
    act(() => { p.deploymentStore.set({ phase: 'ready', aggregateComputers: false, showComputer: false }) })
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    expect(create).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '新建对话' }).hasAttribute('disabled')).toBe(true)
  })
  it('requires an exact personal Runtime from a single-computer project page with multiple personal allocations', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ personal: { id: 1, name: 'Me' },
      personalComplete: false, activeRuntime: { kind: 'project', projectId: 7 }, projects: [], items: [],
      personalWorkspaces: [a, { ...b, nodeId: a.nodeId }].map(runtime => ({ runtime, items: [] })) })))
    const create = vi.fn(async () => ({ ok: true as const })), p = toolbar(props(), create)
    act(() => { p.deploymentStore.set({ phase: 'ready', aggregateComputers: false, showComputer: false,
      context: { mode: 'single', revision: '1', entry: { nodeId: a.nodeId!, name: 'Mac' }, primary: null,
        scope: 'local', role: 'standalone', refreshAfterMs: 30000, legacyMigrationRequired: false } }) })
    await waitFor(() => { expect(fetch).toHaveBeenCalled() })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /个人空间.*Me/ }))
    expect(screen.getByRole('button', { name: '新建对话' }).hasAttribute('disabled')).toBe(true)
    expect(create).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /个人空间 · 11111111/ }))
    expect(screen.queryByText('Mac')).toBeNull()
    expect(screen.queryByText('Ubuntu')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    expect(create).toHaveBeenCalledWith(a, false, expect.any(AbortSignal))
  })
})

describe('workbench components', () => {

  it('does not reinsert local sessions excluded by the account catalog', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      personalComplete: true, personal: { id: 1, name: 'admin' }, activeRuntime: { kind: 'personal' }, projects: [],
      items: [{ sessionId: SID_B, runtime: { kind: 'personal' }, title: 'Beta', cwd: '/work/beta',
        visibility: 'personal', creatorUserId: 1, creatorDisplayName: 'admin', updatedAt: 0, blank: false, canWrite: true }],
    }))))
    render(<WorkbenchToolbar {...props()} viewport={{ mode: 'workbench', paneIds: [], paneRatios: [], collapsedIds: [] }}
      tabbed={false} chooseSession={vi.fn()} focusSession={vi.fn()} createSession={vi.fn()} setMode={vi.fn()} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Alpha /work/alpha' })).toBeNull() })
    expect(screen.getByRole('button', { name: 'Beta /work/beta' })).toBeTruthy()
  })
  it('adds a listed session from the toolbar menu and exposes single mode', async () => {
    const addSession = vi.fn(async () => ({ ok: true as const }))
    const setSingle = vi.fn()
    const viewport = { mode: 'workbench' as const, paneIds: [], paneRatios: [], collapsedIds: [] }
    render(<WorkbenchToolbar
      {...props()} viewport={viewport} tabbed={false} chooseSession={addSession}
      focusSession={vi.fn()} createSession={vi.fn()} setMode={setSingle} t={t}
    />)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    fireEvent.click(screen.getByRole('button', { name: 'Alpha /work/alpha' }))
    expect(addSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SID_A }), false, expect.any(AbortSignal))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    fireEvent.click(screen.getByRole('button', { name: '选择工作台' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '退出工作台' }))
    expect(setSingle).toHaveBeenCalledWith('single')
  })

  it('renders the empty action and invokes the supplied add callback', () => {
    const p = props()
    const add = vi.spyOn(p.actions, 'openPicker')
    render(<WorkbenchEmpty {...p} viewport={{ mode: 'workbench', paneIds: [], paneRatios: [], collapsedIds: [] }} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    expect(add).toHaveBeenCalledOnce()
  })

  it('keeps an unverified empty layout from opening a chooser that cannot save', () => {
    const p = props()
    const add = vi.spyOn(p.actions, 'openPicker')
    render(<WorkbenchEmpty {...p} viewport={{ mode: 'workbench', paneIds: [], paneRatios: [], collapsedIds: [], pendingIdentity: true }} t={t} />)
    expect(screen.getByText(/尚未核实会话归属/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    expect(add).not.toHaveBeenCalled()
  })

  it('shows workspace basename, running state, and pane close/focus actions', () => {
    const onFocus = vi.fn()
    const onClose = vi.fn()
    render(<WorkbenchPaneHeader
      {...props()}
      sessionId={SID_B}
      active
      onFocus={onFocus}
      onClose={onClose}
      maximized={false}
      onMaximize={vi.fn()}
      replacePane={vi.fn()}
      movePane={vi.fn()}
      useSession={(() => undefined) as never}
      useProjection={(() => undefined)}
      useInput={(() => undefined) as never}
      inputActions={{} as never}
      t={t}
    />)
    expect(screen.getByText('Beta')).toBeTruthy()
    expect(screen.getByText('个人空间 · beta')).toBeTruthy()
    fireEvent.click(screen.getByRole('banner'))
    expect(onFocus).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '关闭面板' }))
    expect(onClose).toHaveBeenCalledOnce()
  })
  it('routes the overflow menu actions to replace and move pane', () => {
    const replacePane = vi.fn()
    const movePane = vi.fn()
    render(<WorkbenchPaneHeader
      {...props()}
      sessionId={SID_B}
      active
      maximized={false}
      onFocus={vi.fn()}
      onClose={vi.fn()}
      onMaximize={vi.fn()}
      replacePane={replacePane}
      movePane={movePane}
      useSession={(() => undefined) as never}
      useProjection={(() => undefined)}
      useInput={(() => undefined) as never}
      inputActions={{} as never}
      t={t}
    />)
    const more = screen.getByRole('button', { name: '更多面板操作' })
    fireEvent.click(more)
    fireEvent.click(screen.getByRole('menuitem', { name: '替换当前面板' }))
    expect(replacePane).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '更多面板操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '向前移动' }))
    expect(movePane).toHaveBeenCalledWith('previous')
    fireEvent.click(screen.getByRole('button', { name: '更多面板操作' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '向后移动' }))
    expect(movePane).toHaveBeenCalledWith('next')
  })
  it('requires an explicit replacement when full, but allows focusing a duplicate', () => {
    const choose = vi.fn(async () => ({ ok: true as const }))
    const p = props()
    render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench', paneIds: [SID_A, 'c' as SessionId, 'd' as SessionId, 'e' as SessionId], paneRatios: [1, 1, 1, 1], collapsedIds: [], activePaneId: SID_A }} tabbed={false} chooseSession={choose} focusSession={vi.fn()} createSession={vi.fn()} setMode={vi.fn()} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    expect(screen.getByText(/工作台最多同时打开 4 个对话/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Beta /work/beta' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '替换当前面板' }))
    fireEvent.click(screen.getByRole('button', { name: 'Beta /work/beta' }))
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SID_B }), true, expect.any(AbortSignal))
  })

  it('creates only in the chosen Workspace and keeps a failed create visible', async () => {
    const create = vi.fn().mockRejectedValueOnce(new Error('Workspace unavailable')).mockResolvedValue({ ok: true })
    render(<WorkbenchToolbar {...props()} viewport={{ mode: 'workbench', paneIds: [], paneRatios: [], collapsedIds: [] }} tabbed={false} chooseSession={vi.fn()} focusSession={vi.fn()} createSession={create} setMode={vi.fn()} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    expect(screen.getByRole('button', { name: '新建对话' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '个人空间' }))
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('Workspace unavailable') })
    expect(create).toHaveBeenCalledWith({ kind: 'personal' }, false, expect.any(AbortSignal))
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('numbers matching tab names in pane order and keeps the status in each accessible name', () => {
    const p = props()
    const list = p.sessionsStore.getSnapshot()
    const ids = [SID_A, SID_B, brandSessionId('third')]
    const byId = Object.fromEntries(ids.map(id => [id, { id, displayTitle: '周报', running: false, blank: false, updatedAt: 0 }]))
    p.sessionsStore.set({ ...list, ids, byId })
    render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench', paneIds: ids, paneRatios: [1, 1, 1], collapsedIds: [], activePaneId: SID_B }}
      tabbed chooseSession={vi.fn()} focusSession={vi.fn()} createSession={vi.fn()} setMode={vi.fn()} t={t} />)
    for (const position of [1, 2, 3]) {
      const tab = screen.getByRole('tab', { name: `${position} · 周报 就绪` })
      expect(tab.title).toBe(`${position} · 周报 · 就绪`)
    }
  })

  it('exposes tab status and arrow-key navigation, and an entry from single mode', () => {
    const focus = vi.fn()
    const changeMode = vi.fn()
    const p = props()
    const view = render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench', paneIds: [SID_A, SID_B], paneRatios: [1, 1], collapsedIds: [], activePaneId: SID_A }} tabbed chooseSession={vi.fn()} focusSession={focus} createSession={vi.fn()} setMode={changeMode} t={t} />)
    const tabs = screen.getAllByRole('tab')
    expect(screen.getByRole('tab', { name: 'Beta 运行中' })).toBe(tabs[1])
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' })
    expect(focus).toHaveBeenCalledWith(SID_B)
    view.rerender(<WorkbenchToolbar {...p} viewport={{ mode: 'single', paneIds: [], paneRatios: [], collapsedIds: [] }} tabbed={false} chooseSession={vi.fn()} focusSession={focus} createSession={vi.fn()} setMode={changeMode} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '选择工作台' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /我的工作台/ }))
    expect(changeMode).toHaveBeenCalledWith('workbench')
  })

})


describe('workbench account targets and asynchronous chooser', () => {
  const directory = {
    personalComplete: true, personal: { id: 1, name: 'My space' }, activeRuntime: { kind: 'project', projectId: 7 },
    projects: [{ projectId: 7, name: 'Team', mode: 'rw' }, { projectId: 8, name: 'Read only', mode: 'ro' }],
    items: [
      { sessionId: 'project', title: 'Project conversation', runtime: { kind: 'project', projectId: 7, projectName: 'Team' }, visibility: 'project', creatorUserId: 1, creatorDisplayName: 'A', updatedAt: 1, blank: false, canWrite: true },
      { sessionId: 'personal', runtime: { kind: 'personal' }, title: 'Private', cwd: '/personal', visibility: 'personal', creatorUserId: 1, creatorDisplayName: 'A', updatedAt: 1, blank: false, canWrite: true },
    ],
  }
  function serve(value: unknown = directory) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(value))))
  }
  function toolbar(overrides: Partial<ComponentProps<typeof WorkbenchToolbar>> = {}) {
    const p = props()
    const actions = {
      chooseSession: vi.fn(async () => ({ ok: true as const })),
      focusSession: vi.fn(),
      createSession: vi.fn(async () => ({ ok: true as const })),
      setMode: vi.fn(),
    }
    const view = render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench', paneIds: [], paneRatios: [], collapsedIds: [] }} tabbed={false} {...actions} t={t} {...overrides} />)
    return { ...p, ...actions, view }
  }

  it('hides rows from a previous query before the next result arrives', async () => {
    const page = parseWorkbenchCatalog({ ...directory, paged: true, nextCursor: 'B' })
    const next = Promise.withResolvers<typeof page>()
    const readCatalog = vi.fn().mockResolvedValueOnce(page).mockReturnValueOnce(next.promise)
    toolbar({ readCatalog })
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByRole('button', { name: /Project conversation/ })
    fireEvent.change(screen.getByLabelText('搜索会话或路径'), { target: { value: 'Private' } })
    expect(screen.queryByRole('button', { name: /Project conversation/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '更多对话' })).toBeNull()
    await act(async () => { next.resolve({ ...page, items: page.items.slice(1) }) })
    expect(screen.getByRole('button', { name: /Private/ })).toBeTruthy()
  })

  it('keeps earlier rows while retrying the failed conversation page', async () => {
    const first = parseWorkbenchCatalog({ ...directory, paged: true, nextCursor: 'B', items: directory.items.slice(0, 1) })
    const second = parseWorkbenchCatalog({ ...directory, paged: true, items: directory.items.slice(1) })
    const readCatalog = vi.fn<NonNullable<ComponentProps<typeof WorkbenchToolbar>['readCatalog']>>()
      .mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce(second)
    toolbar({ readCatalog })
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    fireEvent.click(await screen.findByRole('button', { name: '更多对话' }))
    fireEvent.click(await screen.findByRole('button', { name: '重新读取目录' }))
    await screen.findByRole('button', { name: /Private/ })
    expect(screen.getByRole('button', { name: /Project conversation/ })).toBeTruthy()
    expect(readCatalog).toHaveBeenLastCalledWith(expect.any(AbortSignal), expect.objectContaining({ cursor: 'B' }))
  })

  it('shows the fixed computer for an empty project and retains that target when creating its first conversation', async () => {
    const nodeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    serve({ ...directory, projects: [{ projectId: 9, name: 'Empty project', mode: 'rw', nodeId, nodeName: 'Ubuntu' }], items: [] })
    const h = toolbar()
    act(() => { h.deploymentStore.set({ phase: 'ready', showComputer: true, aggregateComputers: true }) })
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByText('暂无可添加的会话')
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Empty project.*Ubuntu/ }))
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    await waitFor(() => { expect(h.createSession).toHaveBeenCalledExactlyOnceWith({
      kind: 'project', projectId: 9, projectName: 'Empty project', nodeId, nodeName: 'Ubuntu',
    }, false, expect.any(AbortSignal)) })
  })

  it('offers an explicit legacy-owner choice without guessing or discarding the saved layout', async () => {
    serve()
    const rows = parseWorkbenchCatalog(directory).items.map(row => ({ ...row, sessionId: SID_A }))
    const recovery: LegacyWorkbenchRestore = { workbenchId: 'saved', issues: [{ sessionId: SID_A, candidates: rows }] }
    let completed = false
    const hydrateCatalog = vi.fn(async (_catalog: unknown, _panes: readonly SessionId[], options?: WorkbenchRestoreOptions) => {
      if (options?.selection !== undefined) completed = true
      return completed ? undefined : recovery
    })
    toolbar({ hydrateCatalog, needsCatalogRestore: () => true,
      currentWorkbench: () => ({ id: 'saved', name: 'Saved', paneIds: [SID_A], updatedAt: 1 }),
      viewport: { mode: 'workbench', pendingIdentity: true, paneIds: [], paneRatios: [], collapsedIds: [] } })
    fireEvent.click(await screen.findByRole('button', { name: '确认原对话环境' }))
    expect(screen.getByRole('button', { name: '恢复工作台' }).hasAttribute('disabled')).toBe(true)
    const target = clientSessionKey(rows[0]!.runtime, SID_A)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: target } })
    fireEvent.click(screen.getByRole('button', { name: '恢复工作台' }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    const selection = hydrateCatalog.mock.calls.find(call => call[2]?.selection !== undefined)?.[2]
    expect(selection?.selection).toEqual({ workbenchId: 'saved', owners: { [SID_A]: target } })
  })

  it('keeps the layout menu open when the same root controls move from the Hero to the session header', () => {
    const p = props()
    const switchWorkbench = vi.fn()
    const common = { ...p, viewport: { mode: 'single' as const, paneIds: [], paneRatios: [], collapsedIds: [] }, tabbed: false,
      chooseSession: vi.fn(), focusSession: vi.fn(), createSession: vi.fn(), setMode: vi.fn(), switchWorkbench, t }
    const hero = render(<WorkbenchToolbar {...common} />)
    fireEvent.click(screen.getByRole('button', { name: '选择工作台' }))
    expect(screen.getByRole('menuitem', { name: /我的工作台/ })).toBeTruthy()
    hero.unmount()
    render(<WorkbenchToolbar {...common} inline />)
    fireEvent.click(screen.getByRole('menuitem', { name: /我的工作台/ }))
    expect(switchWorkbench).toHaveBeenCalledWith('default')
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('hydrates project identities and filters choices by Workspace and query', async () => {
    serve()
    const hydrateCatalog = vi.fn(async () => {})
    toolbar({ hydrateCatalog, needsCatalogRestore: () => true })
    await waitFor(() => { expect(hydrateCatalog).toHaveBeenCalledWith(expect.objectContaining({ activeRuntime: { kind: 'project', projectId: 7, projectName: 'Team' } }), [], { signal: expect.any(AbortSignal) as AbortSignal }) })
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByRole('button', { name: 'Project conversation' })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Team/ }))
    expect(screen.queryByRole('button', { name: 'Private /personal' })).toBeNull()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'missing' } })
    expect(screen.getByText('暂无可添加的会话')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Team' } })
    expect(screen.getByRole('button', { name: 'Project conversation' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Read only/ }))
    expect(screen.getByRole('button', { name: '新建对话' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '关闭选择器' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('hydrates restored panes arriving after the account catalog without refetching that catalog', async () => {
    serve()
    const p = props()
    const actions = {
      chooseSession: vi.fn(async () => ({ ok: true as const })), focusSession: vi.fn(),
      createSession: vi.fn(async () => ({ ok: true as const })), setMode: vi.fn(),
      hydrateCatalog: vi.fn(async () => {}),
    }
    const view = render(<WorkbenchToolbar {...p} {...actions} needsCatalogRestore={() => true} t={t} tabbed={false}
      viewport={{ mode: 'workbench', paneIds: [], paneRatios: [], collapsedIds: [] }} />)
    await waitFor(() => {
      expect(actions.hydrateCatalog).toHaveBeenCalledWith(expect.any(Object), [], { signal: expect.any(AbortSignal) as AbortSignal })
    })
    view.rerender(<WorkbenchToolbar {...p} {...actions} t={t} tabbed={false}
      viewport={{ mode: 'workbench', paneIds: [SID_A, SID_B], paneRatios: [0.5, 0.5], collapsedIds: [] }} />)
    await waitFor(() => {
      expect(actions.hydrateCatalog).toHaveBeenLastCalledWith(expect.any(Object), [SID_A, SID_B],
        { signal: expect.any(AbortSignal) as AbortSignal })
    })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it.each(['limit', 'unknown'] as const)('keeps a refused %s choice visible and reports remote errors', async (reason) => {
    serve()
    const chooseSession = vi.fn().mockResolvedValueOnce({ ok: false, reason }).mockRejectedValueOnce('transport lost').mockRejectedValueOnce(new Error('expired')).mockResolvedValue({ ok: false, reason: 'duplicate' })
    toolbar({ chooseSession })
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    const choice = await screen.findByRole('button', { name: 'Private /personal' })
    fireEvent.click(choice)
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain(reason === 'limit' ? '最多' : '不可访问') })
    fireEvent.click(choice)
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('transport lost') })
    fireEvent.click(choice)
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('expired') })
    fireEvent.click(choice)
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('creates in a selected project and exposes a non-Error rejection as localized failure', async () => {
    serve()
    const createSession = vi.fn().mockRejectedValueOnce(null).mockResolvedValue({ ok: true })
    toolbar({ createSession })
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByRole('button', { name: 'Workspace' })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Team/ }))
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('无法创建对话，请重试') })
    expect(createSession).toHaveBeenCalledWith({ kind: 'project', projectId: 7, projectName: 'Team' }, false, expect.any(AbortSignal))
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('retains the selection but refuses creation when its project has left the verified catalog', async () => {
    serve()
    const createSession = vi.fn(async () => ({ ok: true as const }))
    toolbar({ createSession })
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByRole('button', { name: 'Workspace' })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Team/ }))
    fireEvent.click(screen.getByRole('button', { name: '关闭选择器' }))

    serve({ ...directory, projects: [], items: [] })
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    const create = await screen.findByRole('button', { name: '新建对话' })
    await waitFor(() => { expect(create.hasAttribute('disabled')).toBe(true) })
    fireEvent.click(create)
    expect(createSession).not.toHaveBeenCalled()
  })

  it('ignores catalog completion after unmount and reports a failed catalog separately', async () => {
    const pending = Promise.withResolvers<Response>()
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(pending.promise)
    vi.stubGlobal('fetch', fetcher)
    const hydrateCatalog = vi.fn(async () => {})
    const first = toolbar({ hydrateCatalog, needsCatalogRestore: () => true })
    first.view.unmount()
    expect(fetcher).toHaveBeenCalledTimes(1)
    await act(async () => { pending.resolve(new Response(JSON.stringify(directory))) })
    expect(hydrateCatalog).not.toHaveBeenCalled()
    const ready = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })))
    toolbar({ catalogUnavailable: ready, needsCatalogRestore: () => true })
    await waitFor(() => { expect(ready).toHaveBeenCalledOnce() })
  })

  it('disables unsupported named-layout operations without disabling single mode', () => {
    const h = toolbar({ listWorkbenches: () => [{ id: 'w1', name: 'Studio', paneIds: [], updatedAt: 1 }] })
    fireEvent.click(screen.getByRole('button', { name: '选择工作台' }))
    for (const name of [/Studio/, '新建工作台', '重命名工作台', '复制工作台', '删除工作台']) {
      expect(screen.getByRole('menuitem', { name }).hasAttribute('disabled')).toBe(true)
    }
    fireEvent.click(screen.getByRole('menuitem', { name: '退出工作台' }))
    expect(h.setMode).toHaveBeenCalledExactlyOnceWith('single')
  })

  it('explains pending legacy ownership, refuses layout edits and allows directory retry and single mode', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(directory)))
    vi.stubGlobal('fetch', fetcher)
    const h = toolbar({ needsCatalogRestore: () => true,
      viewport: { mode: 'workbench', pendingIdentity: true, paneIds: [], paneRatios: [], collapsedIds: [] } })
    await waitFor(() => { expect(fetcher).toHaveBeenCalledOnce() })
    expect(screen.getByRole('status').textContent).toContain('尚未核实会话归属')
    expect(screen.getByRole('button', { name: '添加对话' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '选择工作台' }))
    for (const name of ['新建工作台', '重命名工作台', '复制工作台', '删除工作台']) {
      expect(screen.getByRole('menuitem', { name }).hasAttribute('disabled')).toBe(true)
    }
    fireEvent.click(screen.getByRole('menuitem', { name: '退出工作台' }))
    expect(h.setMode).toHaveBeenCalledWith('single')
    fireEvent.click(screen.getByRole('button', { name: '重新读取目录' }))
    await waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(2) })
    h.view.rerender(<WorkbenchToolbar {...h} viewport={{ mode: 'workbench', paneIds: [], paneRatios: [], collapsedIds: [] }} tabbed={false} t={t} />)
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('button', { name: '添加对话' }).hasAttribute('disabled')).toBe(false)
  })
})

describe('pane header controls', () => {
  function pane(sessionId: SessionId = SID_A, waiting = false) {
    const p = props()
    if (waiting) {
      const state = p.sessionsStore.getSnapshot()
      p.sessionsStore.set({ ...state, byId: { ...state.byId, [SID_A]: { ...state.byId[SID_A]!, pendingInteraction: 'approval' } } })
    }
    const callbacks = { onFocus: vi.fn(), onClose: vi.fn(), onMaximize: vi.fn(), replacePane: vi.fn(), movePane: vi.fn() }
    const view = render(<WorkbenchPaneHeader {...p} {...callbacks} sessionId={sessionId} active={false} maximized
      useSession={(() => undefined) as never} useProjection={() => undefined}
      useInput={(() => undefined) as never} inputActions={{} as never} t={t} />)
    return { ...callbacks, view }
  }
  it('shows waiting state and keeps maximize, close and menu actions separate from pane focus', async () => {
    const p = pane(SID_A, true)
    expect(screen.getByText('等待处理')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '还原布局' }))
    expect(p.onMaximize).toHaveBeenCalledOnce()
    expect(p.onFocus).not.toHaveBeenCalled()
    for (const [name, direction] of [['向前移动', 'previous'], ['向后移动', 'next']] as const) {
      fireEvent.click(screen.getByRole('button', { name: '更多面板操作' }))
      fireEvent.click(await screen.findByRole('menuitem', { name }))
      expect(p.movePane).toHaveBeenCalledWith(direction)
    }
    fireEvent.click(screen.getByRole('button', { name: '更多面板操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '替换当前面板' }))
    expect(p.replacePane).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '更多面板操作' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByRole('menu')).toBeNull() })
    fireEvent.click(screen.getByRole('button', { name: '关闭面板' }))
    expect(p.onClose).toHaveBeenCalledOnce()
  })
  it('keeps a missing Session identifiable and marks an idle known Session ready', () => {
    const missing = pane('missing' as SessionId)
    expect(screen.getByText('未命名对话')).toBeTruthy()
    expect(screen.getByText('尚未载入')).toBeTruthy()
    missing.view.unmount()
    pane()
    expect(screen.getByText('个人空间 · Workspace A')).toBeTruthy()
    expect(screen.getByText('就绪')).toBeTruthy()
  })
  it('exposes full pane identity and layout actions through the touch-accessible menu', async () => {
    const p = props()
    const onFocus = vi.fn()
    const onMaximize = vi.fn()
    const onToggleCollapse = vi.fn()
    render(<WorkbenchPaneHeader {...p} sessionId={SID_A} active maximized={false} collapsible
      onFocus={onFocus} onClose={vi.fn()} onMaximize={onMaximize} onToggleCollapse={onToggleCollapse}
      replacePane={vi.fn()} movePane={vi.fn()} useSession={(() => undefined) as never}
      useProjection={() => undefined} useInput={(() => undefined) as never} inputActions={{} as never} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '更多面板操作' }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByText('Alpha')).toBeTruthy()
    expect(within(menu).getByText('个人空间 · Workspace A')).toBeTruthy()
    fireEvent.click(within(menu).getByRole('menuitem', { name: '放大面板' }))
    expect(onMaximize).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '更多面板操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '收起面板' }))
    expect(onToggleCollapse).toHaveBeenCalledOnce()
    expect(onFocus).not.toHaveBeenCalled()
  })
  it('routes the pane files action to its own Workspace browser entry only when the runtime provides one', async () => {
    const p = props()
    const openFiles = vi.fn()
    const onFocus = vi.fn()
    const hooks = {
      useSession: (() => undefined) as never, useProjection: () => undefined,
      useInput: (() => undefined) as never, inputActions: {} as never,
    }
    const view = render(<WorkbenchPaneHeader {...p} {...hooks} sessionId={SID_B} active={false} maximized={false}
      onFocus={onFocus} onClose={vi.fn()} onMaximize={vi.fn()} replacePane={vi.fn()} movePane={vi.fn()}
      filesAvailable={() => true} openFiles={openFiles} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '更多面板操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Workspace 文件' }))
    expect(openFiles).toHaveBeenCalledOnce()
    expect(onFocus).not.toHaveBeenCalled()
    view.rerender(<WorkbenchPaneHeader {...p} {...hooks} sessionId={SID_B} active={false} maximized={false}
      onFocus={onFocus} onClose={vi.fn()} onMaximize={vi.fn()} replacePane={vi.fn()} movePane={vi.fn()}
      filesAvailable={() => false} openFiles={openFiles} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '更多面板操作' }))
    await screen.findByRole('menu')
    expect(screen.queryByRole('menuitem', { name: 'Workspace 文件' })).toBeNull()
  })
})

describe('toolbar files entry', () => {
  function renderToolbar(overrides: Partial<ComponentProps<typeof WorkbenchToolbar>> = {}) {
    const p = props()
    return render(<WorkbenchToolbar {...p} viewport={{ mode: 'single' as const, paneIds: [], paneRatios: [], collapsedIds: [] }} tabbed={false}
      chooseSession={vi.fn(async () => ({ ok: true as const }))} focusSession={vi.fn()}
      createSession={vi.fn(async () => ({ ok: true as const }))} setMode={vi.fn()}
      filesAvailable={() => true} openFiles={vi.fn()} t={t} {...overrides} />)
  }
  it('advertises the Workspace browser for a hosted single conversation', () => {
    const openFiles = vi.fn()
    renderToolbar({ openFiles })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace 文件' }))
    expect(openFiles).toHaveBeenCalledOnce()
  })
  it('stays hidden without a files provider or opener', () => {
    renderToolbar({ filesAvailable: () => false })
    expect(screen.queryByRole('button', { name: 'Workspace 文件' })).toBeNull()
    cleanup()
    renderToolbar({ filesAvailable: undefined })
    expect(screen.queryByRole('button', { name: 'Workspace 文件' })).toBeNull()
    cleanup()
    renderToolbar({ openFiles: undefined })
    expect(screen.queryByRole('button', { name: 'Workspace 文件' })).toBeNull()
  })
})

describe('workbench toolbar edge paths', () => {
  function renderToolbar(p = props(), overrides: Partial<ComponentProps<typeof WorkbenchToolbar>> = {}) {
    const view = render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench' as const, paneIds: [], paneRatios: [], collapsedIds: [] }} tabbed={false}
      chooseSession={vi.fn(async () => ({ ok: true as const }))} focusSession={vi.fn()}
      createSession={vi.fn(async () => ({ ok: true as const }))} setMode={vi.fn()} t={t} {...overrides} />)
    return view
  }
  function fileProps() {
    const list = vi.fn(async () => ({ entries: [], truncated: false }))
    return {
      list,
      overrides: {
        listWorkspaceDirectory: list as never,
        openWorkspaceResource: vi.fn(),
      },
    }
  }

  it('binds a pane-opened Workspace browser to its own session and project target', async () => {
    const p = props()
    const { list, overrides } = fileProps()
    renderToolbar(p, overrides)
    const owner = { sessionId: SID_B, runtimeTarget: { kind: 'project' as const, projectId: 7, projectName: '发布' } }
    act(() => { p.actions.openBrowser(owner) })
    await waitFor(() => { expect(list).toHaveBeenCalledWith(owner, '.', expect.any(AbortSignal)) })
    expect(screen.getByRole('button', { name: '发布' })).toBeTruthy()
  })

  it('dismisses the file chooser after its file is accepted by the auxiliary owner', async () => {
    const p = props()
    const openWorkspaceResource = vi.fn()
    renderToolbar(p, {
      listWorkspaceDirectory: async () => ({ entries: [{ name: 'a.txt', path: 'a.txt', type: 'file', version: 'v1' }], truncated: false }),
      openWorkspaceResource,
    })
    act(() => { p.actions.openBrowser({ sessionId: SID_A, runtimeTarget: { kind: 'base' } }) })
    fireEvent.click(await screen.findByRole('button', { name: 'a.txt' }))
    expect(openWorkspaceResource).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SID_A, path: 'a.txt' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('retains the chooser and explains a rejected resource without hiding the failure', async () => {
    const p = props()
    renderToolbar(p, {
      listWorkspaceDirectory: async () => ({ entries: [{ name: 'a.txt', path: 'a.txt', type: 'file', version: 'v1' }], truncated: false }),
      openWorkspaceResource: () => { throw new Error('Workspace permission revoked') },
    })
    act(() => { p.actions.openBrowser({ sessionId: SID_A, runtimeTarget: { kind: 'base' } }) })
    fireEvent.click(await screen.findByRole('button', { name: 'a.txt' }))
    expect(screen.getByRole('alert').textContent).toBe('Workspace permission revoked')
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('falls back through workspaceName, cwd, and the generic root for the browser scope', async () => {
    const p = props()
    const { overrides } = fileProps()
    renderToolbar(p, overrides)
    const setSummary = (patch: object | undefined) => {
      const s = p.sessionsStore.getSnapshot()
      const { [SID_B]: existing, ...rest } = s.byId
      const byId = patch === undefined ? rest : { ...rest, [SID_B]: { ...existing!, ...patch } }
      p.sessionsStore.set({ ...s, byId })
    }
    // SID_B is in no Workspace item: the summary's workspaceName names the scope.
    setSummary({ workspaceName: 'Beta WS' })
    act(() => { p.actions.openBrowser({ sessionId: SID_B, runtimeTarget: { kind: 'base' } }) })
    expect(await screen.findByRole('button', { name: 'Beta WS' })).toBeTruthy()
    // Without it the project runtime target name applies when present, else cwd.
    act(() => { p.actions.openBrowser({ sessionId: SID_B, runtimeTarget: { kind: 'project', projectId: 9 } }) })
    expect(await screen.findByRole('button', { name: 'Beta WS' })).toBeTruthy()
    setSummary({ workspaceName: undefined })
    act(() => { p.actions.openBrowser({ sessionId: SID_B, runtimeTarget: { kind: 'project', projectId: 9 } }) })
    expect(await screen.findByRole('button', { name: 'beta' })).toBeTruthy()
    // A segment-less cwd falls back to the raw path, a missing summary to the generic root.
    setSummary({ cwd: '/' })
    act(() => { p.actions.openBrowser({ sessionId: SID_B, runtimeTarget: { kind: 'base' } }) })
    expect(await screen.findByRole('button', { name: '/' })).toBeTruthy()
    setSummary(undefined)
    act(() => { p.actions.openBrowser({ sessionId: SID_B, runtimeTarget: { kind: 'base' } }) })
    expect(await screen.findByRole('button', { name: 'Workspace 根目录' })).toBeTruthy()
  })

  it('filters fallback candidates by origin, blank non-current, project identity, and archive state', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    const p = props()
    const list = p.sessionsStore.getSnapshot()
    p.sessionsStore.set({ ...list, ids: [...list.ids, brandSessionId('sc'), brandSessionId('arch'), brandSessionId('blank'), brandSessionId('proj')], byId: {
      ...list.byId,
      [SID_B]: { id: SID_B, displayTitle: 'Subtask', running: false, blank: false, updatedAt: 0, origin: 'subagent' },
      ['blank' as SessionId]: { id: 'blank' as SessionId, displayTitle: 'Draft', running: false, blank: true, updatedAt: 0 },
      ['arch' as SessionId]: { id: 'arch' as SessionId, displayTitle: 'Archived', cwd: '/arch', running: false, blank: false, updatedAt: 0 },
      ['proj' as SessionId]: { id: 'proj' as SessionId, displayTitle: 'Team chat', cwd: '/team', running: false, blank: false, updatedAt: 0, projectId: 7 },
    } })
    p.workspacesStore.set({ ...p.workspacesStore.getSnapshot(), archivedSessionIds: ['arch' as never] })
    renderToolbar(p)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByRole('button', { name: 'Alpha /work/alpha' })
    expect(screen.queryByText('Subtask')).toBeNull()
    expect(screen.queryByText('Draft')).toBeNull()
    expect(screen.queryByText('Archived')).toBeNull()
    expect(screen.getByRole('button', { name: 'Team chat /team' })).toBeTruthy()
  })

  it('decodes local fallback addresses once and never interprets a catalog raw ID as a browser key', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    const raw = clientSessionKey({ kind: 'project', projectId: 7 }, SID_A)
    const key = clientSessionKey({ kind: 'personal' }, raw)
    const p = props()
    p.sessionsStore.set({ ...p.sessionsStore.getSnapshot(), current: key, ids: [key], byId: {
      [key]: { id: key, displayTitle: 'Prefixed raw ID', running: false, blank: false, updatedAt: 0 },
    } })
    const choose = vi.fn(async () => ({ ok: true as const }))
    const view = render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench', paneIds: [key], paneRatios: [1], collapsedIds: [] }} tabbed={false}
      chooseSession={choose} focusSession={vi.fn()} createSession={vi.fn()} setMode={vi.fn()} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    fireEvent.click(screen.getByRole('button', { name: 'Prefixed raw ID' }))
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ sessionId: raw, runtime: { kind: 'personal' } }), false, expect.any(AbortSignal))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    view.unmount()

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      personalComplete: true, personal: { id: 1, name: 'Me' }, activeRuntime: { kind: 'personal' }, projects: [],
      items: [{ sessionId: raw, runtime: { kind: 'personal' }, title: 'Remote raw ID',
        visibility: 'personal', creatorUserId: 1, creatorDisplayName: 'A', updatedAt: 1, blank: false, canWrite: true }],
    }))))
    render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench', paneIds: [raw], paneRatios: [1], collapsedIds: [] }} tabbed={false}
      chooseSession={choose} focusSession={vi.fn()} createSession={vi.fn()} setMode={vi.fn()} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByRole('button', { name: 'Remote raw ID' })
    expect(screen.queryByText('已在工作台')).toBeNull()
  })

  it('renders a blank-title candidate with its date instead of the untitled sentinel', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      personalComplete: true, personal: { id: 1, name: 'Me' }, activeRuntime: { kind: 'personal' }, projects: [],
      items: [{ sessionId: 'blank-title', title: '   ', runtime: { kind: 'personal' }, visibility: 'personal', creatorUserId: 1, creatorDisplayName: 'A', updatedAt: 1750000000000, blank: false, canWrite: true }],
    }))))
    renderToolbar()
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByRole('dialog')
    await waitFor(() => { expect(screen.getByRole('button', { name: /未命名对话 ·/ })).toBeTruthy() })
  })

  it('routes every workbench menu action and creates, renames, duplicates, deletes', async () => {
    const listWorkbenches = vi.fn(() => [{ id: 'w1', name: 'Studio', paneIds: [], updatedAt: 1 }])
    const currentWorkbench = vi.fn(() => ({ id: 'w1', name: 'Studio', paneIds: [], updatedAt: 1 }))
    const createWorkbench = vi.fn(() => 'w2')
    const renameWorkbench = vi.fn()
    const duplicateWorkbench = vi.fn(() => 'w3')
    const deleteWorkbench = vi.fn()
    const switchWorkbench = vi.fn()
    const setMode = vi.fn()
    const view = renderToolbar(props(), {
      listWorkbenches, currentWorkbench, createWorkbench, renameWorkbench,
      duplicateWorkbench, deleteWorkbench, switchWorkbench, setMode,
    })
    const openMenu = () => fireEvent.click(screen.getByRole('button', { name: '选择工作台' }))
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '新建工作台' }))
    fireEvent.change(screen.getByLabelText('工作台名称'), { target: { value: 'New' } })
    fireEvent.click(screen.getByRole('button', { name: '确认' }))
    expect(createWorkbench).toHaveBeenCalledWith('New')
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '重命名工作台' }))
    fireEvent.change(screen.getByLabelText('工作台名称'), { target: { value: 'Renamed' } })
    fireEvent.click(screen.getByRole('button', { name: '确认' }))
    expect(renameWorkbench).toHaveBeenCalledWith('w1', 'Renamed')
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '复制工作台' }))
    fireEvent.change(screen.getByLabelText('工作台名称'), { target: { value: 'Copy' } })
    fireEvent.click(screen.getByRole('button', { name: '确认' }))
    expect(duplicateWorkbench).toHaveBeenCalledWith('w1', 'Copy')
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '删除工作台' }))
    fireEvent.click(screen.getByRole('button', { name: '确认' }))
    expect(deleteWorkbench).toHaveBeenCalledWith('w1')
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: '退出工作台' }))
    expect(setMode).toHaveBeenCalledWith('single')
    view.rerender(<WorkbenchToolbar {...props()} viewport={{ mode: 'workbench' as const, paneIds: [], paneRatios: [], collapsedIds: [] }} tabbed={false}
      chooseSession={vi.fn(async () => ({ ok: true as const }))} focusSession={vi.fn()}
      createSession={vi.fn(async () => ({ ok: true as const }))} setMode={setMode} t={t}
      listWorkbenches={listWorkbenches} currentWorkbench={currentWorkbench} switchWorkbench={switchWorkbench} />)
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: /^Studio/ }))
    expect(switchWorkbench).toHaveBeenCalledWith('w1')
  })

  it('navigates tabs with Home, End, and ArrowLeft', () => {
    const focus = vi.fn()
    const p = props()
    render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench' as const, paneIds: [SID_A, SID_B], paneRatios: [1, 1], collapsedIds: [], activePaneId: SID_A }} tabbed
      chooseSession={vi.fn()} focusSession={focus} createSession={vi.fn()} setMode={vi.fn()} t={t} />)
    const tabs = screen.getAllByRole('tab')
    fireEvent.keyDown(tabs[1]!, { key: 'Home' })
    expect(focus).toHaveBeenCalledWith(SID_A)
    fireEvent.keyDown(tabs[0]!, { key: 'End' })
    expect(focus).toHaveBeenCalledWith(SID_B)
    fireEvent.keyDown(tabs[1]!, { key: 'ArrowLeft' })
    expect(focus).toHaveBeenCalledWith(SID_A)
  })

  it('blocks creating in a read-only project and reports the reason', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      personalComplete: true, personal: { id: 1, name: 'Me' }, activeRuntime: { kind: 'project', projectId: 7 },
      projects: [{ projectId: 7, name: 'Read only', mode: 'ro' }], items: [],
    }))))
    renderToolbar()
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByRole('button', { name: 'Workspace' })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Read only/ }))
    expect(screen.getByRole('button', { name: '新建对话' }).hasAttribute('disabled')).toBe(true)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('renders a project tab with a ready status and ignores non-navigation keys', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      personalComplete: true, personal: { id: 1, name: 'Me' }, activeRuntime: { kind: 'project', projectId: 7 },
      projects: [{ projectId: 7, name: 'Team', mode: 'rw' }], items: [],
    }))))
    const focus = vi.fn()
    const p = props()
    const list = p.sessionsStore.getSnapshot()
    p.sessionsStore.set({ ...list, ids: ['t' as SessionId], byId: {
      ['t' as SessionId]: { id: 't' as SessionId, displayTitle: 'Project conv', running: false, blank: false, updatedAt: 0, projectId: 7 },
    } })
    render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench' as const, paneIds: ['t' as SessionId], paneRatios: [1], collapsedIds: [], activePaneId: 't' as SessionId }} tabbed
      needsCatalogRestore={() => true} chooseSession={vi.fn()} focusSession={focus} createSession={vi.fn()} setMode={vi.fn()} t={t} />)
    const tab = screen.getByRole('tab')
    fireEvent.keyDown(tab, { key: 'ArrowUp' })
    expect(focus).not.toHaveBeenCalled()
    await waitFor(() => { expect(tab.getAttribute('title')).toContain('Team') })
    expect(screen.getByText('就绪')).toBeTruthy()
  })

  it('marks a read-only candidate and its cwd scope in the picker', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      personalComplete: true, personal: { id: 1, name: 'Me' }, activeRuntime: { kind: 'personal' }, projects: [],
      items: [{ sessionId: 'ro', title: 'Read-only row', cwd: '/x/y', runtime: { kind: 'personal' }, visibility: 'personal', creatorUserId: 1, creatorDisplayName: 'A', updatedAt: 1, blank: false, canWrite: false }],
    }))))
    renderToolbar()
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    const row = await screen.findByRole('button', { name: 'Read-only row /x/y' })
    expect(row.textContent).toContain('只读')
    expect(row.textContent).toContain('y')
  })

  it('dismisses the workbench menu and workbench dialogs without committing', () => {
    const deleteWorkbench = vi.fn()
    const currentWorkbench = vi.fn(() => ({ id: 'w1', name: 'Studio', paneIds: [], updatedAt: 1 }))
    renderToolbar(props(), { currentWorkbench, deleteWorkbench, createWorkbench: vi.fn(() => 'w2') })
    fireEvent.click(screen.getByRole('button', { name: '选择工作台' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: '选择工作台' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '新建工作台' }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    fireEvent.click(screen.getByRole('button', { name: '选择工作台' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '新建工作台' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: '选择工作台' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '删除工作台' }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(deleteWorkbench).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '选择工作台' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '删除工作台' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(deleteWorkbench).not.toHaveBeenCalled()
  })

  it('dismisses the workspace chooser menu without selecting', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      personalComplete: true, personal: { id: 1, name: 'Me' }, activeRuntime: { kind: 'personal' }, projects: [], items: [],
    }))))
    renderToolbar()
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByRole('button', { name: 'Workspace' })
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.keyDown(document, { key: 'Escape' })
  })

  it('requires an active workbench to rename, duplicate, or delete a layout', () => {
    const renameWorkbench = vi.fn()
    const duplicateWorkbench = vi.fn()
    const deleteWorkbench = vi.fn()
    renderToolbar(props(), { renameWorkbench, duplicateWorkbench, deleteWorkbench, createWorkbench: vi.fn(() => 'w2') })
    fireEvent.click(screen.getByRole('button', { name: '选择工作台' }))
    expect(screen.getByRole('menuitem', { name: '新建工作台' }).hasAttribute('disabled')).toBe(false)
    for (const name of ['重命名工作台', '复制工作台', '删除工作台']) {
      const item = screen.getByRole('menuitem', { name })
      expect(item.hasAttribute('disabled')).toBe(true)
      fireEvent.click(item)
      expect(screen.queryByRole('dialog')).toBeNull()
    }
    expect(renameWorkbench).not.toHaveBeenCalled()
    expect(duplicateWorkbench).not.toHaveBeenCalled()
    expect(deleteWorkbench).not.toHaveBeenCalled()
  })

  it('renders waiting and missing-session tabs, and focuses a tab on click', () => {
    const p = props()
    const list = p.sessionsStore.getSnapshot()
    p.sessionsStore.set({ ...list, ids: [...list.ids, brandSessionId('missing')], byId: {
      ...list.byId,
      [SID_B]: { id: SID_B, displayTitle: 'Beta', cwd: '/work/beta', running: true, blank: false, updatedAt: 0, pendingInteraction: 'approval' },
    } })
    const focus = vi.fn()
    render(<WorkbenchToolbar {...p} viewport={{ mode: 'workbench' as const, paneIds: [SID_B, 'missing' as SessionId], paneRatios: [1, 1], collapsedIds: [], activePaneId: SID_B }} tabbed
      chooseSession={vi.fn()} focusSession={focus} createSession={vi.fn()} setMode={vi.fn()} t={t} />)
    const tabs = screen.getAllByRole('tab')
    expect(screen.getByText('等待处理')).toBeTruthy()
    expect(screen.getByText('未命名对话')).toBeTruthy()
    fireEvent.click(tabs[0]!)
    expect(focus).toHaveBeenCalledWith(SID_B)
  })

  it('filters an archived catalog row and resolves blank, untitled, and root-cwd titles', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      personalComplete: true, personal: { id: 1, name: 'Me' }, activeRuntime: { kind: 'personal' }, projects: [],
      items: [
        { sessionId: 'archived-item', title: 'Archived row', runtime: { kind: 'personal' }, visibility: 'personal', creatorUserId: 1, creatorDisplayName: 'A', updatedAt: 1, blank: false, canWrite: true },
        { sessionId: SID_A, title: 'Blank current', runtime: { kind: 'personal' }, visibility: 'personal', creatorUserId: 1, creatorDisplayName: 'A', updatedAt: 1, blank: true, canWrite: true },
        { sessionId: 'root-cwd', title: 'Root cwd', cwd: '/', runtime: { kind: 'personal' }, visibility: 'personal', creatorUserId: 1, creatorDisplayName: 'A', updatedAt: 1, blank: false, canWrite: true },
        { sessionId: 'no-title', runtime: { kind: 'personal' }, visibility: 'personal', creatorUserId: 1, creatorDisplayName: 'A', updatedAt: 1750000000000, blank: false, canWrite: true },
      ],
    }))))
    const p = props()
    p.workspacesStore.set({ ...p.workspacesStore.getSnapshot(), archivedSessionIds: [clientSessionKey({ kind: 'personal' }, 'archived-item' as SessionId)] })
    p.sessionsStore.set({ ...p.sessionsStore.getSnapshot(), current: clientSessionKey({ kind: 'personal' }, SID_A) })
    renderToolbar(p)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await screen.findByRole('dialog')
    await waitFor(() => { expect(screen.queryByText('Archived row')).toBeNull() })
    expect(screen.getByRole('button', { name: 'Blank current' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Root cwd /' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /未命名对话 ·/ })).toBeTruthy()
  })

  it('cancels waiting on Escape without a late create result closing a reopened picker', async () => {
    const pendingCreate = Promise.withResolvers<{ ok: true }>()
    const createSession = vi.fn((_target: SessionRuntimeTarget, _replace: boolean, _signal?: AbortSignal) => pendingCreate.promise)
    const p = props()
    const closePicker = vi.spyOn(p.actions, 'closePicker')
    renderToolbar(p, { createSession })
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '个人空间' }))
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    const signal = createSession.mock.calls[0]![2]!
    expect(signal.aborted).toBe(false)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(closePicker).toHaveBeenCalledOnce()
    expect(signal.aborted).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    await act(async () => { pendingCreate.resolve({ ok: true }) })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(closePicker).toHaveBeenCalledOnce()
  })
})

describe('workbench sidebar panel', () => {
  function sidebar(
    p: ReturnType<typeof props>, snapshot: Partial<ConversationViewportSnapshot> = {}, second: Partial<ShortcutCatalogEntry> = {},
  ) {
    const viewportStore = createSnapshotStore<ConversationViewportSnapshot>({
      mode: 'workbench', paneIds: [SID_A, SID_B], activePaneId: SID_A, paneRatios: [2, 1], collapsedIds: [], ...snapshot,
    })
    const face = { focusPane: vi.fn(), removePane: vi.fn(), setPaneRatios: vi.fn(), exitWorkbench: vi.fn() }
    const renderSlot = vi.fn(() => null)
    render(<WorkbenchSidebar
      {...p}
      useViewport={bindSnapshotSelector(viewportStore)}
      useShortcuts={bindSnapshotSelector(createSnapshotStore<readonly ShortcutCatalogEntry[]>([
        { id: 'workbench.pane1' as ShortcutCommandId, keys: ['Ctrl', '+', 'Alt', '+', '1'], aria: 'Control+Alt+1',
          label: 'First', aliases: [], conflicts: [], issue: null, modified: false, binding: { code: 'Digit1', modifiers: ['control', 'alt'] } },
        { id: 'workbench.pane2' as ShortcutCommandId, keys: ['Ctrl', '+', '2'], aria: undefined,
          label: 'Second', aliases: [], conflicts: ['other' as ShortcutCommandId], issue: null, modified: true, binding: { code: 'Digit2', modifiers: ['control'] }, ...second },
      ]))}
      {...face}
      renderSlot={renderSlot} t={t}
    />)
    return { face, renderSlot, viewportStore }
  }

  it('allows leaving an unverified legacy layout while disabling its editing controls', () => {
    const p = props()
    const { face } = sidebar(p, { paneIds: [], paneRatios: [], collapsedIds: [], pendingIdentity: true })
    expect(screen.getByRole('button', { name: '添加对话' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: '等宽' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '退出工作台' }))
    expect(face.exitWorkbench).toHaveBeenCalledOnce()
  })

  it('displays a two-stroke shortcut without a single-stroke aria binding', () => {
    sidebar(props(), {}, {
      conflicts: [], keys: ['Ctrl', '+', 'K', ' ', '2'],
      binding: { code: 'KeyK', modifiers: ['control'], secondCode: 'Digit2' },
    })
    expect(screen.getByRole('button', { name: /Beta/ }).textContent).toContain('Ctrl+K 2')
  })

  it('omits a single-stroke shortcut with no accessible binding', () => {
    sidebar(props(), {}, { conflicts: [] })
    expect(screen.queryByText('Ctrl+2')).toBeNull()
  })

  it('renders the pane roster with focus, close, add, and equalize controls', () => {
    const p = props()
    act(() => {
      p.sessionsStore.update((draft) => {
        draft.byId[SID_A]!.pendingInteraction = 'approval'
      })
    })
    const { face, renderSlot } = sidebar(p)
    expect(screen.getByText('工作台')).toBeTruthy()
    expect(screen.getByText('等待处理')).toBeTruthy()
    const alpha = screen.getByRole('button', { name: /Alpha/ })
    expect(alpha.getAttribute('aria-current')).toBe('true')
    expect(alpha.getAttribute('aria-keyshortcuts')).toBe('Control+Alt+1')
    expect(alpha.textContent).toContain('Ctrl+Alt+1')
    expect(screen.getByRole('button', { name: /Beta/ }).hasAttribute('aria-keyshortcuts')).toBe(false)
    expect(screen.queryByText('Ctrl+2')).toBeNull()
    expect(screen.getByRole('button', { name: /Beta/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Beta/ }))
    expect(face.focusPane).toHaveBeenCalledWith(SID_B)
    fireEvent.click(screen.getAllByRole('button', { name: '关闭面板' })[0]!)
    expect(face.removePane).toHaveBeenCalledWith(SID_A)
    const openPicker = vi.spyOn(p.actions, 'openPicker')
    fireEvent.click(screen.getByRole('button', { name: '添加对话' }))
    expect(openPicker).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '等宽' }))
    expect(face.setPaneRatios).toHaveBeenCalledWith([1, 1])
    fireEvent.click(screen.getByRole('button', { name: '退出工作台' }))
    expect(face.exitWorkbench).toHaveBeenCalledOnce()
    expect(renderSlot).toHaveBeenCalledWith('conversation.workbench.display', {})
  })

  it('gates add at four panes and equalize below two', () => {
    const p = props()
    sidebar(p, { paneIds: ['a', 'b', 'c', 'd'] as SessionId[], paneRatios: [1, 1, 1, 1], collapsedIds: [] })
    expect(screen.getByRole('button', { name: '添加对话' })).toHaveProperty('disabled', true)
    cleanup()
    sidebar(props(), { paneIds: [SID_A], paneRatios: [1], collapsedIds: [] })
    expect(screen.getByRole('button', { name: '等宽' })).toHaveProperty('disabled', true)
  })

  it('shows the empty hint in single mode', () => {
    sidebar(props(), { mode: 'single', paneIds: [], paneRatios: [], collapsedIds: [] })
    expect(screen.getByText('暂无分栏')).toBeTruthy()
  })

  it('renders a completed unfocused pane as a reply receipt', () => {
    const p = props()
    act(() => {
      p.sessionsStore.update((draft) => {
        draft.byId[SID_B]!.completed = true
        draft.byId[SID_B]!.running = false
        draft.byId[SID_B]!.updatedAt = Date.now() - 3_600_000
      })
    })
    sidebar(p)
    expect(screen.getAllByText('新回复').length).toBeGreaterThan(0)
    expect(document.querySelector('[data-tone="reply"]')).toBeTruthy()
  })
})

describe('pane identity and chrome branches', () => {
  const stubs = () => ({
    useSession: (() => undefined) as never, useProjection: () => undefined,
    useInput: (() => undefined) as never, inputActions: {} as never, t,
  })

  it('follows entry display policy without replacing the pane’s Runtime identity', () => {
    const p = props()
    p.sessionsStore.update((draft) => {
      draft.byId[SID_A]!.runtime = { kind: 'personal', nodeName: 'Office computer',
        nodeId: '10000000-0000-4000-8000-000000000001' as never,
        runtimeId: '10000000-0000-4000-8000-000000000002' as never }
    })
    render(<WorkbenchPaneHeader {...p} {...stubs()} sessionId={SID_A} active maximized={false}
      onFocus={vi.fn()} onClose={vi.fn()} onMaximize={vi.fn()} replacePane={vi.fn()} movePane={vi.fn()} />)
    expect(screen.queryByText('Office computer')).toBeNull()
    act(() => { p.deploymentStore.set({ phase: 'ready', showComputer: true, aggregateComputers: true }) })
    expect(screen.getByText('Office computer')).toBeTruthy()
    act(() => { p.deploymentStore.set({ phase: 'ready', showComputer: false, aggregateComputers: false }) })
    expect(screen.queryByText('Office computer')).toBeNull()
    expect(screen.getByText('Alpha')).toBeTruthy()
    expect(p.sessionsStore.getSnapshot().current).toBe(SID_A)
  })

  it('resolves steward, project, and personal tones with their scope fallbacks', () => {
    const p = props()
    const workspaces = p.workspacesStore.getSnapshot()
    const summary = p.sessionsStore.getSnapshot().byId[SID_A]!
    const stewardPolicy: ProjectUiPolicySnapshot = { scope: 'project', theme: 'follow-user', revision: 0, accountPermissions: 'standard', stewardProjectIds: [9] }
    expect(paneIdentity(clientSessionKey({ kind: 'project', projectId: 9 }, SID_A), summary, workspaces, stewardPolicy, '个人空间', '未命名对话').tone).toBe('steward')
    expect(paneIdentity(clientSessionKey({ kind: 'project', projectId: 7 }, SID_A), { ...summary, workspaceName: 'Team' }, workspaces, stewardPolicy, '个人空间', '未命名对话').scopeName).toBe('Team')
    const personalPolicy: ProjectUiPolicySnapshot = { scope: 'personal', theme: 'follow-user', revision: 0, accountPermissions: 'standard' }
    const project = paneIdentity(clientSessionKey({ kind: 'project', projectId: 7 }, SID_A), summary, workspaces, personalPolicy, '个人空间', '未命名对话')
    expect(project.tone).toBe('project')
    expect(project.scopeName).toBe('')
    expect(project.workspaceName).toBe('alpha')
    const cwdOnly = paneIdentity('orphan' as SessionId, summary, { ...workspaces, items: [] }, personalPolicy, '个人空间', '未命名对话')
    expect(cwdOnly.tone).toBe('personal')
    expect(cwdOnly.workspaceName).toBe('alpha')
    const stewardFallback = paneIdentity('orphan' as SessionId, summary, workspaces, { ...personalPolicy, steward: true }, '个人空间', '未命名对话')
    expect(stewardFallback.tone).toBe('steward')
    const personal = paneIdentity(clientSessionKey({ kind: 'personal' }, SID_A), summary, workspaces, personalPolicy, '个人空间', '未命名对话')
    expect(personal.tone).toBe('personal')
    expect(paneIdentity('missing' as SessionId, undefined, workspaces, personalPolicy, '个人空间', '未命名对话').title).toBe('未命名对话')
  })

  it('draws each scope tile tone, the empty-name dot, and merged classes', () => {
    render(<>
      <ScopeTile name="Personal" tone="personal" />
      <ScopeTile name="Ops" tone="steward" />
      <ScopeTile name="ops" tone="project" className="extra" />
      <ScopeTile name="  " tone="project" />
    </>)
    expect(document.querySelectorAll('[data-scope-tone="personal"] svg').length).toBe(1)
    expect(document.querySelectorAll('[data-scope-tone="steward"] svg').length).toBe(1)
    expect(screen.getByText('O').closest('[data-scope-tone]')?.getAttribute('data-scope-tone')).toBe('project')
    expect(document.querySelector('.extra')).toBeTruthy()
    expect(screen.getAllByText('·').length).toBe(1)
    cleanup()
    vi.stubGlobal('Intl', { ...Intl, Segmenter: class { segment() { return { [Symbol.iterator]: () => ({ next: () => ({ done: true, value: undefined }) }) } } } })
    render(<ScopeTile name="x" tone="project" />)
    expect(screen.getByText('·')).toBeTruthy()
  })

  it('shows a receipt dot and routes files and solo menu actions', async () => {
    const p = props()
    act(() => {
      p.sessionsStore.update((draft) => {
        draft.byId[SID_B]!.completed = true
        draft.byId[SID_B]!.running = false
      })
    })
    const openFiles = vi.fn()
    const onSolo = vi.fn()
    render(<WorkbenchPaneHeader {...p} {...stubs()} sessionId={SID_B} active={false}
      onFocus={vi.fn()} onClose={vi.fn()} maximized={false} onMaximize={vi.fn()}
      replacePane={vi.fn()} movePane={vi.fn()}
      filesAvailable={() => true} openFiles={openFiles} onSolo={onSolo} />)
    expect(screen.getByText('新回复')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '更多面板操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Workspace 文件' }))
    expect(openFiles).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '更多面板操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '专注此面板' }))
    expect(onSolo).toHaveBeenCalledOnce()
    cleanup()
    const q = props()
    const exitSolo = vi.fn()
    render(<WorkbenchPaneHeader {...q} {...stubs()} sessionId={SID_B} active={false}
      onFocus={vi.fn()} onClose={vi.fn()} maximized={false} onMaximize={vi.fn()}
      replacePane={vi.fn()} movePane={vi.fn()} solo={true} onSolo={exitSolo} />)
    fireEvent.click(screen.getByRole('button', { name: '更多面板操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '退出专注' }))
    expect(exitSolo).toHaveBeenCalledOnce()
  })

  it('renders the collapsed strip with focus or collapse callbacks and the collapsible action', () => {
    const p = props()
    const onFocus = vi.fn()
    render(<WorkbenchPaneHeader {...p} {...stubs()} sessionId={SID_A} active={false} collapsed={true}
      onFocus={onFocus} onClose={vi.fn()} maximized={false} onMaximize={vi.fn()}
      replacePane={vi.fn()} movePane={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '展开面板 Alpha' }))
    expect(onFocus).toHaveBeenCalledOnce()
    cleanup()
    const q = props()
    act(() => {
      q.sessionsStore.update((draft) => {
        draft.byId[SID_B]!.completed = true
        draft.byId[SID_B]!.running = false
      })
    })
    const onToggleCollapse = vi.fn()
    render(<WorkbenchPaneHeader {...q} {...stubs()} sessionId={SID_B} active={false} collapsed={true} collapsible={true}
      onFocus={vi.fn()} onClose={vi.fn()} maximized={false} onMaximize={vi.fn()}
      onToggleCollapse={onToggleCollapse}
      replacePane={vi.fn()} movePane={vi.fn()} />)
    expect(document.querySelector('[data-collapsed]')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '展开面板 Beta' }))
    expect(onToggleCollapse).toHaveBeenCalledOnce()
    cleanup()
    render(<WorkbenchPaneHeader {...props()} {...stubs()} sessionId={SID_A} active={false}
      onFocus={vi.fn()} onClose={vi.fn()} maximized={false} onMaximize={vi.fn()}
      collapsible={true} onToggleCollapse={onToggleCollapse}
      replacePane={vi.fn()} movePane={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '收起面板' }))
    expect(onToggleCollapse).toHaveBeenCalledTimes(2)
  })
})
