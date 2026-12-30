// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { StrictMode } from 'react'
import { clientSessionKey } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { ConversationShareAction, type ConversationShareActionProps } from '../src/client/ConversationShareAction.tsx'
import { LogoutButton, type LogoutButtonProps } from '../src/client/LogoutButton.tsx'
import logoutCss from '../src/client/LogoutButton.module.css'
import { ReadOnlyComposer, type ReadOnlyComposerProps } from '../src/client/ReadOnlyComposer.tsx'
import { ScopeControl, type ScopeControlProps } from '../src/client/ScopeControl.tsx'
import { ComputerControl } from '../src/client/ComputerControl.tsx'
import { SessionComputerLabel, type SessionComputerLabelProps } from '../src/client/SessionComputerLabel.tsx'
import { StewardChip, type StewardChipProps } from '../src/client/StewardChip.tsx'
import css from '../src/client/ScopeControl.module.css'
import type {
  CollaborationContext, CollaborationEnvironmentPage, CollaborationSnapshot, ConversationDetail,
} from '../src/client/collaboration-client.ts'
import { zh, type CollaborationKey } from '../src/client/locales.ts'

afterEach(cleanup)

const projectContext: CollaborationContext = {
  user: { id: 7, username: 'lin', displayName: '林工', role: 'member' },
  scope: { kind: 'project', projectId: 9, projectName: '支付重构', mode: 'rw' },
  projects: [
    { projectId: 9, name: '支付重构', path: '/srv/pay', mode: 'rw' },
    { projectId: 10, name: '审计平台', path: '/srv/audit', mode: 'ro' },
  ],
}

const detail: ConversationDetail = {
  access: {
    sessionId: 'child', rootSessionId: 'root', projectId: 9,
    visibility: 'project', creatorUserId: 7, mode: 'rw',
    canRead: true, canWrite: true, canManage: true,
  },
  conversation: {
    sessionId: 'root', creatorUserId: 7, creatorDisplayName: '林工',
    visibility: 'project', updatedAt: 20,
    participants: [
      { userId: 7, displayName: '林工', contributionCount: 3, lastContributedAt: 10 },
      { userId: 8, displayName: '周工', contributionCount: 1, lastContributedAt: 11 },
    ],
  },
}

function t(key: CollaborationKey, params?: Record<string, string | number>): string {
  let value: string = zh[key]
  for (const [name, replacement] of Object.entries(params ?? {})) {
    value = value.replace(`{${name}}`, String(replacement))
  }
  return value
}

function snapshot(partial: Partial<CollaborationSnapshot> = {}): CollaborationSnapshot {
  return {
    status: 'ready',
    context: projectContext,
    stagedVisibility: 'project',
    contextVerified: true,
    scopeBusy: false,
    conversations: {},
    ...partial,
  }
}

function scopeProps(state: CollaborationSnapshot, overrides: Partial<ScopeControlProps> = {}): ScopeControlProps {
  return {
    wide: true,
    useDeployment: selector => selector({ phase: 'ready', showComputer: true, aggregateComputers: true }),
    useCollaboration: selector => selector(state),
    switchScope: vi.fn().mockResolvedValue(undefined),
    stageVisibility: vi.fn(),
    t,
    useSessions: vi.fn() as never,
    useWorkspaces: vi.fn() as never,
    ...overrides,
  } as ScopeControlProps
}

function conversationProps(
  state: CollaborationSnapshot,
  overrides: Partial<ConversationShareActionProps> = {},
): ConversationShareActionProps {
  return {
    sessionId: 'child' as never,
    useCollaboration: selector => selector(state),
    load: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(undefined),
    setVisibility: vi.fn().mockResolvedValue(undefined),
    t,
    useSession: vi.fn() as never,
    useProjection: vi.fn() as never,
    useSessions: vi.fn() as never,
    useWorkspaces: vi.fn() as never,
    ...overrides,
  } as ConversationShareActionProps
}

function logoutProps(
  state: CollaborationSnapshot,
  overrides: Partial<LogoutButtonProps> = {},
): LogoutButtonProps {
  return {
    wide: true,
    useCollaboration: selector => selector(state),
    t,
    ...overrides,
  } as LogoutButtonProps
}

describe('LogoutButton', () => {
  it('hides outside an authenticated Gateway context', () => {
    const view = render(<LogoutButton {...logoutProps(snapshot({ status: 'unavailable' }))} />)
    expect(view.container.textContent).toBe('')
  })

  it('uses a compact Gateway POST logout action in wide and rail states', () => {
    const view = render(<LogoutButton {...logoutProps(snapshot())} />)
    const form = view.container.querySelector('form')!
    expect(form.getAttribute('method')).toBe('post')
    expect(form.getAttribute('action')).toBe('/logout')
    expect(screen.getByRole('button', { name: '退出登录' }).textContent).toContain('退出')

    view.rerender(<LogoutButton {...logoutProps(snapshot(), { wide: false })} />)
    const button = screen.getByRole('button', { name: '退出登录' })
    expect(button.textContent).toBe('')
    expect(button.className.split(/\s+/)).toContain(logoutCss.rail)
  })

  it('keeps the expanded Settings-side action visually secondary', () => {
    const view = render(<LogoutButton {...logoutProps(snapshot())} />)
    const button = screen.getByRole('button', { name: '退出登录' })
    expect(button.className.split(/\s+/)).toContain(logoutCss.trigger)
    expect(button.querySelector('svg')?.getAttribute('width')).toBe('14')
    expect(view.container.querySelector('form')?.className.split(/\s+/)).toContain(logoutCss.form)
  })
})

describe('ComputerControl', () => {
  it('shows only the current Runtime computer as passive header metadata', () => {
    const environment = { id: '10000000-0000-4000-8000-000000000001', nodeId: '10000000-0000-4000-8000-000000000002', nodeName: 'Computer B' } as NonNullable<CollaborationContext['environment']>
    render(<ComputerControl {...scopeProps(snapshot({ context: { ...projectContext, environment } }))} compact />)
    expect(screen.getByRole('group', { name: t('computer.label') }).textContent).toBe('Computer B')
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText(environment.id)).toBeNull()
  })

  it('follows a selected conversation Runtime instead of the page bootstrap computer', () => {
    const environment = { id: '10000000-0000-4000-8000-000000000002', nodeId: '10000000-0000-4000-8000-000000000012', nodeName: 'Computer B' } as NonNullable<CollaborationContext['environment']>
    const props = scopeProps(snapshot({ context: { ...projectContext, environment } }), {
      useSessions: selector => selector({ current: 's1', byId: { s1: { runtime: { kind: 'personal', runtimeId: '10000000-0000-4000-8000-000000000001', nodeName: 'Computer A' } } } } as never),
    })
    render(<ComputerControl {...props} compact />)
    expect(screen.getByRole('group', { name: t('computer.label') }).textContent).toBe('Computer A')
    expect(screen.queryByText('Computer B')).toBeNull()
  })
})

