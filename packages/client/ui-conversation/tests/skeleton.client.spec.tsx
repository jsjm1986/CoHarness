// @vitest-environment jsdom
// ConversationRoot skeleton behavior: the ONE resident composer across the
// hero (blank session) and active phases — same textarea DOM node, machine-
// owned draft, and the history-first hero workspace picker.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { createElement, type ComponentType, type ReactNode } from 'react'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import {
  createSnapshotStore, EMPTY_CHAT_SNAPSHOT, EMPTY_CONVERSATION_VIEWS, SessionCreateError,
} from '@deepseek-ai/dsh-client-runtime/client'
import type {
  ConversationIntent, ConversationSnapshot, ProjectUiPolicySnapshot, SessionId, SessionListState, WorkspaceId,
  WorkspaceListState, WorkspaceView,
} from '@deepseek-ai/dsh-client-runtime/client'
import type {
  ConversationContentOwnProps as ConversationPaneProps,
  ConversationContentOwnProps as ConversationRootProps,
} from '../src/client/skeleton/ConversationRoot.tsx'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { createChatStore } from '../src/client/stores.ts'
import { SessionInputShell } from '../src/client/input/facade.ts'
import { en, zh } from '../src/client/locales.ts'
import { ConversationContent as ConversationRoot } from '../src/client/skeleton/ConversationRoot.tsx'
import { ConversationSession, ConversationSessionHeader } from '../src/client/skeleton/ConversationSession.tsx'
import type { ConversationSessionHeaderOwnerProps } from '../src/client/contract/slots.ts'
import { HeroShell } from '../src/client/skeleton/EmptyHero.tsx'
import type { HeroShellProps } from '../src/client/skeleton/EmptyHero.tsx'
import { InputBar } from '../src/client/skeleton/InputBar.tsx'
import type { InputBarProps } from '../src/client/skeleton/InputBar.tsx'
import type {
  ComposerBarOwnerProps,
} from '../src/client/contract/slots.ts'
import type { QueuedMessage } from '../src/client/input/contract.ts'
import type { ComposerBlock } from '../src/client/input/blocks.ts'
import type { ConversationDisplaySettingsSnapshot } from '../src/client/display-settings.ts'
import type { ViewTab } from '../src/client/contract/views.ts'

/** Machine-backed wiring over a sink spy. */
function fakeWiring() {
  const sink = vi.fn(() => Promise.resolve({ kind: 'success' as const }))
  const shell = new SessionInputShell({ actx: {} as ClientContext, defaultSink: sink, commandImages: { serialize: () => Promise.resolve([]), release: () => {}, unsupportedNotice: (token: string) => `${token.trim()} images-unsupported` } })
  return { wiring: shell, sink, shell }
}

