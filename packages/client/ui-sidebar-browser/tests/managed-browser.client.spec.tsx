// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { clientSessionKey, type ClientRuntimeTarget, type ConversationSnapshot, type SessionListState, type UseConversationSession } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PaneId, TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { createBrowserControllers } from '../src/client/browser/BrowserController.ts'
import type { BrowserFrameState } from '../src/client/browser/BrowserFrame.ts'
import {
  acquireManagedBrowserLease,
  buildManagedBrowserWsUrl,
  cancelManagedBrowserQueue,
  createPersonalBrowserProfile,
  deletePersonalBrowserProfile,
  handoffManagedBrowserLease,
  listManagedBrowserProfiles,
  releaseManagedBrowserLease,
  resetPersonalBrowserProfile,
  updatePersonalBrowserProfile,
  type ManagedBrowserProfileItem,
} from '../src/client/browser/managed-profiles-client.ts'
import { createBrowserStore } from '../src/client/browser/store.ts'
import type { BrowserBodyProps } from '../src/client/view/BrowserBody.tsx'
import { BrowserBody } from '../src/client/view/BrowserBody.tsx'
import { ManagedBrowserSurface, ManagedProfileModal } from '../src/client/view/ManagedBrowserSurface.tsx'
import { ManagedBrowserVncCanvas, type SidebarVncHandle } from '../src/client/view/ManagedBrowserVncCanvas.tsx'
import { BrowserInstruction } from '../src/client/view/BrowserInstruction.tsx'
import { en, zh, type SidebarBrowserKey } from '../src/client/locales.ts'
import { en as commonEn, zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/index.ts'

const zhText = { ...commonZh, ...zh }
const enText = { ...commonEn, ...en }
const translateZh: BrowserBodyProps['t'] = key => zhText[key]
const translateEn: BrowserBodyProps['t'] = key => enText[key]

const SESSION = 'session-1' as SessionId
const TAB = 'tab-1' as TabId
let seq = 0

function hookOf<T>(store: { subscribe(listener: () => void): () => void; getSnapshot(): T }) {
  return function useSelector<S>(select: (state: T) => S): S {
    return select(useSyncExternalStore(
      listener => store.subscribe(listener),
      () => store.getSnapshot(),
    ))
  }
}

const absentFrame = {
  subscribe: (_listener: () => void): (() => void) => () => {},
  getSnapshot: (): BrowserFrameState | undefined => undefined,
}

function mountBody(sendBrowserTask?: BrowserBodyProps['sendBrowserTask']) {
  const store = createBrowserStore().create(`managed-browser-test-${String(++seq)}`)
  const lifetime = new AbortController()
  const injected = createBrowserControllers(store.actions, () => true)
  const { keyedHooks, ...commands } = injected
  let completedTurns = 0, running = false
  const useSession: UseConversationSession = (select) => {
    const snapshot: Pick<ConversationSnapshot, 'running' | 'turnEnds' | 'runningCalls'> = {
      running, turnEnds: new Map(Array.from({ length: completedTurns }, (_, i) => [i, i])),
      runningCalls: running ? [{
        name: 'browser_profile_use', phase: 'start', callId: 'wait', time: 1, step: 1, turn: 1, callView: null, subCalls: [], argsRaw: '{}',
      }] : [],
    }
    return select(snapshot as ConversationSnapshot)
  }
  const props = {
    sessionId: SESSION,
    useSession,
    useProjection: vi.fn(),
    useInput: vi.fn(),
    inputActions: {} as BrowserBodyProps['inputActions'],
    useSessions: <T,>(select: (state: SessionListState) => T) => select({
      byId: { [SESSION]: { id: SESSION, displayTitle: '当前核验', running, blank: false, updatedAt: 1 } },
      ids: [SESSION], current: SESSION, currentAddress: undefined, state: 'idle', phase: 'ready',
      error: null, archivedById: {}, subagentsByParent: {}, jobsBySession: {}, observedJobs: {},
    }),
    ...(sendBrowserTask && { sendBrowserTask }),
    useResource: vi.fn(),
    useRemoteAccess: vi.fn(),
    useWorkspaces: vi.fn(),
    usePanelInfo: vi.fn(),
    useSessionPendingInteraction: vi.fn(),
    useTabInfo: () => ({
      sidebar: { expanded: true, fullscreen: false },
      panel: { id: 'pane' as PaneId },
      tab: {
        id: TAB, kind: 'browser', title: 'Browser', contentId: 'sidebar://browser/1', visible: true,
        navigation: { address: 'sidebar://browser/1', params: undefined, revision: 0 },
        signal: lifetime.signal,
        actions: { bindCommands: () => () => {}, setPanelMode: vi.fn(), openResource: vi.fn(), openTab: vi.fn(), close: vi.fn() },
      },
    }),
    useStore: hookOf(store),
    actions: store.actions,
    t: translateZh,
    ...commands,
    useBrowserFrame: (key: string) => {
      const frame = keyedHooks.browserFrame(key) ?? absentFrame
      return useSyncExternalStore(frame.subscribe, frame.getSnapshot)
    },
  } as BrowserBodyProps
  const view = render(<BrowserBody {...props} />)
  return {
    ...view,
    startBrowserCall() {
      running = true
      view.rerender(<BrowserBody {...props} />)
    },
    completeTurn() {
      running = false
      completedTurns++
      view.rerender(<BrowserBody {...props} />)
    },
  }
}

function requestPayload(body: RequestInit['body']): Record<string, unknown> {
  if (typeof body !== 'string') throw new Error('Expected a JSON request body')
  return JSON.parse(body) as Record<string, unknown>
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
}

const orgProfile: ManagedBrowserProfileItem = {
  id: '11111111-1111-4111-8111-111111111111',
  scope: 'system',
  sourceKind: 'managed',
  displayName: 'Google 团队主号',
  siteTags: ['google.com'],
  notes: '公共 Google 账号',
  fingerprint: {
    version: 1,
    seed: '0123456789abcdef0123456789abcdef',
    platform: 'macOS',
    platformString: 'MacIntel',
    chromeMajorVersion: '136',
    chromeFullVersion: '136.0.7103.93',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/136.0.0.0 Safari/537.36',
    secChUa: '"Chromium";v="136"',
    secChUaPlatform: '"macOS"',
    secChUaArch: 'arm',
    locale: 'zh-CN',
    acceptLanguage: 'zh-CN,zh;q=0.9',
    timezoneId: 'Asia/Shanghai',
    viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
    screen: { width: 1440, height: 900, colorDepth: 24 },
    hardwareConcurrency: 8,
    deviceMemory: 16,
    webrtcPolicy: 'default',
    lockedAt: '2026-12-26T00:00:00.000Z',
    collisionKey: 'macOS|136|1440x900@2|cpu8|mem16|zh-CN|Asia/Shanghai|direct',
  },
  idleReleaseSeconds: 1800,
  status: 'active',
  activeLease: {
    id: 'l-other',
    fencing: 1,
    holderKind: 'session',
    actorUsername: 'bob',
    controlOwner: 'human',
    handoffReason: null,
  },
  queueDepth: 0,
  allowAgentUse: true,
  callerHoldsLease: false,
  callerQueuePosition: null,
}

const personalProfile: ManagedBrowserProfileItem = {
  ...orgProfile,
  id: '22222222-2222-4222-8222-222222222222',
  scope: 'user',
  displayName: '我的 GitHub',
  activeLease: null,
  allowAgentUse: false,
  fingerprint: {
    ...orgProfile.fingerprint,
    proxyServer: 'http://proxy.internal:8080',
    webglVendor: 'Apple',
    webglRenderer: 'Apple M3 Pro',
    audioSampleRate: 48000,
    audioMaxChannelCount: 2,
  },
}

class FakeWebSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3
  static instances: FakeWebSocket[] = []
  readyState = FakeWebSocket.OPEN
  sent: string[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
  }
  send(data: string) { this.sent.push(data) }
  close() { this.readyState = FakeWebSocket.CLOSED }
  emitMessage(payload: unknown) {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) })
  }
  emitClose() {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.(new CloseEvent('close'))
  }
}

