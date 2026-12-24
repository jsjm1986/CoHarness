// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionId, SessionRuntimeTarget } from '@deepseek-ai/dsh-client-runtime/client'
import { clientSessionKey } from '@deepseek-ai/dsh-client-runtime/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { CollaborationSnapshot } from '../src/client/collaboration-client.ts'
import {
  activeShareSummaryFor,
  createBrowserSessionSharesTransport,
  formatShareCountdown,
  SessionSharesClient,
  sharedSessionUrl,
  type ExternalShareContext,
  type SessionSharePolicy,
  type SessionSharesSnapshot,
  type SessionSharesTransport,
  type SessionShareView,
} from '../src/client/session-shares-client.ts'
import {
  canShareInCurrentSpace,
  SessionShareRowHover,
  SessionShareRowLeading,
  SessionShareRowMenuItem,
  SessionShareRowTrailing,
} from '../src/client/SessionShareRowIndicators.tsx'
import { SessionExternalShareAction } from '../src/client/SessionExternalShareAction.tsx'
import { SessionShareDialog } from '../src/client/SessionShareDialog.tsx'
import { SessionShareOverlay, SharerSessionWarningDock } from '../src/client/SessionShareBanner.tsx'
import { IncomingSharesDialog } from '../src/client/IncomingSharesDialog.tsx'
import { ReadOnlyComposer } from '../src/client/ReadOnlyComposer.tsx'
import { pinSharedSessionOpen, type SharedOpenSessions } from '../src/client/share-open.ts'
import { zh, type CollaborationKey } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  delete document.documentElement.dataset.dshShareView
})

const t = ((key: CollaborationKey, params?: Record<string, string | number>): string => {
  let value: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      value = value.replaceAll(`{${k}}`, String(v))
    }
  }
  return value
}) as never as TranslateNS<'collaboration'>

/** Slot-host standard props these share tests never exercise, stubbed once and spread first so per-test props override them. */
const standardPropStubs = {
  sessionId: undefined as never,
  useSessions: vi.fn() as never,
  useWorkspaces: vi.fn() as never,
  useRemoteAccess: vi.fn() as never,
  usePanelInfo: vi.fn() as never,
  useSession: vi.fn() as never,
  useProjection: vi.fn() as never,
  useInput: vi.fn() as never,
  inputActions: vi.fn() as never,
  session: undefined as never,
  input: undefined as never,
}

const RUNTIME_ID = '11111111-1111-4111-8111-111111111111' as NonNullable<SessionRuntimeTarget['runtimeId']>
const NODE_ID = '22222222-2222-4222-8222-222222222222' as NonNullable<SessionRuntimeTarget['nodeId']>
const SHARE_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = 'sess-shared' as SessionId

const policy: SessionSharePolicy = {
  enabled: true,
  allowGuestLinks: true,
  allowPersonalShares: true,
  allowRwShares: true,
  maxTtlSeconds: 86_400,
  defaultTtlSeconds: 3_600,
}

const baseCollaboration: CollaborationSnapshot = {
  status: 'ready',
  contextVerified: true,
  context: {
    user: { id: 7, username: 'lin', displayName: '林工', role: 'member' },
    scope: { kind: 'personal' },
    environment: { id: RUNTIME_ID, nodeId: NODE_ID, nodeName: 'mac-mini' },
    projects: [],
  },
  stagedVisibility: 'project',
  scopeBusy: false,
  conversations: {},
}

function shareSnapshot(overrides: Partial<SessionSharesSnapshot> = {}): SessionSharesSnapshot {
  const now = 1_700_000_000_000
  return {
    isShareView: false,
    shareViewStatus: 'idle',
    policy,
    summaryLoaded: true,
    summaryBySession: {
      [SESSION_ID]: {
        count: 1,
        mode: 'rw',
        soonestExpiresAt: new Date(now + 45 * 60_000).toISOString(),
        latestExpiresAt: new Date(now + 45 * 60_000).toISOString(),
        hasGuest: true,
        hasNamedUser: false,
      },
    },
    incomingShares: [],
    incomingLoaded: true,
    dialogTarget: null,
    toast: null,
    now,
    ...overrides,
  }
}

