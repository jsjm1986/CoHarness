// @vitest-environment jsdom
/**
 * The session-rename assembly chain on SlotTestRuntime (real apply, real
 * WorkspaceBrowser occupying the sidebar hole): row menu → rename dialog →
 * the injected renameSession hop (sessions.binding → ISession.rename) → on
 * the accepted unary response the dialog closes and the row re-labels from
 * the list state — no push-frame wait. Coverage split: the assembled-app
 * snapshot (apps/web/tests/session-actions.snapshot.ts) pins the full-app
 * transcript; the
 * verb's wire behavior stays with the runtime package
 * (session.spec.ts#rename), the dialog's own arms with rows.spec /
 * workspace-browser.spec.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { WorkspaceArchiveError, type ISession, type SessionId, type WorkspaceId } from '@deepseek-ai/dsh-client-runtime/client'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { SlotTestRuntime, usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-workspace/client'

// The service reads its initial locale from the browser; these specs assert
// the shipped Chinese copy, so they state the browser they assume.
usePinnedBrowserLanguages('zh-CN')

const SID = 's1' as SessionId
// A snapshot must keep one identity between changes (uSES polls it).
const EMPTY_CATALOG: readonly never[] = []

afterEach(cleanup)
beforeEach(() => { localStorage.clear() })

/** Runtime with the locale face installed (the browser entry declares `locale:` — zh default backs the t seat). */
async function createRuntime(): Promise<SlotTestRuntime> {
  const runtime = await SlotTestRuntime.create()
  runtime.provide('connection', {
    hostDescription: { getSnapshot: () => undefined, subscribe: () => () => {} },
  })
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.provide('locale', locale)
  runtime.provide('conversationViewport', { snapshot: { getSnapshot: () => ({ mode: 'single', paneIds: [], paneRatios: [], collapsedIds: [] }), subscribe: () => () => {} } } as never)
  runtime.provide('shortcuts', {
    register: vi.fn(() => () => {}),
    catalog: { getSnapshot: () => EMPTY_CATALOG, subscribe: () => () => {} },
  })
  runtime.provide('layout', { selectPanel: vi.fn() })
  // ui-layout's apply owns this contribution in the assembled app; the spec
  // stubs the no-panel selection the row surfaces read through usePanelInfo.
  runtime.slots.provideRoot({
    hooks: { panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} } },
  })
  runtime.slots.installLocale(locale)
  return runtime
}

/** Test-owned shell role: declares and renders the browsing region and the frame-wide overlay list. */
type FrameProps = PropsRenderSlots<'sidebar.workspaces' | 'shell.overlay'>
function SidebarFrame({ renderSlot }: FrameProps) {
  return (
    <>
      {renderSlot('sidebar.workspaces', { wide: true, expandSidebar: () => {} })}
      {renderSlot('shell.overlay', {})}
    </>
  )
}