describe('SessionComputerLabel', () => {
  it('uses the rendered Session’s computer instead of another environment selected in this tab', () => {
    const environment = { id: '10000000-0000-4000-8000-000000000002', nodeId: '10000000-0000-4000-8000-000000000012', nodeName: 'Computer B' } as NonNullable<CollaborationContext['environment']>
    let runtime = { runtimeId: '10000000-0000-4000-8000-000000000001', nodeName: 'Computer A' } as { runtimeId: string; nodeName?: string }
    const state = snapshot({ context: { ...projectContext, environment } })
    const props = { ...scopeProps(state), sessionId: 'session',
      useSessions: (selector: (value: unknown) => unknown) => selector({ byId: { session: { runtime } } }),
    } as unknown as SessionComputerLabelProps
    const view = render(<SessionComputerLabel {...props} />)
    expect(screen.getByText('Computer A', { exact: true })).toBeTruthy()
    expect(screen.queryByText('Computer B', { exact: true })).toBeNull()
    runtime = { runtimeId: runtime.runtimeId }
    view.rerender(<SessionComputerLabel {...props} />)
    expect(view.container.textContent).toBe('')
    state.environments = { items: [{ target: { kind: 'personal', runtimeId: runtime.runtimeId as never },
      name: 'lin', nodeName: 'Directory computer A', observedState: 'ready' }], nextCursor: null }
    view.rerender(<SessionComputerLabel {...props} />)
    expect(screen.getByText('Directory computer A', { exact: true })).toBeTruthy()
    state.contextVerified = false
    view.rerender(<SessionComputerLabel {...props} />)
    expect(view.container.textContent).toBe('')
  })
})

