// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CollaborationSnapshot } from '../src/client/collaboration-client.ts'
import type { ExternalShareContext, SessionSharesSnapshot } from '../src/client/session-shares-client.ts'
import { IncomingSharesDialog } from '../src/client/IncomingSharesDialog.tsx'
import { SessionExternalShareAction } from '../src/client/SessionExternalShareAction.tsx'
import {
  SessionShareOverlay, SharerSessionWarningDock, type SessionShareOverlayProps, type SharerWarningDockProps,
} from '../src/client/SessionShareBanner.tsx'
import {
  canShareInCurrentSpace, SessionShareRowHover, SessionShareRowMenuItem, SessionShareRowTrailing,
} from '../src/client/SessionShareRowIndicators.tsx'
import {
  baseCollaboration, NODE_ID, NOW, policy, RUNTIME_ID, sampleShare, SESSION_ID, SHARE_ID, shareSnapshot, standardPropStubs, t,
} from './session-share-fixtures.client.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const summary = {
  count: 1,
  mode: 'ro',
  soonestExpiresAt: new Date(NOW + 45 * 60_000).toISOString(),
  latestExpiresAt: new Date(NOW + 45 * 60_000).toISOString(),
  hasGuest: true,
  canRevokeAll: true,
  hasNamedUser: false,
} as const
const unshared = shareSnapshot({ summaryBySession: {} })

const { context: _context, ...withoutContext } = baseCollaboration
const { policy: _policy, ...withoutPolicy } = unshared

type VerifiedContext = NonNullable<CollaborationSnapshot['context']>

function collaborationWith(overrides: Partial<VerifiedContext>): CollaborationSnapshot {
  if (baseCollaboration.context === undefined) throw new Error('the base fixture has a verified context')
  return { ...baseCollaboration, context: { ...baseCollaboration.context, ...overrides } }
}

function projectSpace(mode: 'ro' | 'rw', steward?: boolean): CollaborationSnapshot {
  return collaborationWith({
    scope: {
      kind: 'project', projectId: 5, projectName: '业务空间', mode,
      ...(steward === undefined ? {} : { steward }),
    },
  })
}

function storeProps(shares: SessionSharesSnapshot, collaboration: CollaborationSnapshot = baseCollaboration) {
  return {
    ...standardPropStubs,
    sessionId: SESSION_ID,
    useCollaboration: <R,>(selector: (snapshot: CollaborationSnapshot) => R) => selector(collaboration),
    useSessionShares: <R,>(selector: (snapshot: SessionSharesSnapshot) => R) => selector(shares),
    t,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject })
  return { promise, resolve, reject }
}

describe('row indicators', () => {
  it('labels a read-only share in the trailing and hover slots', () => {
    const props = storeProps(shareSnapshot({ summaryBySession: { [SESSION_ID]: summary } }))
    const trailing = render(<SessionShareRowTrailing {...props} />)
    expect(trailing.container.textContent).toBe('分享只读')
    expect(trailing.container.querySelector('[data-dsh-share-mode="ro"]')).toBeTruthy()
    const hover = render(<SessionShareRowHover {...props} />)
    expect(hover.container.textContent).toBe('对外协作分享中 · 只读查看（1 条）· 剩余 45 分钟')
  })

  it('renders nothing for an unshared row or before the context is known', () => {
    const props = storeProps(unshared, withoutContext)
    const { container } = render(<><SessionShareRowTrailing {...props} /><SessionShareRowHover {...props} /></>)
    expect(container.childElementCount).toBe(0)
  })

  it('offers creation on an unshared row only where the space allows sharing', () => {
    const menuProps = {
      displayTitle: '线上故障排查',
      useMenuOpenState: () => [true, vi.fn()] as const,
      useShortcuts: vi.fn() as never,
      openShareDialog: vi.fn(),
    }
    const { rerender } = render(<SessionShareRowMenuItem {...storeProps(unshared)} {...menuProps} />)
    expect(screen.getByRole('menuitem').textContent).toBe('协作分享')
    rerender(<SessionShareRowMenuItem {...storeProps(unshared, projectSpace('ro'))} {...menuProps} />)
    expect(screen.queryByRole('menuitem')).toBeNull()
  })
})

