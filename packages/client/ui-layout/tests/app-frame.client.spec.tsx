// @vitest-environment jsdom
/**
 * AppFrame interaction spec under the four-share props form: real layout
 * store instance (createLayoutStore().create() — the test-sanctioned engine
 * path), a recording renderSlot stub, and a render-prop SessionProvider stub
 * (the real one is framework-wired to the renderer host; its own behavior is
 * ui-renderer's spec territory). Drag sequences (pointer capture + rAF flush),
 * concession response to viewport change, and details staying mounted at
 * zero width are the preserved behavior assertions. jsdom has no layout
 * engine, so the frame width comes from a mocked getBoundingClientRect and
 * resizes are driven through the ResizeObserver stub.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useSyncExternalStore, type ReactNode } from 'react'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { holdInert } from '@deepseek-ai/dsh-client-ui-primitives'
import { AppFrame } from '@deepseek-ai/dsh-client-ui-layout/src/client/AppFrame.tsx'
import type { AppFrameProps } from '@deepseek-ai/dsh-client-ui-layout/src/client/AppFrame.tsx'
import { SIDEBAR_COLLAPSED, SIDEBAR_DEFAULT } from '@deepseek-ai/dsh-client-ui-layout/src/client/columns.ts'
import { createLayoutStore } from '@deepseek-ai/dsh-client-ui-layout/src/client/stores.ts'
import type {
  SessionId, SessionListState, WorkspaceListState,
} from '@deepseek-ai/dsh-client-runtime/client'

// Session selection controls for the SessionProvider and useSessions stubs.
const selectedSession = { current: 's-test' as SessionId | undefined }
const selectedSessionBlank = { current: false }
const baselinesReady = { current: true }

// Render-prop contract stub fed through the standard seat prop (the renderer
// injects the real one in production): session mode runs children(id), empty
// mode runs the empty branch — the frame must work against exactly this
// shape. Typed as the seat's own component type so the branded sessionId
// parameter stays contract-checked.
const SessionProviderStub: AppFrameProps['SessionProvider'] = ({ children, empty }) =>
  selectedSession.current === undefined ? <>{empty?.() ?? null}</> : <>{children(selectedSession.current)}</>


/** Observer stub: captures the callback so tests can fire resizes manually. */
let fireResize: (() => void) | null = null
class ResizeObserverStub {
  #cb: ResizeObserverCallback
  constructor(cb: ResizeObserverCallback) { this.#cb = cb }
  observe(): void { fireResize = () => { this.#cb([], this) } }
  unobserve(): void {}
  disconnect(): void { fireResize = null }
}

let frameWidth = 1920
let frameHeight = 1080

/** Test-local selector hook over a framework-neutral store instance. */
function hookOf<T>(inst: { subscribe: (fn: () => void) => () => void; getSnapshot: () => T }) {
  return function useSelector<S>(sel: (s: T) => S): S { return sel(useSyncExternalStore(inst.subscribe, inst.getSnapshot)) }
}

function mountFrame() {
  window.innerWidth = frameWidth // first-render viewport source before the observer fires
  const instance = createLayoutStore().create()
  // Key-echo locale stub: aria-labels assert against raw keys.
  const t = ((key: string) => key) as AppFrameProps['t']
  const slotCalls: { key: string; props: unknown }[] = []
  const renderSlot = ((key: string, owner: object, options?: { entryKey?: string; fallback?: ReactNode }) => {
    slotCalls.push({ key, props: owner })
    if (key === 'sidebar') return <div data-testid="sidebar-content" />
    if (key === 'main') return <div data-testid="center-content" />
    if (key === 'rightbar') return <div data-testid="details-content" />
    if (key === 'conversation.empty') return <div data-testid="empty-content" />
    if (key === 'shell.mobile.header.title') return options?.entryKey === 'plugins' ? 'Plugins' : options?.fallback
    return <div data-testid="other-content" />
  }) as AppFrameProps['renderSlot']
  const useSessions = ((sel: (s: SessionListState) => unknown) => {
    const current = selectedSession.current
    const sessionState = {
      ids: current === undefined ? [] : [current],
      byId: current === undefined
        ? {}
        : { [current]: { id: current, displayTitle: 'Test', running: false, blank: selectedSessionBlank.current, updatedAt: 1 } },
      current,
      phase: 'ready',
    } as SessionListState
    return sel(sessionState)
  }) as never
  const workspaceState: WorkspaceListState = {
    items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
    baselinesReady: baselinesReady.current, recentWorkspaceId: undefined,
  }
  const element = () => (
    <AppFrame
      useStore={hookOf(instance)}
      actions={instance.actions}
      renderSlot={renderSlot}
      useSessions={useSessions}
      useWorkspaces={((sel: (s: WorkspaceListState) => unknown) => sel(workspaceState)) as never}
      // AppFrame reads panel selection from the layout store; the standard
      // hook seat only satisfies GlobalStandardProps.
      usePanelInfo={() => { throw new Error('AppFrame reads panelInfo through the layout store') }}
      useRemoteAccess={() => true}
      SessionProvider={SessionProviderStub}
      t={t}
      dismissRightbar={() => { instance.actions.closeRightbar() }}
    />
  )
  const utils = render(element())
  // The mount-time observer tick pushes the frame width into the store so
  // ratio-based actions (openRightbar's 45% seed, setDetails clamps) resolve
  // against the real viewport like they do in production.
  act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
  const frame = utils.container.firstElementChild as HTMLElement
  return { instance, frame, slotCalls, rerenderFrame: () => { utils.rerender(element()) }, ...utils }
}

function tracks(frame: HTMLElement): number[] {
  // Three tracks in expanded/wide; medium drops the details track (overlay
  // panel) and reports it as 0 so width assertions stay uniform.
  const three = /^(\d+)px minmax\(0, 1fr\) (\d+)px$/.exec(frame.style.gridTemplateColumns)
  if (three !== null) return [Number(three[1]), Number(three[2])]
  const two = /^(\d+)px minmax\(0, 1fr\)$/.exec(frame.style.gridTemplateColumns)
  if (two !== null) return [Number(two[1]), 0]
  throw new Error(`unexpected template: ${frame.style.gridTemplateColumns}`)
}

function drag(handle: Element, fromX: number, toX: number): void {
  const down = new PointerEvent('pointerdown', { pointerId: 1, clientX: fromX, bubbles: true })
  const move = new PointerEvent('pointermove', { pointerId: 1, clientX: toX, bubbles: true })
  const up = new PointerEvent('pointerup', { pointerId: 1, clientX: toX, bubbles: true })
  act(() => { handle.dispatchEvent(down) })
  act(() => { handle.dispatchEvent(move); vi.advanceTimersByTime(20) })
  act(() => { handle.dispatchEvent(up) })
}

function touch(target: Element, type: string, points: readonly { clientX: number; clientY: number }[] = [], cancelable = true): Event {
  const event = new Event(type, { bubbles: true, cancelable })
  Object.defineProperty(event, 'touches', { value: points })
  act(() => { target.dispatchEvent(event) })
  return event
}

beforeEach(() => {
  frameWidth = 1920
  frameHeight = 1080
  selectedSession.current = 's-test' as SessionId
  selectedSessionBlank.current = false
  baselinesReady.current = true
  vi.useFakeTimers()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => { cb(0) }, 16) as unknown as number)
  vi.stubGlobal('cancelAnimationFrame', (h: number) => { clearTimeout(h) })
  window.innerWidth = frameWidth
  Element.prototype.getBoundingClientRect = function () {
    return {
      width: frameWidth,
      height: frameHeight,
      top: 0,
      left: 0,
      right: frameWidth,
      bottom: frameHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }
  }
  // jsdom lacks pointer capture: emulate per-element so hasPointerCapture gates pass.
  const captured = new WeakSet<Element>()
  Element.prototype.setPointerCapture = function () { captured.add(this) }
  Element.prototype.releasePointerCapture = function () { captured.delete(this) }
  Element.prototype.hasPointerCapture = function () { return captured.has(this) }
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('AppFrame', () => {
  it('shows the selected global page title and restores the conversation title on return', () => {
    frameWidth = 390
    const { container, instance } = mountFrame()
    const title = container.querySelector('[data-mobile-page-title]')!
    expect(title.textContent).toBe('Test')
    act(() => { instance.actions.selectPanel('plugins' as MainPanelId) })
    expect(title.textContent).toBe('Plugins')
    act(() => { instance.actions.selectPanel('untitled-panel' as MainPanelId) })
    expect(title.textContent).toBe('app.title')
    act(() => { instance.actions.selectPanel(null) })
    expect(title.textContent).toBe('Test')
  })

  it('renders three tracks from store state', () => {
    const { frame } = mountFrame()
    expect(tracks(frame)).toEqual([280, 0])
  })

  it('renders the session pair with empty owner shares (sessionId is framework-standard)', () => {
    const { slotCalls, getByTestId } = mountFrame()
    expect(getByTestId('center-content')).toBeTruthy()
    expect(getByTestId('details-content')).toBeTruthy()
    const keys = slotCalls.map(c => c.key)
    expect(keys).toContain('main')
    expect(keys).toContain('rightbar')
    expect(keys).not.toContain('conversation.empty')
    expect(slotCalls.find(c => c.key === 'main')!.props).toEqual({ compact: false })
    expect(slotCalls.find(c => c.key === 'rightbar')!.props).toMatchObject({ width: 864, viewportWidth: 1920, canShow: true })
  })

  it('keeps the conversation slot mounted while no session is current', () => {
    // No current session: the session-maybe conversation shell owns the New
    // Session view itself — the center column renders it unconditionally.
    selectedSession.current = undefined
    const { slotCalls, getByTestId } = mountFrame()
    expect(getByTestId('center-content')).toBeTruthy()
    expect(slotCalls.map(c => c.key)).toContain('main')
  })

  it('renders both column occupants before baselines settle (no loading gate)', () => {
    // No loading gate: a bare loading status reads worse than the shell's own
    // pending rendering — both occupants mount from first paint.
    baselinesReady.current = false
    const { slotCalls } = mountFrame()
    expect(slotCalls.map(c => c.key)).toContain('main')
    expect(slotCalls.map(c => c.key)).toContain('rightbar')
  })

  it('lets the tab owner report visibility across Session changes', () => {
    const { frame, instance, rerenderFrame } = mountFrame()
    act(() => { instance.actions.openRightbar(true, false) })
    expect(tracks(frame)).toEqual([280, 864])
    selectedSession.current = 's-next' as SessionId
    act(() => { rerenderFrame(); instance.actions.closeRightbar() })
    expect(tracks(frame)).toEqual([280, 0])
    expect(instance.getSnapshot().details).toBeNull() // no drag yet: nothing to preserve
    act(() => { instance.actions.openRightbar(true, false) })
    expect(tracks(frame)).toEqual([280, 864])
    selectedSession.current = undefined
    act(() => { rerenderFrame() })
    expect(tracks(frame)).toEqual([280, 0])
  })

  it('keeps details closed when the first Session materializes', () => {
    selectedSession.current = undefined
    const { frame, instance, rerenderFrame } = mountFrame()
    expect(tracks(frame)).toEqual([280, 0])
    expect(instance.getSnapshot().rightbarShown).toBe(false)

    selectedSession.current = 's-first' as SessionId
    act(() => { rerenderFrame() })
    expect(tracks(frame)).toEqual([280, 0])
  })

  it('sidebar slot receives live concession output as owner props', () => {
    const { slotCalls } = mountFrame()
    expect(slotCalls.find(c => c.key === 'sidebar')!.props).toEqual({ collapsed: false, width: 280 })
  })

  it('sidebar drag widens through rAF-batched pointer moves', () => {
    const { frame } = mountFrame()
    const handles = frame.querySelectorAll('[class*="handle"]')
    drag(handles[0]!, 280, 350)
    expect(tracks(frame)[0]).toBe(350)
  })

  it('details drag widens leftward (negative dx grows the panel)', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openRightbar(true, false) })
    const handles = frame.querySelectorAll('[class*="handle"]')
    drag(handles[1]!, 1056, 996) // 864 + 60 = 924
    expect(tracks(frame)[1]).toBe(924)
  })

  it('details drag can exceed the old pixel ceiling on wide viewports', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openRightbar(true, false) })
    const handles = frame.querySelectorAll('[class*="handle"]')
    // 1920 * 0.7 = 1344 is the drag ceiling; +500px lands on it.
    drag(handles[1]!, 1056, 556)
    expect(instance.getSnapshot().details).toBe(1344)
    expect(tracks(frame)).toEqual([280, 1240]) // available = 1920-280-400 < 1344
  })

  it('drag base is the rendered (concession-clamped) width, not the preference', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openRightbar(true, false) })
    const handles = frame.querySelectorAll('[class*="handle"]')
    drag(handles[1]!, 1056, 920) // widen past the resolved default → preference 1000
    expect(instance.getSnapshot().details).toBe(1000)
    frameWidth = 1250 // squeeze: details renders 570 while preference stays 1000
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(tracks(frame)).toEqual([280, 570])
    drag(handles[1]!, 670, 670)
    expect(instance.getSnapshot().details).toBe(1000)
    drag(handles[1]!, 670, 680) // shrink by 10 from the rendered width
    expect(instance.getSnapshot().details).toBe(560)
  })

  it('details column stays mounted at zero width', () => {
    const { frame, getByTestId } = mountFrame()
    expect(tracks(frame)).toEqual([280, 0])
    expect(getByTestId('details-content')).toBeTruthy()
    expect(frame.hasAttribute('data-details-collapsed')).toBe(true)
  })

  it('keeps one auxiliary root mounted and delegates its presentation at every width', () => {
    // Expanded band with a max-dragged sidebar: 1024-420-400 = 204 < 300, so
    // the open details reports canShow=false and takes no track.
    frameWidth = 1024
    const { frame, instance, slotCalls, getByTestId } = mountFrame()
    act(() => { instance.actions.setSidebar(420) })
    const latest = () => slotCalls.filter(c => c.key === 'rightbar').at(-1)!.props
    expect(latest()).toMatchObject({ width: 0, canShow: false })
    act(() => { instance.actions.openRightbar(true, false) })
    expect(tracks(frame)).toEqual([420, 0])
    frameWidth = 1920
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    // Never dragged: the width re-resolves at 45% of the widened viewport.
    expect(tracks(frame)).toEqual([420, 864])
    expect(latest()).toMatchObject({ width: 864, canShow: true })
    act(() => { instance.actions.closeRightbar() })
    expect(tracks(frame)).toEqual([420, 0])
    expect(getByTestId('details-content')).toBeTruthy()
    expect(frame.querySelector('[class*="detailsPanel"]')).toBeNull()
  })

  it('closed sidebar keeps its compact rail with mounted slot content and collapsed owner props', () => {
    const { frame, instance, slotCalls, getByTestId } = mountFrame()
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 0])
    expect(getByTestId('sidebar-content')).toBeTruthy()
    expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(true)
    const lastSidebarCall = slotCalls.filter(c => c.key === 'sidebar').at(-1)!
    expect(lastSidebarCall.props).toEqual({ collapsed: true, width: SIDEBAR_COLLAPSED })
  })

  it('viewport shrink triggers the concession chain via ResizeObserver', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openRightbar(true, false) })
    // A dragged pixel preference makes the concession observable (the ratio
    // default would simply re-resolve below the squeeze).
    drag(frame.querySelectorAll('[class*="handle"]')[1]!, 1056, 920)
    expect(instance.getSnapshot().details).toBe(1000)
    frameWidth = 1250
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(tracks(frame)).toEqual([280, 570])
    frameWidth = 1920
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(tracks(frame)).toEqual([280, 1000])
  })

  it('drag handles disappear for collapsed columns', () => {
    const { frame, instance } = mountFrame()
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(1)
    act(() => { instance.actions.openRightbar(true, false) })
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(2)
    act(() => { instance.actions.closeRightbar() })
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(1)
    act(() => { instance.actions.toggleSidebar() })
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(0)
  })
})

