// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import {
  SlotRegistry, clientSessionKey, createSnapshotStore,
  type ClientRuntimeTarget, type SessionId, type SessionListState, type SessionSummary,
} from '@deepseek-ai/dsh-client-runtime/client'
import { allowAllAccess, bindSnapshotSelector, usePinnedBrowserLanguages, workspaceListState } from '@deepseek-ai/dsh-client-test-runtime'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { apply as hostApply } from '../src/index.ts'
import { apply, inject, type MessageReply } from '../src/client/index.ts'
import { MessagingSettings, type MessagingSettingsInjected } from '../src/client/MessagingSettings.tsx'
import { createActivityLookup, ThreadDetail, ThreadRow } from '../src/client/ThreadActivity.tsx'
import { zh } from '../src/client/locales.ts'

usePinnedBrowserLanguages('zh-CN')
afterEach(cleanup)

const settings = { enabled: true, crossWorkspace: false, crossProject: false, collaborators: false, maxRounds: 3, allowExtension: true }
const ok = (fields: Partial<MessageReply> = {}) => ({ ok: true as const, value: { settings, ...fields } })
const personal = {
  runtimeId: '00000000-0000-4000-8000-000000000003' as NonNullable<MessageReply['layers']>['runtimeId'],
  account: settings, runtime: {}, canManage: false,
}
const failure = { ok: false as const, error: 'private carrier details' }
type Result = ReturnType<typeof ok> | typeof failure
const api = () => vi.fn<(input: unknown) => Promise<Result>>()
const pageSlot = 'settings.section'
const btn = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })

function isMessagingSettings(value: object | undefined): value is MessagingSettingsInjected {
  return !!value && 'read' in value && typeof value.read === 'function' && 'save' in value && typeof value.save === 'function'
}

async function boot(withActivity = false) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  const base = api()
  const remote = { threadMessages: { request: base } }
  ctx.provide('remote', remote as never)
  ctx.provide('remote.threadMessages', remote.threadMessages as never)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  const list = { kind: 'list', scope: 'root' } as const
  slots.register({ name: 'root', children: { [pageSlot]: list, ...(withActivity && {
    'sidebar.session.row.trailing': list, 'sidebar.session.row.hover': list,
    'conversation.session.header.titleMeta': { kind: 'list', scope: 'session' },
    'conversation.input.dock': { kind: 'list', scope: 'session' },
  }) } } as never, () => null)
  await vi.waitFor(() => { expect(slots.entries(pageSlot)).toHaveLength(1) })
  const t = locale.bind('threadMessaging')
  function page() {
    const entry = slots.entries(pageSlot)[0]!
    const face = entry.inject?.()
    if (!isMessagingSettings(face)) throw new Error('Missing messaging settings callbacks')
    return <MessagingSettings {...{ ...face, t } as ComponentProps<typeof MessagingSettings>} />
  }
  return { slots, base, page, t }
}