describe('ScopeControl', () => {
  it('keeps the space selector open during composition and modified Escape', () => {
    render(<ScopeControl {...scopeProps(snapshot())} />)
    fireEvent.click(screen.getByRole('button', { name: '切换个人或项目空间' }))
    const search = screen.getByRole('searchbox')
    for (const modifier of [{ isComposing: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { shiftKey: true }]) {
      fireEvent.keyDown(search, { key: 'Escape', ...modifier })
      expect(screen.queryByRole('dialog')).not.toBeNull()
    }
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('measures the rail trigger that appears after the account loads', () => {
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(311)
    onTestFinished(() => { width.mockRestore() })
    const view = render(<ScopeControl {...scopeProps(snapshot({ status: 'loading' }), { wide: false })} />)
    view.rerender(<ScopeControl {...scopeProps(snapshot(), { wide: false })} />)
    fireEvent.click(screen.getByRole('button', { name: '切换个人或项目空间' }))
    expect(screen.getByRole('menu').style.width).toBe('311px')
  })

  it('opens the member list when steward settings are unavailable', async () => {
    const context: CollaborationContext = {
      ...projectContext,
      scope: { kind: 'project', projectId: 9, projectName: '支付重构', mode: 'rw', steward: true },
    }
    render(<ScopeControl {...scopeProps(snapshot({ context }), { listInvitations: vi.fn().mockResolvedValue([]) })} />)
    fireEvent.click(screen.getByRole('button', { name: '切换个人或项目空间' }))
    fireEvent.click(screen.getByRole('tab', { name: '空间管理' }))
    fireEvent.click(screen.getByRole('button', { name: /成员与邀请/ }))
    expect(await screen.findByText('项目成员与邀请')).toBeTruthy()
  })

  it('releases the covered sidebar after closing or switching the open page to a rail', () => {
    const surface = (wide: boolean) => <div data-sidebar-root>
      <div data-sidebar-browsing><button type="button">Existing conversation</button></div>
      <ScopeControl {...scopeProps(snapshot(), { wide })} />
    </div>
    const view = render(surface(true))
    const browsing = view.container.querySelector<HTMLElement>('[data-sidebar-browsing]')!
    browsing.inert = false
    fireEvent.click(screen.getByRole('button', { name: '切换个人或项目空间' }))
    expect(browsing.inert).toBe(true)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }))
    expect(browsing.inert).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '切换个人或项目空间' }))
    expect(browsing.inert).toBe(true)
    view.rerender(surface(false))
    expect(browsing.inert).toBe(false)
  })

  it('opens single-computer project names from the entry itself without asking the user to select a computer', async () => {
    const nodeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as import('../src/client/collaboration-client.ts').CollaborationComputerId
    const read = vi.fn().mockResolvedValue(undefined)
    const state = snapshot({ context: { ...projectContext, scope: { kind: 'personal' }, projects: projectContext.projects.map(row => ({
      ...row, nodeId, metadataOnNode: true, name: `#${row.projectId}`, path: '',
    })) } })
    render(<ScopeControl {...scopeProps(state, { loadProjectNames: read, useDeployment: selector => selector({
      phase: 'ready', showComputer: false, aggregateComputers: false, context: {
        mode: 'single', revision: '1', entry: { nodeId, name: 'Office' }, primary: null, scope: 'local',
        role: 'standalone', refreshAfterMs: 30_000, legacyMigrationRequired: false,
      },
    }) })} />)
    expect(read).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: t('scope.aria') }))
    await waitFor(() =>{  expect(read).toHaveBeenCalledWith(nodeId, [9, 10], expect.any(AbortSignal)) })
    expect(screen.queryByRole('combobox', { name: t('scope.loadNames') })).toBeNull()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('enters personal space through an available computer when the recent bootstrap computer is offline', () => {
    const offline = '10000000-0000-4000-8000-000000000011' as never
    const available = '10000000-0000-4000-8000-000000000012' as never
    const switchScope = vi.fn().mockResolvedValue(undefined)
    const state = snapshot({ recentRuntimeIds: [offline], context: { ...projectContext,
      environment: { id: '10000000-0000-4000-8000-000000000013' as never,
        nodeId: '20000000-0000-4000-8000-000000000013' as never, nodeName: 'Project computer' } },
    environments: { items: [
      { target: { kind: 'personal', runtimeId: offline }, name: 'lin', nodeName: 'Computer A', observedState: 'stopped', nodeStatus: 'offline' },
      { target: { kind: 'personal', runtimeId: available }, name: 'lin', nodeName: 'Computer B', observedState: 'stopped', nodeStatus: 'active' },
    ], nextCursor: null } })
    render(<ScopeControl {...scopeProps(state, { switchScope })} />)
    fireEvent.click(screen.getByRole('button', { name: t('scope.aria') }))
    fireEvent.click(within(screen.getByRole('dialog', { name: t('scope.aria') })).getByRole('button', { name: '个人空间' }))
    expect(switchScope).toHaveBeenCalledExactlyOnceWith({ kind: 'personal', runtimeId: available })
  })
  it('keeps one personal entry and exact fixed-computer project destinations', () => {
    const firstId = '10000000-0000-4000-8000-000000000011' as never
    const secondId = '10000000-0000-4000-8000-000000000012' as never
    const projectId = '10000000-0000-4000-8000-000000000013' as never
    const switchScope = vi.fn().mockResolvedValue(undefined)
    const loadEnvironments = vi.fn().mockResolvedValue(undefined)
    const state = snapshot({ context: { ...projectContext, scope: { kind: 'personal' },
      environment: { id: firstId, nodeId: '10000000-0000-4000-8000-000000000001' as never, nodeName: 'Computer A' } },
    environments: { items: [
      { target: { kind: 'personal', runtimeId: firstId }, name: 'lin', nodeName: 'Computer A', observedState: 'ready' },
      { target: { kind: 'personal', runtimeId: secondId }, name: 'lin', nodeName: 'Computer B', observedState: 'stopped' },
      { target: { kind: 'project', projectId: 9, runtimeId: projectId }, name: '支付重构', nodeName: 'Computer B', observedState: 'ready' },
    ], nextCursor: 'more' } })
    render(<ScopeControl {...scopeProps(state, { switchScope, loadEnvironments })} />)
    const trigger = screen.getByRole('button', { name: t('scope.aria') })
    fireEvent.click(trigger)
    const page = () => within(screen.getByRole('dialog', { name: t('scope.aria') }))
    expect(page().queryByRole('button', { name: /审计平台/ })).toBeNull()
    expect(page().getAllByRole('button', { name: '个人空间' })).toHaveLength(1)
    expect(page().queryByRole('button', { name: /个人空间.*Computer/ })).toBeNull()
    fireEvent.click(page().getByRole('button', { name: '个人空间' }))
    expect(switchScope).not.toHaveBeenCalled()
    fireEvent.click(trigger)
    fireEvent.click(page().getByRole('button', { name: /支付重构.*Computer B/ }))
    expect(switchScope).toHaveBeenLastCalledWith({ kind: 'project', projectId: 9, runtimeId: projectId })
    fireEvent.click(trigger)
    fireEvent.change(screen.getByRole('searchbox', { name: t('scope.searchAria') }), { target: { value: 'Computer B' } })
    expect(page().queryByRole('button', { name: /个人空间.*Computer A/ })).toBeNull()
    expect(page().queryByRole('button', { name: '个人空间' })).toBeNull()
    fireEvent.click(page().getByRole('button', { name: t('scope.more') }))
    expect(loadEnvironments).toHaveBeenLastCalledWith('more')
    fireEvent.click(page().getByRole('button', { name: t('scope.refresh') }))
    expect(loadEnvironments).toHaveBeenLastCalledWith()
  })

  it('reloads an open space directory only after the replacement account has been verified', () => {
    const loadEnvironments = vi.fn(async () => {})
    const ui = render(<ScopeControl {...scopeProps(snapshot({ environments: { items: [], nextCursor: 'more' } }), { loadEnvironments })} />)
    fireEvent.click(screen.getByRole('button', { name: t('scope.aria') }))
    expect(loadEnvironments).not.toHaveBeenCalled()
    ui.rerender(<ScopeControl {...scopeProps(snapshot({ contextVerified: false }), { loadEnvironments })} />)
    expect(loadEnvironments).not.toHaveBeenCalled()
    const context = { ...projectContext, user: { ...projectContext.user, id: 8 } }
    ui.rerender(<ScopeControl {...scopeProps(snapshot({ context }), { loadEnvironments })} />)
    expect(loadEnvironments).toHaveBeenCalledExactlyOnceWith()
    ui.rerender(<ScopeControl {...scopeProps(snapshot({ context, environmentsError: true }), { loadEnvironments })} />)
    expect(loadEnvironments).toHaveBeenCalledTimes(1)
  })

  it('keeps transient input in this tab and offers the prepared environment in a new tab', () => {
    const openEnvironmentTab = vi.fn()
    const dismissScopeOffer = vi.fn()
    render(<ScopeControl {...scopeProps(snapshot({ scopeOffer: {
      runtimeId: '10000000-0000-4000-8000-000000000012', target: { kind: 'personal' },
    } }), { openEnvironmentTab, dismissScopeOffer })} />)
    const dialog = within(screen.getByRole('dialog', { name: t('scope.draftTitle') }))
    fireEvent.click(dialog.getByRole('button', { name: t('computer.newTab') }))
    expect(openEnvironmentTab).toHaveBeenCalledWith('10000000-0000-4000-8000-000000000012')
    expect(dismissScopeOffer).toHaveBeenCalledOnce()
  })

  it('hides before collaboration is ready and for personal users without projects', () => {
    const loading = render(<ScopeControl {...scopeProps(snapshot({ status: 'loading' }))} />)
    expect(loading.container.textContent).toBe('')
    const noContext = snapshot()
    delete noContext.context
    loading.rerender(<ScopeControl {...scopeProps(noContext)} />)
    expect(loading.container.textContent).toBe('')
    loading.rerender(<ScopeControl {...scopeProps(snapshot({
      context: { ...projectContext, scope: { kind: 'personal' }, projects: [] },
    }))} />)
    expect(loading.container.textContent).toBe('')
  })

  it('switches scopes and stages visibility on the pushed second level', () => {
    const switchScope = vi.fn().mockResolvedValue(undefined)
    const stageVisibility = vi.fn()
    render(<ScopeControl {...scopeProps(snapshot(), { switchScope, stageVisibility })} />)

    const trigger = screen.getByRole('button', { name: '切换个人或项目空间' })
    expect(trigger.textContent).toContain('支付重构')
    // The hero states the scope mode; the trigger pill only flags
    // non-default scopes, so a read-write project carries none.
    expect(trigger.textContent).not.toContain('可编辑')
    fireEvent.click(trigger)
    // Visibility staging lives one level down; the root row shows the value.
    fireEvent.click(screen.getByRole('button', { name: /新对话可见范围/ }))
    fireEvent.click(screen.getByRole('radio', { name: /仅自己/ }))
    expect(stageVisibility).toHaveBeenCalledWith('private')
    // Staging keeps the picker open; Escape pops back to the root view.
    expect(screen.getByRole('radio', { name: /项目公开/ })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('button', { name: /新对话可见范围/ })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '个人空间' }))
    expect(switchScope).toHaveBeenCalledWith({ kind: 'personal' })

    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: /审计平台/ }))
    expect(switchScope).toHaveBeenCalledWith({ kind: 'project', projectId: 10 })

    fireEvent.click(trigger)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByText(/所有空间/)).toBeNull()
  })

  it('presents the wide surface as a push page: hero, settings group, and member entry', async () => {
    const getInvitationCount = vi.fn().mockResolvedValue({ pending: 2 })
    const loadProjectConfiguration = vi.fn().mockResolvedValue({
      project: { id: 9, name: '支付重构', themePolicy: 'follow-user' },
      canManage: true,
      capabilities: {
        themePolicy: true, runtimeSettings: false, projectModels: false, members: true, filesystem: false,
      },
    })
    render(<ScopeControl {...scopeProps(snapshot(), {
      getInvitationCount,
      listInvitations: vi.fn().mockResolvedValue([]),
      loadProjectConfiguration,
      setProjectThemePolicy: vi.fn(),
    })} />)
    // Invitation count defers until the space switcher or manager actually opens.
    expect(getInvitationCount).not.toHaveBeenCalled()
    const trigger = screen.getByRole('button', { name: '切换个人或项目空间' })
    fireEvent.click(trigger)
    expect(getInvitationCount).toHaveBeenCalledOnce()
    // The page carries a back control, the settings group, and the roster.
    expect(screen.getByText('空间设置')).toBeTruthy()
    expect(screen.getByText(/所有空间/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(screen.queryByText('空间设置')).toBeNull()
    fireEvent.click(trigger)
    // Pending invitations keep their badge on the member row.
    const invite = await screen.findByRole('button', { name: /邀请与待处理事项/ })
    expect(invite.textContent).toContain('2')
    fireEvent.click(invite)
    expect(await screen.findByText('项目成员与邀请')).toBeTruthy()
  })

  it('filters a growing project roster without hiding personal scope or pinned actions', () => {
    const projects = Array.from({ length: 10 }, (_, index) => ({
      projectId: 100 + index,
      name: `项目 ${index + 1}`,
      path: `/srv/project-${index + 1}`,
      mode: index === 3 ? 'ro' as const : 'rw' as const,
    }))
    projects[3] = { ...projects[3]!, name: '审计平台' }
    const view = render(<ScopeControl {...scopeProps(snapshot({
      context: { ...projectContext, projects },
    }), { createProject: vi.fn() })} />)
    fireEvent.click(screen.getByRole('button', { name: '切换个人或项目空间' }))

    // The wide surface is the push page, not the rail's floating menu.
    const page = screen.getByRole('dialog', { name: '切换个人或项目空间' })
    expect(page.className.split(/\s+/)).toContain(css.scopePage)
    const search = screen.getByRole<HTMLInputElement>('searchbox', { name: '搜索空间或电脑' })
    expect(search.placeholder).toBe('搜索空间或电脑')
    expect(screen.getByRole('button', { name: '个人空间' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /新建项目空间/ })).toBeTruthy()

    fireEvent.change(search, { target: { value: '审计' } })
    expect(screen.getByRole('button', { name: /审计平台/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '项目 1' })).toBeNull()

    fireEvent.change(search, { target: { value: '不存在' } })
    expect(screen.getByText(t('scope.searchEmpty'))).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '清除空间搜索' }))
    expect(search.value).toBe('')
    expect(screen.getByRole('button', { name: '项目 1' })).toBeTruthy()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '切换个人或项目空间' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '切换个人或项目空间' }))
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: '搜索空间或电脑' }).value).toBe('')
    view.unmount()
  })

  it.each([true, false])('opens a configured independent steward without switching or starting a managed runtime (wide=%s)', (wide) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    onTestFinished(() => { open.mockRestore() })
    const switchScope = vi.fn().mockResolvedValue(undefined)
    const state = snapshot({ context: { ...projectContext,
      environment: { id: '10000000-0000-4000-8000-000000000013' as never,
        nodeId: '20000000-0000-4000-8000-000000000013' as never, nodeName: 'Project computer' },
      projects: [
        ...projectContext.projects,
        { projectId: 11, name: '维护中枢', path: '/srv/steward', mode: 'rw', kind: 'steward', rescueUrl: 'https://rescue.example.test/' },
      ] } })
    render(<ScopeControl {...scopeProps(state, { wide, switchScope })} />)
    fireEvent.click(screen.getByRole('button', { name: t('scope.aria') }))
    const entry = screen.getByRole(wide ? 'button' : 'menuitem', { name: /维护中枢/ })
    expect(entry.textContent).toContain(t('scope.rescueEntry'))
    fireEvent.click(entry)
    expect(open).toHaveBeenCalledExactlyOnceWith('https://rescue.example.test/', '_blank', 'noopener,noreferrer')
    expect(switchScope).not.toHaveBeenCalled()
  })

  it('labels the steward space instead of the read-write badge', () => {
    const stewardContext: CollaborationContext = {
      ...projectContext,
      scope: { kind: 'project', projectId: 11, projectName: '维护中枢', mode: 'rw', steward: true },
      projects: [
        ...projectContext.projects,
        { projectId: 11, name: '维护中枢', path: '/srv/steward', mode: 'rw', kind: 'steward' },
      ],
    }
    render(<ScopeControl {...scopeProps(snapshot({ context: stewardContext }))} />)
    const trigger = screen.getByRole('button', { name: '切换个人或项目空间' })
    expect(trigger.textContent).toContain('维护中枢')
    expect(trigger.textContent).toContain('维护')
    expect(trigger.textContent).not.toContain('可编辑')

    fireEvent.click(trigger)
    const stewardItem = screen.getByRole('button', { name: /维护中枢/ })
    expect(stewardItem.textContent).toContain('维护')
    expect(stewardItem.textContent).not.toContain('可编辑')
    // The reserved space leads with the maintenance tile, not a letter tile.
    expect(stewardItem.querySelector('svg')).not.toBeNull()
    expect(stewardItem.querySelector(`span.${css.tileWarn}`)).not.toBeNull()
    const projectItem = screen.getByRole('button', { name: /支付重构/ })
    // The dominant read-write tier stays quiet; only minority tiers flag.
    expect(projectItem.textContent).not.toContain('可编辑')
    expect(projectItem.textContent).not.toContain('只读')
    const tile = projectItem.querySelector(`span.${css.tile}`)
    expect(tile).not.toBeNull()
    expect(tile?.textContent).toBe('支')
  })

  it('flags only the minority grant tier: the dominant tier renders unflagged', () => {
    // Admin-dominant roster: admin rows go quiet, the plain read-write row
    // keeps its flag, and personal/read-only always answer.
    const adminHeavy: CollaborationContext = {
      ...projectContext,
      projects: [
        { projectId: 9, name: '支付重构', path: '/srv/pay', mode: 'rw', canManage: true },
        { projectId: 10, name: '审计平台', path: '/srv/audit', mode: 'ro' },
        { projectId: 11, name: '提示词组合', path: '/srv/prompt', mode: 'rw', canManage: true },
        { projectId: 12, name: '数据看板', path: '/srv/data', mode: 'rw' },
      ],
    }
    render(<ScopeControl {...scopeProps(snapshot({ context: adminHeavy }))} />)
    fireEvent.click(screen.getByRole('button', { name: '切换个人或项目空间' }))
    expect(screen.getByRole('button', { name: '个人空间' }).textContent).toContain('个人')
    expect(screen.getByRole('button', { name: /支付重构/ }).textContent).not.toContain('管理员')
    expect(screen.getByRole('button', { name: /提示词组合/ }).textContent).not.toContain('管理员')
    expect(screen.getByRole('button', { name: /审计平台/ }).textContent).toContain('只读')
    expect(screen.getByRole('button', { name: /数据看板/ }).textContent).toContain('可编辑')
  })

  it('flags admin rows when read-write dominates the roster', () => {
    const rwHeavy: CollaborationContext = {
      ...projectContext,
      projects: [
        { projectId: 9, name: '支付重构', path: '/srv/pay', mode: 'rw', canManage: true },
        { projectId: 12, name: '数据看板', path: '/srv/data', mode: 'rw' },
        { projectId: 13, name: '插件开发', path: '/srv/plugin', mode: 'rw' },
      ],
    }
    render(<ScopeControl {...scopeProps(snapshot({ context: rwHeavy }))} />)
    fireEvent.click(screen.getByRole('button', { name: '切换个人或项目空间' }))
    expect(screen.getByRole('button', { name: /支付重构/ }).textContent).toContain('管理员')
    expect(screen.getByRole('button', { name: /数据看板/ }).textContent).not.toContain('可编辑')
    expect(screen.getByRole('button', { name: /插件开发/ }).textContent).not.toContain('可编辑')
  })

  it('renders a compact rail trigger and omits create visibility for read-only projects', () => {
    const context: CollaborationContext = {
      ...projectContext,
      scope: { kind: 'project', projectId: 10, projectName: '审计平台', mode: 'ro' },
    }
    const view = render(<ScopeControl {...scopeProps(snapshot({ context }))} />)
    expect(screen.getByRole('button', { name: '切换个人或项目空间' }).textContent).toContain('只读')
    view.rerender(<ScopeControl {...scopeProps(snapshot({ context }), { wide: false })} />)
    const trigger = screen.getByRole('button', { name: '切换个人或项目空间' })
    expect(trigger.className.split(/\s+/)).toContain(css.rail)
    expect(trigger.textContent).not.toContain('审计平台')
    fireEvent.click(trigger)
    expect(screen.queryByText('新对话可见范围')).toBeNull()
  })

  it('pushes a region-aligned page on wide surfaces: no overlay, level navigation', () => {
    const switchScope = vi.fn().mockResolvedValue(undefined)
    const view = render(<ScopeControl {...scopeProps(snapshot(), { createProject: vi.fn(), switchScope })} />)
    const trigger = screen.getByRole('button', { name: '切换个人或项目空间' })
    // The trigger is a disclosure button, not a menu popup trigger.
    expect(trigger.getAttribute('aria-haspopup')).toBeNull()
    fireEvent.click(trigger)
    // Nothing is portaled: the page renders inside the footer column.
    expect(view.container.querySelector('[role="menu"]')).toBeNull()
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
    expect(trigger.getAttribute('aria-controls')).toBe(
      view.container.querySelector(`.${css.scopePage}`)?.id,
    )
    // Root view: hero, the settings group, the roster, and create.
    expect(screen.getByRole('button', { name: '个人空间' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /新对话可见范围/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: '新建项目空间' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /支付重构/ }).getAttribute('aria-current')).toBe('true')
    // The visibility row pushes the second level rather than expanding inline.
    fireEvent.click(screen.getByRole('button', { name: /新对话可见范围/ }))
    expect(screen.getByText('只有创建者可以查看')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '新建项目空间' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '返回空间管理' }))
    expect(screen.getByRole('button', { name: '新建项目空间' })).toBeTruthy()
    // Tapping a scope row selects it and dismisses the page.
    fireEvent.click(screen.getByRole('button', { name: /审计平台/ }))
    expect(switchScope).toHaveBeenCalledWith({ kind: 'project', projectId: 10 })
    expect(screen.queryByRole('button', { name: '新建项目空间' })).toBeNull()
    // The head toggles the same page back open at its root view.
    fireEvent.click(trigger)
    expect(screen.getByRole('button', { name: '新建项目空间' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /新对话可见范围/ })).toBeTruthy()
  })

  it('keeps project settings discoverable for a read-only member and explains the owner boundary', async () => {
    const loadProjectConfiguration = vi.fn().mockResolvedValue({
      project: { id: 9, name: '支付重构', themePolicy: 'follow-user' },
      canManage: false,
      capabilities: {
        themePolicy: false, runtimeSettings: false, projectModels: false, members: false, filesystem: false,
      },
    })
    const setProjectThemePolicy = vi.fn()
    render(<ScopeControl {...scopeProps(snapshot(), {
      loadProjectConfiguration,
      setProjectThemePolicy,
    })} />)
    fireEvent.click(screen.getByRole('button', { name: '切换个人或项目空间' }))
    fireEvent.click(screen.getByRole('button', { name: '项目设置' }))
    expect(await screen.findByText('只有项目 owner 或组织管理员可以修改项目策略。')).toBeTruthy()
    expect(loadProjectConfiguration).toHaveBeenCalledWith(9)
    expect(setProjectThemePolicy).not.toHaveBeenCalled()
  })

  it('shows switching and failure states on the trigger', () => {
    const view = render(<ScopeControl {...scopeProps(snapshot({ scopeBusy: true }))} />)
    expect(screen.getByRole('button', { name: '切换个人或项目空间' }).getAttribute('title')).toBe('正在切换空间')
    expect(screen.getByRole('button', { name: '切换个人或项目空间' }).hasAttribute('disabled')).toBe(true)
    view.rerender(<ScopeControl {...scopeProps(snapshot({ scopeError: 'switch-failed' }))} />)
    expect(screen.getByRole('button', { name: '切换个人或项目空间', hidden: true }).getAttribute('title')).toBe('空间切换失败，请重试')
  })

  it('shows a non-dismissible target and progress status while switching', () => {
    vi.useFakeTimers()
    try {
      render(<ScopeControl {...scopeProps(snapshot({
        scopeBusy: true,
        scopeTarget: { kind: 'project', projectId: 10, projectName: '审计平台', nodeName: 'Computer B' },
      }))} />)
      expect(screen.getByRole('status').getAttribute('aria-busy')).toBe('true')
      expect(screen.getByText('正在进入「审计平台 · Computer B」')).toBeTruthy()
      expect(screen.getByText('正在提交空间切换请求')).toBeTruthy()

      act(() => { vi.advanceTimersByTime(3_500) })
      expect(screen.getByText('服务就绪后将自动连接工作台')).toBeTruthy()
      expect(screen.getByText('已等待 3 秒')).toBeTruthy()

      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.getByRole('status')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows personal scope when projects remain available', () => {
    render(<ScopeControl {...scopeProps(snapshot({
      context: { ...projectContext, scope: { kind: 'personal' } },
    }))} />)
    expect(screen.getByRole('button', { name: '切换个人或项目空间' }).textContent).toContain('个人空间')
  })

  it('folds per-computer maintenance spaces, expands real destinations, and collapses groups', () => {
    const switchScope = vi.fn().mockResolvedValue(undefined)
    const context: CollaborationContext = {
      ...projectContext,
      projects: [
        { projectId: 9, name: '支付重构', path: '/srv/pay', mode: 'rw' },
        { projectId: 21, name: '维护中枢·windows-vps-47', path: '/srv/s1', mode: 'rw', kind: 'steward' },
        { projectId: 22, name: '维护中枢·mac-mini', path: '/srv/s2', mode: 'rw', kind: 'steward' },
        { projectId: 23, name: '维护中枢·ubuntu-101', path: '/srv/s3', mode: 'rw', kind: 'steward' },
      ],
    }
    const environments: CollaborationEnvironmentPage = {
      items: [
        { target: { kind: 'project', projectId: 21, runtimeId: '10000000-0000-4000-8000-000000000021' as never }, name: '维护中枢·windows-vps-47', nodeName: 'windows-vps-47', observedState: 'ready' },
        { target: { kind: 'project', projectId: 22, runtimeId: '10000000-0000-4000-8000-000000000022' as never }, name: '维护中枢·mac-mini', nodeName: 'mac-mini', observedState: 'ready' },
        { target: { kind: 'project', projectId: 23, runtimeId: '10000000-0000-4000-8000-000000000023' as never }, name: '维护中枢·ubuntu-101', nodeName: 'ubuntu-101', observedState: 'ready' },
      ],
      nextCursor: null,
    }
    render(<ScopeControl {...scopeProps(snapshot({ context, environments }), { switchScope })} />)
    fireEvent.click(screen.getByRole('button', { name: '切换个人或项目空间' }))

    // One consolidated row fronts the three per-computer maintenance spaces.
    const fold = screen.getByRole('button', { name: /维护中枢/ })
    expect(fold.getAttribute('aria-expanded')).toBe('false')
    expect(fold.textContent).toContain('3 台电脑')
    expect(screen.queryByRole('button', { name: /维护中枢·/ })).toBeNull()

    // Expanding surfaces each real destination, named by base plus its own computer line.
    fireEvent.click(fold)
    const windows = screen.getByRole('button', { name: /维护中枢.*windows-vps-47/ })
    expect(screen.getByRole('button', { name: /维护中枢.*mac-mini/ })).toBeTruthy()
    fireEvent.click(windows)
    expect(switchScope).toHaveBeenCalledWith({ kind: 'project', projectId: 21, runtimeId: '10000000-0000-4000-8000-000000000021' })
    fireEvent.click(screen.getByRole('button', { name: '切换个人或项目空间' }))

    // The search query filters identities, so folding never hides a match; the
    // flat steward row still drops the node suffix its computer line repeats.
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索空间或电脑' }), { target: { value: 'ubuntu' } })
    expect(screen.getByRole('button', { name: /维护中枢.*ubuntu-101/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /维护中枢·/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '清除空间搜索' }))

    // Group headers collapse and re-open their sections.
    const head = screen.getByRole('button', { name: /^项目空间/ })
    expect(head.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(head)
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('button', { name: /支付重构/ })).toBeNull()
    fireEvent.click(head)
    expect(screen.getByRole('button', { name: /支付重构/ })).toBeTruthy()
  })
})