describe('AppFrame — medium-viewport auto-collapse', () => {
  it('mounts collapsed below the breakpoint with no sidebar handle', () => {
    frameWidth = 980
    const { frame, slotCalls } = mountFrame()
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 0])
    expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(true)
    expect(slotCalls.filter(c => c.key === 'sidebar').at(-1)!.props).toEqual({ collapsed: true, width: SIDEBAR_COLLAPSED })
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(0)
  })

  it('narrow toggle re-expands over the squeezed center and back', () => {
    frameWidth = 980
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([280, 0])
    expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(false)
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(1)
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 0])
  })

  it('a wide-closed preference re-expands at the contract default while narrow', () => {
    frameWidth = 1920
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleSidebar() }) // close while wide: preference 0
    frameWidth = 980
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([280, 0])
    expect(instance.getSnapshot().sidebar).toBe(0) // preference untouched
  })

  it('shrinking across the breakpoint auto-collapses; re-widening restores the drag width', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.setSidebar(400) })
    frameWidth = 980
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 0])
    frameWidth = 1920
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(tracks(frame)).toEqual([400, 0])
  })

  it('details opens as an overlay, not a grid track, and scrim-dismisses', () => {
    frameWidth = 980
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openRightbar(true, false) })
    // The track template ignores the open details (no third column).
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 0])
    const overlay = frame
    expect(!overlay.hasAttribute('data-details-collapsed')).toBe(true)
    expect(frame.hasAttribute('data-details-collapsed')).toBe(false)
    const scrims = frame.querySelectorAll('[class*="scrim"]')
    expect(scrims).toHaveLength(1) // details scrim only — no drawer in medium
    act(() => { (scrims[0] as HTMLElement).click() })
    expect(!overlay.hasAttribute('data-details-collapsed')).toBe(false)
    expect(instance.getSnapshot().rightbarShown).toBe(false)
  })

  it('opening details collapses the squeeze-open sidebar instead of crowding the center', () => {
    frameWidth = 900
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([280, 0])
    act(() => { instance.actions.openRightbar(true, false) })
    // One narrow surface at a time: the sidebar collapses rather than
    // squeezing the conversation between rail and overlay.
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 0])
    expect(!frame.hasAttribute('data-details-collapsed')).toBe(true)
  })

  it('the rail toggle while the details overlay is open swaps surfaces', () => {
    frameWidth = 900
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openRightbar(true, false) })
    expect(!frame.hasAttribute('data-details-collapsed')).toBe(true)
    act(() => { instance.actions.toggleSidebar() })
    expect(instance.getSnapshot().rightbarShown).toBe(false)
    expect(!frame.hasAttribute('data-details-collapsed')).toBe(false)
    expect(tracks(frame)).toEqual([280, 0])
  })
})