/** jsdom has no ResizeObserver; the composer seat publishes its height through one. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  // jsdom lacks pointer capture: emulate per-element so hasPointerCapture gates pass.
  const captured = new WeakMap<Element, number>()
  Element.prototype.setPointerCapture = function (id: number) { captured.set(this, id) }
  Element.prototype.releasePointerCapture = function (_id: number) { captured.delete(this) }
  Element.prototype.hasPointerCapture = function (id: number) { return captured.get(this) === id }
  // Width-handle drags throttle through rAF; jsdom lacks it, so drive it with
  // a real timer and flush via `flushFrames` in drag tests.
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => { cb(0) }, 16) as unknown as number)
  vi.stubGlobal('cancelAnimationFrame', (h: number) => { clearTimeout(h) })
})

// Mirrors the real lookup chain (conversation namespace, then common).
const t: ConversationRootProps['t'] = makeTranslate(zh, commonZh)

const sid = (id: string) => id as SessionId
const wid = (id: string) => id as WorkspaceId
const SID = sid('s1')

function workspace(id = 'w1'): WorkspaceView {
  return {
    workspaceId: wid(id), path: `/projects/${id}`, title: id, sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

const workspaceState = (items: readonly WorkspaceView[]): WorkspaceListState => ({
  items, archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  baselinesReady: true, recentWorkspaceId: undefined,
})

function conversationSnapshot(overrides: Partial<ConversationSnapshot> = {}): ConversationSnapshot {
  return {
    sessionId: SID, views: EMPTY_CONVERSATION_VIEWS, chat: EMPTY_CHAT_SNAPSHOT,
    nodes: [], turnTimings: new Map(), turnEnds: new Map(), openTurn: undefined, partial: null, runningCalls: [],
    pending: [], queue: [], running: false, composerPhase: 'active', removed: false,
    openState: 'open', openError: null, hasMore: false, loadingOlder: false, historyWindowMode: 'tail', historyDetail: 'full',
    promptError: null, blank: false, subagent: null, lastAgentError: null,
    ...overrides,
  }
}

function mount(
  snapshot: ConversationSnapshot,
  workspaceRows: WorkspaceView[] = [{ ...workspace('one'), sessionIds: [SID] }],
  retargetWorkspace = vi.fn(async (_workspaceId: WorkspaceId) => {}),
  options: {
    /** When true, mimic overlay:true chain siblings (hidden fallback + takeover). */
    overlayTakeover?: boolean
    /** The session list summary's `blank` flag — independent of the snapshot's. */
    summaryBlank?: boolean
    /** Drop the session's summary row entirely (a session the list has not caught up with). */
    omitSummaryRow?: boolean
    /** Classify the selected child as a subagent instead of an ordinary fork. */
    summaryOrigin?: 'subagent'
    /** Mark the session summary as actively running. */
    summaryRunning?: boolean
    summaryFailed?: boolean
    /** Attach a pending human interaction to the session summary. */
    summaryPending?: boolean
    /** A composer block another plugin raised for this session. */
    composerBlock?: { reason: string }
    /** Restored historical sessions keep drafts visible without accepting execution. */
    executionRestriction?: 'recovery-read-only'
    /** Account scope policy driving the pane's steward placeholder. */
    projectPolicy?: ProjectUiPolicySnapshot
    /** Client-local Workspace hint retained while a blank draft awaits Host attachment. */
    summaryWorkspaceId?: WorkspaceId
    /** Mutable view ledger used by registration-order regressions. */
    viewTabs?: ViewTab[]
    /** Pane session id override — encoded client keys carry their runtime target. */
    sessionId?: SessionId
    /** An empty pane waiting for the Runtime's first default selection. */
    noSession?: boolean
    /** Root workbench navigation supplied independently of the selected Session. */
    headerLeading?: ReactNode
  } = {},
) {
  const root = sid('root')
  const rootRow = { id: root, displayTitle: 'Root', running: false, blank: false, updatedAt: 1 }
  const childRow = {
    id: SID, displayTitle: 'Child', parentId: root, cwd: '/projects/one',
    running: options.summaryRunning ?? false, blank: options.summaryBlank ?? false, updatedAt: 2,
    ...(options.summaryFailed === true ? { completionFailed: true } : {}),
    ...(options.summaryPending === true ? { pendingInteraction: 'approval' as const } : {}),
    ...(options.summaryWorkspaceId === undefined ? {} : { workspaceId: options.summaryWorkspaceId }),
    ...(options.summaryOrigin === undefined ? {} : { origin: options.summaryOrigin }),
    ...(options.executionRestriction === undefined ? {} : { executionRestriction: options.executionRestriction }),
  }
  const listed = options.omitSummaryRow !== true
  const sessions = createSnapshotStore<SessionListState>({
    ids: listed ? [root, SID] : [root],
    byId: { [root]: rootRow, ...listed && { [SID]: childRow } },
    archivedById: {},
    current: options.noSession === true ? undefined : SID,
    phase: 'ready',
    state: 'idle', error: null, subagentsByParent: {}, jobsBySession: {}, observedJobs: {}, currentAddress: undefined,
  })
  const workspaces = createSnapshotStore<WorkspaceListState>(workspaceState(workspaceRows))
  const session = createSnapshotStore<ConversationSnapshot>(snapshot)
  const useSession = bindSnapshotSelector(session)
  const chat = createChatStore().create()
  const displaySettings = createSnapshotStore<ConversationDisplaySettingsSnapshot>({
    chatContentWidth: 748,
    chatFullWidth: false,
    settings: { status: 'ready', writable: true, writableReason: undefined, write: { status: 'idle' } },
  })
  chat.actions.setDraft('ordinary draft')
  const { wiring, sink } = fakeWiring()
  const useInput = bindSnapshotSelector(wiring.state)
  const inputActions = wiring.actions
  const stop = vi.fn()
  const open = vi.fn()
  const slotCalls: string[] = []
  const viewTabs = options.viewTabs ?? [
    { id: 'chat', label: 'Chat' },
    { id: 'trajectory', label: 'Trajectory' },
  ]
  const views = {
    list: () => viewTabs,
    subscribe: () => () => {},
    version: () => 1,
  }
  /** Owner share handed to the two composer tool-row seats, per render. */
  const seatOwners: { key: string; owner: unknown }[] = []
  let pickerOwner: unknown
  const renderSlot = ((key: string, owner: object, opts?: { only?: string; fallback?: ReactNode }) => {
    slotCalls.push(key)
    if (key === 'conversation.input.model' || key === 'conversation.input.plan') {
      seatOwners.push({ key, owner })
    }
    if (key === 'conversation.hero.workspace') { pickerOwner = owner; return null }
    if (key === 'conversation.session.header.lineage') return opts?.fallback ?? null
    if (key === 'conversation.session.header') {
      return (
        <ConversationSessionHeader
          {...owner as ConversationSessionHeaderOwnerProps}
          sessionId={SID}
          SessionProvider={({ children }) => children(SID)}
          useSession={useSession}
          useSessions={props.useSessions}
          useWorkspaces={props.useWorkspaces}
          usePanelInfo={() => { throw new Error('unused') }}
          useRemoteAccess={() => true}
          useProjection={(() => undefined)}
          useInput={useInput}
          inputActions={inputActions}
          useStore={bindSnapshotSelector(chat)}
          actions={chat.actions}
          renderSlot={renderSlot as never}
          views={views}
          open={open}
          t={t}
        />
      )
    }
    if (key === 'conversation.session') {
      return (
        <ConversationSession
          sessionId={SID}
          SessionProvider={({ children }) => children(SID)}
          useSession={useSession}
          useSessions={props.useSessions}
          useWorkspaces={props.useWorkspaces}
          usePanelInfo={() => { throw new Error('unused') }}
          useRemoteAccess={() => true}
          useProjection={(() => undefined)}
          useInput={useInput}
          inputActions={inputActions}
          useStore={bindSnapshotSelector(chat)}
          actions={chat.actions}
          renderSlot={renderSlot as never}
          views={views}
          releaseSessionImages={vi.fn()}
          bindDraftMirror={write => wiring.bindMirror(write, chat.store.getSnapshot().draft)}
        />
      )
    }
    if (key === 'conversation.composer.bar') {
      // The real entry, mounted the way the outlet composes it: standard kit
      // (shared with the root's props below) + this entry's inject + owner.
      const bar = owner as ComposerBarOwnerProps
      return (
        <InputBar
          renderSlotChain={() => null}
          sessionId={SID}
          SessionProvider={({ children }) => children(SID)}
          useSession={useSession}
          useSessions={props.useSessions}
          useWorkspaces={props.useWorkspaces}
          usePanelInfo={() => { throw new Error('unused') }}
          useRemoteAccess={() => true}
          useProjection={(() => undefined)}
          useInput={useInput}
          inputActions={inputActions}
          keyboard={wiring}
          addImages={() => null}
          addDocuments={() => null}
          removeImage={() => {}}
          removeDocument={() => {}}
          retryDocument={() => {}}
          draftImages={() => []}
          useBusyEnter={bindSnapshotSelector(createSnapshotStore<'queue' | 'steer'>('queue'))}
          useStopShortcut={bindSnapshotSelector(createSnapshotStore<readonly string[]>([]))}
          toggleCommandMenu={vi.fn()}
          useNotices={bindSnapshotSelector(wiring.notices)}
          useLexicon={bindSnapshotSelector(wiring.lexicon)}
          useMenuLauncher={bindSnapshotSelector(createSnapshotStore<string | null>(null))}
          useDocuments={(() => []) as InputBarProps['useDocuments']}
          usePermissionCatalog={(() => undefined) as InputBarProps['usePermissionCatalog']}
          usePermissionAvailability={(() => 'local') as InputBarProps['usePermissionAvailability']}
          stop={stop}
          command={() => Promise.resolve(true)}
          t={t}
          renderSlot={((key: string, seatOwner: object) => {
            // The bar's own seats: recorded so a case can assert what share
            // each tool-row control received.
            seatOwners.push({ key, owner: seatOwner })
            return null
          }) as InputBarProps['renderSlot']}
          {...bar}
        />
      )
    }
    return <div data-testid={`view-${opts?.only ?? key}`} />
  }) as ConversationRootProps['renderSlot']
  const renderSlotChain = ((_key: string, _owner: object, opts: { fallback?: ReactNode } | undefined) => (
    options.overlayTakeover === true
      ? (
        <>
          <div data-chain-overlay-fallback="conversation.composer" style={{ display: 'none' }}>
            {opts?.fallback ?? null}
          </div>
          <div data-testid="composer-takeover">TAKEOVER</div>
        </>
      )
      : (opts?.fallback ?? null)
  )) as ConversationPaneProps['renderSlotChain']
  const paneSessionId = options.sessionId ?? SID
  const props = {
    ...(options.headerLeading === undefined ? {} : { headerLeading: options.headerLeading }),
    sessionId: options.noSession === true ? undefined : paneSessionId,
    SessionProvider: ({ children }: { children: (id: SessionId) => ReactNode }) => children(paneSessionId),
    useSession,
    useSessions: bindSnapshotSelector(sessions),
    useWorkspaces: bindSnapshotSelector(workspaces),
    useProjection: (() => undefined),
    useComposerBlock: (select: (value: ComposerBlock | undefined) => unknown) => select(options.composerBlock),
    useDisplaySettings: bindSnapshotSelector(displaySettings),
    useProjectPolicy: bindSnapshotSelector(createSnapshotStore<ProjectUiPolicySnapshot>(options.projectPolicy ?? {
      scope: 'personal', theme: 'follow-user', revision: 0, accountPermissions: 'unknown',
    })),
    setDisplayWidth: (value: number) => {
      const width = Math.min(1080, Math.max(560, Math.round(value)))
      displaySettings.set({ ...displaySettings.getSnapshot(), chatContentWidth: width, chatFullWidth: false })
    },
    useInput,
    inputActions,
    renderSlot,
    renderSlotChain,
    useFactorySlot: ((
      _name: string,
      fallback: ComponentType<{ compact?: boolean; renderSlot: ConversationRootProps['renderSlot'] }>,
    ) => (localProps: { compact?: boolean }) =>
      createElement(fallback, { ...localProps, renderSlot })) as ConversationRootProps['useFactorySlot'],
    renderFactorySlot: (() => null) as ConversationRootProps['renderFactorySlot'],
    selectWorkspace: retargetWorkspace,
    t,
  } as ConversationRootProps
  const view = render(<ConversationRoot {...props} />)
  return {
    view, chat, sink, retargetWorkspace, session, sessions, workspaces, stop, slotCalls, seatOwners, open, displaySettings,
    pickerOwner: () => pickerOwner,
    rerender: (overrides: Partial<ConversationRootProps> = {}) => {
      Object.assign(props, overrides)
      view.rerender(<ConversationRoot {...props} />)
    },
  }
}