describe('live chat badges', () => {
  const row = (id: string, title: string, extra: Partial<SessionSummary> = {}): SessionSummary => ({
    id: id as SessionId, displayTitle: title, title, blank: false, running: false, updatedAt: 1, ...extra,
  })
  const directory = (...rows: SessionSummary[]) => Object.fromEntries(rows.map(item => [item.id, item]))
  const link = (peer: string, step = 1) => ({ peer, step, limit: 3 })
  const noTitle = async () => undefined

  type RowProps = ComponentProps<typeof ThreadRow>
  function activityProps(t: RowProps['t'], lookup: RowProps['lookup'], session: SessionSummary, ...peers: SessionSummary[]): RowProps {
    const rows = [session, ...peers]
    const sessions = createSnapshotStore<SessionListState>({
      ids: rows.map(item => item.id), byId: directory(...rows), archivedById: {}, current: session.id,
      phase: 'ready', state: 'idle', error: null, currentAddress: undefined,
      subagentsByParent: {}, jobsBySession: {}, observedJobs: {},
    })
    return {
      sessionId: session.id, lookup, t, ...allowAllAccess,
      useSessions: bindSnapshotSelector(sessions),
      useWorkspaces: bindSnapshotSelector(createSnapshotStore(workspaceListState())),
      usePanelInfo: bindSnapshotSelector(createSnapshotStore({ activePanelId: null })),
    }
  }

  it('matches the exact managed Runtime even when a different project uses the same local id', () => {
    const target = (projectId: number) => ({
      kind: 'project' as const, projectId,
      runtimeId: ('00000000-0000-4000-8000-00000000000' + String(projectId)) as NonNullable<ClientRuntimeTarget['runtimeId']>,
    })
    const id = '同名-🚀' as SessionId
    const a = row(clientSessionKey(target(1), id), '发布检查')
    const unrelated = row(clientSessionKey(target(2), id), '不相关')
    const peer = Buffer.from(JSON.stringify([target(1).runtimeId, id])).toString('base64url')
    const projectionValues = { threadActivity: [link(peer, 6)] }
    const b = row(clientSessionKey(target(2), 'b' as SessionId), '手机验收', {
      pendingInteraction: 'question', projectionValues,
    })
    const rows = directory(a, b, unrelated)
    const lookup = createActivityLookup()
    expect(lookup(rows, unrelated.id)).toBeUndefined()
    expect(lookup(rows, a.id)).toEqual([{ title: b.title, step: 6, limit: 3, pending: 'question' }])
    expect(lookup(rows, b.id)).toEqual([{ title: a.title, step: 6, limit: 3, pending: 'question' }])
    expect(lookup(directory(b, unrelated), b.id)?.[0]?.title).toBeUndefined()
    expect(lookup(directory(a, row(b.id, '已完成', { projectionValues })), a.id)).toBeUndefined()
    expect(lookup(directory(row(b.id, '空', { running: true, projectionValues: { threadActivity: [] } })), b.id)).toBeUndefined()
    expect(lookup(directory(row(b.id, '无记录', { running: true })), b.id)).toBeUndefined()
  })

  it('shares only pending title reads across the mounted activity surfaces', async () => {
    const { slots, base } = await boot(true)
    const pending = Promise.withResolvers<Result>()
    base.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(failure).mockResolvedValueOnce(ok({ peerTitle: 'New' }))
    const trailing = slots.entries('sidebar.session.row.trailing')[0]!
    expect(trailing.component).toBe(ThreadRow)
    const rowFace = trailing.inject?.()
    if (!rowFace || !('lookup' in rowFace)) throw new Error('Missing activity selector')
    type Face = Pick<ComponentProps<typeof ThreadDetail>, 'lookup' | 'resolveTitle' | 'placement'>
    const faces = (['sidebar.session.row.hover', 'conversation.session.header.titleMeta', 'conversation.input.dock'] as const)
      .map((name) => {
        const detail = slots.entries(name)[0]!
        expect(detail.component).toBe(ThreadDetail)
        const face = detail.inject?.() as Partial<Face> | undefined
        if (!face?.resolveTitle) throw new Error('Missing title resolver')
        expect(face.lookup).toBe(rowFace.lookup)
        return { placement: face.placement, resolve: face.resolveTitle }
      })
    expect(faces.map(face => face.placement)).toEqual(['hover', 'header', 'compact'])
    const sessionId = 'original' as SessionId
    const id = clientSessionKey({ kind: 'project', projectId: 7, runtimeId: personal.runtimeId }, sessionId)
    const reads = faces.map(face => face.resolve(id, 'peer'))
    expect(base).toHaveBeenCalledExactlyOnceWith({ action: 'peerTitle', sessionId, peer: 'peer' })
    await expect(faces[0]!.resolve(sessionId, 'peer')).resolves.toBeUndefined()
    pending.resolve(ok({ peerTitle: 'First' }))
    await expect(Promise.all(reads)).resolves.toEqual(['First', 'First', 'First'])
    await expect(faces[1]!.resolve(id, 'peer')).resolves.toBe('New')
    expect(base).toHaveBeenCalledTimes(3)
  })

  it('attributes read-only consultation to its parent without exposing the branch to the sender', async () => {
    const { t } = await boot()
    const sender = row('sender', '发起方')
    const parent = row('parent', '接收方')
    const branch = 'consult-' + 'a'.repeat(64)
    const activity = { ...link(sender.id, 3), readOnly: true as const }
    const child = row(branch, '临时咨询', { running: true, parentId: parent.id,
      projectionValues: { threadActivity: [activity, { ...activity, step: 1 }] } })
    const lookup = createActivityLookup()
    const props = activityProps(t, lookup, parent, sender, child)
    const view = render(<ThreadRow {...props} />)
    expect(screen.getByText(zh.consulting)).toBeTruthy()
    view.rerender(<ThreadDetail {...props} resolveTitle={noTitle} placement="header" />)
    expect(screen.getByRole('button', { name: /与「发起方」只读咨询/ }).textContent).toBe(zh.consulting)
    view.rerender(<ThreadDetail {...props} resolveTitle={noTitle} placement="header" compact />)
    expect(screen.queryByRole('button')).toBeNull()
    const qualified = { ...child, id: clientSessionKey({ kind: 'personal', runtimeId: personal.runtimeId }, child.id) }
    expect(lookup(directory(parent, sender, qualified), sender.id)).toMatchObject([{ title: parent.title, readOnly: true, step: 3 }])
    view.rerender(<ThreadRow {...activityProps(t, lookup, parent)} />)
    expect(screen.queryByText(zh.consulting)).toBeNull()
  })

  it('does not guess between duplicate legacy addresses and separates pending and compact labels', async () => {
    const { t } = await boot()
    const first = row(clientSessionKey({ kind: 'project', projectId: 1 }, 'peer' as SessionId), 'Private A')
    const second = row(clientSessionKey({ kind: 'project', projectId: 2 }, 'peer' as SessionId), 'Private B')
    const receiver = row('receiver', 'Consult', { pendingInteraction: 'plan-review', projectionValues: {
      threadActivity: [{ ...link('peer'), readOnly: true }, link('another')],
    } })
    const other = row('another', 'Other')
    const lookup = createActivityLookup()
    const props = activityProps(t, lookup, receiver, first, second, other)
    const resolveTitle = vi.fn(noTitle)
    const view = render(<ThreadDetail {...props} resolveTitle={resolveTitle} placement="hover" />)
    expect(screen.getByText(zh.consultOther)).toBeTruthy()
    expect(screen.getAllByText(zh.approval)).toHaveLength(2)
    expect(screen.queryByText(/Private/)).toBeNull()
    expect(resolveTitle).not.toHaveBeenCalled()
    view.rerender(<ThreadDetail {...props} resolveTitle={resolveTitle} placement="compact" />)
    expect(screen.getByText('正在与 2 个对话协作')).toBeTruthy()
  })

  it('reports the active chat, approval and question separately to the header and withdraws on completion', async () => {
    const { t } = await boot()
    const a = row('a', '发布检查')
    const lookup = createActivityLookup()
    const renderStatus = (state: Partial<SessionSummary>) => {
      const b = row('b', '手机验收', { projectionValues: { threadActivity: [link('a')] }, ...state })
      return <ThreadDetail {...activityProps(t, lookup, a, b)} resolveTitle={noTitle} placement="header" />
    }
    const { rerender } = render(renderStatus({ running: true }))
    const status = () => screen.getByRole('button').getAttribute('data-header-status')
    expect(status()).toBe('running')
    expect(screen.getByRole('button').textContent).toBe(zh.active)
    rerender(renderStatus({ running: true, pendingInteraction: 'approval' }))
    expect(status()).toBe('approval')
    expect(screen.getByRole('button').textContent).toBe(zh.approval)
    rerender(renderStatus({ pendingInteraction: 'question' }))
    expect(status()).toBe('waiting')
    expect(screen.getByRole('button').textContent).toBe(zh.pending)
    rerender(renderStatus({}))
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('merges both directions at the newest step, lists simultaneous peers and keeps invisible ids out of labels', async () => {
    const { t, base } = await boot()
    const a = row('a', '发布检查', { running: true, projectionValues: { threadActivity: [link('b', 6), link('hidden-id')] } })
    const b = row('b', '手机验收', { running: true, projectionValues: { threadActivity: [{ peer: 'a', step: 7, limit: 'unlimited' }] } })
    const props = activityProps(t, createActivityLookup(), a, b)
    const { rerender } = render(<ThreadDetail {...props} resolveTitle={noTitle} placement="header" />)
    expect(screen.getByRole('button').textContent).toBe('协作中 ×2')
    expect(screen.getByRole('button').getAttribute('aria-label')).toContain('手机验收')
    rerender(<ThreadDetail {...props} resolveTitle={noTitle} placement="hover" />)
    expect(screen.getByText('手机验收')).toBeTruthy()
    expect(screen.getByText('第 4 轮 · 已授权')).toBeTruthy()
    expect(screen.getByText('与另一对话协作')).toBeTruthy()
    expect(document.body.innerHTML).not.toContain('hidden-id')
    rerender(<ThreadRow {...props} />)
    expect(screen.getByText(zh.active)).toBeTruthy()
    expect(base).not.toHaveBeenCalled()
  })

  it('resolves a missing peer once per step and discards stale names when the peer or access changes', async () => {
    const { t } = await boot()
    const pending = Promise.withResolvers<string>()
    const resolveTitle = vi.fn<() => Promise<string | undefined>>()
      .mockReturnValueOnce(pending.promise).mockResolvedValueOnce('班车调度台').mockResolvedValueOnce(undefined)
    const lookup = createActivityLookup()
    function detail(peer: string, step = 1) {
      const a = row('a', '出发核对', { running: true, projectionValues: { threadActivity: [link(peer, step)] } })
      return <ThreadDetail {...activityProps(t, lookup, a)} resolveTitle={resolveTitle} placement="header" />
    }
    const view = render(detail('prior'))
    view.rerender(detail('current'))
    const button = await screen.findByRole('button', { name: '与「班车调度台」协作 · 第 1/3 轮' })
    expect(button.textContent).toBe(zh.active)
    await act(async () => { pending.resolve('旧对话') })
    view.rerender(detail('current'))
    expect(screen.getByRole('status').getAttribute('aria-label')).toContain('班车调度台')
    expect(resolveTitle).toHaveBeenCalledTimes(2)
    expect(resolveTitle).toHaveBeenLastCalledWith('a', 'current')
    await act(async () => { view.rerender(detail('current', 2)) })
    expect(screen.getByRole('button', { name: /与另一对话协作/ })).toBeTruthy()
    expect(screen.getByRole('status').getAttribute('aria-label')).not.toMatch(/旧对话|班车调度台|current/)
  })
})

describe('cross-chat messaging', () => {
  it('keeps the settings section lazy when conversation slots are absent', async () => {
    expect(hostApply).not.toThrow()
    const { slots, base } = await boot()
    expect(slots.entries(pageSlot)[0]?.component).toBe(MessagingSettings)
    expect(resolveSlotLabel(slots.entries(pageSlot)[0]!.options.label)).toBe('跨对话通信')
    expect(base).not.toHaveBeenCalled()
  })

  it('reads and writes individual account permissions without overwriting the other flags', async () => {
    const b = await boot()
    const write = Promise.withResolvers<Result>()
    const wider = { ...settings, crossProject: true }
    const all = { ...wider, collaborators: true }
    const view = (account: typeof settings) => ok({ settings: account, layers: { ...personal, account } })
    b.base.mockResolvedValueOnce(view(settings)).mockReturnValueOnce(write.promise)
      .mockResolvedValueOnce(view(all)).mockResolvedValueOnce(view({ ...all, enabled: false }))
    const toggle = (name: string) => screen.getByRole<HTMLButtonElement>('switch', { name })
    render(b.page())
    expect(b.base).toHaveBeenCalledWith({ action: 'settings' })
    expect(screen.getByText(zh.loading)).toBeTruthy()
    await screen.findByRole('switch', { name: zh.enabled })
    const guide = screen.getByRole('link', { name: '使用说明' })
    expect(guide.getAttribute('href')).toBe('/assets/help/cross-chat.zh.html')
    expect(guide.getAttribute('target')).toBe('_blank')
    expect(guide.getAttribute('rel')).toBe('noopener noreferrer')
    fireEvent.click(toggle(zh.crossProject))
    expect(b.base).toHaveBeenLastCalledWith({ action: 'configure', field: 'crossProject', value: true })
    expect(toggle(zh.enabled).disabled).toBe(true)
    expect(toggle(zh.crossProject).getAttribute('aria-checked')).toBe('false')
    await act(async () => { write.resolve(view(wider)) })
    fireEvent.click(toggle(zh.collaborators))
    await waitFor(() => { expect(toggle(zh.collaborators).getAttribute('aria-checked')).toBe('true') })
    expect(b.base).toHaveBeenLastCalledWith({ action: 'configure', field: 'collaborators', value: true })
    fireEvent.click(toggle(zh.enabled))
    await waitFor(() => { expect(toggle(zh.enabled).getAttribute('aria-checked')).toBe('false') })
    expect(b.base).toHaveBeenLastCalledWith({ action: 'configure', field: 'enabled', value: false })
  })

  it('shows only local capabilities on a standalone Host', async () => {
    const b = await boot()
    b.base.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok({ settings: { ...settings, crossWorkspace: true } }))
    render(b.page())
    fireEvent.click(await screen.findByRole('switch', { name: zh.crossWorkspace }))
    await waitFor(() => { expect(b.base).toHaveBeenLastCalledWith({ action: 'configure', field: 'crossWorkspace', value: true }) })
    expect(screen.queryByText(zh.collaborators)).toBeNull()
    expect(screen.queryByText(zh.crossProject)).toBeNull()
  })

  it('offers the account default for members but no member override on a personal Runtime', async () => {
    const b = await boot()
    const runtime = { crossWorkspace: true }
    b.base.mockResolvedValueOnce(ok({ settings: { ...settings, ...runtime }, layers: { ...personal, runtime } }))
    render(b.page())
    expect(await screen.findByText(zh.collaborators)).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.reset + ' ' + zh.crossWorkspace })).toBeNull()
    expect(screen.getByText('当前空间 · 开 · 使用个人设置')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: zh.runtime }))
    expect(screen.getByText(zh.runtimeHint)).toBeTruthy()
    expect(screen.getByText(zh.privacy)).toBeTruthy()
    fireEvent.click(screen.getByText(zh.more))
    expect(screen.getByText(zh.permissionHint)).toBeTruthy()
    expect(screen.getByText(zh.wakeHint)).toBeTruthy()
    expect(screen.queryByText(zh.collaborators)).toBeNull()
    expect(screen.getByRole('switch', { name: zh.crossWorkspace }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('switch', { name: zh.crossProject }).getAttribute('aria-checked')).toBe('false')
  })

  it('binds a change and reset to the current Runtime and shows the stricter project limit', async () => {
    const b = await boot()
    const runtimeId = '00000000-0000-4000-8000-000000000001' as NonNullable<MessageReply['layers']>['runtimeId']
    const layers = { runtimeId, account: settings, runtime: {}, canManage: false, project: { maxRounds: 2 } }
    const effective = { ...settings, maxRounds: 2 }
    b.base.mockResolvedValue(ok({ settings: effective, layers }))
      .mockResolvedValueOnce(ok({ settings: effective, layers }))
      .mockResolvedValueOnce(ok({ settings: effective, layers: { ...layers, runtime: { maxRounds: 6 } } }))
    render(b.page())
    fireEvent.click(await screen.findByRole('tab', { name: zh.runtime }))
    expect(screen.getByText(zh.sharedHint)).toBeTruthy()
    expect(screen.getByText('当前空间 · 2 · 受项目限制')).toBeTruthy()
    const input = screen.getByRole('spinbutton')
    fireEvent.change(input, { target: { value: '65' } })
    expect(screen.getByRole('alert').textContent).toBe(zh.range)
    expect(btn(zh.apply).disabled).toBe(true)
    fireEvent.change(input, { target: { value: '6' } })
    fireEvent.click(btn(zh.apply))
    const reset = await screen.findByRole('button', { name: zh.reset + ' ' + zh.maxRounds })
    expect(b.base).toHaveBeenLastCalledWith({ action: 'configure', scope: 'runtime', runtimeId, field: 'maxRounds', value: 6 })
    fireEvent.click(reset)
    await waitFor(() => { expect(screen.queryByText(zh.reset)).toBeNull() })
    expect(b.base).toHaveBeenLastCalledWith({ action: 'configure', scope: 'runtime', runtimeId, field: 'maxRounds', value: null })
    fireEvent.click(screen.getByRole('tab', { name: zh.project }))
    expect(screen.getByText(zh.projectHint + ' ' + zh.readOnly)).toBeTruthy()
    expect(screen.getByRole<HTMLInputElement>('spinbutton').disabled).toBe(true)
  })

  it('discards an invalid round draft, submits a valid project limit and clears only that override', async () => {
    const b = await boot()
    const layers = { ...personal, canManage: true, project: {} }
    b.base.mockResolvedValueOnce(ok({ layers }))
      .mockResolvedValueOnce(ok({ layers: { ...layers, project: { maxRounds: 4 } } }))
      .mockResolvedValueOnce(ok({ layers }))
    render(b.page())
    fireEvent.click(await screen.findByRole('tab', { name: zh.project }))
    const input = screen.getByRole('spinbutton')
    fireEvent.change(input, { target: { value: '0' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(b.base).toHaveBeenCalledOnce()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input).toHaveProperty('value', '')
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.change(input, { target: { value: '4' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    const clear = await screen.findByRole('button', { name: zh.clear + ' ' + zh.maxRounds })
    const edit = { action: 'configure', scope: 'project', runtimeId: personal.runtimeId, field: 'maxRounds' }
    expect(b.base).toHaveBeenLastCalledWith({ ...edit, value: 4 })
    fireEvent.click(clear)
    await waitFor(() => { expect(input).toHaveProperty('value', '') })
    expect(b.base).toHaveBeenLastCalledWith({ ...edit, value: null })
  })

  it('removes a project block without turning on personal permission', async () => {
    const b = await boot()
    const runtimeId = '00000000-0000-4000-8000-000000000002' as NonNullable<MessageReply['layers']>['runtimeId']
    const layers = { runtimeId, account: settings, runtime: {}, canManage: true, project: { crossProject: false } }
    b.base.mockResolvedValueOnce(ok({ layers })).mockResolvedValueOnce(ok({ layers: { ...layers, project: {} } }))
    render(b.page())
    fireEvent.click(await screen.findByRole('tab', { name: zh.project }))
    fireEvent.click(screen.getByRole('switch', { name: zh.crossProject }))
    await waitFor(() => { expect(screen.getByRole('switch', { name: zh.crossProject }).getAttribute('aria-checked')).toBe('true') })
    expect(b.base).toHaveBeenLastCalledWith({ action: 'configure', scope: 'project', runtimeId, field: 'crossProject', value: null })
    fireEvent.click(screen.getByRole('tab', { name: zh.account }))
    expect(screen.getByRole('switch', { name: zh.crossProject }).getAttribute('aria-checked')).toBe('false')
  })

  it('reloads effective permissions after a read or unconfirmed write', async () => {
    const b = await boot()
    b.base.mockResolvedValueOnce(failure).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(failure)
      .mockResolvedValueOnce(ok({ settings: { ...settings, crossWorkspace: true } }))
    render(b.page())
    expect(await screen.findByText(zh.readFailed)).toBeTruthy()
    fireEvent.click(btn(zh.retry))
    fireEvent.click(await screen.findByRole('switch', { name: zh.crossWorkspace }))
    expect(await screen.findByText(zh.saveFailed)).toBeTruthy()
    expect(screen.queryByRole('switch')).toBeNull()
    fireEvent.click(btn(zh.reload))
    expect((await screen.findByRole('switch', { name: zh.crossWorkspace })).getAttribute('aria-checked')).toBe('true')
    expect(b.base).toHaveBeenLastCalledWith({ action: 'settings' })
  })

  it('ignores success and error replies from closed Settings sections', async () => {
    const b = await boot()
    const first = Promise.withResolvers<Result>()
    const second = Promise.withResolvers<Result>()
    b.base.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValueOnce(ok({}))
    render(b.page()).unmount()
    render(b.page()).unmount()
    render(b.page())
    const master = await screen.findByRole('switch', { name: zh.enabled })
    await act(async () => {
      first.resolve(ok({ settings: { ...settings, enabled: false } }))
      second.resolve(failure)
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(master.getAttribute('aria-checked')).toBe('true')
  })
})