describe('AppFrame — compact drawer and overlay details', () => {
  it('keeps tab identity in the center while the sidebar is a rail before Session selection', () => {
    frameWidth = 900
    selectedSession.current = undefined
    const { frame, instance, slotCalls } = mountFrame()
    expect(frame.querySelector('[class*="railEnvironment"]')?.closest('[class*="centerCol"]')).toBeTruthy()
    expect(slotCalls.some(call => call.key === 'shell.mobile.header.context')).toBe(true)
    expect(slotCalls.some(call => call.key === 'shell.mobile.header.actions')).toBe(false)
    act(() => { instance.actions.toggleSidebar() })
    expect(frame.querySelector('[class*="railEnvironment"]')).toBeNull()
  })

  it('keeps tab identity outside the Session provider before a conversation is selected', () => {
    frameWidth = 390
    selectedSession.current = undefined
    const { slotCalls } = mountFrame()
    expect(slotCalls.some(call => call.key === 'shell.mobile.header.context')).toBe(true)
    expect(slotCalls.some(call => call.key === 'shell.mobile.header.actions')).toBe(false)
  })

  it('renders the topbar toggle, no columns template, and no drag handles', () => {
    frameWidth = 390
    const { frame, slotCalls } = mountFrame()
    expect(frame.getAttribute('data-viewport')).toBe('compact')
    expect(frame.style.gridTemplateColumns).toBe('') // CSS owns the compact template
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(0)
    const toggle = frame.querySelector('[class*="topbarToggle"]')!
    expect(toggle.getAttribute('aria-label')).toBe('drawer.open')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(frame.querySelector('[data-mobile-app-header]')?.textContent).toBe('Test')
    expect(slotCalls.find(c => c.key === 'main')?.props).toEqual({ compact: true })
    expect(slotCalls.some(c => c.key === 'shell.mobile.header.actions')).toBe(true)
  })

  it('marks a short compact frame for reduced vertical density', () => {
    frameWidth = 390
    frameHeight = 667
    const { frame } = mountFrame()
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(frame.hasAttribute('data-viewport-short')).toBe(true)
  })

  it('toggle opens the drawer with the expanded sidebar and the scrim closes it', () => {
    frameWidth = 390
    const { frame, slotCalls } = mountFrame()
    const toggle = frame.querySelector('[class*="topbarToggle"]') as HTMLElement
    const drawer = frame.querySelector('[class*="drawer"]')!
    expect(drawer.hasAttribute('data-open')).toBe(false)
    // The drawer fills min(82%, 300px) of the 390px frame — 300 wins here —
    // and the sidebar slot renders expanded at that exact width even while closed.
    expect(slotCalls.filter(c => c.key === 'sidebar').at(-1)!.props).toEqual({ collapsed: false, width: 300 })
    act(() => { toggle.click() })
    expect(drawer.hasAttribute('data-open')).toBe(true)
    expect(toggle.getAttribute('aria-label')).toBe('drawer.close')
    const drawerScrim = frame.querySelectorAll('[class*="scrim"]')[0] as HTMLElement
    expect(drawerScrim.hasAttribute('data-open')).toBe(true)
    act(() => { drawerScrim.click() })
    expect(drawer.hasAttribute('data-open')).toBe(false)
  })

  it('keeps a tap on an edge control when the finger moves slightly', () => {
    frameWidth = 390
    const { frame, instance, getByTestId } = mountFrame()
    const button = document.createElement('button')
    button.textContent = 'Copy'
    const copied = vi.fn()
    button.addEventListener('click', copied)
    getByTestId('center-content').append(button)
    expect(frame.querySelector('[class*="edgeZone"]')).toBeNull()
    expect(touch(button, 'touchstart', [{ clientX: 13, clientY: 332 }]).defaultPrevented).toBe(false)
    expect(touch(button, 'touchmove', [{ clientX: 15, clientY: 333 }]).defaultPrevented).toBe(false)
    expect(touch(button, 'touchend').defaultPrevented).toBe(false)
    button.click()
    expect(copied).toHaveBeenCalledOnce()
    expect(instance.getSnapshot().narrowExpanded).toBe(false)
  })

  it('opens from an edge gesture on content and closes from the drawer', () => {
    frameWidth = 390
    const { frame, instance, getByTestId } = mountFrame()
    const content = getByTestId('center-content')
    const drawer = getByTestId('sidebar-content').parentElement!
    touch(content, 'touchstart', [{ clientX: 13, clientY: 200 }])
    expect(touch(content, 'touchmove', [{ clientX: 180, clientY: 204 }]).defaultPrevented).toBe(true)
    expect(drawer.style.transform).not.toBe('')
    touch(content, 'touchend')
    expect(instance.getSnapshot().narrowExpanded).toBe(true)
    expect(drawer.hasAttribute('data-open')).toBe(true)
    touch(drawer, 'touchstart', [{ clientX: 180, clientY: 200 }])
    expect(touch(drawer, 'touchmove', [{ clientX: 20, clientY: 204 }]).defaultPrevented).toBe(true)
    touch(drawer, 'touchend')
    expect(instance.getSnapshot().narrowExpanded).toBe(false)
    expect(frame.querySelector('[class*="topbarToggle"]')?.getAttribute('aria-expanded')).toBe('false')
  })

  it.each(['open', 'close'] as const)('reserves the first small %s move before showing drawer movement', (kind) => {
    frameWidth = 390
    const { frame, instance, getByTestId } = mountFrame()
    const drawer = getByTestId('sidebar-content').parentElement!
    if (kind === 'close') act(() => { instance.actions.toggleSidebar() })
    const target = kind === 'open' ? getByTestId('center-content') : drawer
    const x0 = kind === 'open' ? 12 : 180
    const direction = kind === 'open' ? 1 : -1
    touch(target, 'touchstart', [{ clientX: x0, clientY: 200 }])
    expect(touch(target, 'touchmove', [{ clientX: x0, clientY: 200 }]).defaultPrevented).toBe(false)
    for (const distance of [8.22, 10.26, 12]) {
      expect(touch(target, 'touchmove', [{ clientX: x0 + direction * distance, clientY: 200 }]).defaultPrevented).toBe(true)
      expect(drawer.style.transform).toBe('')
      expect(instance.getSnapshot().narrowExpanded).toBe(kind === 'close')
    }
    touch(target, 'touchmove', [{ clientX: x0 + direction * 14.38, clientY: 200 }])
    expect(drawer.style.transform).not.toBe('')
    touch(target, 'touchmove', [{ clientX: x0 + direction * 150, clientY: 200 }])
    touch(target, 'touchend')
    expect(instance.getSnapshot().narrowExpanded).toBe(kind === 'open')
    expect(frame.querySelector('[class*="topbarToggle"]')?.getAttribute('aria-expanded')).toBe(String(kind === 'open'))
  })

  it.each(['open', 'close'] as const)('keeps the starting drawer state when a reserved %s move ends below the visual threshold', (kind) => {
    frameWidth = 390
    const { instance, getByTestId } = mountFrame()
    const drawer = getByTestId('sidebar-content').parentElement!
    if (kind === 'close') act(() => { instance.actions.toggleSidebar() })
    const target = kind === 'open' ? getByTestId('center-content') : drawer
    const x0 = kind === 'open' ? 12 : 180
    touch(target, 'touchstart', [{ clientX: x0, clientY: 200 }])
    const clientX = x0 + (kind === 'open' ? 8.22 : -8.22)
    expect(touch(target, 'touchmove', [{ clientX, clientY: 200 }]).defaultPrevented).toBe(true)
    touch(target, 'touchend')
    expect(instance.getSnapshot().narrowExpanded).toBe(kind === 'close')
    expect(drawer.style.transform).toBe('')
    expect(drawer.style.visibility).toBe('')
  })

  it.each([{ dx: 2, dy: 8 }, { dx: -8, dy: 0 }])('leaves a small initial native move $dx/$dy with its content', ({ dx, dy }) => {
    frameWidth = 390
    const { instance, getByTestId } = mountFrame()
    const content = getByTestId('center-content')
    touch(content, 'touchstart', [{ clientX: 12, clientY: 200 }])
    expect(touch(content, 'touchmove', [{ clientX: 12 + dx, clientY: 200 + dy }]).defaultPrevented).toBe(false)
    expect(touch(content, 'touchmove', [{ clientX: 180, clientY: 204 }]).defaultPrevented).toBe(false)
    touch(content, 'touchend')
    expect(instance.getSnapshot().narrowExpanded).toBe(false)
  })

  it.each(['uncancellable', 'multiple touches', 'touchcancel'] as const)('abandons reserved input after %s', (reason) => {
    frameWidth = 390
    const { instance, getByTestId } = mountFrame()
    const content = getByTestId('center-content')
    const drawer = getByTestId('sidebar-content').parentElement!
    touch(content, 'touchstart', [{ clientX: 12, clientY: 200 }])
    expect(touch(content, 'touchmove', [{ clientX: 20.22, clientY: 200 }]).defaultPrevented).toBe(true)
    if (reason === 'uncancellable') touch(content, 'touchmove', [{ clientX: 22.26, clientY: 200 }], false)
    else if (reason === 'multiple touches') {
      touch(content, 'touchmove', [{ clientX: 22.26, clientY: 200 }, { clientX: 40, clientY: 200 }])
    } else touch(content, 'touchcancel')
    expect(touch(content, 'touchmove', [{ clientX: 180, clientY: 204 }]).defaultPrevented).toBe(false)
    touch(content, 'touchend')
    expect(instance.getSnapshot().narrowExpanded).toBe(false)
    expect(drawer.style.transform).toBe('')
  })

  it('leaves non-edge horizontal gestures and edge vertical scrolling to their content', () => {
    frameWidth = 390
    const { instance, getByTestId } = mountFrame()
    const content = getByTestId('center-content')
    touch(content, 'touchstart', [{ clientX: 100, clientY: 200 }])
    expect(touch(content, 'touchmove', [{ clientX: 250, clientY: 200 }]).defaultPrevented).toBe(false)
    touch(content, 'touchend')
    touch(content, 'touchstart', [{ clientX: 13, clientY: 200 }])
    expect(touch(content, 'touchmove', [{ clientX: 14, clientY: 250 }]).defaultPrevented).toBe(false)
    expect(touch(content, 'touchmove', [{ clientX: 200, clientY: 260 }]).defaultPrevented).toBe(false)
    touch(content, 'touchend')
    expect(instance.getSnapshot().narrowExpanded).toBe(false)
  })

  it('measures the edge from the embedded frame and cancels without committing a swipe', () => {
    frameWidth = 390
    const { frame, instance, getByTestId, unmount } = mountFrame()
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(120, 0, 390, 844))
    const content = getByTestId('center-content')
    const drawer = getByTestId('sidebar-content').parentElement!
    touch(content, 'touchstart', [{ clientX: 125, clientY: 200 }])
    expect(touch(content, 'touchmove', [{ clientX: 300, clientY: 204 }]).defaultPrevented).toBe(true)
    touch(content, 'touchcancel')
    expect(instance.getSnapshot().narrowExpanded).toBe(false)
    expect(drawer.style.transform).toBe('')
    touch(content, 'touchstart', [{ clientX: 125, clientY: 200 }])
    touch(content, 'touchmove', [{ clientX: 300, clientY: 204 }])
    unmount()
    expect(drawer.style.transform).toBe('')
    expect(touch(content, 'touchmove', [{ clientX: 350, clientY: 204 }]).defaultPrevented).toBe(false)
    expect(instance.getSnapshot().narrowExpanded).toBe(false)
  })

  it('Escape closes the drawer and restores focus to the topbar toggle', () => {
    frameWidth = 390
    const { frame } = mountFrame()
    const toggle = frame.querySelector('[class*="topbarToggle"]') as HTMLButtonElement
    act(() => { toggle.click() })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }) })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(toggle)
  })

  it('isolates a closed compact drawer and releases only its own inert hold across resize and unmount', () => {
    frameWidth = 390
    const { frame, unmount, getByTestId } = mountFrame()
    const sidebar = getByTestId('sidebar-content')
    const drawer = sidebar.parentElement!
    expect(drawer.inert).toBe(true)
    const releaseOverlay = holdInert(drawer)
    const toggle = frame.querySelector<HTMLButtonElement>('[class*="topbarToggle"]')!
    act(() => { toggle.click() })
    expect(drawer.inert).toBe(true)
    releaseOverlay()
    expect(drawer.inert).toBe(false)
    act(() => { toggle.click() })
    expect(drawer.inert).toBe(true)
    frameWidth = 1920
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(drawer.inert).toBe(false)
    expect(getByTestId('sidebar-content')).toBe(sidebar)
    frameWidth = 390
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(drawer.inert).toBe(true)
    unmount()
    expect(drawer.inert).toBe(false)
  })

  it('session navigation dismisses the open drawer', () => {
    frameWidth = 390
    const { frame, rerenderFrame } = mountFrame()
    const toggle = frame.querySelector('[class*="topbarToggle"]') as HTMLElement
    act(() => { toggle.click() })
    const drawer = frame.querySelector('[class*="drawer"]')!
    expect(drawer.hasAttribute('data-open')).toBe(true)
    selectedSession.current = 's-next' as SessionId
    act(() => { rerenderFrame() })
    expect(drawer.hasAttribute('data-open')).toBe(false)
  })

  it('details opens edge to edge as an overlay and scrim-dismisses', () => {
    frameWidth = 390
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openRightbar(true, false) })
    const overlay = frame
    expect(!overlay.hasAttribute('data-details-collapsed')).toBe(true)
    const detailsScrim = frame.querySelectorAll('[class*="scrim"]')[1] as HTMLElement
    expect(detailsScrim.hasAttribute('data-open')).toBe(true)
    act(() => { detailsScrim.click() })
    expect(!overlay.hasAttribute('data-details-collapsed')).toBe(false)
    expect(instance.getSnapshot().rightbarShown).toBe(false)
  })

  it('shrinking a medium squeeze-open sidebar into compact drops it instead of opening the drawer', () => {
    frameWidth = 980
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleSidebar() }) // medium squeeze-open
    expect(tracks(frame)).toEqual([SIDEBAR_DEFAULT, 0])
    frameWidth = 390
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(frame.getAttribute('data-viewport')).toBe('compact')
    const drawer = frame.querySelector('[class*="drawer"]')!
    expect(drawer.hasAttribute('data-open')).toBe(false)
    expect(instance.getSnapshot().narrowExpanded).toBe(false)
  })

  it('keeps the sidebar mounted across compact and wide modes while replacing the topbar', () => {
    frameWidth = 390
    const { frame, getByTestId } = mountFrame()
    const sidebar = getByTestId('sidebar-content')
    expect(frame.querySelector('[class*="topbar"]')).not.toBeNull()
    frameWidth = 1920
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(frame.getAttribute('data-viewport')).toBe('wide')
    expect(frame.querySelector('[class*="topbar"]')).toBeNull()
    expect(frame.querySelector('[class*="drawer"]')).toBeNull()
    expect(tracks(frame)).toEqual([SIDEBAR_DEFAULT, 0])
    expect(getByTestId('sidebar-content')).toBe(sidebar)
    frameWidth = 390
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(frame.getAttribute('data-viewport')).toBe('compact')
    expect(getByTestId('sidebar-content')).toBe(sidebar)
  })
})