describe('Hero chrome', () => {
  it('renders the COHARNESS wordmark through the hero locale seat', () => {
    const renderSlot = vi.fn<HeroShellProps['renderSlot']>(() => null)
    const view = render(<HeroShell t={makeTranslate(en, commonEn)} renderSlot={renderSlot} />)
    expect(view.getByText('COHARNESS')).toBeTruthy()
    expect(renderSlot).toHaveBeenCalledOnce()
    expect(renderSlot.mock.calls[0]?.[0]).toBe('conversation.hero.brand.mark')
    const brandMarkOwner = renderSlot.mock.calls[0]?.[1]
    if (brandMarkOwner === undefined || !('size' in brandMarkOwner) || !('className' in brandMarkOwner)) {
      throw new Error('hero brand-mark owner must provide size and className')
    }
    expect(brandMarkOwner.size).toBe(34)
    expect(brandMarkOwner.className).toBeTypeOf('string')
    expect(renderSlot.mock.calls[0]?.[2]?.fallback).toBeTruthy()
  })
})

describe('ConversationRoot resident composer', () => {
  it('keeps the composer in normal flow when the browser cannot observe element sizes', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    try {
      const { view } = mount(conversationSnapshot())
      const seat = view.container.querySelector('[data-composer-seat]')
      expect(seat?.parentElement?.hasAttribute('data-composer-flow')).toBe(true)
      fireEvent(window, new Event('resize'))
      view.unmount()
    } finally { vi.unstubAllGlobals() }
  })

  it('updates composer flow when its scrollport or height changes and releases measurements on unmount', () => {
    const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = []
    vi.stubGlobal('ResizeObserver', class {
      targets: Element[] = []
      constructor(callback: ResizeObserverCallback) { observers.push({ callback, targets: this.targets }) }
      observe(target: Element) { this.targets.push(target) }
      unobserve() {}
      disconnect() {}
    })
    const frames = new Map<number, FrameRequestCallback>()
    let sequence = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++sequence, callback)
      return sequence
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
    const { view } = mount(conversationSnapshot())
    const seat = view.container.querySelector<HTMLElement>('[data-composer-seat]')!
    const scroller = seat.parentElement!
    const observer = observers.find(item => item.targets.includes(seat))!
    let height = 120
    let available = 600
    const seatRead = vi.spyOn(seat, 'offsetHeight', 'get')
    const scrollRead = vi.spyOn(scroller, 'clientHeight', 'get')
    const sizes = (target: Element, pixels: number): ResizeObserverEntry => ({
      target, contentRect: new DOMRectReadOnly(0, 0, 0, pixels),
      borderBoxSize: [{ inlineSize: 0, blockSize: pixels }],
      contentBoxSize: [], devicePixelContentBoxSize: [],
    })
    const deliver = (): void => {
      observer.callback([sizes(seat, height), sizes(scroller, available)], {} as ResizeObserver)
    }
    expect(observer.targets).toContain(scroller)
    deliver()
    deliver()
    expect(scroller.style.getPropertyValue('--dsh-composer-height')).toBe('')
    const [id, callback] = [...frames.entries()].at(-1)!
    frames.delete(id)
    callback(0)
    expect(scroller.style.getPropertyValue('--dsh-composer-height')).toBe('120px')
    expect(scroller.hasAttribute('data-composer-flow')).toBe(false)
    const resize = (): void => {
      deliver()
      const [nextId, next] = [...frames.entries()].at(-1)!
      frames.delete(nextId)
      next(0)
    }
    available = 100
    resize()
    expect(scroller.hasAttribute('data-composer-flow')).toBe(true)
    available = 700
    resize()
    expect(scroller.hasAttribute('data-composer-flow')).toBe(false)
    height = 700
    resize()
    expect(scroller.hasAttribute('data-composer-flow')).toBe(true)
    available = 0
    resize()
    expect(scroller.hasAttribute('data-composer-flow')).toBe(false)
    available = 300
    resize()
    deliver()
    const pending = [...frames.keys()].at(-1)!
    expect(seatRead).not.toHaveBeenCalled()
    expect(scrollRead).not.toHaveBeenCalled()
    view.unmount()
    expect(frames.has(pending)).toBe(false)
    expect(scroller.hasAttribute('data-composer-flow')).toBe(false)
    expect(scroller.style.getPropertyValue('--dsh-composer-height')).toBe('')
  })

  it('keeps a recovered history draft in the resident composer while disabling execution', async () => {
    const b = mount(conversationSnapshot())
    const before = b.view.getByRole('textbox') as HTMLTextAreaElement
    const draft = before.value
    await act(async () => {
      const state = b.sessions.getSnapshot()
      b.sessions.set({ ...state, byId: { ...state.byId, [SID]: { ...state.byId[SID]!, executionRestriction: 'recovery-read-only' } } })
    })
    const input = b.view.getByRole('textbox') as HTMLTextAreaElement
    expect(input).toBe(before)
    expect(input.value).toBe(draft)
    expect(input.disabled).toBe(true)
    expect(input.placeholder).toBe(zh['placeholder.recoveryReadOnly'])
    expect(b.view.getByText(zh['recovery.historyReadOnly']).getAttribute('role')).toBe('status')
    const restored = b.sessions.getSnapshot().byId[SID]!
    await act(async () => {
      const { executionRestriction: _restriction, ...fresh } = restored
      const state = b.sessions.getSnapshot()
      b.sessions.set({ ...state, byId: { ...state.byId, [SID]: fresh } })
    })
    expect(input.value).toBe(draft)
    expect(input.disabled).toBe(false)
  })
  it('does not present pending interaction overlays for a recovered read-only conversation', () => {
    const b = mount(conversationSnapshot(), undefined, undefined, {
      overlayTakeover: true, executionRestriction: 'recovery-read-only',
    })
    expect(b.view.queryByTestId('composer-takeover')).toBeNull()
    expect((b.view.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true)
    expect(b.view.getByText(zh['recovery.historyReadOnly'])).toBeTruthy()
  })
  it('holds only the originating composer while a new conversation opens and keeps Stop available', async () => {
    const b = mount(conversationSnapshot({ running: true }))
    const original = b.view.getByRole('textbox') as HTMLTextAreaElement
    const draft = original.value
    await act(async () => { b.sessions.set({ ...b.sessions.getSnapshot(), navigationBlockedSessionId: SID }) })
    expect(b.view.getByRole('textbox')).toBe(original)
    expect(original.disabled).toBe(true)
    expect(original.placeholder).toBe(zh['placeholder.openingSession'])
    expect(original.value).toBe(draft)
    const stop = b.view.getByRole('button', { name: zh['input.stop'] })
    expect((stop as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(stop)
    expect(b.stop).toHaveBeenCalledOnce()
    await act(async () => { b.sessions.set({ ...b.sessions.getSnapshot(), navigationBlockedSessionId: sid('another-pane') }) })
    expect(original.disabled).toBe(false)
  })
  it('keeps Session-owned header controls mounted while shared tools change focus', () => {
    const host = document.createElement('div')
    host.id = 'selected-session-tools'
    document.body.append(host)
    try {
      const b = mount(conversationSnapshot(), undefined, undefined, { summaryOrigin: 'subagent' })
      b.rerender({ toolsHostId: host.id, active: true })
      const ancestor = within(host).getByRole('button', { name: 'Root' })
      const header = host.querySelector('header')!
      expect(within(host).getByText('当前')).toBeTruthy()
      b.rerender({ active: false })
      expect(header.hidden).toBe(true)
      expect(host.contains(ancestor)).toBe(true)
      b.rerender({ active: true })
      expect(header.hidden).toBe(false)
      expect(within(host).getByRole('button', { name: 'Root' })).toBe(ancestor)
      fireEvent.click(ancestor)
      expect(b.open).toHaveBeenCalledWith(sid('root'))
      b.rerender({ toolsHostId: undefined })
      expect(host.childElementCount).toBe(0)
      expect(b.view.container.querySelector('header')).not.toBeNull()
    } finally {
      cleanup()
      host.remove()
    }
  })
  const rootOf = (b: ReturnType<typeof mount>): HTMLElement =>
    b.view.container.firstElementChild as HTMLElement
  const mockColumn = (root: HTMLElement, width: number): void => {
    Object.defineProperty(root, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 0, width, top: 0, right: width, bottom: 800, height: 800 }),
    })
  }
  const handles = (b: ReturnType<typeof mount>) => ({
    left: b.view.container.querySelector<HTMLElement>('[data-width-handle="left"]')!,
    right: b.view.getByRole('separator', { name: '调整对话内容宽度' }),
  })
  const userWidth = (root: HTMLElement) => root.style.getPropertyValue('--dsh-chat-user-width')
  const flushFrames = async () => { await act(async () => { await new Promise(r => setTimeout(r, 25)) }) }

  const mountResizable = () => {
    const observers = new Map<Element, ResizeObserverCallback>()
    vi.stubGlobal('ResizeObserver', class extends ResizeObserverStub {
      constructor(private readonly callback: ResizeObserverCallback) { super() }
      override observe(target?: Element): void {
        if (target !== undefined) observers.set(target, this.callback)
      }
    })
    const b = mount(conversationSnapshot())
    const root = rootOf(b)
    const observer = observers.get(root)!
    const resize = (inlineSize: number) => {
      act(() => { observer([{
        target: root,
        contentRect: new DOMRectReadOnly(0, 0, inlineSize, 800),
        borderBoxSize: [{ inlineSize, blockSize: 800 }],
        contentBoxSize: [],
        devicePixelContentBoxSize: [],
      }], new ResizeObserverStub()) })
    }
    return { b, root, resize }
  }

  it('uses the delivered pane width to clamp content and restores the preference when the pane widens', () => {
    const { b, root, resize } = mountResizable()
    const { left, right } = handles(b)
    const layoutRead = vi.spyOn(root, 'getBoundingClientRect')
    resize(800)
    expect(userWidth(root)).toBe('624px')
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(748)
    expect(left.getAttribute('aria-hidden')).toBe('true')
    expect(left.tabIndex).toBe(-1)
    expect(right.getAttribute('data-side')).toBe('right')
    expect(right.tabIndex).toBe(0)
    expect(right.getAttribute('aria-valuenow')).toBe('624')
    expect(right.getAttribute('aria-valuemax')).toBe('624')
    resize(1300)
    expect(userWidth(root)).toBe('748px')
    expect(right.getAttribute('aria-valuenow')).toBe('748')
    expect(right.getAttribute('aria-valuemax')).toBe('1080')
    expect(layoutRead).not.toHaveBeenCalled()
  })

  it.each([false, true])('steps the keyboard width from the clamped column in fill mode %s', (chatFullWidth) => {
    const { b, root, resize } = mountResizable()
    act(() => { b.displaySettings.set({ ...b.displaySettings.getSnapshot(), chatFullWidth }) })
    mockColumn(root, 800)
    resize(800)
    const { right } = handles(b)
    fireEvent.keyDown(right, { key: 'ArrowLeft' })
    expect(b.displaySettings.getSnapshot()).toMatchObject({ chatContentWidth: 608, chatFullWidth: false })
    expect(userWidth(root)).toBe('608px')
    expect(right.getAttribute('aria-valuenow')).toBe('608')
    fireEvent.keyDown(right, { key: 'ArrowRight', shiftKey: true })
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(624)
    fireEvent.keyDown(right, { key: 'Home' })
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(560)
    fireEvent.keyDown(right, { key: 'End' })
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(624)
  })

  it('keeps the wider preference when a keyboard width step cannot widen the column', () => {
    const { b, root, resize } = mountResizable()
    mockColumn(root, 800)
    resize(800)
    fireEvent.keyDown(handles(b).right, { key: 'ArrowRight' })
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(748)
    resize(1300)
    expect(userWidth(root)).toBe('748px')
  })

  it('renders symmetric handles on both edges and resizes from either side', async () => {
    const b = mount(conversationSnapshot())
    const root = rootOf(b)
    mockColumn(root, 1200)
    const { left, right } = handles(b)

    // Right handle outward +26px: symmetric widen doubles the travel → 800.
    fireEvent.pointerDown(right, { pointerId: 7, clientX: 974 })
    fireEvent.pointerMove(right, { pointerId: 99, clientX: 1100 })
    await flushFrames()
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(748)
    fireEvent.pointerMove(right, { pointerId: 7, clientX: 1000 })
    await flushFrames()
    // Mid-gesture the axis moves but the committed preference stays put.
    expect(userWidth(root)).toBe('800px')
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(748)
    fireEvent.pointerUp(right, { pointerId: 7, clientX: 1000 })
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(800)
    fireEvent.pointerMove(right, { pointerId: 7, clientX: 1050 })
    await flushFrames()
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(800)
    expect(right.getAttribute('aria-valuenow')).toBe('800')

    // Left handle: outward is leftward, so -26px travel widens the same way.
    fireEvent.pointerDown(left, { pointerId: 3, clientX: 200 })
    fireEvent.pointerMove(left, { pointerId: 3, clientX: 174 })
    await flushFrames()
    expect(userWidth(root)).toBe('852px')
    fireEvent.pointerUp(left, { pointerId: 3, clientX: 174 })
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(852)
  })

  it('a press without travel leaves the stored preference untouched', async () => {
    const b = mount(conversationSnapshot())
    const root = rootOf(b)
    mockColumn(root, 1200)
    const { right } = handles(b)
    fireEvent.pointerDown(right, { pointerId: 7, clientX: 974 })
    fireEvent.pointerUp(right, { pointerId: 7, clientX: 974 })
    await flushFrames()
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(748)
  })

  it('pointercancel abandons the gesture and restores the committed width', async () => {
    const b = mount(conversationSnapshot())
    const root = rootOf(b)
    mockColumn(root, 1200)
    const { right } = handles(b)
    fireEvent.pointerDown(right, { pointerId: 7, clientX: 974 })
    fireEvent.pointerMove(right, { pointerId: 7, clientX: 1000 })
    await flushFrames()
    expect(userWidth(root)).toBe('800px')
    fireEvent.pointerCancel(right, { pointerId: 7 })
    await flushFrames()
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(748)
    expect(userWidth(root)).toBe('748px')
  })

  it('clamps the drag against the column edge budget', async () => {
    const b = mount(conversationSnapshot())
    const root = rootOf(b)
    mockColumn(root, 1200)
    const { right } = handles(b)
    // 1200 - 176 = 1024 is the drag ceiling; a huge outward pull lands on it.
    fireEvent.pointerDown(right, { pointerId: 7, clientX: 974 })
    fireEvent.pointerMove(right, { pointerId: 7, clientX: 1600 })
    await flushFrames()
    expect(userWidth(root)).toBe('1024px')
    fireEvent.pointerUp(right, { pointerId: 7, clientX: 1600 })
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(1024)
  })

  it('supports keyboard width steps, accelerated steps, and range endpoints', () => {
    const b = mount(conversationSnapshot())
    const { right } = handles(b)
    fireEvent.keyDown(right, { key: 'ArrowLeft' })
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(732)
    fireEvent.keyDown(right, { key: 'ArrowRight', shiftKey: true })
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(796)
    fireEvent.keyDown(right, { key: 'Home' })
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(560)
    fireEvent.keyDown(right, { key: 'End' })
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(1080)
    expect(right.getAttribute('aria-valuenow')).toBe('1080')
    fireEvent.keyDown(right, { key: 'PageDown' })
    expect(b.displaySettings.getSnapshot().chatContentWidth).toBe(1080)
  })

  it('fills the pane in full-width mode and starts a drag from the rendered width', async () => {
    const b = mount(conversationSnapshot())
    b.displaySettings.set({ ...b.displaySettings.getSnapshot(), chatFullWidth: true })
    b.rerender()
    const root = rootOf(b)
    expect(userWidth(root)).toContain('100%')
    mockColumn(root, 1200)
    const { right } = handles(b)
    expect(right.getAttribute('aria-valuetext')).toBe('占满')

    // Rendered width is the measured pane width (jsdom reports no gutter), so
    // the gesture base clamps to the 1024 edge-budget ceiling; an inward pull
    // of 50px exits fill into a pixel width of 924.
    fireEvent.pointerDown(right, { pointerId: 7, clientX: 1192 })
    fireEvent.pointerMove(right, { pointerId: 7, clientX: 1142 })
    await flushFrames()
    fireEvent.pointerUp(right, { pointerId: 7, clientX: 1142 })
    expect(b.displaySettings.getSnapshot()).toMatchObject({ chatContentWidth: 924, chatFullWidth: false })
  })

  it('forwards wheel scrolling from a width handle to the transcript', () => {
    const b = mount(conversationSnapshot())
    const scrollport = b.view.container.querySelector('[data-conversation-scroll]') as HTMLElement
    const handle = b.view.container.querySelector('[data-width-handle="right"]') as HTMLElement
    const scrollBy = vi.fn()
    Object.defineProperty(scrollport, 'clientHeight', { value: 480, configurable: true })
    Object.defineProperty(scrollport, 'scrollBy', { value: scrollBy, configurable: true })
    scrollport.style.lineHeight = '20px'

    fireEvent.wheel(handle, { deltaY: 120, deltaMode: 0 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 120 })

    fireEvent.wheel(handle, { deltaY: 3, deltaMode: 1 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 60 })
    scrollport.style.lineHeight = 'normal'
    fireEvent.wheel(handle, { deltaY: 3, deltaMode: 1 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 48 })
    fireEvent.wheel(handle, { deltaY: -1, deltaMode: 2 })
    expect(scrollBy).toHaveBeenLastCalledWith({ top: -480 })
    const calls = scrollBy.mock.calls.length
    fireEvent.wheel(handle, { deltaY: 0, deltaMode: 0 })
    fireEvent.wheel(handle, { ctrlKey: true, deltaY: 120, deltaMode: 0 })
    expect(scrollBy).toHaveBeenCalledTimes(calls)

    scrollport.removeAttribute('data-conversation-scroll')
    const nestedScrollport = document.createElement('div')
    nestedScrollport.setAttribute('data-conversation-scroll', '')
    const nestedScrollBy = vi.fn()
    Object.defineProperty(nestedScrollport, 'scrollBy', { value: nestedScrollBy, configurable: true })
    scrollport.append(nestedScrollport)
    fireEvent.wheel(handle, { deltaY: 120, deltaMode: 0 })
    expect(scrollBy).toHaveBeenCalledTimes(calls)
    expect(nestedScrollBy).not.toHaveBeenCalled()
  })

  it('starts width dragging only from the primary pointer button', () => {
    const b = mount(conversationSnapshot())
    const handle = b.view.container.querySelector('[data-width-handle="right"]') as HTMLElement
    const captured = new Set<number>()
    Object.defineProperties(handle, {
      setPointerCapture: { configurable: true, value: (pointerId: number) => { captured.add(pointerId) } },
      releasePointerCapture: { configurable: true, value: (pointerId: number) => { captured.delete(pointerId) } },
      hasPointerCapture: { configurable: true, value: (pointerId: number) => captured.has(pointerId) },
    })
    fireEvent.pointerDown(handle, { pointerId: 1, button: 1, clientX: 800, clientY: 300 })
    expect(handle.hasAttribute('data-dragging')).toBe(false)
    fireEvent.pointerDown(handle, { pointerId: 2, button: 0, clientX: 800, clientY: 300 })
    expect(handle.hasAttribute('data-dragging')).toBe(true)
    fireEvent.pointerCancel(handle, { pointerId: 2 })
  })

  it('keeps the handles off the hero phase', () => {
    const b = mount(conversationSnapshot({ composerPhase: 'blank', blank: true }))
    expect(b.view.queryAllByRole('separator', { name: '调整对话内容宽度' })).toHaveLength(0)
    expect(b.view.container.querySelectorAll('[data-width-handle]')).toHaveLength(0)
  })

  it('renders the composer inert with the blocker\u2019s own reason', () => {
    const b = mount(conversationSnapshot(), undefined, undefined, {
      composerBlock: { reason: 'select a model first' },
    })
    const box = b.view.getByRole('textbox') as HTMLTextAreaElement
    // One disabled textarea with the blocker's placeholder, never a second
    // tree: the DOM survives the block being raised and cleared.
    expect(box.disabled).toBe(true)
    expect(box.placeholder).toBe('select a model first')
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(b.sink).not.toHaveBeenCalled()

    // The model seat stays live. Locking it too would leave the composer
    // asking for the one thing it prevents — every block this contract has is
    // cleared by choosing a model.
    const seat = (key: string) => b.seatOwners.filter(call => call.key === key).at(-1)?.owner
    expect(seat('conversation.input.model')).toMatchObject({
      locked: false,
      presentation: 'trigger',
      settingsSection: 'model',
    })
    expect(typeof (seat('conversation.input.model') as { onOpenSettings?: unknown } | undefined)?.onOpenSettings).toBe('function')
    expect(seat('conversation.input.plan')).toEqual({ locked: true })
  })

  it('hints the steward contract in the composer while the reserved space is active', () => {
    const policy = (steward?: boolean): ProjectUiPolicySnapshot => ({
      scope: 'project', theme: 'follow-user', revision: 1, accountPermissions: 'standard',
      ...(steward === undefined ? {} : { steward }),
    })
    const steward = mount(conversationSnapshot(), undefined, undefined, { projectPolicy: policy(true) })
    expect((steward.view.container.querySelector('textarea') as HTMLTextAreaElement).placeholder)
      .toBe('询问维护中枢，或描述要检查的对象…')
    const stewardHero = mount(
      conversationSnapshot({ composerPhase: 'blank', blank: true }), undefined, undefined,
      { projectPolicy: policy(true), summaryBlank: true },
    )
    expect((stewardHero.view.container.querySelector('textarea') as HTMLTextAreaElement).placeholder)
      .toBe('询问维护中枢，或描述要检查的对象…')
    const ordinary = mount(conversationSnapshot(), undefined, undefined, { projectPolicy: policy() })
    expect((ordinary.view.container.querySelector('textarea') as HTMLTextAreaElement).placeholder)
      .toBe('给COHARNESS发送消息')
    const personal = mount(conversationSnapshot())
    expect((personal.view.container.querySelector('textarea') as HTMLTextAreaElement).placeholder)
      .toBe('给COHARNESS发送消息')
  })

  it('follows the pane session\'s runtime, not the page scope', () => {
    // Workbench panes hold other scopes' conversations: an encoded key resolves
    // the session's project, and the steward hint follows that project only.
    const policy: ProjectUiPolicySnapshot = {
      scope: 'project', theme: 'follow-user', revision: 1, accountPermissions: 'standard',
      steward: true, stewardProjectIds: [11],
    }
    const encoded = (id: string): SessionId =>
      `dsh-session:v1:${encodeURIComponent(id)}` as SessionId
    const otherScopePane = mount(
      conversationSnapshot(), undefined, undefined,
      { projectPolicy: policy, sessionId: encoded('[9,"s1"]') },
    )
    expect((otherScopePane.view.container.querySelector('textarea') as HTMLTextAreaElement).placeholder)
      .toBe('给COHARNESS发送消息')
    const personalPane = mount(
      conversationSnapshot(), undefined, undefined,
      { projectPolicy: policy, sessionId: encoded('[null,"s1"]') },
    )
    expect((personalPane.view.container.querySelector('textarea') as HTMLTextAreaElement).placeholder)
      .toBe('给COHARNESS发送消息')
    const { steward: _scopeFlag, ...offScopePolicy } = policy
    const stewardElsewhere = mount(
      conversationSnapshot(), undefined, undefined,
      { projectPolicy: offScopePolicy, sessionId: encoded('[11,"s1"]') },
    )
    expect((stewardElsewhere.view.container.querySelector('textarea') as HTMLTextAreaElement).placeholder)
      .toBe('询问维护中枢，或描述要检查的对象…')
  })

  it('lets the no-workspace posture win over a block', () => {
    // Picking a workspace is the earlier prerequisite; naming a model first
    // would send the user somewhere they cannot act yet.
    const b = mount(conversationSnapshot({ composerPhase: 'blank' }), [], undefined, {
      summaryBlank: true,
      composerBlock: { reason: 'select a model first' },
    })
    const box = b.view.getByRole('textbox') as HTMLTextAreaElement
    expect(box.disabled).toBe(false)
    expect(box.readOnly).toBe(true)
    expect(box.getAttribute('aria-haspopup')).toBe('menu')
    expect(box.placeholder).not.toBe('select a model first')
    const modelSeat = b.seatOwners.filter(call => call.key === 'conversation.input.model').at(-1)?.owner
    expect(modelSeat).toMatchObject({
      locked: true,
      presentation: 'trigger',
      settingsSection: 'model',
    })
    expect(typeof (modelSeat as { onOpenSettings?: unknown } | undefined)?.onOpenSettings).toBe('function')
  })

  it('uses the local Workspace hint while a blank draft is not attached yet', () => {
    const b = mount(
      conversationSnapshot({ composerPhase: 'blank', blank: true }),
      [workspace('pending')],
      undefined,
      { summaryBlank: true, summaryWorkspaceId: wid('pending') },
    )
    expect(b.view.getByText('pending')).toBeTruthy()
    expect((b.pickerOwner() as { selectedId?: string }).selectedId).toBe('pending')
  })

  it('does not offer a deleted Workspace as the picker selection', () => {
    const b = mount(
      conversationSnapshot({ composerPhase: 'blank', blank: true }),
      [],
      undefined,
      { summaryBlank: true, summaryWorkspaceId: wid('deleted') },
    )
    expect((b.pickerOwner() as { selectedId?: string }).selectedId).toBeUndefined()
  })

  it('keeps composer text in the machine, mirrors to the chat store, and submits through the sink', () => {
    const b = mount(conversationSnapshot())
    const box = b.view.getByRole('textbox')
    expect((box as HTMLTextAreaElement).value).toBe('ordinary draft')
    fireEvent.change(box, { target: { value: 'ordinary revised' } })
    expect(b.chat.store.getSnapshot().draft).toBe('ordinary revised')
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(b.sink).toHaveBeenCalledWith('ordinary revised', [], [], 'queue', expect.any(AbortSignal))
    expect((b.view.getByRole('button', { name: 'Child' }) as HTMLButtonElement).disabled).toBe(true)
    expect(b.view.queryByText('Root')).toBeNull()
  })

  it('shows hierarchy only for subagents and opens their ordinary owner', () => {
    const b = mount(conversationSnapshot(), undefined, undefined, { summaryOrigin: 'subagent' })
    const root = b.view.getByRole('button', { name: 'Root' })
    expect((b.view.getByRole('button', { name: 'Child' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(root)
    expect(b.open).toHaveBeenCalledWith(sid('root'))
  })

  it('active phase: fixed header outside the scrollport; sticky composer seat inside it', () => {
    const b = mount(conversationSnapshot())
    const host = b.view.container.querySelector('[data-conversation-scroll]')
    const seat = b.view.container.querySelector('[data-composer-seat]')
    const header = b.view.container.querySelector('header')
    const textarea = b.view.container.querySelector('textarea')
    expect(host).not.toBeNull()
    expect(seat).not.toBeNull()
    expect(header).not.toBeNull()
    // Header is column chrome above the scrollport; the seat sticks inside it.
    expect(host?.contains(header)).toBe(false)
    expect(host?.contains(seat)).toBe(true)
    expect(seat?.contains(textarea)).toBe(true)
    expect(b.slotCalls).toContain('conversation.session.header.titleMeta')
    expect(b.slotCalls).toContain('conversation.session.header.actions')
    expect(b.slotCalls).toContain('conversation.session.header.utilities')
  })

  it('marks the title with a warning dot while a human answer is pending', () => {
    const b = mount(conversationSnapshot(), undefined, undefined, { summaryPending: true })
    expect(b.view.getByTitle(zh['session.status.waiting'])?.querySelector('[data-state="warning"]')).not.toBeNull()
  })

  it('shows an unacknowledged failure on an idle chat and prioritizes a new human request', () => {
    const failed = mount(conversationSnapshot(), undefined, undefined, { summaryFailed: true })
    expect(failed.view.getByTitle(zh['session.status.failed']).querySelector('[data-state="error"]')).not.toBeNull()
    cleanup()
    const pending = mount(conversationSnapshot(), undefined, undefined, { summaryFailed: true, summaryPending: true })
    expect(pending.view.queryByTitle(zh['session.status.failed'])).toBeNull()
    expect(pending.view.getByTitle(zh['session.status.waiting'])).toBeTruthy()
  })

  it('marks the title with an ongoing dot while the session runs, and none while idle', () => {
    const running = mount(conversationSnapshot(), undefined, undefined, { summaryRunning: true })
    expect(running.view.getByTitle(zh['session.status.running'])?.querySelector('[data-state="ongoing"]')).not.toBeNull()
    cleanup()

    const idle = mount(conversationSnapshot())
    expect(idle.view.queryByTitle(zh['session.status.running'])).toBeNull()
    expect(idle.view.queryByTitle(zh['session.status.waiting'])).toBeNull()
  })

  it('blank phase: header keeps only the corner seat, no title or utility chrome', () => {
    const b = mount(
      conversationSnapshot({ composerPhase: 'blank', blank: true }),
      undefined, undefined, { summaryBlank: true },
    )
    expect(b.view.container.querySelector('header')).not.toBeNull()
    expect(b.view.container.querySelector('[data-conversation-header-corner]')).not.toBeNull()
    expect(b.slotCalls).toContain('conversation.session.header.corner')
    expect(b.slotCalls).not.toContain('conversation.session.header.actions')
    expect(b.slotCalls).not.toContain('conversation.session.header.utilities')
    expect(b.view.container.querySelector('[role="tablist"]')).toBeNull()
  })

  it('sticky composer seat wraps the whole overlay chain, not only the fallback stack', () => {
    const b = mount(conversationSnapshot(), undefined, undefined, { overlayTakeover: true })
    const seat = b.view.container.querySelector('[data-composer-seat]')
    const takeover = b.view.getByTestId('composer-takeover')
    const fallback = b.view.container.querySelector('[data-chain-overlay-fallback="conversation.composer"]')
    expect(seat?.contains(takeover)).toBe(true)
    expect(seat?.contains(fallback)).toBe(true)
  })

  it('hero phase: same textarea, hero chrome, and draft discard confirmation', async () => {
    const b = mount(
      conversationSnapshot({ composerPhase: 'blank', blank: true }),
      [
        { ...workspace('one'), sessionIds: [SID] },
        { ...workspace('second'), title: 'Selected Folder' },
      ],
    )
    // Hero chrome present, view ring absent; scroll host already wraps the
    // resident composer so the blank → active flip does not remount it.
    const host = b.view.container.querySelector('[data-conversation-scroll]')
    const header = b.view.container.querySelector('header')
    expect(host).not.toBeNull()
    expect(header?.querySelector('[data-conversation-header-corner]')).not.toBeNull()
    expect(b.view.getByText('COHARNESS')).toBeTruthy()
    expect(b.view.queryByTestId('view-chat')).toBeNull()
    // The same machine-backed textarea is live in the hero, and the
    // persistence mirror stays bound (ConversationSession hides conversation
    // chrome for blank sessions): hero typing reaches the chat store.
    const box = b.view.getByRole('textbox')
    expect(host?.contains(box)).toBe(true)
    fireEvent.change(box, { target: { value: 'draft in hero' } })
    expect(b.chat.store.getSnapshot().draft).toBe('draft in hero')
    // Picker: a picked Workspace with a draft requires explicit confirmation;
    // cancelling keeps both the current Workspace and the draft.
    fireEvent.click(b.view.getByRole('button', { name: '选择工作区' }))
    const owner = b.pickerOwner() as { open: boolean; onPick(id: WorkspaceId): void }
    expect(owner.open).toBe(true)
    act(() => { owner.onPick(wid('second')) })
    expect(b.retargetWorkspace).not.toHaveBeenCalled()
    const discard = b.view.getByRole('dialog', { name: '切换工作区并放弃未发送内容？' })
    expect(discard).toBeTruthy()
    fireEvent.click(within(discard).getByRole('button', { name: '留在当前会话' }))
    expect(b.retargetWorkspace).not.toHaveBeenCalled()
    expect(b.chat.store.getSnapshot().draft).toBe('draft in hero')

    fireEvent.click(b.view.getByRole('button', { name: '选择工作区' }))
    const ownerAgain = b.pickerOwner() as { onPick(id: WorkspaceId): void }
    act(() => { ownerAgain.onPick(wid('second')) })
    const confirm = b.view.getByRole('dialog', { name: '切换工作区并放弃未发送内容？' })
    fireEvent.click(within(confirm).getByRole('button', { name: '放弃并切换' }))
    await vi.waitFor(() => {
      expect(b.retargetWorkspace).toHaveBeenCalledWith(wid('second'), { discardDraft: true })
    })
    expect(b.view.getByText('Selected Folder')).toBeTruthy()
  })

  it('treats whitespace as unsent draft content', () => {
    const b = mount(
      conversationSnapshot({ composerPhase: 'blank', blank: true }),
      [
        { ...workspace('one'), sessionIds: [SID] },
        { ...workspace('second'), title: 'Selected Folder' },
      ],
    )
    fireEvent.change(b.view.getByRole('textbox'), { target: { value: '   ' } })
    fireEvent.click(b.view.getByRole('button', { name: '选择工作区' }))
    const owner = b.pickerOwner() as { onPick(id: WorkspaceId): void }
    act(() => { owner.onPick(wid('second')) })
    expect(b.view.getByRole('dialog', { name: '切换工作区并放弃未发送内容？' })).toBeTruthy()
  })

  it('settling phase: a summary that does not prove the session blank hides the composer while it opens', () => {
    const b = mount(conversationSnapshot({ composerPhase: 'blank', blank: true, openState: 'loading' }))
    const root = b.view.container.querySelector('[data-phase]')
    expect(root?.getAttribute('data-phase')).toBe('settling')
    expect(b.view.queryByText('COHARNESS')).toBeNull()
  })

  it('settling phase: a session the list has no row for settles conservatively', () => {
    const b = mount(
      conversationSnapshot({ composerPhase: 'blank', blank: true, openState: 'loading' }),
      undefined,
      undefined,
      { omitSummaryRow: true },
    )
    const root = b.view.container.querySelector('[data-phase]')
    expect(root?.getAttribute('data-phase')).toBe('settling')
  })

  it('startup auto-selection: a summary-proven blank session opens straight into the hero', () => {
    const b = mount(
      conversationSnapshot({ composerPhase: 'blank', blank: true, openState: 'loading' }),
      undefined,
      undefined,
      { summaryBlank: true },
    )
    // The summary already proves the outcome, so the settling hide would only
    // blank the column for the history round-trip.
    act(() => { b.workspaces.set({ ...b.workspaces.getSnapshot(), initialSelectionPending: true }) })
    const root = b.view.container.querySelector('[data-phase]')
    expect(root?.getAttribute('data-phase')).toBe('hero')
    expect(b.view.getByText('COHARNESS')).toBeTruthy()
    expect(b.view.getByRole('textbox')).toBeTruthy()
    expect(b.view.queryByRole('status', { name: '正在加载工作区' })).toBeNull()
  })

  it('shows loading for an unresolved initial selection while retaining the empty composer nodes', () => {
    const b = mount(conversationSnapshot({ composerPhase: 'blank', blank: true }), undefined, undefined, {
      noSession: true, headerLeading: <button>切换工作台</button>,
    })
    const textarea = b.view.getByRole('textbox')
    act(() => { b.workspaces.set({ ...b.workspaces.getSnapshot(), initialSelectionPending: true }) })
    expect(b.view.getByRole('status', { name: '正在加载工作区' })).toBeTruthy()
    expect(b.view.queryByRole('textbox')).toBeNull()
    expect(b.view.container.querySelector('textarea')).toBe(textarea)
    expect(b.view.getByRole('button', { name: '切换工作台' }).closest('header')).not.toBeNull()
    act(() => {
      const state = { ...b.workspaces.getSnapshot() }
      delete state.initialSelectionPending
      b.workspaces.set(state)
    })
    expect(b.view.queryByRole('status', { name: '正在加载工作区' })).toBeNull()
    expect(b.view.getByRole('textbox')).toBe(textarea)
    expect(b.view.getAllByRole('button', { name: '切换工作台' })).toHaveLength(1)
  })

  it('same textarea DOM node survives the hero → active flip into the sticky scrollport', () => {
    const b = mount(conversationSnapshot({ composerPhase: 'blank', blank: true }))
    const before = b.view.getByRole('textbox')
    fireEvent.change(before, { target: { value: 'kept across flip' } })
    // First message landed: content exists, phase leaves blank. Composer
    // already sat in the resident scrollport during hero, so the textarea
    // node and InputHub draft both survive.
    b.session.set(conversationSnapshot({ composerPhase: 'active', blank: false }))
    b.rerender()
    const after = b.view.getByRole('textbox') as HTMLTextAreaElement
    expect(after).toBe(before)
    expect(after.value).toBe('kept across flip')
    expect(b.chat.store.getSnapshot().draft).toBe('kept across flip')
    expect(b.view.container.querySelector('[data-conversation-scroll]')?.contains(after)).toBe(true)
    expect(b.view.queryByText('COHARNESS')).toBeNull()
    expect(b.view.getByTestId('view-chat')).toBeTruthy()
  })

  it('keeps pending takeover interaction accessible outside the Chat view', () => {
    const b = mount(conversationSnapshot({ pending: [{} as never] }))
    act(() => { b.chat.actions.setView('trajectory') })
    expect(b.view.getByTestId('view-trajectory')).toBeTruthy()
    expect(b.view.getByRole('textbox')).toBeTruthy()
  })

  it('keeps the Chat fallback selected by id when a view is inserted before it', () => {
    const viewTabs: ViewTab[] = [
      { id: 'chat', label: 'Chat' },
      { id: 'trajectory', label: 'Trajectory' },
    ]
    const b = mount(conversationSnapshot(), undefined, undefined, { viewTabs })
    // A removed dynamic view leaves its persisted id behind. The visible
    // fallback is Chat and must stay Chat when another lower-order view lands.
    act(() => { b.chat.actions.setView('removed-view') })
    expect(b.view.getByTestId('view-chat')).toBeTruthy()

    viewTabs.unshift({ id: 'new-view', label: 'New view' })
    b.rerender()

    expect(b.view.getByTestId('view-chat')).toBeTruthy()
    expect(b.view.queryByTestId('view-new-view')).toBeNull()
    expect(b.view.getByRole('tab', { name: 'Chat' }).getAttribute('aria-selected')).toBe('true')
    expect(b.view.getByRole('tab', { name: 'New view' }).getAttribute('aria-selected')).toBe('false')
  })

  it('rolls the pending workspace label back when switching fails', async () => {
    const selectWorkspace = vi.fn(async () => { throw new Error('connect failed') })
    const b = mount(
      conversationSnapshot({ composerPhase: 'blank', blank: true }),
      [
        { ...workspace('one'), sessionIds: [SID] },
        { ...workspace('second'), title: 'Selected Folder' },
      ],
      selectWorkspace,
    )
    fireEvent.change(b.view.getByRole('textbox'), { target: { value: '' } })
    fireEvent.click(b.view.getByRole('button', { name: '选择工作区' }))
    const owner = b.pickerOwner() as { onPick(id: WorkspaceId): void }
    await act(async () => { owner.onPick(wid('second')); await Promise.resolve() })
    expect(selectWorkspace).toHaveBeenCalledWith(wid('second'), { discardDraft: false })
    expect(b.view.queryByText('Selected Folder')).toBeNull()
    expect(b.view.getByText('one')).toBeTruthy()
    expect(b.view.getByRole('alert').textContent).toBe('connect failed')
  })

  it('surfaces a session.create rejection as the localized workspace alert with the host reason', async () => {
    const rpcError = { code: 'workspace/forbidden', message: 'workspace path is not allowed', details: {} } as never
    const selectWorkspace = vi.fn(async () => { throw new SessionCreateError(rpcError, SID) })
    const b = mount(
      conversationSnapshot({ composerPhase: 'blank', blank: true }),
      [
        { ...workspace('one'), sessionIds: [SID] },
        { ...workspace('second'), title: 'Selected Folder' },
      ],
      selectWorkspace,
    )
    fireEvent.change(b.view.getByRole('textbox'), { target: { value: '' } })
    fireEvent.click(b.view.getByRole('button', { name: '选择工作区' }))
    const owner = b.pickerOwner() as { onPick(id: WorkspaceId): void }
    await act(async () => { owner.onPick(wid('second')); await Promise.resolve() })
    expect(b.view.getByRole('alert').textContent).toBe('无法打开该工作区：workspace path is not allowed（workspace/forbidden）')
    expect(b.view.getByText('one')).toBeTruthy()
  })

  it('blank session keeps the interactive picker chip (workspace switchable until the first message)', () => {
    const b = mount(conversationSnapshot({ composerPhase: 'blank', blank: true }))
    const chip = b.view.getByRole('button', { name: '选择工作区' })
    expect((chip as HTMLButtonElement).disabled).toBe(false)
    expect(b.slotCalls).toContain('conversation.hero.workspace')
    // The agent-preset chip sits in the same row, for the same reason: both
    // choices are only open before the first message.
    expect(b.slotCalls).toContain('conversation.hero.agentPreset')
  })

  it('prompt failure renders the promptError strip (ordinary failure, no transaction UI)', () => {
    const b = mount(conversationSnapshot({
      promptError: { op: 'send', error: { code: 'offline', message: 'Message send failed' } as never },
    }))
    expect(b.view.getByRole('alert').textContent).toContain('Message send failed (offline)')
    expect(b.view.queryByRole('button', { name: 'Retry' })).toBeNull()
  })
})

// The InputState store republishes only on member movement: session/queue
// notifies that leave input state untouched must not re-render subscribers.
describe('SessionInputShell publication stability', () => {
  function shellWithQueue() {
    let listener: (() => void) | undefined
    const items: QueuedMessage[] = []
    const queue = {
      getSnapshot: () => items,
      subscribe: (fn: () => void) => { listener = fn; return () => {} },
    }
    const sink = vi.fn(() => Promise.resolve({ kind: 'success' as const }))
    const shell = new SessionInputShell({
      actx: {} as ClientContext,
      queue,
      defaultSink: sink,
      commandImages: { serialize: () => Promise.resolve([]), release: () => {}, unsupportedNotice: (token: string) => `${token.trim()} images-unsupported` },
    })
    return { shell, sink, notify: () => listener?.() }
  }

  it('skips the store write when a queue notify leaves input state unchanged', () => {
    const { shell, notify } = shellWithQueue()
    const seen: string[] = []
    shell.state.subscribe(() => { seen.push(JSON.stringify(shell.state.getSnapshot().draft)) })
    notify()
    notify()
    expect(seen).toHaveLength(0)
    shell.setDraft('next')
    expect(seen).toHaveLength(1)
    shell.dispose()
  })

  it('publishes again when a member actually moves', () => {
    const { shell } = shellWithQueue()
    const seen: number[] = []
    shell.state.subscribe(() => { seen.push(shell.state.getSnapshot().draftRev) })
    shell.setDraft('a')
    shell.setDraft('ab')
    expect(seen).toHaveLength(2)
    shell.dispose()
  })
})

describe('ConversationContent pending intent', () => {
  const intent = (overrides: Partial<ConversationIntent> = {}): ConversationIntent => ({
    id: 'intent-1',
    sessionId: sid('session-intent-1'),
    draftId: 'draft-intent-1' as ConversationIntent['draftId'],
    target: { kind: 'personal', runtimeId: 'rt-1' as NonNullable<ConversationIntent['target']['runtimeId']> },
    label: 'windows-vps-47',
    text: 'keep this draft',
    phase: 'preparing',
    ...overrides,
  })

  it('mounts the draft composer inside the resident frame without any session surface', () => {
    const b = mount(conversationSnapshot())
    const before = b.slotCalls.length
    const onInput = vi.fn()
    const onRetry = vi.fn()
    const onHide = vi.fn()
    b.rerender({
      pendingIntent: intent(), onIntentInput: onInput, onIntentRetry: onRetry, onIntentHide: onHide,
    })
    const root = b.view.container.querySelector('[data-phase]')
    expect(root?.getAttribute('data-phase')).toBe('active')
    // The ambient session's chrome must not leak: no session header, no
    // transcript, no session-scoped composer or takeover chain.
    expect(root?.querySelector('[data-conversation-region="chat"]')?.getAttribute('data-conversation-session')).toBeNull()
    const calls = b.slotCalls.slice(before)
    expect(calls).not.toContain('conversation.session')
    expect(calls).not.toContain('conversation.session.header')
    expect(calls).not.toContain('conversation.composer.bar')
    const card = b.view.container.querySelector('[data-conversation-intent="intent-1"]')
    expect(card).not.toBeNull()
    const textarea = card?.querySelector('textarea')
    expect(textarea?.value).toBe('keep this draft')
    expect(b.view.getByText('正在准备对话，可以先写消息')).toBeTruthy()
    expect(b.view.queryByText('重试')).toBeNull()
    fireEvent.change(textarea as HTMLTextAreaElement, { target: { value: 'more text' } })
    expect(onInput).toHaveBeenCalledWith('intent-1', 'more text')
  })

  it('offers retry only while unavailable, reports denial, and always offers back', () => {
    const b = mount(conversationSnapshot())
    const onRetry = vi.fn()
    const onHide = vi.fn()
    b.rerender({
      pendingIntent: intent({ phase: 'unavailable' }),
      onIntentInput: vi.fn(), onIntentRetry: onRetry, onIntentHide: onHide,
    })
    expect(b.view.getByText('暂时无法打开对话，草稿保留在此标签页')).toBeTruthy()
    b.view.getByText('重试').click()
    expect(onRetry).toHaveBeenCalledWith('intent-1')
    b.view.getByText('返回').click()
    expect(onHide).toHaveBeenCalledOnce()
    b.rerender({ pendingIntent: intent({ phase: 'unavailable', failure: 'denied' }) })
    expect(b.view.getByText('当前账号没有操作此对话的权限，草稿保留在此标签页')).toBeTruthy()
  })

  it('announces a preset failure beside the retained draft and retries only the same intent on request', () => {
    const b = mount(conversationSnapshot())
    const onRetry = vi.fn()
    b.rerender({ pendingIntent: intent({ phase: 'unavailable', failure: 'preset-unavailable' }), onIntentRetry: onRetry })
    const card = b.view.container.querySelector('[data-conversation-intent="intent-1"]')!
    expect(card.getAttribute('data-intent-failure')).toBe('preset-unavailable')
    expect(card.querySelector('[role="status"]')?.textContent).toBe('当前电脑的对话预设或插件未就绪，请联系管理员检查；草稿已保留')
    expect(card.querySelector('textarea')?.value).toBe('keep this draft')
    expect(onRetry).not.toHaveBeenCalled()
    b.view.getByRole('button', { name: '检查后重试' }).click()
    expect(onRetry).toHaveBeenCalledExactlyOnceWith('intent-1')
  })
})