describe('canShareInCurrentSpace', () => {
  it.each<[string, CollaborationSnapshot, SessionSharesSnapshot, boolean]>([
    ['an unverified context', { ...baseCollaboration, contextVerified: false }, unshared, false],
    ['a missing context', withoutContext, unshared, false],
    ['sharing disabled by policy', baseCollaboration, shareSnapshot({ policy: { ...policy, enabled: false } }), false],
    ['personal shares disabled by policy', baseCollaboration, shareSnapshot({ policy: { ...policy, allowPersonalShares: false } }), false],
    ['a personal space before the policy loads', baseCollaboration, withoutPolicy, true],
    ['a writable project', projectSpace('rw'), shareSnapshot({ policy: { ...policy, allowPersonalShares: false } }), true],
    ['a read-only project', projectSpace('ro'), unshared, false],
    ['a steward space', projectSpace('rw', true), unshared, false],
  ])('decides for %s', (_case, collaboration, shares, expected) => {
    expect(canShareInCurrentSpace(collaboration, shares)).toBe(expected)
  })
})

describe('header share action', () => {
  it('offers creation while unshared and hides where sharing is unavailable', () => {
    const openShareDialog = vi.fn()
    const { container, rerender } = render(<SessionExternalShareAction {...storeProps(unshared)} openShareDialog={openShareDialog} />)
    const button = screen.getByRole('button', { name: '协作分享' })
    expect(button.getAttribute('data-dsh-external-share-trigger')).toBe('idle')
    fireEvent.click(button)
    expect(openShareDialog).toHaveBeenCalledExactlyOnceWith(SESSION_ID)
    rerender(<SessionExternalShareAction {...storeProps(unshared, projectSpace('ro'))} openShareDialog={openShareDialog} />)
    expect(container.childElementCount).toBe(0)
  })

  it('counts multiple shares and explains the compact button in a tooltip', () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      matches: media === '(max-width: 639px)', media, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }))
    const shares = shareSnapshot({ summaryBySession: { [SESSION_ID]: { ...summary, count: 2 } } })
    render(<SessionExternalShareAction {...storeProps(shares)} openShareDialog={vi.fn()} />)
    const button = screen.getByRole('button', { name: '分享中 (2) · 45 分钟' })
    fireEvent.focus(button)
    expect(screen.getByRole('tooltip').textContent).toBe('分享中 (2) · 45 分钟')
  })
})

describe('sharer warning dock', () => {
  function dockProps(shares: SessionSharesSnapshot, overrides: Partial<SharerWarningDockProps> = {}) {
    return {
      ...storeProps(shares),
      openShareDialog: vi.fn(),
      revokeAllForSession: vi.fn(async () => 1),
      showToast: vi.fn(),
      ...overrides,
    }
  }

  it('renders nothing for an unshared conversation', () => {
    expect(render(<SharerSessionWarningDock {...dockProps(unshared)} />).container.childElementCount).toBe(0)
  })

  it('names the read-only mode and opens management', () => {
    const props = dockProps(shareSnapshot({ summaryBySession: { [SESSION_ID]: summary } }))
    render(<SharerSessionWarningDock {...props} />)
    expect(screen.getByRole('status').textContent).toContain('当前对话正在对外协作分享（只读查看 · 1 条生效 · 剩余 45 分钟）')
    fireEvent.click(screen.getByRole('button', { name: '管理分享' }))
    expect(props.openShareDialog).toHaveBeenCalledExactlyOnceWith(SESSION_ID)
  })

  it('keeps the warning visible to a reader without offering revocation', () => {
    const shares = shareSnapshot({ summaryBySession: { [SESSION_ID]: { ...summary, canRevokeAll: false } } })
    render(<SharerSessionWarningDock {...dockProps(shares)} />)
    expect(screen.getByRole('status')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('never announces a successful revoke when another window already revoked the grant', async () => {
    const props = dockProps(shareSnapshot(), { revokeAllForSession: async () => 0 })
    render(<SharerSessionWarningDock {...props} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '立即撤销' })) })
    expect(props.showToast).toHaveBeenCalledExactlyOnceWith(t('share.toast.noneActive'), 'error')
  })

  it('locks both actions while revoking and reports a failure', async () => {
    const request = deferred<number>()
    const props = dockProps(shareSnapshot(), { revokeAllForSession: vi.fn(() => request.promise) })
    render(<SharerSessionWarningDock {...props} />)
    fireEvent.click(screen.getByRole('button', { name: '立即撤销' }))
    const pending = screen.getByRole<HTMLButtonElement>('button', { name: '正在撤销…' })
    expect(pending.disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '管理分享' }).disabled).toBe(true)
    fireEvent.click(pending)
    expect(props.revokeAllForSession).toHaveBeenCalledOnce()
    await act(async () => { request.reject(new TypeError('offline')) })
    expect(props.showToast).toHaveBeenCalledExactlyOnceWith('分享操作失败，请重试', 'error')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '立即撤销' }).disabled).toBe(false)
  })
})