describe('AppFrame — viewport class stamp', () => {
  it('stamps data-viewport from the frame width and restamps on resize', () => {
    const { frame } = mountFrame()
    expect(frame.getAttribute('data-viewport')).toBe('wide')
    frameWidth = 1280
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(frame.getAttribute('data-viewport')).toBe('expanded')
    frameWidth = 900
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(frame.getAttribute('data-viewport')).toBe('medium')
    frameWidth = 390
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(frame.getAttribute('data-viewport')).toBe('compact')
  })
})

describe('AppFrame — guard branches', () => {
  it('pointer moves without capture are ignored (no width write)', () => {
    const { frame, instance } = mountFrame()
    const handle = frame.querySelectorAll('[class*="handle"]')[0]!
    const before = instance.getSnapshot().sidebar
    // Move + up without a preceding pointerdown: hasPointerCapture is false.
    act(() => {
      handle.dispatchEvent(new PointerEvent('pointermove', { pointerId: 9, clientX: 500, bubbles: true }))
      vi.advanceTimersByTime(20)
      handle.dispatchEvent(new PointerEvent('pointerup', { pointerId: 9, clientX: 500, bubbles: true }))
    })
    expect(instance.getSnapshot().sidebar).toBe(before)
  })

  it('two moves inside one frame coalesce through the pending rAF', () => {
    const { frame, instance } = mountFrame()
    const handle = frame.querySelectorAll('[class*="handle"]')[0]!
    act(() => { handle.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: 280, bubbles: true })) })
    act(() => {
      // Two moves before the frame flushes: the second must ride the pending
      // rAF (frame.current ??= guard), and the flush sees the latest x.
      handle.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 320, bubbles: true }))
      handle.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 340, bubbles: true }))
      vi.advanceTimersByTime(20)
    })
    act(() => { handle.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: 340, bubbles: true })) })
    expect(instance.getSnapshot().sidebar).toBe(340)
  })

  it('pointerup with a pending rAF cancels it and commits the final position', () => {
    const { frame, instance } = mountFrame()
    const handle = frame.querySelectorAll('[class*="handle"]')[0]!
    act(() => { handle.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: 280, bubbles: true })) })
    act(() => {
      handle.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 330, bubbles: true }))
      // No timer advance: the rAF is still pending when pointerup arrives.
      handle.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: 360, bubbles: true }))
    })
    expect(instance.getSnapshot().sidebar).toBe(360)
  })

  it.each(['lostpointercapture', 'pointercancel'])('drops a queued width when the gesture ends with %s', (kind) => {
    const { frame, instance } = mountFrame()
    const handle = frame.querySelector('[data-side="sidebar"]')!
    const send = (type: string, clientX: number) => {
      act(() => { handle.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX, bubbles: true })) })
    }
    send('pointerdown', 280)
    send('pointermove', 330)
    expect(handle.getAttribute('data-dragging')).toBe('true')
    handle.releasePointerCapture(1)
    send(kind, 330)
    act(() => { vi.advanceTimersByTime(20) })
    expect(instance.getSnapshot().sidebar).toBe(280)
    expect(handle.hasAttribute('data-dragging')).toBe(false)
  })

  it('zero-width resize reports are ignored (display:none window)', () => {
    const { frame } = mountFrame()
    frameWidth = 0
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    // Track template still reflects the last non-zero viewport.
    expect(tracks(frame)).toEqual([280, 0])
  })
})

describe('AppFrame — unmount with an in-flight resize frame', () => {
  it('cancels the pending rAF on unmount (no post-unmount setState)', () => {
    const { unmount } = mountFrame()
    frameWidth = 800
    act(() => { fireResize?.() }) // rAF scheduled, NOT flushed
    unmount()
    // Flushing after unmount must be a no-op (the frame was cancelled).
    expect(() => { vi.advanceTimersByTime(20) }).not.toThrow()
  })

  it('double resize inside one frame rides the pending rAF (??= guard)', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openRightbar(true, false) })
    frameWidth = 1250
    act(() => { fireResize?.(); fireResize?.(); vi.advanceTimersByTime(20) })
    // Untouched preference: the ratio default re-resolves at 563 < 570.
    expect(tracks(frame)).toEqual([280, 563])
  })
})
