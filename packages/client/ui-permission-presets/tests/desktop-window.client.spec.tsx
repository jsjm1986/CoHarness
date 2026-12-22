// @vitest-environment jsdom
/** Visible desktop phases and pointer, keyboard and touch-free placement of their window. */
import { act, cleanup, fireEvent, render, screen, within as scoped } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import type { DesktopConfirmation, SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { DesktopWindowState } from '../src/client/desktop-window-source.ts'
import { DesktopWindow, type DesktopWindowProps } from '../src/client/DesktopWindow.tsx'
import { desktopEn } from '../src/client/desktop-locales.ts'

beforeAll(() => {
  // jsdom implements neither pointer capture nor PointerEvent coordinates.
  HTMLElement.prototype.setPointerCapture = vi.fn()
})
afterEach(cleanup)

const value: DesktopConfirmation = { rootSessionId: 'root' as SessionId, nodeId: 'node', desktop: 'display', userId: 7, eligible: true,
  confirmed: true, occupancy: { available: true, inUse: true, heldByThisSession: true, queued: 0 }, idleTtlMs: 1_800_000 }
const picture = { id: 'one', mediaType: 'image/webp' as const, data: 'AAAA', capturedAt: Date.UTC(2026, 0, 1), app: 'Viewer', title: 'Report' }

/** Stable stand-in for the renderer's body portal. */
function Portal({ children }: { children?: ReactNode }) { return <div data-document-portal="">{children}</div> }

function show(state: Partial<DesktopWindowState> & { activity?: DesktopConfirmation['activity']; status?: DesktopConfirmation }, narrow = false) {
  const decide = vi.fn(async () => {}), collapse = vi.fn()
  const { activity, status = value, ...rest } = state
  const snapshot: DesktopWindowState = { collapsed: false, busy: false, failed: false, ...rest,
    status: { ...status, ...(activity === undefined ? {} : { activity }) } }
  const props = (current: DesktopWindowState) => ({
    useDesktopWindow: (select: (state: DesktopWindowState) => unknown) => select(current), decide, collapse,
    useMediaQuery: () => narrow, useDocumentPortal: () => Portal,
    useDocumentViewport: () => ({ width: 1200, height: 800 }),
    t: (key: keyof typeof desktopEn, params: Record<string, unknown> = {}) =>
      desktopEn[key].replace(/\{(\w+)\}/gu, (_match, name: string) => String(params[name])),
  }) as unknown as DesktopWindowProps
  const Host = ({ current }: { current: DesktopWindowState }) => <DesktopWindow {...props(current)} />
  const view = render(<Host current={snapshot} />)
  return { decide, collapse, view,
    update: (next: Partial<DesktopWindowState>) => { view.rerender(<Host current={{ ...snapshot, ...next }} />) } }
}
const float = () => screen.getByRole('region', { name: desktopEn.windowTitle })
const at = () => [float().style.left, float().style.top, float().style.width]

it('shows nothing without desktop activity', () => {
  const { view } = show({})
  expect(view.container.textContent).toBe('')
  expect(screen.queryByRole('region')).toBeNull()
})

it('asks for an application with its queue and release terms', () => {
  const f = show({ activity: { phase: 'applying' }, status: { ...value, confirmed: false } })
  expect(screen.getByRole('status').textContent).toBe(desktopEn.windowApply)
  expect(screen.getByText(/released after 30 minutes/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: desktopEn.confirm }))
  fireEvent.click(screen.getByRole('button', { name: desktopEn.decline }))
  expect(f.decide.mock.calls).toEqual([[true], [false]])
  f.update({ busy: true })
  expect(screen.getByRole('button', { name: desktopEn.saving })).toHaveProperty('disabled', true)
})

it('explains missing eligibility without offering an application', () => {
  show({ activity: { phase: 'applying' }, status: { ...value, confirmed: false, eligible: false } })
  expect(screen.getByText(desktopEn.ineligible)).toBeTruthy()
  expect(screen.queryByRole('button', { name: desktopEn.confirm })).toBeNull()
  expect(screen.getByRole('button', { name: desktopEn.decline })).toBeTruthy()
})

it('tells an applicant that other participants are missing', () => {
  show({ activity: { phase: 'applying' } })
  expect(screen.getByRole('status').textContent).toBe(desktopEn.windowOthers)
  expect(screen.queryByRole('button', { name: desktopEn.confirm })).toBeNull()
})

it('shows the queue position and cancels the request', () => {
  const f = show({ activity: { phase: 'waiting', position: 3 } })
  expect(screen.getByRole('status').textContent).toBe('Waiting for the desktop, number 3 in line')
  fireEvent.click(screen.getByRole('button', { name: desktopEn.cancelRequest }))
  expect(f.decide).toHaveBeenCalledExactlyOnceWith(false)
})

it('shows a saving decision and a failed save', () => {
  show({ activity: { phase: 'waiting', position: 1 }, busy: true, failed: true })
  expect(screen.getByRole('button', { name: desktopEn.saving })).toHaveProperty('disabled', true)
  expect(screen.getByRole('alert').textContent).toBe(desktopEn.windowFailed)
})