describe('share overlay', () => {
  const context: ExternalShareContext = {
    shareId: SHARE_ID,
    sessionId: SESSION_ID,
    mode: 'rw',
    audience: 'guest',
    expiresAt: new Date(NOW + 30 * 60_000).toISOString(),
    sharerDisplayName: '林工',
    actorDisplayName: '访客',
    runtimeId: RUNTIME_ID,
    nodeId: NODE_ID,
    nodeName: 'mac-mini',
    runtimeKind: 'project',
    projectName: '业务空间',
  }

  function overlayProps(
    shares: SessionSharesSnapshot,
    overrides: Partial<SessionShareOverlayProps> = {},
    collaboration: CollaborationSnapshot = baseCollaboration,
  ) {
    return {
      ...storeProps(shares, collaboration),
      openSharedSession: vi.fn(),
      retryShare: vi.fn(),
      leaveShare: vi.fn(async () => {}),
      closeDialog: vi.fn(),
      listForSession: async () => ({ canCreate: true, policy, items: [] }),
      createShare: vi.fn(),
      revokeShare: vi.fn(),
      listUsers: async () => [{ id: 7, username: 'lin', displayName: '林工' }],
      showToast: vi.fn(),
      dismissToast: vi.fn(),
      ...overrides,
    }
  }

  it.each([
    ['success', 'status'],
    ['error', 'alert'],
  ] as const)('announces a %s toast and dismisses it by id after the fade', (tone, role) => {
    vi.useFakeTimers()
    const dismissToast = vi.fn()
    render(<SessionShareOverlay {...overlayProps(shareSnapshot({ toast: { id: 3, tone, text: '提示' } }), { dismissToast })} />)
    expect(screen.getByRole(role).textContent).toBe('提示')
    expect(dismissToast).not.toHaveBeenCalled()
    act(() => { vi.runOnlyPendingTimers() })
    expect(dismissToast).toHaveBeenCalledExactlyOnceWith(3)
  })

  it('hosts the management dialog without marking the page as a share view', async () => {
    const shares = shareSnapshot({ dialogTarget: { sessionId: SESSION_ID, title: '线上故障排查' } })
    const props = overlayProps(shares)
    const { rerender } = render(<SessionShareOverlay {...props} />)
    await act(async () => {})
    expect(screen.getByRole('dialog', { name: '协作分享' })).toBeTruthy()
    expect(document.documentElement.dataset.dshShareView).toBeUndefined()
    fireEvent.click(screen.getByRole('radio', { name: /指定系统用户/ }))
    expect(screen.getAllByRole('option')).toHaveLength(1)

    // Without a context the sharer's own account is unknown and stays listed.
    rerender(<SessionShareOverlay {...props} {...storeProps(shares, withoutContext)} />)
    await act(async () => {})
    expect(screen.getAllByRole('option')).toHaveLength(2)
  })

  it('shows the collaboration bar and opens the shared session once', () => {
    const shares = shareSnapshot({ isShareView: true, shareViewStatus: 'active', shareContext: context })
    const first = overlayProps(shares)
    const { rerender, unmount } = render(<SessionShareOverlay {...first} />)
    expect(screen.getByRole('region', { name: '协作分享状态栏' }).textContent)
      .toBe('对话协作由 林工 授权 · 业务空间 剩余 30 分钟退出分享')
    expect(first.openSharedSession).toHaveBeenCalledExactlyOnceWith(SESSION_ID)

    const openAgain = vi.fn()
    rerender(<SessionShareOverlay {...first} openSharedSession={openAgain} />)
    expect(openAgain).not.toHaveBeenCalled()
    unmount()
    expect(document.documentElement.dataset.dshShareView).toBeUndefined()
  })

  it.each([
    ['viewer-disabled', '外部账号已停用'], ['revoked', '该会话分享已被撤销'], ['expired', '该会话分享已过期'],
  ] as const)('explains why the open view ended for %s', (denial, name) => {
    const props = overlayProps(shareSnapshot({ isShareView: true, shareViewStatus:'expired', denial, shareContext:context }))
    render(<SessionShareOverlay {...props} />)
    expect(screen.getByRole('dialog', { name })).toBeTruthy()
  })

  it.each(['expired', 'error'] as const)('blocks the page in the %s state and leaves once', async (shareViewStatus) => {
    const request = deferred<undefined>()
    const leaveShare = vi.fn(() => request.promise)
    const props = overlayProps(shareSnapshot({ isShareView: true, shareViewStatus, shareContext: context }), { leaveShare })
    render(<SessionShareOverlay {...props} />)
    expect(screen.getByRole('dialog', { name: shareViewStatus === 'expired' ? '协作分享已失效' : '暂时无法确认分享状态' })).toBeTruthy()
    if (shareViewStatus === 'error') {
      fireEvent.click(screen.getByRole('button', { name: '重试' }))
      expect(props.retryShare).toHaveBeenCalledOnce()
    }
    expect(screen.queryByRole('region')).toBeNull()
    expect(props.openSharedSession).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '返回首页' }))
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '返回首页' }).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: t('manager.close') }))
    expect(leaveShare).toHaveBeenCalledOnce()
    await act(async () => { request.resolve(undefined) })
  })
})