function sampleShare(overrides: Partial<SessionShareView> = {}): SessionShareView {
  const now = 1_700_000_000_000
  return {
    id: SHARE_ID,
    runtimeId: RUNTIME_ID,
    runtimeKind: 'user',
    nodeId: NODE_ID,
    nodeName: 'mac-mini',
    sessionId: SESSION_ID,
    sessionTitle: '线上故障排查',
    sharerUserId: 7,
    sharerUsername: 'lin',
    sharerDisplayName: '林工',
    audience: 'guest',
    mode: 'rw',
    tokenPrefix: 'dshs_test123',
    hasPasscode: false,
    expiresAt: new Date(now + 45 * 60_000).toISOString(),
    createdAt: new Date(now).toISOString(),
    accessCount: 2,
    lastAccessorLabel: '访客 A',
    active: true,
    ...overrides,
  }
}

describe('session-shares-client helpers and store', () => {
  it('formats countdowns, builds shared URLs, and resolves active summaries', () => {
    const now = 1_700_000_000_000
    const labels = {
      expired: '已到期',
      underMinute: '不足 1 分钟',
      minutes: (m: number) => `${String(m)} 分钟`,
      hours: (h: number) => `${String(h)} 小时`,
      hoursMinutes: (h: number, m: number) => `${String(h)} 小时 ${String(m)} 分钟`,
      daysHours: (d: number, h: number) => `${String(d)} 天 ${String(h)} 小时`,
    }
    expect(formatShareCountdown(new Date(now - 1000).toISOString(), now, labels)).toBe('已到期')
    expect(formatShareCountdown(new Date(now + 30_000).toISOString(), now, labels)).toBe('不足 1 分钟')
    expect(formatShareCountdown(new Date(now + 15 * 60_000).toISOString(), now, labels)).toBe('15 分钟')
    expect(formatShareCountdown(new Date(now + 120 * 60_000).toISOString(), now, labels)).toBe('2 小时')
    expect(formatShareCountdown(new Date(now + 135 * 60_000).toISOString(), now, labels)).toBe('2 小时 15 分钟')
    expect(formatShareCountdown(new Date(now + 26 * 3_600_000).toISOString(), now, labels)).toBe('1 天 2 小时')

    const url = sharedSessionUrl(sampleShare({ runtimeKind: 'project', projectId: 5 }))
    expect(url).toContain(`dshShare=${SHARE_ID}`)
    expect(url).toContain('dshTarget=project%3A5')

    const snap = shareSnapshot()
    expect(activeShareSummaryFor(snap, SESSION_ID, RUNTIME_ID)?.count).toBe(1)
    expect(activeShareSummaryFor(snap, 'other', RUNTIME_ID)).toBeUndefined()
    expect(activeShareSummaryFor(shareSnapshot({ now: snap.now + 90 * 60_000 }), SESSION_ID, RUNTIME_ID)).toBeUndefined()
  })

  it('loads summary, incoming shares, creates/revokes grants, and handles external share view lifecycle', async () => {
    const transport: SessionSharesTransport = {
      shareId: null,
      loadSummary: vi.fn<SessionSharesTransport['loadSummary']>(async () => ({
        policy,
        sessions: {
          [SESSION_ID]: {
            count: 1,
            mode: 'rw',
            soonestExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            latestExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            hasGuest: true,
            hasNamedUser: false,
          },
        },
      })),
      loadIncoming: vi.fn(async () => [sampleShare({ audience: 'user', targetUserId: 9 })]),
      loadForSession: vi.fn(async () => ({ policy, items: [sampleShare()] })),
      createShare: vi.fn(async () => ({ share: sampleShare(), token: 'dshs_tok', sharePath: '/s/dshs_tok' })),
      revokeShare: vi.fn(async () => sampleShare({ active: false })),
      listUsers: vi.fn(async () => [{ id: 9, username: 'peer', displayName: '外部成员' }]),
      loadShareContext: vi.fn<SessionSharesTransport['loadShareContext']>(async () => ({ status: 'expired' })),
      leaveShare: vi.fn(async () => {}),
      redirectHome: vi.fn(),
    }
    const client = new SessionSharesClient(transport)
    try {
      await client.loadSummary()
      expect(client.getSnapshot().summaryBySession[SESSION_ID]?.count).toBe(1)
      await client.loadIncoming()
      expect(client.getSnapshot().incomingShares).toHaveLength(1)
      client.openDialog(SESSION_ID, '线上故障排查')
      expect(client.getSnapshot().dialogTarget?.sessionId).toBe(SESSION_ID)
      client.closeDialog()
      expect(client.getSnapshot().dialogTarget).toBeNull()
      client.showToast('ok', 'success')
      const toastId = client.getSnapshot().toast?.id ?? 0
      client.dismissToast(toastId)
      expect(client.getSnapshot().toast).toBeNull()
      await client.createShare({ sessionId: SESSION_ID, audience: 'guest', mode: 'rw', ttlSeconds: 3600 })
      expect(transport.createShare).toHaveBeenCalled()
      await client.revokeShare(SHARE_ID)
      expect(transport.revokeShare).toHaveBeenCalledWith(SHARE_ID)
      expect(await client.revokeAllForSession(SESSION_ID)).toBe(1)
    } finally {
      client.dispose()
    }

    const shareCtx: ExternalShareContext = {
      shareId: SHARE_ID,
      sessionId: SESSION_ID,
      mode: 'ro',
      audience: 'guest',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      sharerDisplayName: '林工',
      actorDisplayName: '访客',
      runtimeId: RUNTIME_ID,
      nodeId: NODE_ID,
      nodeName: 'mac-mini',
      runtimeKind: 'user',
    }
    const guestTransport: SessionSharesTransport = {
      ...transport,
      shareId: SHARE_ID,
      loadShareContext: vi.fn(async () => ({ status: 'active' as const, context: shareCtx })),
    }
    const guestClient = new SessionSharesClient(guestTransport)
    try {
      const loaded = await guestClient.loadShareContext()
      expect(loaded?.shareId).toBe(SHARE_ID)
      expect(guestClient.getSnapshot().shareViewStatus).toBe('active')
      await guestClient.leaveShare()
      expect(guestTransport.leaveShare).toHaveBeenCalled()
      expect(guestTransport.redirectHome).toHaveBeenCalled()
    } finally {
      guestClient.dispose()
    }
  })

  it('parses HTTP responses in createBrowserSessionSharesTransport cleanly', async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/summary')) {
        return Response.json({ policy, sessions: {} })
      }
      if (url.includes('/incoming')) {
        return Response.json({ items: [sampleShare()] })
      }
      if (url.includes('/share/api/context')) {
        return new Response(null, { status: 403 })
      }
      return new Response(null, { status: 204 })
    })
    const transport = createBrowserSessionSharesTransport({ fetcher, shareId: SHARE_ID, redirectHome: vi.fn() })
    expect(await transport.loadSummary(new AbortController().signal)).toEqual({ policy, sessions: {} })
    expect(await transport.loadIncoming(new AbortController().signal)).toHaveLength(1)
    expect(await transport.loadShareContext(new AbortController().signal)).toEqual({ status: 'expired' })
  })

  it('scopes share requests to the runtime-qualified session target while baring the wire id', async () => {
    const qualified = clientSessionKey({ kind: 'project', projectId: 44, runtimeId: RUNTIME_ID }, SESSION_ID) as SessionId
    const seen: string[] = []
    const bodies: unknown[] = []
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      seen.push(url)
      if (typeof init?.body === 'string') bodies.push(JSON.parse(init.body))
      if (url.includes('sessionId=')) {
        return Response.json({ policy, items: [] })
      }
      if (init?.method === 'POST') {
        return Response.json({ share: sampleShare(), token: 'dshs_token', sharePath: '/s/x' })
      }
      return new Response(null, { status: 204 })
    })
    const transport = createBrowserSessionSharesTransport({ fetcher, shareId: null })
    await transport.loadForSession(qualified, new AbortController().signal)
    await transport.createShare({
      sessionId: qualified, audience: 'guest', mode: 'ro', ttlSeconds: 3600,
    })
    expect(seen).toHaveLength(2)
    for (const url of seen) {
      expect(url).toContain(`dshTarget=${encodeURIComponent('project:44')}`)
      expect(url).toContain(`dshRuntime=${encodeURIComponent(RUNTIME_ID)}`)
    }
    // The wire payload carries the bare Host id, never the qualified key.
    expect(seen[0]).toContain(`sessionId=${SESSION_ID}`)
    expect(seen[0]).not.toContain(encodeURIComponent(qualified))
    expect(bodies[0]).toMatchObject({ sessionId: SESSION_ID })
  })

  it('leaves unqualified session ids to the identity fence target pinning', async () => {
    const seen: string[] = []
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      seen.push(url)
      return Response.json({ policy, items: [] })
    })
    const transport = createBrowserSessionSharesTransport({ fetcher, shareId: null })
    await transport.loadForSession(SESSION_ID, new AbortController().signal)
    expect(seen).toHaveLength(1)
    expect(seen[0]).not.toContain('dshTarget=')
    expect(seen[0]).not.toContain('dshRuntime=')
  })
})