describe('Managed browser profiles client & sidebar UI', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    FakeWebSocket.instances = []
    delete document.documentElement.dataset.dshShareView
    window.history.replaceState({}, '', '/')
  })

  it('loads the VNC constructor on demand', async () => {
    const { RFB } = await import('../src/client/browser/rfb.ts')
    expect(typeof RFB).toBe('function')
  })

  it('uses the pane Runtime and durable Host ID even after switching projects', async () => {
    window.history.replaceState({}, '', '/?dshTarget=personal&dshRuntime=old&dshNode=other')
    const runtimeId = 'c3bd54d3-cfce-4520-8256-b32f592ff6d9' as NonNullable<ClientRuntimeTarget['runtimeId']>
    const key = clientSessionKey({ kind: 'project', projectId: 7, runtimeId }, 'session-a' as SessionId)
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ items: [] }))
    await listManagedBrowserProfiles(key)
    await acquireManagedBrowserLease('profile', key)
    await handoffManagedBrowserLease('profile', key, 'agent', undefined, 'lease')
    await releaseManagedBrowserLease('profile', key, 'lease')
    await cancelManagedBrowserQueue('profile', key, 'wait')
    for (const [url, init] of fetch.mock.calls) {
      const params = new URL(urlOf(url), window.location.origin).searchParams
      expect(params.get('dshTarget')).toBe('project:7')
      expect(params.get('dshRuntime')).toBe(runtimeId)
      expect(params.has('dshNode')).toBe(false)
      if (typeof init?.body === 'string') expect(JSON.parse(init.body)).toMatchObject({ sessionId: 'session-a' })
      else expect(params.get('sessionId')).toBe('session-a')
    }
  })

  it('keeps the selected computer for a personal pane without an explicit Runtime allocation', async () => {
    window.history.replaceState({}, '', '/?dshTarget=project:7&dshNode=node-1')
    const key = clientSessionKey({ kind: 'personal' }, SESSION)
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ items: [] }))
    await listManagedBrowserProfiles(key)
    expect(fetch).toHaveBeenCalledOnce()
    const params = new URL(urlOf(fetch.mock.calls[0]![0]), window.location.origin).searchParams
    expect(Object.fromEntries(params)).toEqual({ dshTarget: 'personal', dshNode: 'node-1', sessionId: SESSION })
  })

  it('exercises managed-profiles-client query forwarding, error mapping, and fallback branches', async () => {
    window.history.replaceState({}, '', '/?dshTarget=project:7&dshRuntime=rt-1&dshNode=node-1')
    const fetchMock = vi.spyOn(globalThis, 'fetch')

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [orgProfile], engineAvailable: true, canCreatePersonal: false }), { status: 200 }),
    )
    const listed = await listManagedBrowserProfiles('s1')
    expect(listed?.items).toHaveLength(1)
    expect(urlOf(fetchMock.mock.calls[0]![0])).toContain('dshTarget=project%3A7')
    expect(urlOf(fetchMock.mock.calls[0]![0])).toContain('dshRuntime=rt-1')
    expect(urlOf(fetchMock.mock.calls[0]![0])).toContain('dshNode=node-1')

    fetchMock.mockResolvedValueOnce(new Response('fail', { status: 503 }))
    expect(await listManagedBrowserProfiles('s1')).toBeNull()

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ notItems: true }), { status: 200 }))
    expect(await listManagedBrowserProfiles('s1')).toBeNull()

    fetchMock.mockRejectedValueOnce(new Error('network'))
    expect(await listManagedBrowserProfiles('s1')).toBeNull()

    // Error mapping: message, error, fallback HTTP status, non-JSON error body, empty body
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'custom-msg' }), { status: 400 }))
    await expect(createPersonalBrowserProfile({ displayName: 'x' })).rejects.toThrow('custom-msg')

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'code-only' }), { status: 403 }))
    await expect(updatePersonalBrowserProfile('p1', { displayName: 'y' })).rejects.toThrow('code-only')

    fetchMock.mockResolvedValueOnce(new Response('not-json', { status: 500 }))
    await expect(resetPersonalBrowserProfile('p1')).rejects.toThrow('HTTP 500')

    fetchMock.mockResolvedValueOnce(new Response('', { status: 200 }))
    expect(await deletePersonalBrowserProfile('p1')).toBeUndefined()

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ status: 'queued' }), { status: 200 }))
    await acquireManagedBrowserLease('p1', 's1')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ lease: { id: 'l1' } }), { status: 200 }))
    await handoffManagedBrowserLease('p1', 's1', 'agent', 'why')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ releasedLeaseId: 'l1' }), { status: 200 }))
    await releaseManagedBrowserLease('p1', 's1')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ cancelled: true }), { status: 200 }))
    await cancelManagedBrowserQueue('p1', 's1')

    // URL query ?dshShare= disables listing
    window.history.replaceState({}, '', '/?dshShare=abc')
    expect(await listManagedBrowserProfiles('s1')).toBeNull()

    // WS URL builder chooses wss: on https: and ws: on http:
    expect(buildManagedBrowserWsUrl('/api/ws?t=1', { protocol: 'https:', host: 'app.example.com' }))
      .toBe('wss://app.example.com/api/ws?t=1')
    expect(buildManagedBrowserWsUrl('/api/ws?t=1', { protocol: 'http:', host: '127.0.0.1:8080' }))
      .toBe('ws://127.0.0.1:8080/api/ws?t=1')
  })

  it('handles empty catalog, strict queue polling, queue cancellation, engine missing, acquire error, and reconnect', async () => {
    let mode: 'empty' | 'engineMissing' | 'error' | 'nonError' | 'queued' | 'queuedNull' = 'empty'
    let failCancel = false
    let pollCount = 0
    const heldOrgProfile: ManagedBrowserProfileItem = {
      ...orgProfile,
      id: '33333333-3333-4333-8333-333333333333',
      displayName: '我当前持有的号',
      callerHoldsLease: true,
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = urlOf(input)
      if (url.startsWith('/account/api/browser-profiles?')) {
        if (mode === 'empty') {
          return new Response(JSON.stringify({ items: [], engineAvailable: true, canCreatePersonal: false }), { status: 200 })
        }
        return new Response(JSON.stringify({
          items: [orgProfile, heldOrgProfile, { ...personalProfile, callerQueuePosition: 1 }],
          engineAvailable: mode !== 'engineMissing',
          canCreatePersonal: true,
        }), { status: 200 })
      }
      if (url.includes('/lease/acquire')) {
        if (mode === 'queued') pollCount++
        if (mode === 'nonError') throw 'non-error-failure'
        if (mode === 'error') return new Response(JSON.stringify({ message: 'boom' }), { status: 500 })
        return new Response(JSON.stringify({
          status: 'queued',
          queueId: 'q-1',
          position: 2,
          aheadCount: 1,
          holderUsername: mode === 'queuedNull' ? null : 'bob',
        }), { status: 200 })
      }
      if (url.includes('/queue/cancel')) {
        if (failCancel) return new Response('err', { status: 500 })
        return new Response(JSON.stringify({ cancelled: true }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })

    // 0. Empty catalog with canCreatePersonal=false hides both optgroups and create button
    const emptyView = mountBody()
    expect(await screen.findByLabelText('浏览身份')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '+ 新建个人身份' })).toBeNull()
    emptyView.unmount()

    // 1. Engine missing state
    mode = 'engineMissing'
    const view = mountBody()
    const select = await screen.findByLabelText('浏览身份')
    fireEvent.change(select, { target: { value: orgProfile.id } })
    expect((await screen.findByTestId('managed-browser-error')).textContent).toContain('未安装')
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }))
    fireEvent.change(select, { target: { value: '' } })
    view.unmount()

    // 2. Non-Error throw -> Error -> reconnect -> queued with null holder -> polling -> cancel queue
    mode = 'nonError'
    mountBody()
    const select2 = await screen.findByLabelText('浏览身份')
    fireEvent.change(select2, { target: { value: orgProfile.id } })
    expect((await screen.findByTestId('managed-browser-error')).textContent).toContain('断开')

    mode = 'error'
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }))
    await waitFor(() => { expect(screen.getByTestId('managed-browser-error').textContent).toContain('boom') })

    mode = 'queuedNull'
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByTestId('managed-browser-queue').textContent).toContain('第 2 位')

    // The request is pending across two timer ticks.
    mode = 'queued'
    await act(async () => { vi.advanceTimersByTime(8_100); await Promise.resolve(); await Promise.resolve() })
    expect(pollCount).toBe(1)
    expect(screen.getByTestId('managed-browser-queue').textContent).toContain('bob')

    vi.useRealTimers()
    failCancel = true
    fireEvent.click(screen.getByRole('button', { name: '取消排队' }))
    expect((await screen.findByRole('alert')).textContent).toContain('500')
    expect(screen.getByTestId('managed-browser-queue')).toBeTruthy()
    failCancel = false
    fireEvent.click(screen.getByRole('button', { name: '取消排队' }))
    await waitFor(() => { expect(screen.queryByTestId('managed-browser-queue')).toBeNull() })
  })

  function renderQueue() {
    const refresh = vi.fn()
    const released = vi.fn()
    const view = render(<ManagedBrowserSurface profile={orgProfile} sessionId="shared" engineAvailable
      onReleased={released} onRefreshProfiles={refresh} t={((key: SidebarBrowserKey) => zh[key]) as never} />)
    return { view, refresh, released }
  }

  const queueReceipt = {
    status: 'queued', queueId: 'wait-2', position: 2, holderUsername: 'Bob', requestedControl: 'human', reused: false,
  }

  it.each(['release', 'cancel'])('finishes %s once if engine availability changes during departure', async (action) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    let available = true
    const finish = Promise.withResolvers<Response>()
    const departures: string[] = []
    let acquisitions = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = urlOf(input)
      if (url.includes('browser-profiles?')) {
        return Response.json({ items: [orgProfile], engineAvailable: available })
      }
      if (url.endsWith('/lease/acquire')) {
        acquisitions++
        return Response.json(action === 'cancel' ? queueReceipt : {
          status: 'acquired', lease: { id: 'held', controlOwner: 'human' }, wsPath: '/ws',
        })
      }
      departures.push(url)
      return finish.promise
    })
    const view = mountBody()
    const select = await screen.findByLabelText<HTMLSelectElement>('浏览身份')
    fireEvent.change(select, { target: { value: orgProfile.id } })
    fireEvent.click(await screen.findByRole('button', { name: action === 'release' ? '释放占用' : '取消排队' }))
    available = false
    await act(async () => { view.completeTurn() })
    await act(async () => { finish.resolve(Response.json(action === 'release' ? { releasedLeaseId: 'held' } : { cancelled: true })) })
    available = true
    await act(async () => { view.completeTurn() })
    expect(acquisitions).toBe(1)
    expect(departures).toEqual(['/account/api/browser-profiles/' + orgProfile.id + (action === 'release' ? '/lease/release' : '/queue/cancel')])
    expect(select.value).toBe('')
  })

  it.each(['reading', 'idle', 'closed'])('reconciles an automatic withdrawal failure while the next view is %s', async (state) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const withdrawal = Promise.withResolvers<Response>()
    const catalog = Promise.withResolvers<Response>()
    const latest = { items: [orgProfile, personalProfile], engineAvailable: true }
    const reads: (AbortSignal | null | undefined)[] = []
    const requests: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlOf(input)
      if (url.includes('browser-profiles?')) {
        reads.push(init?.signal)
        if (reads.length === 2) return catalog.promise
        if (reads.length === 1) return Response.json(latest)
        return Response.json({
          items: [{ ...orgProfile, callerAgentQueueId: 'another-wait' }, personalProfile], engineAvailable: true,
        })
      }
      if (url.endsWith('/queue/cancel')) return withdrawal.promise
      requests.push(url)
      if (url.includes(orgProfile.id)) return Response.json(queueReceipt)
      return Response.json({ status: 'acquired', lease: { id: 'next', controlOwner: 'human' }, wsPath: '/ws' })
    })
    const view = mountBody()
    const select = await screen.findByLabelText<HTMLSelectElement>('浏览身份')
    fireEvent.change(select, { target: { value: orgProfile.id } })
    await screen.findByTestId('managed-browser-queue')
    fireEvent.change(select, { target: { value: personalProfile.id } })
    await screen.findByTestId('managed-browser-stage')
    expect(reads).toHaveLength(2)
    if (state !== 'reading') await act(async () => { catalog.resolve(Response.json(latest)) })
    if (state === 'closed') view.unmount()
    await act(async () => { withdrawal.reject(new Error('offline')) })
    if (state === 'reading') {
      expect(reads[1]?.aborted).toBe(false)
      await act(async () => { catalog.resolve(Response.json(latest)) })
    }
    expect(reads).toHaveLength(state === 'idle' ? 3 : 2)
    expect(requests).toEqual([orgProfile, personalProfile].map(p => '/account/api/browser-profiles/' + p.id + '/lease/acquire'))
    if (state !== 'closed') expect(select.value).toBe(personalProfile.id)
  })

  const acquired = { status: 'acquired', lease: { id: '22222222-2222-4222-8222-222222222222', fencing: 1, controlOwner: 'human' }, wsPath: '/ws' }
  const handshake = { type: 'state', leaseId: acquired.lease.id, fencing: 1, controlOwner: 'human' }

  it('leaves the identity unselected when a stale stream loses its lease before the catalog replies', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect: vi.fn() } as never)
    const delayed = Promise.withResolvers<Response>()
    const attempts: unknown[] = []
    let changed = false
    const list = (id: string) => Response.json({
      items: [{ ...orgProfile, activeLease: { ...orgProfile.activeLease, id }, callerHoldsLease: true }], engineAvailable: true,
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (urlOf(input).includes('browser-profiles?')) return changed ? delayed.promise : list(acquired.lease.id)
      attempts.push(requestPayload(init?.body))
      if (attempts.length === 2) {
        changed = true
        return Response.json({ message: 'Lease changed' }, { status: 409 })
      }
      return Response.json(acquired)
    })
    const body = mountBody()
    await screen.findByRole('button', { name: '释放占用' })
    const stream = await waitFor(() => {
      const socket = FakeWebSocket.instances[0]
      if (!socket?.onclose) throw new Error('Managed browser stream has no close handler')
      return socket
    })
    await act(async () => { stream.emitClose() })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新连接' })) })
    expect(attempts[1]).toMatchObject({ leaseId: acquired.lease.id })
    expect(screen.queryByTestId('managed-browser-stage')).toBeNull()
    await act(async () => { delayed.resolve(list('33333333-3333-4333-8333-333333333333')) })
    expect(attempts).toHaveLength(2)
    expect(screen.getByLabelText<HTMLSelectElement>('浏览身份').value).toBe('')
    expect(FakeWebSocket.instances).toHaveLength(1)
    body.unmount()
  })

  function restoring(available: boolean, profile = orgProfile) {
    return <ManagedBrowserSurface profile={profile} sessionId="shared"
      engineAvailable={available} onReleased={vi.fn()} onRefreshProfiles={vi.fn()} t={translateEn} />
  }

  it.each([0, 8_100])('shares the recovery request with poll ticks and clears the old alert after %i ms', async (delay) => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const promotion = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(queueReceipt))
      .mockReturnValueOnce(promotion.promise).mockResolvedValue(Response.json({ ...queueReceipt, reused: true }))
    const view = render(restoring(true))
    await act(async () => { await Promise.resolve() })
    view.rerender(restoring(false))
    expect(screen.getByRole('alert').textContent).toBe(en['managed.engineMissing'])
    view.rerender(restoring(true))
    await act(async () => { await vi.advanceTimersByTimeAsync(delay) })
    expect(request).toHaveBeenCalledTimes(2)
    expect(requestPayload(request.mock.calls[1]?.[1]?.body)).toMatchObject({ queueId: queueReceipt.queueId })
    await act(async () => { promotion.resolve(Response.json(acquired)) })
    expect(screen.getByTestId('managed-browser-stage')).toBeTruthy()
    expect(screen.queryByText(en['managed.engineMissing'])).toBeNull()
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('retains the original lease for explicit release if reconnect cannot reserve another stream', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect: vi.fn() } as never)
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(acquired))
      .mockResolvedValueOnce(Response.json({ message: 'Stream unavailable' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ released: true }))
    render(restoring(true))
    await screen.findByTestId('managed-browser-stage')
    await waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(1) })
    act(() => { FakeWebSocket.instances[0]!.emitClose() })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reconnect' })) })
    expect(screen.getByRole('alert').textContent).toBe('Stream unavailable')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Release' })) })
    expect(request).toHaveBeenCalledTimes(3)
    expect(urlOf(request.mock.calls[2]?.[0] ?? '')).toContain('/lease/release')
    expect(requestPayload(request.mock.calls[2]?.[1]?.body)).toEqual({ sessionId: 'shared', leaseId: acquired.lease.id })
  })

  it('allows explicit departure from a known agent ticket before the engine comes online', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ cancelled: true }))
    const view = render(restoring(false, { ...orgProfile, callerAgentQueueId: '33333333-3333-4333-8333-333333333333', callerQueuePosition: 2 }))
    expect(request).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Leave queue' })) })
    view.unmount()
    expect(request).toHaveBeenCalledOnce()
    expect(urlOf(request.mock.calls[0]?.[0] ?? '')).toContain('/queue/cancel')
    expect(requestPayload(request.mock.calls[0]?.[1]?.body)).toEqual({
      sessionId: 'shared', queueId: '33333333-3333-4333-8333-333333333333',
    })
  })

  it.each([false, true])('keeps ownership of an initial wait through interrupted discovery with recovery %s', async (recover) => {
    const first = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(first.promise)
      .mockImplementation(async input => urlOf(input).includes('/queue/cancel')
        ? Response.json({ cancelled: true }) : Response.json({ ...queueReceipt, reused: true }))
    const view = render(restoring(true))
    view.rerender(restoring(false))
    if (recover) view.rerender(restoring(true))
    await act(async () => { first.resolve(Response.json(queueReceipt)) })
    expect(screen.getByRole('button', { name: 'Leave queue' })).toBeTruthy()
    view.unmount()
    expect(request).toHaveBeenCalledTimes(2)
    expect(urlOf(request.mock.calls[1]?.[0] ?? '')).toContain('/queue/cancel')
    expect(requestPayload(request.mock.calls[1]?.[1]?.body)).toEqual({ sessionId: 'shared', queueId: queueReceipt.queueId })
  })

  const catalogTicket = '33333333-3333-4333-8333-333333333333'
  const inLine = { ...orgProfile, callerAgentQueueId: catalogTicket, callerQueuePosition: 2 }

  it('ignores reconnect during cancellation and keeps a promoted lease claim pending across a late queue response', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const first = Promise.withResolvers<Response>()
    const cancel = Promise.withResolvers<Response>()
    const promoted = Promise.withResolvers<Response>()
    const request = vi.fn<typeof fetch>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(cancel.promise)
      .mockReturnValueOnce(promoted.promise)
    vi.stubGlobal('fetch', request)
    const refresh = vi.fn()
    const viewer = (available: boolean) => <ManagedBrowserSurface profile={inLine} sessionId="shared"
      engineAvailable={available} onReleased={vi.fn()} onRefreshProfiles={refresh} t={translateEn} />
    const view = render(viewer(true))
    view.rerender(viewer(false))
    fireEvent.click(screen.getByRole('button', { name: 'Leave queue' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(refresh).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(2)
    expect(urlOf(request.mock.calls[1]![0])).toContain('/queue/cancel')
    await act(async () => {
      cancel.resolve(Response.json({ cancelled: false, promoted: true, promotedLeaseId: acquired.lease.id }))
    })
    view.rerender(viewer(true))
    expect(requestPayload(request.mock.calls[2]![1]?.body)).toEqual({
      sessionId: 'shared', controlOwner: 'human', leaseId: acquired.lease.id,
    })
    await act(async () => {
      first.resolve(Response.json({ ...queueReceipt, queueId: catalogTicket, requestedControl: 'agent', reused: true }))
    })
    view.rerender(viewer(false))
    view.rerender(viewer(true))
    expect(request).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('button', { name: 'Leave queue' })).toBeNull()
    expect(FakeWebSocket.instances).toHaveLength(0)
    await act(async () => { promoted.resolve(Response.json(acquired)) })
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Release' })).toBeTruthy()
  })

  it.each(['release', 'cancel'])('does not open a newer catalog entry after an outdated %s receipt', async (action) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const delayed = Promise.withResolvers<Response>()
    const attempts: unknown[] = []
    let retired = false
    const list = (replacement: boolean) => Response.json({
      items: [action === 'cancel'
        ? { ...inLine, callerAgentQueueId: replacement ? '44444444-4444-4444-8444-444444444444' : catalogTicket }
        : { ...orgProfile, activeLease: { ...orgProfile.activeLease, id: replacement ? 'newer' : acquired.lease.id }, callerHoldsLease: true }],
      engineAvailable: replacement || action === 'release',
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlOf(input)
      if (url.includes('browser-profiles?')) return retired ? delayed.promise : list(false)
      if (url.endsWith('/lease/acquire')) {
        attempts.push(requestPayload(init?.body))
        return Response.json(acquired)
      }
      retired = true
      return Response.json(action === 'release' ? { releasedLeaseId: null } : { cancelled: false, promoted: false })
    })
    const body = mountBody()
    const leave = await screen.findByRole('button', { name: action === 'release' ? '释放占用' : '取消排队' })
    await act(async () => { fireEvent.click(leave) })
    expect(retired).toBe(true)
    await act(async () => { delayed.resolve(list(true)) })
    expect(screen.getByLabelText<HTMLSelectElement>('浏览身份').value).toBe('')
    expect(attempts).toHaveLength(action === 'release' ? 1 : 0)
    body.unmount()
  })

  it.each([true, false])('allows a later agent wait after a confirmed release with stream closing first %s', async (streamFirst) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect: vi.fn() } as never)
    const release = Promise.withResolvers<Response>()
    let next = false
    const attempts: unknown[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlOf(input)
      if (url.includes('browser-profiles?')) return Response.json({ items: [next ? inLine : orgProfile], engineAvailable: true })
      if (url.endsWith('/lease/release')) return release.promise
      attempts.push(requestPayload(init?.body))
      return Response.json(next ? { ...queueReceipt, queueId: catalogTicket, requestedControl: 'agent', reused: true } : acquired)
    })
    const body = mountBody()
    const select = await screen.findByLabelText<HTMLSelectElement>('浏览身份')
    fireEvent.change(select, { target: { value: orgProfile.id } })
    fireEvent.click(await screen.findByRole('button', { name: '释放占用' }))
    const closed = () => { FakeWebSocket.instances[0]?.onclose?.(new CloseEvent('close', { reason: 'lease-released' })) }
    if (streamFirst) act(closed)
    await act(async () => { release.resolve(Response.json({ releasedLeaseId: acquired.lease.id })) })
    if (!streamFirst) act(closed)
    expect(select.value).toBe('')
    next = true
    await act(async () => { body.startBrowserCall() })
    expect(attempts).toHaveLength(2)
    expect(attempts[1]).toMatchObject({ queueId: catalogTicket })
    expect(screen.getByTestId('managed-browser-queue')).toBeTruthy()
    body.unmount()
  })

  it.each(['pending', 'discovered'])('keeps the first known agent ticket cancellable offline when %s', async (kind) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const first = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async input =>
      urlOf(input).includes('/queue/cancel') ? Response.json({ cancelled: true, promoted: false }) : first.promise)
    const view = render(kind === 'pending' ? restoring(true, inLine) : restoring(false))
    view.rerender(restoring(false, inLine))
    view.rerender(restoring(false, { ...inLine, callerAgentQueueId: '44444444-4444-4444-8444-444444444444' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Leave queue' })) })
    await act(async () => {
      first.resolve(Response.json({ ...queueReceipt, queueId: catalogTicket, requestedControl: 'agent', reused: true }))
    })
    const cancellations = request.mock.calls.filter(([url]) => urlOf(url).includes('/queue/cancel'))
    expect(cancellations).toHaveLength(1)
    expect(requestPayload(cancellations[0]?.[1]?.body)).toEqual({ sessionId: 'shared', queueId: catalogTicket })
    expect(FakeWebSocket.instances).toHaveLength(0)
    view.unmount()
  })

  it.each(['cancel', 'grant', 'offline'])('offers release for a promoted wait while offline when %s arrives first', async (first) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const claim = Promise.withResolvers<Response>()
    const cancel = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = urlOf(input)
      if (url.endsWith('/queue/cancel')) return cancel.promise
      if (url.endsWith('/lease/release')) return Response.json({ releasedLeaseId: acquired.lease.id })
      return claim.promise
    })
    const view = render(restoring(first !== 'offline', inLine))
    view.rerender(restoring(false, inLine))
    fireEvent.click(screen.getByRole('button', { name: 'Leave queue' }))
    const grant = () => { claim.resolve(Response.json(acquired)) }
    if (first === 'grant') await act(async () => { grant() })
    await act(async () => {
      cancel.resolve(Response.json({ cancelled: false, promoted: true, promotedLeaseId: acquired.lease.id }))
    })
    if (first === 'cancel') await act(async () => { grant() })
    expect(request).toHaveBeenCalledTimes(first === 'offline' ? 1 : 2)
    expect(FakeWebSocket.instances).toHaveLength(0)
    expect(screen.queryByRole('button', { name: 'Leave queue' })).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Release' })) })
    expect(urlOf(request.mock.calls.at(-1)![0])).toContain('/lease/release')
    expect(requestPayload(request.mock.calls.at(-1)![1]?.body)).toEqual({ sessionId: 'shared', leaseId: acquired.lease.id })
    view.unmount()
  })

  it.each(['online', 'recovered', 'retry'])('keeps a promoted lease releasable during the %s handshake', async (flow) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const claim = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ ...queueReceipt, queueId: catalogTicket }))
      .mockResolvedValueOnce(Response.json({ cancelled: false, promoted: true, promotedLeaseId: acquired.lease.id }))
      .mockReturnValueOnce(claim.promise)
    if (flow === 'retry') request.mockResolvedValueOnce(Response.json({ message: 'Release delayed' }, { status: 503 }))
    request.mockResolvedValueOnce(Response.json({ releasedLeaseId: acquired.lease.id }))
    const view = render(restoring(true))
    await screen.findByTestId('managed-browser-queue')
    if (flow !== 'online') view.rerender(restoring(false))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Leave queue' })) })
    if (flow !== 'online') await act(async () => { view.rerender(restoring(true)) })
    expect(request).toHaveBeenCalledTimes(3)
    expect(requestPayload(request.mock.calls[2]![1]?.body)).toEqual({
      sessionId: 'shared', controlOwner: 'human', leaseId: acquired.lease.id,
    })
    expect(screen.queryByText('Human in control')).toBeNull()
    expect(screen.queryByTestId('managed-browser-stage')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe(en['managed.connecting'])
    const release = async () => {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Release' })) })
      expect(urlOf(request.mock.calls.at(-1)![0])).toContain('/lease/release')
      expect(requestPayload(request.mock.calls.at(-1)![1]?.body)).toEqual({ sessionId: 'shared', leaseId: acquired.lease.id })
    }
    await release()
    if (flow === 'retry') {
      expect(screen.getByRole('alert').textContent).toContain('Release delayed')
      expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy()
      await release()
    }
    await act(async () => { claim.resolve(Response.json(acquired)) })
    expect(request).toHaveBeenCalledTimes(flow === 'retry' ? 5 : 4)
    expect(FakeWebSocket.instances).toHaveLength(0)
    view.unmount()
  })

  it('reconnects a promoted offline queue card by lease after the catalog moves on', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ ...queueReceipt, queueId: catalogTicket }))
      .mockResolvedValueOnce(Response.json({ cancelled: false, promoted: true, promotedLeaseId: acquired.lease.id }))
      .mockResolvedValueOnce(Response.json(acquired))
    const view = render(restoring(true))
    await screen.findByTestId('managed-browser-queue')
    view.rerender(restoring(false))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Leave queue' })) })
    expect(screen.getByRole('button', { name: 'Release' })).toBeTruthy()
    expect(FakeWebSocket.instances).toHaveLength(0)
    await act(async () => { view.rerender(restoring(true, inLine)) })
    expect(request).toHaveBeenCalledTimes(3)
    expect(requestPayload(request.mock.calls[2]![1]?.body)).toEqual({
      sessionId: 'shared', controlOwner: 'human', leaseId: acquired.lease.id,
    })
    expect(FakeWebSocket.instances).toHaveLength(1)
    view.unmount()
  })

  it.each(['cancel', 'recover', 'together'])('binds the first catalog ticket before %s after an unbound start', async (action) => {
    const first = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (urlOf(input).endsWith('/queue/cancel')) return Response.json({ cancelled: true, promoted: false })
      if (requestPayload(init?.body).queueId === catalogTicket) {
        return Response.json({ ...queueReceipt, queueId: catalogTicket, reused: true, requestedControl: 'agent' })
      }
      return first.promise
    })
    const view = render(restoring(action !== 'together'))
    if (action !== 'together') {
      view.rerender(restoring(false, inLine))
      expect(screen.queryByRole('button', { name: 'Leave queue' })).toBeNull()
      await act(async () => { first.resolve(Response.json({ message: 'Temporary interruption' }, { status: 503 })) })
      expect(screen.getByRole('button', { name: 'Leave queue' })).toBeTruthy()
    }
    await act(async () => {
      if (action === 'cancel') fireEvent.click(screen.getByRole('button', { name: 'Leave queue' }))
      else view.rerender(restoring(true, inLine))
    })
    expect(request).toHaveBeenCalledTimes(action === 'together' ? 1 : 2)
    expect(requestPayload(request.mock.calls.at(-1)![1]?.body)).toMatchObject({ queueId: catalogTicket })
    view.unmount()
  })

  it('displays the current engine failure after a stream disconnect', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect: vi.fn() } as never)
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(acquired))
    const view = render(restoring(true))
    await screen.findByRole('button', { name: 'Release' })
    act(() => { FakeWebSocket.instances[0]?.emitClose() })
    view.rerender(restoring(false))
    expect(screen.getByRole('alert').textContent).toBe(en['managed.engineMissing'])
    expect(screen.getByRole('button', { name: 'Release' })).toBeTruthy()
  })

  it('keeps a late grant releasable without opening a stream while the engine is offline', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const first = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(Response.json({ releasedLeaseId: acquired.lease.id }))
    const view = render(restoring(true))
    view.rerender(restoring(false))
    await act(async () => { first.resolve(Response.json(acquired)) })
    expect(screen.getByRole('alert').textContent).toBe(en['managed.engineMissing'])
    expect(FakeWebSocket.instances).toHaveLength(0)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Release' })) })
    expect(request).toHaveBeenCalledTimes(2)
    expect(requestPayload(request.mock.calls[1]?.[1]?.body)).toEqual({ sessionId: 'shared', leaseId: acquired.lease.id })
  })

  it('keeps cancellation and polling on the same ticket while the engine recovers', async () => {
    const refresh = vi.fn()
    const released = vi.fn()
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(queueReceipt))
      .mockResolvedValueOnce(Response.json({ message: 'Temporary interruption' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ...queueReceipt, position: 1, reused: true }))
      .mockResolvedValueOnce(Response.json({ cancelled: true }))
    const viewer = (available: boolean) => <ManagedBrowserSurface profile={orgProfile} sessionId="shared"
      engineAvailable={available} onReleased={released} onRefreshProfiles={refresh} t={translateEn} />
    vi.useFakeTimers()
    const view = render(viewer(true))
    await act(async () => { await Promise.resolve() })
    view.rerender(viewer(false))
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    expect(fetch).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Leave queue' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(refresh).toHaveBeenCalledOnce()
    await act(async () => { view.rerender(viewer(true)) })
    expect(screen.getByRole('alert').textContent).toBe('Temporary interruption')
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    expect(screen.getByTestId('managed-browser-queue').textContent).toContain('#1')
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Leave queue' })) })
    expect(released).toHaveBeenCalledOnce()
    expect(fetch.mock.calls.slice(1).map(([url, init]) => [urlOf(url).split('/').at(-1), requestPayload(init?.body).queueId]))
      .toEqual([['acquire', 'wait-2'], ['acquire', 'wait-2'], ['cancel', 'wait-2']])
  })

  it.each([200, 409])('keeps the release result after a former connection hands back control with status %s', async (status) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect: vi.fn() } as never)
    const control = Promise.withResolvers<Response>()
    const claim = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(acquired))
      .mockReturnValueOnce(control.promise)
      .mockReturnValueOnce(claim.promise)
      .mockResolvedValueOnce(Response.json({ message: 'Release delayed' }, { status: 503 }))
    render(restoring(true))
    await screen.findByTestId('managed-browser-handoff')
    await waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(1) })
    act(() => { FakeWebSocket.instances[0]!.emitMessage(handshake) })
    fireEvent.click(await screen.findByRole('button', { name: 'Hand back control' }))
    expect(urlOf(request.mock.calls[1]![0])).toContain('/lease/handoff')
    act(() => { FakeWebSocket.instances[0]!.emitClose() })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reconnect' })) })
    expect(screen.queryByTestId('managed-browser-handoff')).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Release' })) })
    expect(screen.getByRole('alert').textContent).toBe('Release delayed')
    await act(async () => {
      control.resolve(Response.json(status === 200
        ? { lease: { ...acquired.lease, controlOwner: 'agent' } } : { message: 'Late failure' }, { status }))
      claim.resolve(Response.json(acquired))
    })
    expect(screen.getByRole('alert').textContent).toBe('Release delayed')
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy()
    expect(request).toHaveBeenCalledTimes(4)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('keeps a second handoff exclusive when the disconnected stream returns a late failure', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const first = Promise.withResolvers<Response>()
    const second = Promise.withResolvers<Response>()
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(acquired))
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(Response.json({ ...acquired, wsPath: '/reconnected' }))
      .mockReturnValueOnce(second.promise)
    vi.stubGlobal('fetch', request)
    render(restoring(true))
    await waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(1) })
    const handBack = () => fireEvent.click(screen.getByRole('button', { name: 'Hand back control' }))
    const original = FakeWebSocket.instances[0]!
    act(() => { original.emitMessage(handshake) })
    handBack()
    act(() => { original.emitClose() })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reconnect' })) })
    await waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(2) })
    act(() => { FakeWebSocket.instances[1]!.emitMessage(handshake) })
    handBack()
    await act(async () => { first.resolve(Response.json({ message: 'Old handoff refused' }, { status: 409 })) })
    expect(screen.queryByText('Old handoff refused')).toBeNull()
    handBack()
    expect(request.mock.calls.map(([url]) => urlOf(url).split('/').at(-1))).toEqual(['acquire', 'handoff', 'acquire', 'handoff'])
    await act(async () => { second.resolve(Response.json({ lease: { ...acquired.lease, controlOwner: 'agent' } })) })
    expect(screen.getByRole('button', { name: 'Take over' })).toBeTruthy()
  })

  it('labels tabs across windows and withholds agent actions for a manual browser', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(acquired)))
    const instruction = { chat: 'Room', busy: false, send: vi.fn(async () => true) }
    render(<ManagedBrowserSurface profile={personalProfile} sessionId="shared" engineAvailable
      instruction={instruction} onReleased={vi.fn()} onRefreshProfiles={vi.fn()} t={translateEn} />)
    await waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(1) })
    const ws = FakeWebSocket.instances[0]!
    const tabs = [
      { window: 1, targetId: 'a', title: 'Order', url: 'https://example.test/a', active: true },
      { window: 2, targetId: 'b', title: 'Order', url: 'https://example.test/b', active: false },
    ]
    act(() => {
      ws.emitMessage(handshake)
      ws.emitMessage({ type: 'tabs', tabs })
    })
    expect(screen.getByText('This browser is for manual use only')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Ask agent' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Hand back control' })).toBeNull()
    expect(screen.getByRole('tab', { selected: true }).textContent).toContain('Window 1')
    const other = screen.getByRole('tab', { selected: false })
    expect(other.textContent).toContain('Window 2')
    fireEvent.click(other)
    expect(JSON.parse(ws.sent[0]!)).toEqual({ type: 'tab.select', targetId: 'b' })
    act(() => { ws.emitMessage({ type: 'tabs', tabs: tabs.slice(0, 1) }) })
    expect(screen.getByRole('tab').textContent).toBe('Order')
    expect(instruction.send).not.toHaveBeenCalled()
  })

  it('announces connection once before the first lease and once while waiting for the stream', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect: vi.fn() } as never)
    const claim = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(claim.promise)
    render(restoring(true))
    await waitFor(() => { expect(request).toHaveBeenCalledOnce() })
    expect(screen.queryAllByText(en['managed.connecting'])).toHaveLength(1)
    expect(screen.queryByText(en['managed.disconnected'])).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull()
    await act(async () => { claim.resolve(Response.json(acquired)) })
    expect(screen.queryAllByText(en['managed.connecting'])).toHaveLength(1)
    expect(screen.queryByText(en['managed.disconnected'])).toBeNull()
  })

  it('keeps a single disconnect announcement alongside a separate stream notice', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect: vi.fn() } as never)
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(acquired))
    render(restoring(true))
    await waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(1) })
    const ws = FakeWebSocket.instances[0]!
    act(() => { ws.emitMessage(handshake); ws.emitMessage({ type: 'notice', message: 'Page blocked' }); ws.emitClose() })
    expect(screen.queryAllByText(en['managed.disconnected'])).toHaveLength(1)
    expect(screen.getByText('Page blocked')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy()
  })

  it.each(['human', 'agent'])('waits for the first authorized state before handing off from %s', async (owner) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const control = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(acquired))
      .mockReturnValueOnce(control.promise)
    render(restoring(true))
    const bar = await screen.findByTestId('managed-browser-handoff')
    await waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(1) })
    const ws = FakeWebSocket.instances[0]!
    const pending = () => {
      expect(screen.queryByRole('button', { name: 'Hand back control' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Take over' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Release' })).toBeTruthy()
      expect(bar.textContent).toContain(en['managed.connecting'])
      expect(request).toHaveBeenCalledOnce()
    }
    pending()
    act(() => {
      ws.emitMessage({ ...handshake, leaseId: 'other' })
      ws.emitMessage({ ...handshake, fencing: 2 })
      ws.emitMessage({ type: 'control', controlOwner: 'agent' })
    })
    pending()
    act(() => { ws.emitMessage({ ...handshake, controlOwner: owner }) })
    const next = owner === 'human' ? 'agent' : 'human'
    fireEvent.click(screen.getByRole('button', { name: owner === 'human' ? 'Hand back control' : 'Take over' }))
    expect(urlOf(request.mock.calls[1]![0])).toContain('/lease/handoff')
    expect(requestPayload(request.mock.calls[1]![1]?.body)).toMatchObject({ controlOwner: next, leaseId: acquired.lease.id })
    await act(async () => { control.resolve(Response.json({ lease: { ...acquired.lease, controlOwner: next } })) })
    expect(screen.getByRole('button', { name: owner === 'human' ? 'Take over' : 'Hand back control' })).toBeTruthy()
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('can release before the first state and needs a new handshake on reconnect', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect: vi.fn() } as never)
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(acquired))
      .mockResolvedValueOnce(Response.json({ ...acquired, wsPath: '/retry' }))
      .mockResolvedValueOnce(Response.json({ releasedLeaseId: acquired.lease.id }))
    const done = vi.fn()
    render(<ManagedBrowserSurface profile={orgProfile} sessionId="shared"
      engineAvailable onReleased={done} onRefreshProfiles={vi.fn()} t={translateEn} />)
    await screen.findByTestId('managed-browser-handoff')
    await waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(1) })
    const old = FakeWebSocket.instances[0]!
    act(() => { old.emitMessage(handshake) })
    expect(screen.getByRole('button', { name: 'Hand back control' })).toBeTruthy()
    act(() => { old.emitClose() })
    expect(screen.queryAllByText(en['managed.disconnected'])).toHaveLength(1)
    expect(screen.queryByText(en['managed.connecting'])).toBeNull()
    expect(screen.queryByRole('button', { name: 'Hand back control' })).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reconnect' })) })
    await waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(2) })
    act(() => { old.emitMessage(handshake) })
    expect(screen.queryByRole('button', { name: 'Hand back control' })).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Release' })) })
    expect(urlOf(request.mock.calls[2]![0])).toContain('/lease/release')
    expect(done).toHaveBeenCalledOnce()
  })

  it.each(['stay', 'page', 'disconnect', 'unmount', 'round-trip', 'takeover', 'echo', 'repeat', 'regrant', 'wrong-lease', 'wrong-owner', 'wrong-generation', 'duplicate-state'])('sends only to the same live target after handoff on %s', async (change) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect: vi.fn() } as never)
    const control = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(acquired))
      .mockReturnValueOnce(control.promise)
    const send = vi.fn(async () => true)
    const editor = { read: () => undefined, write: vi.fn() }
    const ui = render(<ManagedBrowserSurface profile={orgProfile} sessionId="shared" engineAvailable
      instruction={{ chat:'Room', busy:false, send, editor }} onReleased={vi.fn()} onRefreshProfiles={vi.fn()} t={translateEn} />)
    await screen.findByTestId('managed-browser-handoff')
    await waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(1) })
    const ws = FakeWebSocket.instances[0]!
    act(() => { ws.emitMessage(handshake) })
    await screen.findByRole('button', { name: 'Hand back control' })
    const show = (url: string) => {
      ws.emitMessage({ type: 'tabs', tabs: [{ targetId: 'target1', title: 'East', url, active: true }] })
    }
    act(() => { show('https://example.org/east') })
    fireEvent.click(screen.getByText('Ask agent'))
    fireEvent.change(screen.getByLabelText('Browser instructions'), { target: { value: 'Compare' } })
    fireEvent.click(screen.getByText('Return control and send'))
    expect(urlOf(request.mock.calls[1]![0])).toContain('/lease/handoff')
    expect(send).not.toHaveBeenCalled()
    if (change === 'duplicate-state') act(() => { ws.emitMessage(handshake) })
    if (change === 'round-trip') act(() => {
      show('https://example.org/west')
      show('https://example.org/east')
    })
    if (change === 'repeat') act(() => { show('https://example.org/east') })
    if (change === 'takeover' || change === 'echo' || change === 'regrant') act(() => {
      ws.emitMessage({ type: 'control', controlOwner: 'agent' })
      if (change !== 'echo') ws.emitMessage({ type: 'control', controlOwner: 'human', handoffReason: 'Manual takeover' })
      if (change === 'regrant') ws.emitMessage({ type: 'control', controlOwner: 'agent', handoffReason: 'Another grant' })
    })
    if (change === 'page') act(() => { show('https://example.org/west') })
    if (change === 'disconnect') act(() => { ws.emitClose() })
    if (change === 'unmount') ui.unmount()
    await act(async () => {
      control.resolve(Response.json({ lease: {
        ...acquired.lease,
        fencing: change === 'wrong-generation' ? 2 : 1,
        id: change === 'wrong-lease' ? 'other' : acquired.lease.id,
        controlOwner: change === 'wrong-owner' ? 'human' : 'agent',
      } }))
    })
    if (change === 'takeover') {
      expect(screen.getByTestId('managed-browser-handoff').textContent).toContain('Manual takeover')
      expect(screen.getByRole('button', { name: 'Return control and send' })).toBeTruthy()
    }
    if (change === 'regrant') expect(screen.getByTestId('managed-browser-handoff').textContent).toContain('Another grant')
    if (change === 'stay' || change === 'echo' || change === 'repeat' || change === 'duplicate-state') {
      expect(send).toHaveBeenCalledOnce()
      expect(send).toHaveBeenCalledWith(expect.stringContaining('Compare'), 'browser.' + orgProfile.id + '.' + acquired.lease.id + '.target1')
      expect(editor.write).toHaveBeenLastCalledWith(expect.any(String), undefined)
    } else {
      expect(send).not.toHaveBeenCalled()
      expect(editor.write).toHaveBeenLastCalledWith(expect.any(String), { text:'Compare', scope:'browser' })
      if (change === 'takeover' || change === 'round-trip' || change === 'regrant' || change.startsWith('wrong-')) {
        expect(screen.getByRole('alert').textContent).toBe('Instruction not sent. Check the page and who has control before trying again.')
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
        if (change !== 'round-trip' && change !== 'regrant') {
          expect(screen.getByRole('button', { name: 'Hand back control' })).toBeTruthy()
        } else {
          expect(screen.getByRole('button', { name: 'Take over' })).toBeTruthy()
        }
      }
    }
  })

  it.each(['before', 'after'])('can reconnect the original lease when release fails %s a delayed claim', async (order) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect: vi.fn() } as never)
    const claim = Promise.withResolvers<Response>()
    const release = Promise.withResolvers<Response>()
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(acquired))
      .mockReturnValueOnce(claim.promise)
      .mockReturnValueOnce(release.promise)
      .mockResolvedValueOnce(Response.json({ ...acquired, wsPath: '/recovered' }))
    render(restoring(true))
    await screen.findByRole('button', { name: 'Release' })
    await waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(1) })
    act(() => { FakeWebSocket.instances[0]!.emitClose() })
    const reconnect = () => fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    await act(async () => { reconnect() })
    expect(request).toHaveBeenCalledTimes(2)
    const connecting = screen.getByTestId('managed-browser-connecting')
    expect(screen.getByRole('status').textContent).toBe(en['managed.connecting'])
    expect(screen.queryByTestId('managed-browser-handoff')).toBeNull()
    expect(screen.queryByTestId('managed-browser-stage')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull()
    expect(connecting.contains(screen.getByRole('button', { name: 'Release' }))).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Release' }))
    expect(urlOf(request.mock.calls[2]![0])).toContain('/lease/release')
    const late = async () => { await act(async () => { claim.resolve(Response.json(acquired)) }) }
    if (order === 'after') await late()
    await act(async () => { release.resolve(Response.json({ message: 'Release delayed' }, { status: 503 })) })
    if (order === 'before') await late()
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('Release delayed')
    await act(async () => { reconnect() })
    expect(request.mock.calls.slice(1).map(([, init]) => requestPayload(init?.body))).toEqual([
      { sessionId: 'shared', controlOwner: 'human', leaseId: acquired.lease.id },
      { sessionId: 'shared', leaseId: acquired.lease.id },
      { sessionId: 'shared', controlOwner: 'human', leaseId: acquired.lease.id },
    ])
    await waitFor(() => { expect(FakeWebSocket.instances).toHaveLength(2) })
    expect(FakeWebSocket.instances[1]!.url).toMatch(/\/recovered$/u)
  })

  it.each([200, 409])('reconnects only the displayed lease after a failed release and stream loss with status %s', async (status) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ clearRect: vi.fn() } as never)
    const release = Promise.withResolvers<Response>()
    const released = vi.fn()
    const held = { status: 'acquired', lease: { id: '22222222-2222-4222-8222-222222222222', controlOwner: 'human' }, wsPath: '/ws' }
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(held))
      .mockReturnValueOnce(release.promise)
      .mockResolvedValueOnce(Response.json(status === 409 ? { message: 'Lease changed' } : { ...held, wsPath: '/new' }, { status }))
    const viewer = (available: boolean) => <ManagedBrowserSurface profile={orgProfile} sessionId="shared"
      engineAvailable={available} onReleased={released} onRefreshProfiles={vi.fn()} t={translateZh} />
    const view = render(viewer(true))
    fireEvent.click(await screen.findByRole('button', { name: '释放占用' }))
    act(() => { FakeWebSocket.instances[0]?.emitClose() })
    view.rerender(viewer(false))
    view.rerender(viewer(true))
    await act(async () => { release.resolve(Response.json({ message: 'Release interrupted' }, { status: 503 })) })
    expect(screen.getByRole('status').textContent).toContain('Release interrupted')
    expect(fetch).toHaveBeenCalledTimes(2)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新连接' })) })
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(requestPayload(fetch.mock.calls[2]?.[1]?.body)).toEqual({ sessionId: 'shared', controlOwner: 'human', leaseId: held.lease.id })
    expect(released).toHaveBeenCalledTimes(status === 409 ? 1 : 0)
    expect(FakeWebSocket.instances).toHaveLength(status === 409 ? 1 : 2)
    if (status === 200) expect(FakeWebSocket.instances[1]?.url).toMatch(/\/new$/u)
  })

  it.each(['release', 'cancel', 'promoted', 'failed'])('keeps the next identity and its wait after late %s', async (outcome) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const finish = Promise.withResolvers<Response>()
    const departures: string[] = []
    const requests: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlOf(input)
      if (url.includes('browser-profiles?')) {
        return Response.json({ items: [orgProfile, personalProfile], engineAvailable: true })
      }
      if (url.endsWith('/lease/acquire')) {
        const first = url.includes(orgProfile.id)
        requests.push(first ? 'first' : 'next')
        if (first && outcome === 'release') {
          return Response.json({ status: 'acquired', lease: { id: 'first', controlOwner: 'human' }, wsPath: '/ws' })
        }
        return Response.json({ ...queueReceipt, queueId: first ? 'first' : 'next' })
      }
      const body = requestPayload(init?.body) as { queueId?: string; leaseId?: string }
      departures.push(body.queueId ?? body.leaseId ?? 'unknown')
      return finish.promise
    })
    mountBody()
    const select = await screen.findByLabelText<HTMLSelectElement>('浏览身份')
    fireEvent.change(select, { target: { value: orgProfile.id } })
    fireEvent.click(await screen.findByRole('button', { name: outcome === 'release' ? '释放占用' : '取消排队' }))
    fireEvent.change(select, { target: { value: personalProfile.id } })
    await screen.findByTestId('managed-browser-queue')
    await act(async () => {
      if (outcome === 'failed') finish.reject(new Error('offline'))
      else finish.resolve(Response.json({ cancelled: outcome === 'cancel', promoted: outcome === 'promoted', releasedLeaseId: 'first' }))
    })
    expect(select.value).toBe(personalProfile.id)
    expect(screen.getByTestId('managed-browser-queue')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(requests).toEqual(['first', 'next'])
    expect(departures).toEqual(['first'])
  })

  it.each([true, undefined])('preserves a manual wait with reused=%s when this viewer closes', async (reused) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ ...queueReceipt, reused }))
    const { view } = renderQueue()
    await screen.findByTestId('managed-browser-queue')
    view.unmount()
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('retains ownership of a manual wait when polling the same ticket', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(queueReceipt))
      .mockResolvedValueOnce(Response.json({ ...queueReceipt, reused: true }))
      .mockResolvedValueOnce(Response.json({ cancelled: true }))
    vi.useFakeTimers()
    const { view } = renderQueue()
    await act(async () => { await Promise.resolve() })
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    view.unmount()
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(urlOf(fetch.mock.calls[2]![0])).toContain('/queue/cancel')
    expect(fetch.mock.calls[2]?.[1]?.body).toContain('"queueId":"wait-2"')
  })

  it('reports an unavailable clipboard and never shows a previous copy as the latest result', async () => {
    const write = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('private clipboard failure'))
    const saved = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    try {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
      render(<ManagedProfileModal modal={{ kind: 'inspect', profile: orgProfile }} t={translateEn} onClose={vi.fn()} onChanged={vi.fn()} />)
      const button = screen.getByRole('button', { name: 'Copy Fingerprint JSON' })
      await act(async () => { fireEvent.click(button) })
      expect(button.textContent).toBe('Copy failed. Retry')
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } })
      await act(async () => { fireEvent.click(button) })
      expect(button.textContent).toBe('Copied plaintext fingerprint JSON')
      await act(async () => { fireEvent.click(button) })
      expect(button.textContent).toBe('Copy failed. Retry')
      expect(document.body.textContent).not.toContain('private clipboard failure')
      expect(write).toHaveBeenCalledTimes(2)
    } finally {
      if (saved) Object.defineProperty(navigator, 'clipboard', saved)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it.each(['queued', 'acquired', 'failed'])('handles a late %s reply after switching identities without releasing a shared lease', async (outcome) => {
    const request = Promise.withResolvers<Response>()
    const fetch = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(request.promise).mockResolvedValueOnce(Response.json({ cancelled: true }))
    const { view } = renderQueue()
    expect(screen.queryByRole('button', { name: '释放占用' })).toBeNull()
    view.unmount()
    await act(async () => {
      if (outcome === 'failed') request.reject(new Error('offline'))
      else request.resolve(Response.json({ ...queueReceipt, status: outcome }))
      await Promise.resolve()
    })
    expect(fetch).toHaveBeenCalledTimes(outcome === 'queued' ? 2 : 1)
    if (outcome === 'queued') expect(fetch.mock.calls[1]?.[1]?.body).toContain('"queueId":"wait-2"')
  })

  it('offers temporary browsing without a saved login and starts only on selection', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ items: [], temporaryAvailable: true, engineAvailable: true }))
      .mockResolvedValueOnce(Response.json({ message: 'Example launch failure' }, { status: 503 }))
    mountBody()
    const select = await screen.findByLabelText<HTMLSelectElement>('浏览身份')
    expect(select.value).toBe('')
    expect(screen.getByText('临时浏览器（释放后清空）')).toBeTruthy()
    expect(fetch).toHaveBeenCalledOnce()
    fireEvent.change(select, { target: { value: 'temporary' } })
    await screen.findByText('Example launch failure')
    expect(urlOf(fetch.mock.calls[1]![0])).toContain('/temporary/lease/acquire')
    expect(screen.queryByText('明文指纹')).toBeNull()
  })

  it('follows a temporary lease only after accepting the instruction in the owning chat', async () => {
    const send = vi.fn<NonNullable<BrowserBodyProps['sendBrowserTask']>>().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ items: [], temporaryAvailable: true, engineAvailable: true }))
      .mockResolvedValueOnce(Response.json({ items: [orgProfile,
        { ...orgProfile, id: 'temporary', scope: 'temporary', callerHoldsLease: true }],
      temporaryAvailable: true, engineAvailable: true }))
      .mockResolvedValueOnce(Response.json({ message: 'Temporary unavailable' }, { status: 503 }))
    mountBody(send)
    fireEvent.click(await screen.findByText(zh['task.ask']))
    expect(screen.getByText('当前核验')).toBeTruthy()
    fireEvent.change(screen.getByLabelText(zh['task.instruction']), { target: { value: 'Compare' } })
    fireEvent.click(screen.getByText(zh['task.send']))
    expect(await screen.findByText(zh['task.failed'])).toBeTruthy()
    expect(fetch).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByText(zh['task.send']))
    await screen.findByText('Temporary unavailable')
    expect(send.mock.calls).toEqual(Array(2).fill([zh['task.blankPrompt'] + ' ' + zh['task.browserPrompt'] + '\nCompare',
      'browser.temporary.new.new']))
    expect(urlOf(fetch.mock.calls[2]![0])).toContain('/temporary/lease/acquire')
    expect(screen.getByLabelText<HTMLSelectElement>('浏览身份').value).toBe('temporary')
  })

  it('leaves a live local preview in place while the conversation starts a browser call', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ items: [], temporaryAvailable: true, engineAvailable: true }))
    const body = mountBody()
    await screen.findByLabelText('浏览身份')
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'example.org/local' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => { expect(body.container.querySelector('iframe')).toBeTruthy() })
    await act(async () => { body.startBrowserCall() })
    expect(body.container.querySelector('iframe')?.getAttribute('src')).toBe('https://example.org/local')
    expect(fetch.mock.calls.every(([url]) => urlOf(url).includes('browser-profiles?'))).toBe(true)
  })

  it('polls once per interval, never overlaps reads and preserves a human-controlled profile over a new wait', async () => {
    const next = Promise.withResolvers<Response>()
    const held = { ...orgProfile, callerHoldsLease: true }
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ items: [held], engineAvailable: false }))
      .mockReturnValueOnce(next.promise)
      .mockResolvedValueOnce(Response.json({ items: [held, { ...personalProfile, callerQueuePosition: 2,
        callerAgentQueueId: queueReceipt.queueId }], engineAvailable: false }))
    const body = mountBody()
    const select = await screen.findByLabelText<HTMLSelectElement>('浏览身份')
    expect(select.value).toBe(orgProfile.id)
    vi.useFakeTimers()
    body.startBrowserCall()
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    expect(fetch).toHaveBeenCalledTimes(2)
    await act(async () => { next.resolve(Response.json({ items: [held], engineAvailable: false })) })
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(select.value).toBe(orgProfile.id)
    body.unmount()
    await vi.advanceTimersByTimeAsync(4_000)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it.each([true, false])('keeps an unconfirmed draft after a rejected send or a negative receipt (returned=%s)', async (human) => {
    const giveControl = vi.fn(async () => true)
    const view = { profile: orgProfile.id, lease: orgProfile.activeLease!, giveControl, isCurrent: () => true,
      tab: { title: 'East', url: 'https://example.org/east', targetId: 'target1' } }
    const completion = Promise.withResolvers<boolean>()
    const send = vi.fn<() => Promise<boolean>>().mockReturnValueOnce(completion.promise).mockRejectedValueOnce(new Error('offline'))
    render(<BrowserInstruction t={translateEn} chat={undefined} busy={false} send={send}
      {...(human ? { view } : { unknown: true })} />)
    fireEvent.click(screen.getByText(en['task.ask']))
    expect(screen.getByText(en['task.current'])).toBeTruthy()
    if (!human) expect(screen.getByText(en['task.unknown'])).toBeTruthy()
    const field = screen.getByLabelText(en['task.instruction'])
    fireEvent.change(field, { target: { value: 'Inspect' } })
    if (human) {
      fireEvent.click(screen.getByText(en['task.check']))
      expect(field).toHaveProperty('value', 'Inspect\n' + en['task.checkText'])
    }
    fireEvent.keyDown(field, { key: 'Enter' })
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true, metaKey: true })
    expect(send).not.toHaveBeenCalled()
    await act(async () => { fireEvent.keyDown(field, { key: 'Enter', metaKey: true }) })
    expect(send).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: en['task.close'] }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    await act(async () => { completion.resolve(false) })
    const failure = en[human ? 'task.returnedUnsent' : 'task.failed']
    expect(screen.getByRole('alert').textContent).toBe(failure)
    await act(async () => { fireEvent.click(screen.getByText(en[human ? 'task.returnSend' : 'task.send'])) })
    expect(screen.getByRole('alert').textContent).toBe(failure)
    expect(send).toHaveBeenCalledTimes(2)
    expect(giveControl).toHaveBeenCalledTimes(human ? 2 : 0)
  })

  it('keeps the next wait when the previous stream closes during the same catalog update', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const prior = { ...orgProfile, callerHoldsLease: true }
    const wait = { ...personalProfile, callerAgentQueueId: queueReceipt.queueId, callerQueuePosition: 2 }
    const update = Promise.withResolvers<Response>()
    let switching = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = urlOf(input)
      if (url.includes('browser-profiles?')) {
        return switching ? update.promise : Response.json({ items: [prior], engineAvailable: true })
      }
      if (url.includes(personalProfile.id)) return Response.json({ ...queueReceipt, requestedControl: 'agent' })
      return Response.json(acquired)
    })
    const body = mountBody()
    await screen.findByRole('button', { name: '释放占用' })
    const previous = FakeWebSocket.instances[0]!
    switching = true
    body.startBrowserCall()
    await act(async () => {
      update.resolve(Response.json({ items: [orgProfile, wait], engineAvailable: true }))
      // Flush the catalog read while React is still batching the two selection changes.
      await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      previous.onclose!(new CloseEvent('close', { reason: 'lease-changed' }))
    })
    await screen.findByTestId('managed-browser-queue')
    expect(screen.getByLabelText<HTMLSelectElement>('浏览身份').value).toBe(personalProfile.id)
  })

  it('keeps the draft when the live page already changed before submission', async () => {
    const giveControl = vi.fn()
    const send = vi.fn()
    render(<BrowserInstruction t={translateEn} chat="Room" busy={false} send={send} view={{
      profile: orgProfile.id, lease: orgProfile.activeLease!, giveControl, isCurrent: () => false,
      tab: { title: 'East', url: 'https://example.org/east', targetId: 'target1' },
    }} />)
    fireEvent.click(screen.getByText('Ask agent'))
    const text = screen.getByLabelText('Browser instructions') as HTMLTextAreaElement
    fireEvent.change(text, { target: { value: 'Compare' } })
    fireEvent.click(screen.getByText('Return control and send'))
    expect((await screen.findByRole('alert')).textContent).toContain('Instruction not sent')
    expect(text.value).toBe('Compare')
    expect(giveControl).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('keeps a failed handback in the dialog and sends the selected tab once after explicit return', async () => {
    const send = vi.fn().mockResolvedValue(true)
    const giveControl = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const view = {
      profile: orgProfile.id, lease: orgProfile.activeLease!, giveControl, isCurrent: () => true,
      tab: { title: 'East', url: 'https://example.org/east', targetId: 'target1' },
    }
    const props = { t: translateZh, chat: '核验', identity: orgProfile.displayName, busy: false, send }
    render(<BrowserInstruction {...props} view={view} />)
    fireEvent.click(screen.getByText('让智能体操作'))
    expect(screen.getByText('核验')).toBeTruthy()
    expect(screen.getByText('East')).toBeTruthy()
    expect(screen.getByRole('tab', { name: '整个浏览器' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByText('仅当前页面'))
    fireEvent.click(screen.getByText('总结本页'))
    expect(giveControl).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('交还控制权并发送'))
    await screen.findByText(zh['task.returnFailed'])
    expect(send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('交还控制权并发送'))
    await waitFor(() => { expect(send).toHaveBeenCalledOnce() })
    expect(send).toHaveBeenCalledWith(zh['task.selectedPrompt'] + ' ' + zh['task.pagePrompt'] + '\n' + zh['task.summaryText'], 'page.' + orgProfile.id + '.l-other.target1')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('can recover a pending draft after reconnecting without sending or storing it after dismissal', () => {
    const send = vi.fn()
    type Draft = { text: string; scope: 'browser' | 'page' }
    let memo: { key: string; draft: Draft } | undefined
    const editor = {
      read: (key: string) => memo?.key === key ? memo.draft : undefined,
      write: (key: string, draft: Draft | undefined) => { memo = draft ? { key, draft } : undefined },
    }
    const props = { t: translateEn, chat: 'Room', busy: false, send, editor }
    const first = render(<BrowserInstruction {...props} />)
    fireEvent.click(screen.getByText('Ask agent'))
    fireEvent.click(screen.getByText('Current page only'))
    fireEvent.change(screen.getByLabelText('Browser instructions'), { target: { value: 'Compare' } })
    first.unmount()
    const other = render(<BrowserInstruction {...props} preview="https://example.org/east" />)
    expect(screen.queryByRole('dialog')).toBeNull()
    other.unmount()
    render(<BrowserInstruction {...props} />)
    expect(screen.getByDisplayValue('Compare')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Current page only' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByText('Cancel'))
    expect(memo).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
  })

  it('blocks stale pages and explains the temporary browser in the English queue dialog', async () => {
    const send = vi.fn().mockResolvedValue(true)
    const props = { t: translateEn, chat: 'Review', busy: true, send }
    const address = 'https://example.org/one'
    const body = render(<BrowserInstruction {...props} preview={address} />)
    fireEvent.click(screen.getByText('Ask agent'))
    expect(screen.getByText(en['task.reopen'])).toBeTruthy()
    const field = screen.getByLabelText('Browser instructions')
    fireEvent.change(field, { target: { value: 'Compare' } })
    body.rerender(<BrowserInstruction {...props} preview="https://example.org/two" />)
    expect(screen.getByRole('alert').textContent).toBe(en['task.changed'])
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true })
    expect(send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Cancel'))
    fireEvent.click(screen.getByText('Ask agent'))
    fireEvent.click(screen.getByText('Queue in chat'))
    await waitFor(() => { expect(send).toHaveBeenCalledWith(expect.stringContaining(en['task.browserPrompt']), 'browser.temporary.new.new') })
  })

  it('follows a new browser after a turn but keeps a manually selected local preview', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ items: [], temporaryAvailable: true, engineAvailable: true }))
      .mockResolvedValueOnce(Response.json({ items: [{ ...orgProfile, callerQueuePosition: 2 }], engineAvailable: true }))
      .mockResolvedValueOnce(Response.json({ ...queueReceipt, requestedControl: 'agent' }))
      .mockResolvedValueOnce(Response.json({ items: [{ ...personalProfile, callerHoldsLease: true }], engineAvailable: true }))
    const view = mountBody()
    const select = await screen.findByLabelText<HTMLSelectElement>('浏览身份')
    expect(select.value).toBe('')
    view.completeTurn()
    await screen.findByTestId('managed-browser-queue')
    expect(select.value).toBe(orgProfile.id)
    fireEvent.change(select, { target: { value: '' } })
    view.completeTurn()
    await screen.findByText(personalProfile.displayName)
    expect(select.value).toBe('')
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('follows a uniquely identified agent wait during a call and attaches only to that queue entry', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ items: [orgProfile], engineAvailable: true }))
      .mockResolvedValueOnce(Response.json({ engineAvailable: true, items: [
        { ...personalProfile, callerHoldsLease: true },
        { ...orgProfile, callerQueuePosition: 2, callerAgentQueueId: queueReceipt.queueId },
      ] }))
      .mockResolvedValueOnce(Response.json({ ...queueReceipt, requestedControl: 'agent' }))
    const view = mountBody()
    const select = await screen.findByLabelText<HTMLSelectElement>('浏览身份')
    expect(select.value).toBe('')
    view.startBrowserCall()
    await screen.findByTestId('managed-browser-queue')
    expect(select.value).toBe(orgProfile.id)
    expect(fetch.mock.calls[2]?.[1]?.body).toContain('"queueId":"wait-2"')
    view.unmount()
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('reconnects a blank sidebar to the single wait held by its conversation', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ items: [{ ...orgProfile, callerQueuePosition: 2 }], engineAvailable: true }))
      .mockResolvedValueOnce(Response.json({ ...queueReceipt, requestedControl: 'agent' }))
    const view = mountBody()
    await screen.findByTestId('managed-browser-queue')
    expect(screen.getByLabelText<HTMLSelectElement>('浏览身份').value).toBe(orgProfile.id)
    view.unmount()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('leaves the agent in line when the viewer closes the sidebar', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ ...queueReceipt, requestedControl: 'agent' }))
    const { view } = renderQueue()
    await screen.findByTestId('managed-browser-queue')
    view.unmount()
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('refreshes the identity list if switching away cannot cancel a queued slot', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(queueReceipt)).mockRejectedValueOnce(new Error('offline'))
    const { view, refresh } = renderQueue()
    await screen.findByTestId('managed-browser-queue')
    view.unmount()
    await waitFor(() => { expect(refresh).toHaveBeenCalledOnce() })
  })

  it('retains the wait after a poll error and reconnects once if promotion overtakes cancellation', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const poll = Promise.withResolvers<Response>()
    const cancel = Promise.withResolvers<Response>()
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(queueReceipt))
      .mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(poll.promise)
      .mockReturnValueOnce(cancel.promise)
      .mockResolvedValueOnce(Response.json({ status: 'acquired', lease: { id: 'promoted', controlOwner: 'human' }, wsPath: '/ws' }))
    vi.useFakeTimers()
    let released: ReturnType<typeof vi.fn> | undefined
    await act(async () => { released = renderQueue().released })
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    expect(screen.getByRole('alert').textContent).toContain('offline')
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    const button = screen.getByRole('button', { name: '取消排队' })
    fireEvent.click(button)
    fireEvent.click(button)
    await act(async () => {
      poll.resolve(Response.json(queueReceipt))
      await vi.advanceTimersByTimeAsync(4_000)
    })
    expect(fetch).toHaveBeenCalledTimes(4)
    await act(async () => { cancel.resolve(Response.json({ cancelled: false, promoted: true })) })
    expect(screen.getByTestId('managed-browser-stage')).toBeTruthy()
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(released).not.toHaveBeenCalled()
  })

  it('streams interactive frames, tabs, navigation, mouse/wheel/key/IME/paste, handoff, and release', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    let handoffFail = false
    let releaseFail = false
    const drawImage = vi.fn()
    const clearRect = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage, clearRect } as never)

    class FakeImage {
      width = 800
      height = 600
      onload: (() => void) | null = null
      set src(_v: string) { this.onload?.() }
    }
    vi.stubGlobal('Image', FakeImage)

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = urlOf(input)
      if (url.startsWith('/account/api/browser-profiles?')) {
        return new Response(JSON.stringify({
          items: [orgProfile, personalProfile],
          engineAvailable: true,
          canCreatePersonal: true,
        }), { status: 200 })
      }
      if (url.includes('/lease/acquire')) {
        return new Response(JSON.stringify({
          status: 'acquired',
          lease: { id: 'l-1', fencing: 1, holderKind: 'session', actorUsername: 'alice', controlOwner: 'human', handoffReason: null },
          reused: false,
          streamTicket: 'tkt',
          wsPath: '/api/browser-profiles/ws?ticket=tkt',
        }), { status: 200 })
      }
      if (url.includes('/lease/handoff')) {
        if (handoffFail) return new Response(JSON.stringify({ message: 'handoff-err' }), { status: 409 })
        return new Response(JSON.stringify({
          lease: { id: 'l-1', fencing: 1, holderKind: 'session', actorUsername: 'alice', controlOwner: 'agent', handoffReason: 'auto' },
        }), { status: 200 })
      }
      if (url.includes('/lease/release')) {
        if (releaseFail) return new Response('err', { status: 500 })
        return new Response(JSON.stringify({ releasedLeaseId: 'l-1' }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })

    mountBody()
    const select = await screen.findByLabelText('浏览身份')
    fireEvent.change(select, { target: { value: orgProfile.id } })
    await screen.findByTestId('managed-browser-handoff')
    await waitFor(() => { expect(FakeWebSocket.instances.length).toBeGreaterThan(0) })

    const ws = FakeWebSocket.instances[0]!
    expect(ws.url).toContain('/api/browser-profiles/ws?ticket=tkt')

    act(() => { ws.emitMessage({ type: 'state', leaseId: 'l-1', fencing: 1, controlOwner: 'human' }) })
    // Deliver single-tab strip first so the 1-tab non-closable render state is verified
    act(() => {
      ws.emitMessage({
        type: 'tabs',
        tabs: [{ targetId: 't0', title: 'Blank', url: '', active: true }],
      })
    })
    expect(screen.queryByLabelText('关闭标签页')).toBeNull()

    // Deliver frames (changed + identical dimensions + implicit image dims), multi tabs, control, notice, unknown, malformed JSON
    act(() => {
      ws.emitMessage({ type: 'frame', data: 'abc', width: 640, height: 480 })
      ws.emitMessage({ type: 'frame', data: 'abc2', width: 640, height: 480 })
      ws.emitMessage({ type: 'frame', data: 'def' })
      ws.emitMessage({
        type: 'tabs',
        tabs: [
          { targetId: 't1', title: 'Google', url: 'https://google.com', active: true },
          { targetId: 't2', title: '', url: '', active: false },
        ],
      })
      ws.emitMessage({ type: 'control', controlOwner: 'agent', handoffReason: 'running' })
      ws.emitMessage({ type: 'control', controlOwner: 'human' })
      ws.emitMessage({ type: 'notice', message: 'Blocked URL' })
      ws.emitMessage({ type: 'ping' })
      ws.emitMessage('not-json{{{')
    })
    expect(drawImage).toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toContain('Blocked URL')

    // Tab strip interactions
    const tabElems = screen.getAllByRole('tab')
    fireEvent.click(tabElems[1]!)
    fireEvent.click(screen.getAllByLabelText('关闭标签页')[0]!)
    fireEvent.click(screen.getByLabelText('新建标签页'))

    // Toolbar navigation (both with and without scheme, plus empty)
    const addr = screen.getByLabelText('输入 HTTP(S) 地址')
    fireEvent.change(addr, { target: { value: 'example.com' } })
    fireEvent.submit(addr.closest('form')!)
    fireEvent.change(addr, { target: { value: 'https://docs.google.com' } })
    fireEvent.submit(addr.closest('form')!)
    fireEvent.change(addr, { target: { value: '   ' } })
    fireEvent.submit(addr.closest('form')!)
    fireEvent.click(screen.getByLabelText('后退'))
    fireEvent.click(screen.getByLabelText('前进'))
    fireEvent.click(screen.getByLabelText('刷新'))

    // Canvas mouse, wheel, keyboard, Cmd+V passthrough, IME composition, paste, context menu
    const canvas = screen.getByTestId('managed-browser-stage').querySelector('canvas')!
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300, x: 0, y: 0, toJSON: () => ({}),
    })
    fireEvent.mouseDown(canvas, { button: 0, clientX: 100, clientY: 50 })
    fireEvent.mouseDown(canvas, { button: 1, clientX: 100, clientY: 50 })
    fireEvent.mouseDown(canvas, { button: 2, clientX: 100, clientY: 50 })
    fireEvent.mouseMove(canvas, { buttons: 0, clientX: 120, clientY: 60 })
    fireEvent.mouseMove(canvas, { buttons: 0, clientX: 122, clientY: 61 })
    fireEvent.mouseMove(canvas, { buttons: 1, clientX: 120, clientY: 60 })
    fireEvent.mouseUp(canvas, { button: 0, clientX: 120, clientY: 60 })
    // Zero-size rect fallback
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}),
    })
    fireEvent.mouseDown(canvas, { button: 0, clientX: 10, clientY: 10 })
    fireEvent.wheel(canvas, { clientX: 10, clientY: 10, deltaX: 0, deltaY: 120 })
    fireEvent.keyDown(canvas, { key: 'a', code: 'KeyA', keyCode: 65 })
    fireEvent.keyUp(canvas, { key: 'a', code: 'KeyA', keyCode: 65 })
    fireEvent.keyDown(canvas, { key: 'Enter', code: 'Enter', keyCode: 13 })
    fireEvent.keyDown(canvas, { key: 'Backspace', code: 'Backspace', keyCode: 8, altKey: true, shiftKey: true })
    fireEvent.keyDown(canvas, { key: 'v', metaKey: true, keyCode: 86 })
    fireEvent.keyDown(canvas, { key: 'c', ctrlKey: true, keyCode: 67 })
    fireEvent.keyDown(canvas, { key: 'a', metaKey: true, keyCode: 65 })
    fireEvent.keyDown(canvas, { key: 'Escape', code: 'Escape', keyCode: 0 })
    fireEvent.compositionEnd(canvas, { data: '你好' })
    fireEvent.compositionEnd(canvas, { data: '' })
    fireEvent.paste(canvas, { clipboardData: { getData: () => 'pasted text' } })
    fireEvent.paste(canvas, { clipboardData: { getData: () => '' } })
    fireEvent.contextMenu(canvas)

    // Handoff error then success, then takeOver
    handoffFail = true
    fireEvent.click(screen.getByRole('button', { name: '交还控制权' }))
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('handoff-err') })

    handoffFail = false
    fireEvent.click(screen.getByRole('button', { name: '交还控制权' }))
    const takeOver = await screen.findByRole('button', { name: '人工接管' })
    fireEvent.click(takeOver)
    fireEvent.click(takeOver)

    // Socket close notification + sendCmd when closed
    act(() => {
      ws.emitClose()
      ws.emitMessage({ type: 'notice', message: 'late message' })
    })
    expect(screen.queryByText('late message')).toBeNull()
    expect(clearRect).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByLabelText('刷新'))

    expect(ws.sent.some(command => (JSON.parse(command) as { type: string }).type === 'handoff')).toBe(false)
    releaseFail = true
    fireEvent.click(screen.getByRole('button', { name: '释放占用' }))
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('500') })
    expect(screen.getByTestId('managed-browser-stage')).toBeTruthy()
    releaseFail = false
    fireEvent.click(screen.getByRole('button', { name: '释放占用' }))
    await waitFor(() => { expect(screen.queryByTestId('managed-browser-stage')).toBeNull() })
  })

  it('creates, inspects, copies, edits, resets, and deletes personal browser profiles with plaintext fingerprints', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    const creations: unknown[] = []
    const patches: string[] = []
    let failMutation = false
    let dropPersonalFromCatalog = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = urlOf(input)
      const method = init?.method ?? 'GET'
      if (url.startsWith('/account/api/browser-profiles?')) {
        return new Response(JSON.stringify({
          items: dropPersonalFromCatalog ? [orgProfile] : [orgProfile, personalProfile],
          engineAvailable: true,
          canCreatePersonal: true,
        }), { status: 200 })
      }
      if (url.includes('/lease/acquire')) {
        return new Response(JSON.stringify({
          status: 'acquired',
          lease: { id: 'l-p', fencing: 1, holderKind: 'session', actorUsername: 'alice', controlOwner: 'human', handoffReason: null },
          reused: false,
          streamTicket: 'tkt',
          wsPath: '/api/browser-profiles/ws?ticket=tkt',
        }), { status: 200 })
      }
      if (url.includes('/personal') && failMutation) {
        return new Response(JSON.stringify({ message: 'mutation-failed' }), { status: 400 })
      }
      if (url.endsWith('/personal') && method === 'POST') {
        creations.push(JSON.parse(typeof init?.body === 'string' ? init.body : ''))
        return new Response(JSON.stringify({ profile: personalProfile }), { status: 201 })
      }
      if (url.includes('/reset') && method === 'POST') {
        return new Response(JSON.stringify({ reset: true, profile: personalProfile }), { status: 200 })
      }
      if (method === 'PATCH') {
        patches.push(typeof init?.body === 'string' ? init.body : '')
        return new Response(JSON.stringify({ profile: personalProfile }), { status: 200 })
      }
      if (method === 'DELETE') {
        return new Response(JSON.stringify({ deleted: true }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(undefined) },
    })

    mountBody()
    // 1a. Create modal with auto-generated fingerprint (all optional inputs blank)
    fireEvent.click(await screen.findByRole('button', { name: '+ 新建个人身份' }))
    const autoDialog = screen.getByRole('dialog')
    fireEvent.change(autoDialog.querySelectorAll('input')[0]!, { target: { value: '自动指纹账号' } })
    fireEvent.click(screen.getByRole('button', { name: '创建并锁定指纹' }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })

    // 1b. Create modal with explicit plaintext fields (error then succeed, click inside does not close)
    fireEvent.click(await screen.findByRole('button', { name: '+ 新建个人身份' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(dialog.querySelector('div')!) // Click inside modal (does not close)
    const inputs = dialog.querySelectorAll('input')
    fireEvent.change(inputs[0]!, { target: { value: '我的 GitHub' } })
    fireEvent.change(inputs[1]!, { target: { value: 'github.com' } })
    fireEvent.change(inputs[2]!, { target: { value: '个人开发' } })
    const selects = dialog.querySelectorAll('select')
    fireEvent.change(selects[0]!, { target: { value: 'camoucat_vnc' } })
    expect(screen.getByRole('button', { name: '创建并锁定指纹' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: /允许使用开发者工具/ }))
    fireEvent.change(selects[1]!, { target: { value: 'macOS' } })
    fireEvent.change(inputs[3]!, { target: { value: 'zh-CN' } })
    fireEvent.change(inputs[4]!, { target: { value: 'Asia/Shanghai' } })
    fireEvent.change(inputs[5]!, { target: { value: 'http://p:8080' } })
    fireEvent.change(inputs[6]!, { target: { value: 'Mozilla/5.0 Test' } })

    failMutation = true
    fireEvent.click(screen.getByRole('button', { name: '创建并锁定指纹' }))
    expect((await screen.findByRole('alert')).textContent).toContain('mutation-failed')

    failMutation = false
    fireEvent.click(screen.getByRole('button', { name: '创建并锁定指纹' }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })

    expect(creations[0]).not.toHaveProperty('disableDevtools')
    expect(creations[1]).toMatchObject({ engineKind: 'camoucat_vnc', disableDevtools: false })

    // 2. Inspect personal profile -> copy JSON -> edit fingerprint (clearing notes & proxy -> null) -> save
    fireEvent.click(await screen.findByRole('button', { name: '明文指纹' }))
    expect((await screen.findByTestId('sidebar-plaintext-fingerprint')).textContent).toContain(personalProfile.fingerprint.seed)
    fireEvent.click(screen.getByRole('button', { name: '复制明文指纹 JSON' }))
    fireEvent.click(await screen.findByRole('button', { name: '复制失败，重试' }))
    await screen.findByRole('button', { name: '已复制明文指纹 JSON' })

    fireEvent.click(screen.getByRole('button', { name: '编辑指纹' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(patches[0]).not.toContain('proxyServer')
    fireEvent.click(screen.getByRole('button', { name: '明文指纹' }))
    fireEvent.click(screen.getByRole('button', { name: '编辑指纹' }))
    const editInputs = screen.getByRole('dialog').querySelectorAll('input')
    fireEvent.change(editInputs[0]!, { target: { value: '' } })
    fireEvent.change(editInputs[2]!, { target: { value: '' } })
    fireEvent.change(editInputs[5]!, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })

    expect(patches[1]).toContain('"proxyServer":null')

    // 3. Reset error then reset success (and simulate profile vanishing from refreshed catalog)
    fireEvent.click(screen.getByRole('button', { name: '明文指纹' }))
    failMutation = true
    fireEvent.click(screen.getByRole('button', { name: '重置登录态（保留指纹）' }))
    expect((await screen.findByRole('alert')).textContent).toContain('mutation-failed')
    failMutation = false
    dropPersonalFromCatalog = true
    fireEvent.click(screen.getByRole('button', { name: '重置登录态（保留指纹）' }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    await waitFor(() => { expect(screen.queryByRole('button', { name: '明文指纹' })).toBeNull() })
    dropPersonalFromCatalog = false

    // Re-select personal profile after restoring catalog for delete test
    fireEvent.click(screen.getByRole('button', { name: '+ 新建个人身份' }))
    fireEvent.change(screen.getByRole('dialog').querySelectorAll('input')[0]!, { target: { value: '我的 GitHub' } })
    fireEvent.click(screen.getByRole('button', { name: '创建并锁定指纹' }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })

    // 4. Delete error then delete success
    fireEvent.click(await screen.findByRole('button', { name: '明文指纹' }))
    failMutation = true
    fireEvent.click(screen.getByRole('button', { name: '删除个人身份' }))
    expect((await screen.findByRole('alert')).textContent).toContain('mutation-failed')
    failMutation = false
    fireEvent.click(screen.getByRole('button', { name: '删除个人身份' }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })

    // 5. Inspect org profile (read-only) and dismiss via backdrop click
    const select = screen.getByLabelText('浏览身份')
    fireEvent.change(select, { target: { value: orgProfile.id } })
    fireEvent.click(screen.getByRole('button', { name: '明文指纹' }))
    const backdrop = await screen.findByRole('dialog')
    expect(screen.queryByRole('button', { name: '编辑指纹' })).toBeNull()
    fireEvent.click(backdrop)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps VNC under human control and displays WebGL and audio details', async () => {
    const rfbInstances: Array<SidebarVncHandle & { disconnected: boolean }> = []
    const createRfb = vi.fn((_target: HTMLElement, _wsUrl: string, _pw: string) => {
      const handle = Object.assign(new EventTarget(), {
        viewOnly: false,
        scaleViewport: false,
        resizeSession: false,
        focusOnClick: false,
        disconnected: false,
        clipboardPasteFrom: vi.fn(),
        disconnect() { this.disconnected = true },
      })
      rfbInstances.push(handle)
      return handle
    })

    const vncProfile: ManagedBrowserProfileItem = {
      ...orgProfile,
      engineKind: 'camoucat_vnc',
      fingerprint: {
        ...orgProfile.fingerprint,
        webglVendor: 'Apple',
        webglRenderer: 'Apple M3 Pro',
        audioSampleRate: 48000,
        audioMaxChannelCount: 2,
      },
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = urlOf(input)
      if (url.includes('/lease/acquire')) {
        return new Response(JSON.stringify({
          status: 'acquired',
          lease: { id: 'l-vnc', fencing: 2, holderKind: 'session', actorUsername: 'alice', controlOwner: 'human', handoffReason: null },
          reused: false,
          engineKind: 'camoucat_vnc',
          streamMode: 'vnc',
          vncPassword: 'pw-1',
          vncWsPath: '/api/browser-profiles/vnc?ticket=v1',
          streamTicket: 'v1',
          wsPath: '/api/browser-profiles/vnc?ticket=v1',
        }), { status: 200 })
      }
      if (url.includes('/lease/handoff')) {
        return new Response(JSON.stringify({
          lease: { id: 'l-vnc', fencing: 2, holderKind: 'session', actorUsername: 'alice', controlOwner: 'agent', handoffReason: 'auto' },
        }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })

    const t = ((key: SidebarBrowserKey) => zh[key]) as never
    const view = render(
      <ManagedBrowserSurface
        profile={vncProfile}
        sessionId="sess-vnc"
        engineAvailable
        onReleased={vi.fn()}
        onRefreshProfiles={vi.fn()}
        createVncRfb={createRfb}
        t={t}
      />,
    )

    await screen.findByTestId('managed-browser-vnc-stage')
    await waitFor(() => { expect(createRfb).toHaveBeenCalledTimes(1) })
    expect(rfbInstances[0]!.viewOnly).toBe(false)

    act(() => { rfbInstances[0]!.dispatchEvent(new Event('connect')) })
    expect(screen.queryByRole('button', { name: '交还控制权' })).toBeNull()

    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new Error('VNC release failed'))
    fireEvent.click(screen.getByRole('button', { name: '释放占用' }))
    expect(await screen.findByText('VNC release failed')).toBeTruthy()

    // Already disconnected by server -> unmount does NOT call disconnect() redundantly
    act(() => { rfbInstances[0]!.dispatchEvent(new Event('disconnect')) })
    view.unmount()
    expect(rfbInstances[0]!.disconnected).toBe(false)

    // Unmount while still connected -> cleanup calls disconnect() cleanly
    const activeView = render(
      <ManagedBrowserVncCanvas
        vncWsPath="/api/browser-profiles/vnc?ticket=live"
        vncPassword="pw"
        viewOnly={false}
        connectingLabel="connecting..."
        disconnectedLabel="disconnected!"
        createRfb={createRfb}
      />,
    )
    await waitFor(() => { expect(rfbInstances).toHaveLength(2) })
    act(() => { rfbInstances[1]!.dispatchEvent(new Event('connect')) })
    activeView.rerender(<ManagedBrowserVncCanvas vncWsPath="/api/browser-profiles/vnc?ticket=live"
      vncPassword="pw" viewOnly connectingLabel="connecting..." disconnectedLabel="disconnected!" createRfb={createRfb} />)
    expect(rfbInstances[1]!.viewOnly).toBe(true)
    activeView.unmount()
    expect(rfbInstances[1]!.disconnected).toBe(true)

    // Cover optional vncPassword fallback (undefined -> ''), async unmount cancellation, and factory rejection
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({
        status: 'acquired',
        lease: { id: 'l-vnc2', fencing: 3, holderKind: 'session', actorUsername: 'alice', controlOwner: 'human', handoffReason: null },
        reused: false,
        engineKind: 'camoucat_vnc',
        streamMode: 'vnc',
        vncWsPath: '/api/browser-profiles/vnc?ticket=v2',
        streamTicket: 'v2',
        wsPath: '/api/browser-profiles/vnc?ticket=v2',
      }), { status: 200 }),
    )
    let resolveDeferred!: (h: SidebarVncHandle) => void
    const deferredHandle = Object.assign(new EventTarget(), {
      viewOnly: false,
      scaleViewport: false,
      resizeSession: false,
      focusOnClick: false,
      disconnected: false,
      clipboardPasteFrom: vi.fn(),
      disconnect() { this.disconnected = true },
    })
    const deferredCreate = vi.fn(() => new Promise<SidebarVncHandle>((resolve) => { resolveDeferred = resolve }))
    const view2 = render(
      <ManagedBrowserSurface
        profile={vncProfile}
        sessionId="sess-vnc-2"
        engineAvailable
        onReleased={vi.fn()}
        onRefreshProfiles={vi.fn()}
        createVncRfb={deferredCreate}
        t={t}
      />,
    )
    await screen.findByTestId('managed-browser-vnc-stage')
    // Unmount before async createRfb resolves -> disconnects resolved handle cleanly
    view2.unmount()
    await act(async () => {
      resolveDeferred(deferredHandle)
      await Promise.resolve()
    })
    expect(deferredHandle.disconnected).toBe(true)

    // Rejection while mounted shows disconnected label; rejection after unmount is ignored safely
    const failingView = render(
      <ManagedBrowserVncCanvas
        vncWsPath="/api/browser-profiles/vnc?ticket=err"
        vncPassword=""
        viewOnly={false}
        connectingLabel="connecting..."
        disconnectedLabel="disconnected!"
        createRfb={() => Promise.reject(new Error('load failed'))}
      />,
    )
    expect(await screen.findByText('disconnected!')).toBeTruthy()
    failingView.unmount()

    let rejectDeferred!: (err: Error) => void
    const failingUnmount = render(
      <ManagedBrowserVncCanvas
        vncWsPath="/api/browser-profiles/vnc?ticket=err2"
        vncPassword=""
        viewOnly={false}
        connectingLabel="connecting..."
        disconnectedLabel="disconnected!"
        createRfb={() => new Promise<SidebarVncHandle>((_res, rej) => { rejectDeferred = rej })}
      />,
    )
    failingUnmount.unmount()
    await act(async () => {
      rejectDeferred(new Error('late failure'))
      await Promise.resolve()
    })

    // Cover optional WebGL vendor and Audio fallback display branches in ManagedProfileModal
    const partialFp1: ManagedBrowserProfileItem = {
      ...orgProfile,
      fingerprint: { ...orgProfile.fingerprint, webglRenderer: 'SwiftShader' },
    }
    const m1 = render(
      <ManagedProfileModal modal={{ kind: 'inspect', profile: partialFp1 }} onClose={vi.fn()} onChanged={vi.fn()} t={t} />,
    )
    expect(screen.getByTestId('sidebar-plaintext-fingerprint').textContent).toContain('SwiftShader')
    m1.unmount()

    const partialFp2: ManagedBrowserProfileItem = {
      ...orgProfile,
      fingerprint: { ...orgProfile.fingerprint, webglVendor: 'Mesa', webglRenderer: 'llvmpipe', audioSampleRate: 44100 },
    }
    const m2 = render(
      <ManagedProfileModal modal={{ kind: 'inspect', profile: partialFp2 }} onClose={vi.fn()} onChanged={vi.fn()} t={t} />,
    )
    expect(screen.getByTestId('sidebar-plaintext-fingerprint').textContent).toContain('44100Hz/2ch')
    m2.unmount()
  })

  it('requires explicit consent before changing an existing personal VNC policy', async () => {
    const profile: ManagedBrowserProfileItem = {
      ...personalProfile, engineKind: 'chromium_headed_vnc', policy: { disableDevtools: true },
    }
    const changed = vi.fn()
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ profile }))
    render(<ManagedProfileModal modal={{ kind: 'inspect', profile }} onClose={vi.fn()} onChanged={changed}
      t={((key: SidebarBrowserKey) => zh[key]) as never} />)
    fireEvent.click(screen.getByRole('button', { name: '编辑指纹' }))
    const save = screen.getByRole('button', { name: '保存' })
    expect(save.hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: /允许使用开发者工具/ }))
    const fields = screen.getByRole('dialog').querySelectorAll('input:not([type="checkbox"])')
    for (const index of [3, 4, 6]) fireEvent.change(fields[index]!, { target: { value: '' } })
    fireEvent.change(screen.getByRole('dialog').querySelector('select')!, { target: { value: '' } })
    fireEvent.click(save)
    await waitFor(() => { expect(changed).toHaveBeenCalledWith(profile.id) })
    expect(fetch.mock.calls[0]?.[1]?.body).toContain('"disableDevtools":false')
    expect(fetch.mock.calls[0]?.[1]?.body).not.toContain('fingerprint')
  })

  it('hides managed browser switcher completely in external session-share views', async () => {
    document.documentElement.dataset.dshShareView = 'true'
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    mountBody()
    await waitFor(() => {
      expect(screen.queryByTestId('sidebar-browser-identity-bar')).toBeNull()
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