describe('ConversationShareAction', () => {
  it('refreshes once per menu opening and announces the current visibility', () => {
    const refresh = vi.fn().mockResolvedValue(undefined)
    const props = conversationProps(snapshot({
      conversations: { child: { status: 'ready', saving: false, detail } },
    }), { refresh })
    render(<StrictMode><ConversationShareAction {...props} /></StrictMode>)
    const trigger = screen.getByRole('button', { name: /项目公开.*管理对话共享范围/ })
    fireEvent.click(trigger)
    fireEvent.click(trigger)
    expect(refresh).toHaveBeenCalledOnce()
    fireEvent.click(trigger)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('reloads a project pane after a personal page reconnects with an empty cache', () => {
    const sessionId = clientSessionKey({ kind: 'project', projectId: 9 }, 'child' as never)
    const context: CollaborationContext = { ...projectContext, scope: { kind: 'personal' } }
    const load = vi.fn().mockResolvedValue(undefined)
    const view = render(<ConversationShareAction {...conversationProps(snapshot({
      context, conversations: { [sessionId]: { status: 'ready', saving: false, detail } },
    }), { sessionId, load })} />)
    load.mockClear()
    view.rerender(<ConversationShareAction {...conversationProps(snapshot({ context }), { sessionId, load })} />)
    expect(load).toHaveBeenCalledOnce()
  })

  it('does not render or load in personal scope', () => {
    const load = vi.fn().mockResolvedValue(undefined)
    const view = render(<ConversationShareAction {...conversationProps(snapshot({
      context: { ...projectContext, scope: { kind: 'personal' } },
    }), { load })} />)
    expect(view.container.textContent).toBe('')
    expect(load).not.toHaveBeenCalled()
  })

  it('renders loading and retry states while requesting collaboration detail', () => {
    const load = vi.fn().mockResolvedValue(undefined)
    const view = render(<ConversationShareAction {...conversationProps(snapshot(), { load })} />)
    expect(screen.getByRole('button', { name: '管理对话共享范围' }).hasAttribute('disabled')).toBe(true)
    expect(load).toHaveBeenCalledOnce()

    view.rerender(<ConversationShareAction {...conversationProps(snapshot({
      conversations: { child: { status: 'error', saving: false, error: 'load-failed' } },
    }), { load })} />)
    const retry = screen.getByRole('button', { name: '管理对话共享范围' })
    expect(retry.hasAttribute('disabled')).toBe(false)
    fireEvent.click(retry)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('shows visibility, creator, participants, and sends a visibility update', () => {
    const setVisibility = vi.fn().mockResolvedValue(undefined)
    const refresh = vi.fn().mockResolvedValue(undefined)
    render(<ConversationShareAction {...conversationProps(snapshot({
      conversations: { child: { status: 'ready', saving: false, detail } },
    }), { refresh, setVisibility })} />)
    const trigger = screen.getByRole('button', { name: /项目公开.*管理对话共享范围/ })
    expect(trigger.textContent).toContain('项目公开')
    expect(trigger.textContent).toContain('2')
    expect(screen.queryByText('参与者（2）')).toBeNull()
    fireEvent.click(trigger)
    expect(refresh).toHaveBeenCalledOnce()
    expect(screen.getByText('创建者：林工')).toBeTruthy()
    expect(screen.getAllByText('参与者（2）')).toHaveLength(1)
    expect(screen.getAllByText('3 次参与')).toHaveLength(1)
    expect(screen.getAllByText('1 次参与')).toHaveLength(1)
    fireEvent.click(screen.getByRole('menuitem', { name: /仅自己/ }))
    expect(setVisibility).toHaveBeenCalledWith('private')
    fireEvent.click(trigger)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByText('创建者：林工')).toBeNull()
  })

  it('refreshes participant detail when a user contribution lands and ignores assistant/tool nodes', () => {
    const refresh = vi.fn().mockResolvedValue(undefined)
    let nodes: Array<{ seq: number; kind: string }> = []
    const props = conversationProps(snapshot({
      conversations: { child: { status: 'ready', saving: false, detail } },
    }), {
      refresh,
      useSession: selector => selector({ nodes } as never),
    })
    const view = render(<ConversationShareAction {...props} />)
    expect(refresh).not.toHaveBeenCalled()
    nodes = [{ seq: 8, kind: 'user' }]
    view.rerender(<ConversationShareAction {...props} />)
    expect(refresh).toHaveBeenCalledOnce()
    // Tool calls and assistant nodes during a turn do not trigger refreshes.
    nodes = [{ seq: 8, kind: 'user' }, { seq: 9, kind: 'tool-call' }, { seq: 10, kind: 'assistant' }]
    view.rerender(<ConversationShareAction {...props} />)
    expect(refresh).toHaveBeenCalledOnce()
    // A subsequent user turn triggers one refresh.
    nodes = [...nodes, { seq: 11, kind: 'user' }]
    view.rerender(<ConversationShareAction {...props} />)
    expect(refresh).toHaveBeenCalledTimes(2)
    nodes = [...nodes, { seq: 12, kind: 'steering' }]
    view.rerender(<ConversationShareAction {...props} />)
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  it('shows creator-only, empty-participant, permission, and update error states', () => {
    const privateDetail: ConversationDetail = {
      access: { ...detail.access, visibility: 'private', canManage: false },
      conversation: {
        ...detail.conversation!, visibility: 'private', participants: [],
      },
    }
    const view = render(<ConversationShareAction {...conversationProps(snapshot({
      conversations: { child: { status: 'ready', saving: false, detail: privateDetail } },
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: /仅自己.*管理对话共享范围/ }))
    expect(screen.getAllByText('暂无其他参与者').length).toBeGreaterThan(0)
    expect(screen.getByText('只有创建者可以更改共享范围')).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /项目公开/ }).hasAttribute('disabled')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: /管理对话共享范围/ }))
    view.rerender(<ConversationShareAction {...conversationProps(snapshot({
      conversations: { child: { status: 'ready', saving: false, detail, error: 'visibility-locked' } },
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: /管理对话共享范围/ }))
    expect(screen.getByText('已有其他成员参与，不能改为仅自己')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /管理对话共享范围/ }))
    view.rerender(<ConversationShareAction {...conversationProps(snapshot({
      conversations: { child: { status: 'ready', saving: false, detail, error: 'update-failed' } },
    }))} />)
    expect(screen.getByRole('alert').textContent).toContain('共享范围更新失败，请重试')
    fireEvent.click(screen.getByRole('button', { name: /管理对话共享范围/ }))
    expect(screen.getByText('共享范围更新失败，请重试')).toBeTruthy()
  })

  it('falls back to creator id when root metadata is absent and disables changes while saving', () => {
    render(<ConversationShareAction {...conversationProps(snapshot({
      conversations: {
        child: { status: 'ready', saving: true, detail: { ...detail, conversation: null } },
      },
    }))} />)
    fireEvent.click(screen.getByRole('button', { name: /管理对话共享范围/ }))
    expect(screen.getByText('创建者：7')).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /项目公开/ }).hasAttribute('disabled')).toBe(true)
  })
})