describe('Sidebar shared-session visual indicators and CSS contract', () => {
  it('marks shared rows in leading, trailing, hover, and menu slots and defines amber row tint in Rows.module.css', () => {
    const rowsCss = readFileSync(
      resolve(import.meta.dirname, '../../ui-workspace/src/client/rows/Rows.module.css'),
      'utf8',
    )
    expect(rowsCss).toContain(".sessionRow:has([data-dsh-shared-session='true'])")
    expect(rowsCss).toContain('--dsw-alias-state-warn-primary')

    const snap = shareSnapshot()
    const useCollaboration = <R,>(selector: (s: CollaborationSnapshot) => R) => selector(baseCollaboration)
    const useSessionShares = <R,>(selector: (s: SessionSharesSnapshot) => R) => selector(snap)

    const { container: leadingContainer } = render(
      <SessionShareRowLeading
        {...standardPropStubs}
        sessionId={SESSION_ID}
        useCollaboration={useCollaboration}
        useSessionShares={useSessionShares}
        t={t}
      />,
    )
    expect(leadingContainer.querySelector('[data-dsh-shared-session="true"]')).toBeTruthy()

    const { container: trailingContainer } = render(
      <SessionShareRowTrailing
        {...standardPropStubs}
        sessionId={SESSION_ID}
        useCollaboration={useCollaboration}
        useSessionShares={useSessionShares}
        t={t}
      />,
    )
    expect(trailingContainer.querySelector('[data-dsh-shared-session="true"]')?.textContent).toContain('分享协作')

    render(
      <SessionShareRowHover
        {...standardPropStubs}
        sessionId={SESSION_ID}
        useCollaboration={useCollaboration}
        useSessionShares={useSessionShares}
        t={t}
      />,
    )
    expect(screen.getByText(/对外协作分享中/)).toBeTruthy()

    const openShareDialog = vi.fn()
    const setMenuOpen = vi.fn()
    render(
      <SessionShareRowMenuItem
        {...standardPropStubs}
        sessionId={SESSION_ID}
        displayTitle="线上故障排查"
        useMenuOpenState={() => [true, setMenuOpen] as const}
        useShortcuts={vi.fn() as never}
        useCollaboration={useCollaboration}
        useSessionShares={useSessionShares}
        openShareDialog={openShareDialog}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('menuitem', { name: /管理分享/ }))
    expect(setMenuOpen).toHaveBeenCalledWith(false)
    expect(openShareDialog).toHaveBeenCalledWith(SESSION_ID, '线上故障排查')

    expect(canShareInCurrentSpace(baseCollaboration, snap)).toBe(true)
    expect(canShareInCurrentSpace(baseCollaboration, shareSnapshot({ isShareView: true }))).toBe(false)
  })
})