it('shows the observed window with its names and time, and hides it on request', () => {
  const f = show({ activity: { phase: 'held' }, status: { ...value, preview: {} }, frame: picture })
  const image = screen.getByRole('img', { name: 'Window the agent last looked at: Viewer · Report' })
  expect(image.getAttribute('src')).toBe('data:image/webp;base64,AAAA')
  expect(document.querySelector('time')!.dateTime).toBe('2026-01-01T00:00:00.000Z')
  fireEvent.click(screen.getByRole('button', { name: desktopEn.windowCollapse }))
  expect(f.collapse).toHaveBeenCalledExactlyOnceWith(true)
  f.update({ collapsed: true })
  expect(screen.queryByRole('img')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: desktopEn.windowExpand }))
  expect(f.collapse).toHaveBeenLastCalledWith(false)
})

it('explains a held desktop before its first picture and without preview permission', () => {
  const f = show({ activity: { phase: 'held' }, status: { ...value, preview: {} } })
  expect(screen.getByText(desktopEn.windowNoFrame)).toBeTruthy()
  f.view.unmount()
  show({ activity: { phase: 'held' } })
  expect(screen.getByRole('status').textContent).toBe(desktopEn.windowHeld)
  expect(screen.queryByText(desktopEn.windowNoFrame)).toBeNull()
  expect(screen.queryByRole('button', { name: desktopEn.windowCollapse })).toBeNull()
})

it('names a picture without application details after the desktop', () => {
  const { app: _app, title: _title, ...unnamed } = picture
  show({ activity: { phase: 'held' }, status: { ...value, preview: {} }, frame: unnamed })
  expect(screen.getByRole('img', { name: 'Window the agent last looked at: Desktop' })).toBeTruthy()
})

it('docks where the page offers no portal or media queries', () => {
  render(<DesktopWindow {...{
    useDesktopWindow: (select: (state: DesktopWindowState) => unknown) => select({ collapsed: false, busy: false, failed: false,
      status: { ...value, activity: { phase: 'held' } } }), t: (key: keyof typeof desktopEn) => desktopEn[key],
  } as unknown as DesktopWindowProps} />)
  expect(screen.getByRole('status').textContent).toBe(desktopEn.windowHeld)
})

it('docks above the input on narrow pages without placement controls', () => {
  const { view } = show({ activity: { phase: 'waiting', position: 1 } }, true)
  expect(scoped(view.container).getByRole('region', { name: desktopEn.windowTitle })).toBeTruthy()
  expect(screen.queryByRole('button', { name: desktopEn.windowMove })).toBeNull()
  expect(screen.queryByRole('button', { name: desktopEn.windowResize })).toBeNull()
})

it('moves and resizes by dragging and does not treat the drag as activation', () => {
  show({ activity: { phase: 'held' } })
  expect(at()).toEqual(['824px', '64px', '360px'])
  const handle = screen.getByRole('button', { name: desktopEn.windowMove }), resize = screen.getByRole('button', { name: desktopEn.windowResize })
  const drag = (target: HTMLElement, x: number, y: number) => {
    fireEvent.pointerDown(target, { button: 0, pointerId: 1, clientX: 500, clientY: 500 })
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 501, clientY: 501 })
    fireEvent.pointerMove(target, { pointerId: 2, clientX: 0, clientY: 0 })
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 500 + x, clientY: 500 + y })
  }
  drag(handle, -100, 40)
  expect(handle.dataset.dragging).toBe('true')
  fireEvent.lostPointerCapture(handle)
  fireEvent.click(handle, { detail: 1 })
  expect(at()).toEqual(['724px', '104px', '360px'])
  expect(handle.dataset.dragging).toBeUndefined()
  drag(resize, 60, 0)
  fireEvent.lostPointerCapture(resize)
  expect(at()).toEqual(['724px', '104px', '420px'])
  fireEvent.click(handle)
  expect(at()).toEqual(['764px', '784px', '420px'])
  fireEvent.pointerDown(handle, { button: 2, pointerId: 3, clientX: 0, clientY: 0 })
  fireEvent.pointerDown(handle, { button: 0, pointerId: 3, clientX: 0, clientY: 0 })
  fireEvent.click(handle, { detail: 1 })
  expect(screen.getByText(desktopEn['windowMoved.bottomLeft'])).toBeTruthy()
})

it('moves and resizes from the keyboard and steps through the corners without dragging', () => {
  show({ activity: { phase: 'held' } })
  const handle = screen.getByRole('button', { name: desktopEn.windowMove }), resize = screen.getByRole('button', { name: desktopEn.windowResize })
  fireEvent.keyDown(handle, { key: 'ArrowLeft' })
  fireEvent.keyDown(handle, { key: 'ArrowDown' })
  fireEvent.keyDown(handle, { key: 'a' })
  expect(at()).toEqual(['808px', '80px', '360px'])
  fireEvent.keyDown(resize, { key: 'ArrowUp' })
  expect(at()[2]).toBe('344px')
  fireEvent.keyDown(resize, { key: 'ArrowRight' })
  expect(at()[2]).toBe('360px')
  act(() => { handle.click() })
  expect(at()).toEqual(['824px', '784px', '360px'])
  expect(screen.getByText(desktopEn['windowMoved.bottomRight']).getAttribute('aria-live')).toBe('polite')
})