/** Declare the sidebar hole and the overlay list the rename dialog and the row notices mount in. */
async function declareFrame(runtime: SlotTestRuntime): Promise<void> {
  await runtime.root.declare(
    {
      'sidebar.workspaces': { kind: 'single', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
    } as never,
    SidebarFrame as never,
  )
}

/** One Workspace holding the fixture Session. */
async function seedWorkspace(runtime: SlotTestRuntime): Promise<void> {
  await runtime.workspaces.update((draft) => {
    draft.items = [{
      workspaceId: 'w1' as WorkspaceId, title: 'alpha', path: '/w/alpha',
      sessionIds: [SID], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }] as never
  })
}

describe('session rename through the assembled browser', () => {
  it('identifies an untitled Session by its working directory in the stop-and-archive dialog', async () => {
    const runtime = await createRuntime()
    try {
      await runtime.sessions.add({
        id: SID, summary: { cwd: '/w/alpha/draft\\notes', displayTitle: '' }, session: { rename: vi.fn() },
      })
      await seedWorkspace(runtime)
      await declareFrame(runtime)
      await runtime.mount({ inject: [...inject], apply })
      const archive = vi.spyOn(runtime.ctx.uiWorkspace, 'archiveSession').mockRejectedValueOnce(new WorkspaceArchiveError({
        code: 'session-active', message: 'active', details: { sessionId: SID, activity: [{ kind: 'turn' }] },
      }))
      const view = runtime.renderRoot()
      fireEvent.click(await view.findByLabelText('会话“未命名”的操作'))
      fireEvent.click(view.getByRole('menuitem', { name: '归档会话' }))
      const dialog = await view.findByRole('dialog', { name: '停止并归档此会话？' })
      expect(dialog.textContent).toContain('“draft\\notes”')
      fireEvent.keyDown(dialog, { key: 'Escape' })
      await waitFor(() => { expect(view.queryByRole('dialog')).toBeNull() })
      expect(archive).toHaveBeenCalledExactlyOnceWith(SID)
    } finally {
      await runtime.dispose()
    }
  })

  it('shows local archive and undo failure messages in the workspace overlay', async () => {
    const runtime = await createRuntime()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await runtime.sessions.add({
        id: SID, summary: { title: 'Notes', displayTitle: 'Notes', cwd: '/w/alpha' }, session: { rename: vi.fn() },
      })
      await seedWorkspace(runtime)
      await declareFrame(runtime)
      await runtime.mount({ inject: [...inject], apply })
      const archive = vi.spyOn(runtime.ctx.uiWorkspace, 'archiveSession')
        .mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(undefined)
      const restore = vi.spyOn(runtime.ctx.uiWorkspace, 'unarchiveSession').mockRejectedValueOnce(new Error('unavailable'))
      const view = runtime.renderRoot()
      const menu = await view.findByLabelText('会话“Notes”的操作')
      fireEvent.click(menu)
      fireEvent.click(view.getByRole('menuitem', { name: '归档会话' }))
      expect(await view.findByText('归档会话失败，请稍后重试')).toBeTruthy()
      expect(view.getByText('Notes')).toBeTruthy()
      fireEvent.click(menu)
      fireEvent.click(view.getByRole('menuitem', { name: '归档会话' }))
      fireEvent.click(await view.findByText('撤销'))
      expect(await view.findByText('取消归档失败，请稍后重试')).toBeTruthy()
      expect(archive).toHaveBeenCalledTimes(2)
      expect(restore).toHaveBeenCalledExactlyOnceWith(SID)
    } finally {
      warn.mockRestore()
      await runtime.dispose()
    }
  })

  it('renders independently registered Session actions in declared order', async () => {
    const runtime = await createRuntime()
    const selected = vi.fn()
    await runtime.sessions.add({
      id: SID,
      summary: { title: 'Persisted title', displayTitle: 'Persisted title', cwd: '/w/alpha' },
      session: { rename: vi.fn() },
    })
    await seedWorkspace(runtime)
    await declareFrame(runtime)
    await runtime.mount({ inject: [...inject], apply })
    const registerAction = (id: string, order: number, priority: number, label: string) => {
      runtime.slots.register(
        { name: 'sidebar.workspaces.session.menu.item', id, order, priority },
        ({ sessionId, displayTitle, useMenuOpenState }: PropsRuntime<'sidebar.workspaces.session.menu.item'>) => {
          const [, setMenuOpen] = useMenuOpenState()
          return (
            <MenuItemButton separatorBefore={order === 500} onSelect={() => {
              setMenuOpen(false)
              selected(id, sessionId, displayTitle)
            }}>
              {label}
            </MenuItemButton>
          )
        },
      )
    }
    // `order` places plugin rows after the shipped rows (100/200/300/400)
    // even when the later registration has the lower shadowing priority
    // assigned to dynamic browser packages; the first plugin row opens the
    // plugin group with a hairline.
    registerAction('export', 500, -1, 'Export action')
    registerAction('last', 600, -2, 'Last action')
    const view = runtime.renderRoot()

    const row = (await view.findByText('Persisted title')).closest('[role="treeitem"]')!
    const trigger = within(row as HTMLElement).getByLabelText('会话“Persisted title”的操作')
    fireEvent.click(trigger)
    expect(view.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      '置顶会话', '重命名', '分叉会话', '归档会话', '复制 Session ID', 'Export action', 'Last action',
    ])
    expect(view.getAllByRole('separator')).toHaveLength(1)
    const last = view.getByRole('menuitem', { name: 'Last action' })
    const exportRow = view.getByRole('menuitem', { name: 'Export action' })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'End' })
    expect(document.activeElement).toBe(last)
    fireEvent.keyDown(last, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(exportRow)
    fireEvent.click(exportRow)
    expect(selected).toHaveBeenCalledWith('export', SID, 'Persisted title')
    // The plugin row dismissed the menu through the bound open-state hook;
    // the list returns focus to the trigger.
    expect(view.queryByRole('menu')).toBeNull()
    await act(async () => { await Promise.resolve() })
    expect(document.activeElement).toBe(trigger)
    await runtime.dispose()
  })

  it('renames via the row menu: binding.session.rename fires, the dialog closes, the row re-labels from the list', async () => {
    const runtime = await createRuntime()
    const rename = vi.fn<ISession['rename']>(async title => ({
      ok: true, value: { title: title.trim().replace(/\s+/g, ' '), seq: SessionSeq(7) },
    }))
    await runtime.sessions.add({
      id: SID,
      summary: { title: '旧标题', displayTitle: '旧标题', cwd: '/w/alpha' },
      session: { rename },
    })
    await seedWorkspace(runtime)
    await declareFrame(runtime)
    await runtime.mount({ inject: [...inject], apply })
    const view = runtime.renderRoot()

    // The current session's group auto-expands; open the row's action menu.
    const row = (await view.findByText('旧标题')).closest('[role="treeitem"]')!
    fireEvent.click(within(row as HTMLElement).getByLabelText('会话“旧标题”的操作'))
    fireEvent.click(view.getByRole('menuitem', { name: '重命名', hidden: true }))
    // The rename row dismissed the menu; the dialog lives in the overlay list.
    expect(view.queryByRole('menu')).toBeNull()

    // The dialog seeds from the current title; submit a padded value.
    const input = await view.findByLabelText('会话名称') as HTMLInputElement
    expect(input.value).toBe('旧标题')
    fireEvent.change(input, { target: { value: '  分叉  实验记录  ' } })
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(rename).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(rename).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })

    // The injected hop reached the session face with the edge-trimmed draft
    // (the dialog trims edges; interior normalization is host-side).
    await waitFor(() => { expect(rename).toHaveBeenCalledWith('分叉  实验记录') })
    // Acceptance closes the dialog without any push-frame wait.
    await waitFor(() => { expect(view.queryByLabelText('会话名称')).toBeNull() })
    // The manager lands the unary echo in the list store (its own package
    // tests own that hop); the row re-labels from list state alone.
    await runtime.sessions.updateSummary(SID, { displayTitle: '分叉 实验记录', title: '分叉 实验记录' })
    await view.findByText('分叉 实验记录')
    expect(view.queryByText('旧标题')).toBeNull()
    await runtime.dispose()
  })

  it('keeps the replacement draft for the same Session when the previous rename completes', async () => {
    const runtime = await createRuntime()
    const first = Promise.withResolvers<Awaited<ReturnType<ISession['rename']>>>()
    const rename = vi.fn<ISession['rename']>().mockReturnValueOnce(first.promise)
    await runtime.sessions.add({ id: SID, summary: { title: '原名', displayTitle: '原名', cwd: '/w/alpha' }, session: { rename } })
    await seedWorkspace(runtime)
    await declareFrame(runtime)
    await runtime.mount({ inject: [...inject], apply })
    const view = runtime.renderRoot()
    try {
      const row = (await view.findByText('原名')).closest<HTMLElement>('[role="treeitem"]')!
      fireEvent.click(within(row).getByLabelText('会话“原名”的操作'))
      fireEvent.click(view.getByRole('menuitem', { name: '重命名', hidden: true }))
      const old = await view.findByLabelText('会话名称')
      fireEvent.change(old, { target: { value: '第一稿' } })
      fireEvent.keyDown(old, { key: 'Enter' })
      await waitFor(() => { expect(rename).toHaveBeenCalledWith('第一稿') })
      const registration = runtime.slots.entries('sidebar.workspaces.session.menu.item').find(entry => entry.options.id === 'rename')
      const face = (registration!.inject as () => { requestSessionRename: (id: SessionId, title: string) => void })()
      act(() => { face.requestSessionRename(SID, '重新打开') })
      const next = view.getByLabelText('会话名称') as HTMLInputElement
      expect(next).not.toBe(old)
      expect(next.value).toBe('重新打开')
      fireEvent.change(next, { target: { value: '保留此稿' } })
      await act(async () => { first.resolve({ ok: true, value: { title: '第一稿', seq: SessionSeq(8) } }); await first.promise })
      expect(view.getByLabelText('会话名称')).toBe(next)
      expect(next.value).toBe('保留此稿')
    } finally { await runtime.dispose() }
  })

  it('a rejected rename keeps the dialog open with the error surfaced', async () => {
    const runtime = await createRuntime()
    const rename = vi.fn<ISession['rename']>(async () => ({
      ok: false, error: { code: 'internal', message: 'title write failed', details: {} },
    }))
    await runtime.sessions.add({
      id: SID,
      summary: { title: '旧标题', displayTitle: '旧标题', cwd: '/w/alpha' },
      session: { rename },
    })
    await seedWorkspace(runtime)
    await declareFrame(runtime)
    await runtime.mount({ inject: [...inject], apply })
    const view = runtime.renderRoot()
    await runtime.flush()

    const row = (await view.findByText('旧标题')).closest('[role="treeitem"]')!
    fireEvent.click(within(row as HTMLElement).getByLabelText('会话“旧标题”的操作'))
    fireEvent.click(view.getByRole('menuitem', { name: '重命名', hidden: true }))
    const input = await view.findByLabelText('会话名称')
    fireEvent.change(input, { target: { value: '新名' } })
    fireEvent.click(view.getByRole('button', { name: '重命名' }))

    // Failure: the injected hop rethrows the business error; the dialog
    // stays open with the alert and the row keeps its title.
    const alert = await view.findByRole('alert')
    expect(alert.textContent).toContain('title write failed')
    expect(view.getByLabelText('会话名称')).toBeTruthy()
    expect(view.getByText('旧标题')).toBeTruthy()
    await runtime.dispose()
  })
})