describe('Header trigger, sharer dialog, warning dock, guest overlay, incoming dialog, and read-only composer', () => {
  it('renders header trigger in personal and project spaces and opens dialog', () => {
    const snap = shareSnapshot()
    const openShareDialog = vi.fn()
    render(
      <SessionExternalShareAction
        {...standardPropStubs}
        sessionId={SESSION_ID}
        useSession={selector => selector({ title: '线上故障排查' } as never)}
        useCollaboration={selector => selector(baseCollaboration)}
        useSessionShares={selector => selector(snap)}
        openShareDialog={openShareDialog}
        t={t}
      />,
    )
    const button = screen.getByRole('button', { name: /分享中/ })
    expect(button.getAttribute('data-dsh-external-share-trigger')).toBe('active')
    fireEvent.click(button)
    expect(openShareDialog).toHaveBeenCalledWith(SESSION_ID)
  })

  it('creates a guest share link, displays the one-time receipt, and revokes active grants in SessionShareDialog', async () => {
    const listForSession = vi.fn(async () => ({ policy, items: [sampleShare()] }))
    const createShare = vi.fn(async () => ({
      share: sampleShare({ id: '44444444-4444-4444-8444-444444444444' }),
      token: 'dshs_created_token',
      sharePath: '/s/dshs_created_token',
    }))
    const revokeShare = vi.fn(async () => sampleShare({ active: false, revokedAt: new Date().toISOString() }))
    const onToast = vi.fn()

    render(
      <SessionShareDialog
        open
        sessionId={SESSION_ID}
        sessionTitle="线上故障排查"
        currentUserId={7}
        now={1_700_000_000_000}
        t={t}
        listForSession={listForSession}
        createShare={createShare}
        revokeShare={revokeShare}
        listUsers={async () => [{ id: 9, username: 'peer', displayName: '外部成员' }]}
        onToast={onToast}
        onClose={vi.fn()}
      />,
    )

    expect(await screen.findByText(/生效中的分享（1）/)).toBeTruthy()
    expect(screen.getByText('对话协作 · 使用场景与风险利弊')).toBeTruthy()
    expect(screen.getByText('适用场景')).toBeTruthy()
    expect(screen.getByText('优势（利）')).toBeTruthy()
    expect(screen.getByText('风险注意（弊）')).toBeTruthy()

    fireEvent.click(screen.getByRole('radio', { name: /只读查看/ }))
    expect(screen.getByText('只读查看 · 使用场景与风险利弊')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: /对话协作/ }))
    expect(screen.getByText('对话协作 · 使用场景与风险利弊')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '生成协作分享' }))
    expect(await screen.findByText('分享链接已生成')).toBeTruthy()
    expect(createShare).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: SESSION_ID,
      audience: 'guest',
      mode: 'rw',
      ttlSeconds: 3600,
    }))

    const revokeButtons = screen.getAllByRole('button', { name: '立即撤销' })
    expect(revokeButtons[0]).toBeDefined()
    if (revokeButtons[0] !== undefined) fireEvent.click(revokeButtons[0])
    await vi.waitFor(() => { expect(revokeShare).toHaveBeenCalled() })
  })

  it('renders SharerSessionWarningDock, external guest SessionShareOverlay, IncomingSharesDialog, and share ReadOnlyComposer', async () => {
    const snap = shareSnapshot()
    const revokeAll = vi.fn(async () => 1)
    const showToast = vi.fn()
    render(
      <SharerSessionWarningDock
        {...standardPropStubs}
        sessionId={SESSION_ID}
        useSession={selector => selector({ title: '线上故障排查' } as never)}
        useCollaboration={selector => selector(baseCollaboration)}
        useSessionShares={selector => selector(snap)}
        openShareDialog={vi.fn()}
        revokeAllForSession={revokeAll}
        showToast={showToast}
        t={t}
      />,
    )
    expect(screen.getByText(/当前对话正在对外协作分享/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '立即撤销' }))
    await vi.waitFor(() => { expect(revokeAll).toHaveBeenCalledWith(SESSION_ID) })
    cleanup()

    const openSharedSession = vi.fn()
    const leaveShare = vi.fn(async () => {})
    const guestSnap = shareSnapshot({
      isShareView: true,
      shareViewStatus: 'active',
      shareContext: {
        shareId: SHARE_ID,
        sessionId: SESSION_ID,
        mode: 'ro',
        audience: 'guest',
        expiresAt: new Date(1_700_000_000_000 + 30 * 60_000).toISOString(),
        sharerDisplayName: '林工',
        actorDisplayName: '外部访客',
        runtimeId: RUNTIME_ID,
        nodeId: NODE_ID,
        nodeName: 'mac-mini',
        runtimeKind: 'user',
      },
    })
    render(
      <SessionShareOverlay
        {...standardPropStubs}
        useCollaboration={selector => selector(baseCollaboration)}
        useSessionShares={selector => selector(guestSnap)}
        openSharedSession={openSharedSession}
        leaveShare={leaveShare}
        closeDialog={vi.fn()}
        listForSession={vi.fn()}
        createShare={vi.fn()}
        revokeShare={vi.fn()}
        listUsers={vi.fn()}
        showToast={vi.fn()}
        dismissToast={vi.fn()}
        t={t}
      />,
    )
    expect(document.documentElement.dataset.dshShareView).toBe('true')
    expect(openSharedSession).toHaveBeenCalledWith(SESSION_ID)
    expect(screen.getByText(/由 林工 授权/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '退出分享' }))
    expect(leaveShare).toHaveBeenCalled()
    cleanup()

    render(
      <IncomingSharesDialog
        open
        items={[sampleShare({ audience: 'user', targetUserId: 9 })]}
        now={1_700_000_000_000}
        t={t}
        onRefresh={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByText('线上故障排查')).toBeTruthy()
    cleanup()

    render(<ReadOnlyComposer {...standardPropStubs} interactions={[]} session={undefined} matched="share-read-only" t={t} />)
    expect(screen.getByText('只读协作分享')).toBeTruthy()
  })
})