describe('ReadOnlyComposer', () => {
  it('renders the project read-only state', () => {
    const props = {
      matched: 'project-read-only', t,
      sessionId: 'child', useSession: vi.fn(), useProjection: vi.fn(),
      useSessions: vi.fn(), useWorkspaces: vi.fn(), interactions: [], session: undefined,
    } as unknown as ReadOnlyComposerProps
    render(<ReadOnlyComposer {...props} />)
    expect(screen.getByRole('status').textContent).toContain('只读项目')
    expect(screen.getByRole('status').textContent).toContain('当前成员权限不允许修改此对话。')
  })
})

describe('StewardChip', () => {
  const stewardContext: CollaborationContext = {
    ...projectContext,
    scope: { kind: 'project', projectId: 11, projectName: '维护中枢', mode: 'rw', steward: true },
    projects: [
      ...projectContext.projects,
      { projectId: 11, name: '维护中枢', path: '/srv/steward', mode: 'rw', kind: 'steward' },
    ],
  }

  function chipProps(state: CollaborationSnapshot, sessionId = 'child'): StewardChipProps {
    return {
      sessionId,
      useSession: vi.fn(), useSessions: vi.fn(), useWorkspaces: vi.fn(),
      useCollaboration: <T,>(selector: (snapshot: CollaborationSnapshot) => T): T => selector(state),
      t,
    } as StewardChipProps
  }

  it('shows local recovery without account context or online controls', () => {
    const state = snapshot({ contextVerified: false })
    delete state.context
    render(<StewardChip {...chipProps(state)} maintenance={{ read: vi.fn() }} />)
    fireEvent.click(screen.getByRole('button', { name: '独立运维' }))
    expect(screen.getByRole('tooltip').textContent).toContain('主站离线')
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('requests a diagnostic draft only for the selected maintenance pane', () => {
    const read = vi.fn()
    render(<StewardChip {...chipProps(snapshot(), 'ops')} maintenance={{ read, managementUrl: 'https://gateway.example.test/' }} />)
    expect(read).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '独立运维' }))
    fireEvent.click(screen.getByText('将在线诊断添加到输入框'))
    expect(read).toHaveBeenCalledExactlyOnceWith('ops')
  })

  it('dismisses the maintenance menu on Escape and opens administration without reading diagnostics', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    onTestFinished(() => { open.mockRestore() })
    const read = vi.fn()
    render(<StewardChip {...chipProps(snapshot())} maintenance={{ read, managementUrl: 'https://gateway.example.test/' }} />)
    const chip = screen.getByRole('button', { name: '独立运维' })
    fireEvent.click(chip)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(chip.getAttribute('aria-expanded')).toBe('false')
    expect(open).not.toHaveBeenCalled()

    fireEvent.click(chip)
    fireEvent.click(screen.getByText('打开主站管理'))
    expect(open).toHaveBeenCalledExactlyOnceWith(new URL('https://gateway.example.test/admin/'), '_blank', 'noopener,noreferrer')
    expect(chip.getAttribute('aria-expanded')).toBe('false')
    expect(read).not.toHaveBeenCalled()
  })

  it('marks the audited maintenance channel inside steward scope', () => {
    render(<StewardChip {...chipProps(snapshot({ context: stewardContext }))} />)
    const chip = screen.getByRole('button', { name: '维护通道' })
    expect(chip.querySelector('svg')).not.toBeNull()
  })

  it('reveals the full audit and approval clause from the chip', async () => {
    render(<StewardChip {...chipProps(snapshot({ context: stewardContext }))} />)
    fireEvent.click(screen.getByRole('button', { name: '维护通道' }))
    const tip = screen.getByRole('tooltip')
    expect(tip.textContent).toContain('常驻维护通道')
    expect(tip.textContent).toContain('全部操作留痕审计')
    expect(tip.textContent).toContain('写语句需当场批准')
  })

  it('renders nothing in an ordinary project scope', () => {
    const view = render(<StewardChip {...chipProps(snapshot())} />)
    expect(view.container.childElementCount).toBe(0)
    expect(screen.queryByRole('button', { name: '维护通道' })).toBeNull()
  })

  it('renders nothing while the account context is loading', () => {
    const loading = snapshot({ contextVerified: false })
    delete loading.context
    const view = render(<StewardChip {...chipProps(loading)} />)
    expect(view.container.childElementCount).toBe(0)
  })

  // A workbench pane can hold another scope's conversation: the marker follows
  // the session's encoded runtime, never the page scope.
  it('marks a steward-space pane while another scope is active', () => {
    const otherScope: CollaborationContext = {
      ...stewardContext,
      scope: { kind: 'project', projectId: 9, projectName: '支付重构', mode: 'rw' },
    }
    render(<StewardChip {...chipProps(
      snapshot({ context: otherScope }),
      clientSessionKey({ kind: 'project', projectId: 11 }, 'child' as SessionId),
    )} />)
    expect(screen.getByRole('button', { name: '维护通道' })).not.toBeNull()
  })

  it('renders nothing for another scope\'s session inside steward scope', () => {
    const view = render(<StewardChip {...chipProps(
      snapshot({ context: stewardContext }),
      clientSessionKey({ kind: 'project', projectId: 9 }, 'child' as SessionId),
    )} />)
    expect(view.container.childElementCount).toBe(0)
    expect(screen.queryByRole('button', { name: '维护通道' })).toBeNull()
  })

  it('renders nothing for a personal session inside steward scope', () => {
    const view = render(<StewardChip {...chipProps(
      snapshot({ context: stewardContext }),
      clientSessionKey({ kind: 'personal' }, 'child' as SessionId),
    )} />)
    expect(view.container.childElementCount).toBe(0)
  })
})
