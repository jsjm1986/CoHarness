// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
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
import { zh, type SidebarBrowserKey } from '../src/client/locales.ts'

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

function mountBody() {
  const store = createBrowserStore().create(`managed-browser-test-${String(++seq)}`)
  const lifetime = new AbortController()
  const injected = createBrowserControllers(store.actions, () => true)
  const { keyedHooks, ...commands } = injected
  const props = {
    sessionId: SESSION,
    useSession: vi.fn(),
    useProjection: vi.fn(),
    useInput: vi.fn(),
    inputActions: {} as BrowserBodyProps['inputActions'],
    useSessions: vi.fn(),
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
    t: (key: keyof typeof zh) => zh[key],
    ...commands,
    useBrowserFrame: (key: string) => {
      const frame = keyedHooks.browserFrame(key) ?? absentFrame
      return useSyncExternalStore(frame.subscribe, frame.getSnapshot)
    },
  } as BrowserBodyProps
  return render(<BrowserBody {...props} />)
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
  onclose: (() => void) | null = null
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
    this.onclose?.()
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
          items: [orgProfile, heldOrgProfile, personalProfile],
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

  const queueReceipt = { status: 'queued', queueId: 'wait-2', position: 2, holderUsername: 'Bob' }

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
    fireEvent.click(screen.getByRole('button', { name: '交回 Agent' }))
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain('handoff-err') })

    handoffFail = false
    fireEvent.click(screen.getByRole('button', { name: '交回 Agent' }))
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
    expect(createRfb).toHaveBeenCalledTimes(1)
    expect(rfbInstances[0]!.viewOnly).toBe(false)

    act(() => { rfbInstances[0]!.dispatchEvent(new Event('connect')) })
    expect(screen.queryByRole('button', { name: '交回 Agent' })).toBeNull()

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