/** Minimal scripted sessions service driving the pin watcher through list states. */
function fakeSessions(initial: { byId?: Record<string, unknown>; current?: SessionId } = {}): {
  sessions: SharedOpenSessions
  publish(next: { byId?: Record<string, unknown>; current?: SessionId }): void
  openCalls: SessionId[]
  failOpen: boolean
} {
  let snapshot = {
    byId: { ...(initial.byId ?? {}) },
    current: initial.current,
  }
  const listeners = new Set<() => void>()
  const openCalls: SessionId[] = []
  const fake = {
    openCalls,
    failOpen: false,
    sessions: {
      list: {
        getSnapshot: () => snapshot,
        subscribe: (listener: () => void) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
      open: (key: SessionId) => {
        if (fake.failOpen) throw new Error('sessions.select: unknown session')
        openCalls.push(key)
        snapshot = { ...snapshot, current: key }
      },
    } satisfies SharedOpenSessions,
    publish: (next: { byId?: Record<string, unknown>; current?: SessionId }) => {
      snapshot = {
        byId: { ...snapshot.byId, ...(next.byId ?? {}) },
        current: next.current === undefined ? snapshot.current : next.current,
      }
      for (const listener of [...listeners]) listener()
    },
  }
  return fake
}

describe('pinSharedSessionOpen share-view timing resilience', () => {
  it('defers opening when the share context resolves before session.list, then opens once the row lands', () => {
    const fake = fakeSessions()
    const dispose = pinSharedSessionOpen(fake.sessions, SESSION_ID)
    // The crucial invariant: no throw, no premature open while the row is unknown.
    expect(fake.openCalls).toEqual([])
    fake.publish({ byId: { [SESSION_ID]: { title: 'shared' } } })
    expect(fake.openCalls).toEqual([SESSION_ID])
    dispose()
  })

  it('resolves a runtime-qualified row key from the bare share session id', () => {
    const qualified = clientSessionKey({ kind: 'personal', runtimeId: RUNTIME_ID }, SESSION_ID) as SessionId
    expect(qualified).not.toBe(SESSION_ID)
    const fake = fakeSessions({ byId: { [qualified]: { title: 'shared' } } })
    const dispose = pinSharedSessionOpen(fake.sessions, SESSION_ID)
    expect(fake.openCalls).toEqual([qualified])
    dispose()
  })

  it('re-pins the viewer when the selection drifts away from the shared session', () => {
    const fake = fakeSessions({ byId: { [SESSION_ID]: { title: 'shared' } } })
    const dispose = pinSharedSessionOpen(fake.sessions, SESSION_ID)
    expect(fake.openCalls).toEqual([SESSION_ID])
    // Selection drifts (a re-pull reseats current elsewhere); the next list
    // publication must re-select the one shared session.
    fake.publish({ current: 'sess-other' as SessionId })
    expect(fake.openCalls).toEqual([SESSION_ID, SESSION_ID])
    dispose()
  })

  it('survives open throwing on a vanishing row and retries on the next publication', () => {
    const fake = fakeSessions({ byId: { [SESSION_ID]: { title: 'shared' } } })
    fake.failOpen = true
    const dispose = pinSharedSessionOpen(fake.sessions, SESSION_ID)
    expect(fake.openCalls).toEqual([])
    fake.failOpen = false
    fake.publish({ byId: { [SESSION_ID]: { title: 'shared' } } })
    expect(fake.openCalls).toEqual([SESSION_ID])
    dispose()
  })

  it('stops pinning once disposed', () => {
    const fake = fakeSessions()
    const dispose = pinSharedSessionOpen(fake.sessions, SESSION_ID)
    dispose()
    fake.publish({ byId: { [SESSION_ID]: { title: 'shared' } } })
    expect(fake.openCalls).toEqual([])
  })

  it('does not reopen when the shared session is already current', () => {
    const fake = fakeSessions({ byId: { [SESSION_ID]: { title: 'shared' } }, current: SESSION_ID })
    const dispose = pinSharedSessionOpen(fake.sessions, SESSION_ID)
    expect(fake.openCalls).toEqual([])
    fake.publish({ byId: { [SESSION_ID]: { title: 'shared' } } })
    expect(fake.openCalls).toEqual([])
    dispose()
  })
})