describe('incoming shares dialog', () => {
  it('describes each active grant and opens it in an isolated tab', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    render(
      <IncomingSharesDialog
        open
        items={[
          sampleShare({ id: 'personal', mode: 'ro', sessionTitle: '', label: '联调' }),
          sampleShare({ id: 'project', runtimeKind: 'project', projectId: 5, projectName: '业务空间' }),
          sampleShare({ id: 'unnamed-project', runtimeKind: 'project' }),
          sampleShare({ id: 'revoked', active: false }),
          sampleShare({ id: 'expired', expiresAt: new Date(NOW).toISOString() }),
        ]}
        now={NOW}
        t={t}
        onRefresh={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    const buttons = screen.getAllByRole('button', { name: '进入会话' })
    expect(buttons.map(button => button.parentElement?.textContent)).toEqual([
      '未命名对话只读查看分享人：林工 · 个人会话空间 · 剩余 45 分钟 · 联调进入会话',
      '线上故障排查对话协作分享人：林工 · 业务空间 · 剩余 45 分钟进入会话',
      '线上故障排查对话协作分享人：林工 · 项目协作空间 · 剩余 45 分钟进入会话',
    ])
    for (const button of buttons) fireEvent.click(button)
    expect(open.mock.calls.map(([url, target, features]) => [
      new URL(String(url), 'http://gateway').searchParams.get('dshShare'), target, features,
    ])).toEqual([
      ['personal', '_blank', 'noopener,noreferrer'],
      ['project', '_blank', 'noopener,noreferrer'],
      ['unnamed-project', '_blank', 'noopener,noreferrer'],
    ])
  })

  it('shows the empty state once every grant has expired', () => {
    render(<IncomingSharesDialog open items={[sampleShare()]} now={NOW + 45 * 60_000} t={t} onRefresh={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByText('暂无生效中的外部分享会话')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '进入会话' })).toBeNull()
  })
})
