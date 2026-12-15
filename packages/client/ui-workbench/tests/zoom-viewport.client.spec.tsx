// @vitest-environment jsdom
/** Shared zoom fitting follows pane size until the reader selects a fixed scale. */
import { useState, type CSSProperties } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { fitWidthZoom, ZoomViewport, zoomSurfaceClass } from '../src/client/contract/zoom/ZoomViewport.tsx'
import { FIT_WIDTH, type ZoomPreference } from '../src/client/contract/zoom/types.ts'

let width = 500
const resizeNotifications = new Set<() => void>()
let elementFromPointDescriptor: PropertyDescriptor | undefined

beforeEach(() => {
  width = 500
  elementFromPointDescriptor = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => null })
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
  vi.stubGlobal('ResizeObserver', class implements ResizeObserver {
    private readonly targets = new Set<Element>()
    private readonly publish: () => void
    constructor(callback: ResizeObserverCallback) {
      this.publish = () => { callback([], this) }
    }
    observe(target: Element): void { this.targets.add(target); resizeNotifications.add(this.publish) }
    unobserve(target: Element): void {
      this.targets.delete(target)
      if (this.targets.size === 0) resizeNotifications.delete(this.publish)
    }
    disconnect(): void { this.targets.clear(); resizeNotifications.delete(this.publish) }
  })
})

afterEach(() => {
  cleanup()
  resizeNotifications.clear()
  if (elementFromPointDescriptor === undefined) Reflect.deleteProperty(document, 'elementFromPoint')
  else Object.defineProperty(document, 'elementFromPoint', elementFromPointDescriptor)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('fits without upscaling, follows resize, and leaves fixed zoom unchanged', () => {
  const onRenderZoom = vi.fn()
  function View() {
    const [preference, setPreference] = useState<ZoomPreference>(FIT_WIDTH)
    return <ZoomViewport preference={preference} intrinsicWidth={1000} horizontalInset={20}
      labels={{ controls: 'Zoom controls', menu: 'Choose zoom', out: 'Zoom out', into: 'Zoom in',
        fitWidth: 'Fit width', value: percent => `${String(percent)}%` }} signal={new AbortController().signal}
      scrollportRef={() => {}} onPreference={setPreference} onRenderZoom={onRenderZoom}>
      <div className={zoomSurfaceClass} style={{ '--document-zoom-width': '1000px' } as CSSProperties} />
    </ZoomViewport>
  }
  const view = render(<View />)
  expect(screen.getByRole('button', { name: 'Choose zoom' }).textContent).toContain('48%')
  expect(onRenderZoom).toHaveBeenLastCalledWith(0.48)
  expect(view.container.querySelector('[data-document-zoom-mode]')?.getAttribute('data-document-zoom-mode')).toBe('fit-width')
  width = 320
  act(() => { for (const notify of [...resizeNotifications]) notify() })
  expect(screen.getByRole('button', { name: 'Choose zoom' }).textContent).toContain('30%')
  expect(onRenderZoom).toHaveBeenLastCalledWith(0.3)
  fireEvent.click(screen.getByRole('button', { name: 'Choose zoom' }))
  expect(screen.getByRole('menuitemradio', { name: 'Fit width', checked: true })).toBeTruthy()
  fireEvent.click(screen.getByRole('menuitemradio', { name: '100%' }))
  width = 220
  act(() => { for (const notify of [...resizeNotifications]) notify() })
  expect(screen.getByRole('button', { name: 'Choose zoom' }).textContent).toContain('100%')
  expect(onRenderZoom).toHaveBeenLastCalledWith(1)
  fireEvent.click(screen.getByRole('button', { name: 'Choose zoom' }))
  expect(screen.getByRole('menuitemradio', { name: '100%', checked: true })).toBeTruthy()
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Fit width' }))
  expect(screen.getByRole('button', { name: 'Choose zoom' }).textContent).toContain('20%')
  fireEvent.wheel(view.container.querySelector('[data-document-zoom-scrollport]') as HTMLDivElement,
    { ctrlKey: true, deltaY: 40 })
  expect(screen.getByRole('button', { name: 'Choose zoom' }).textContent).toContain('20%')
  expect(view.container.querySelector('[data-document-zoom-mode]')?.getAttribute('data-document-zoom-mode')).toBe('fit-width')
  width = 320
  act(() => { for (const notify of [...resizeNotifications]) notify() })
  expect(screen.getByRole('button', { name: 'Choose zoom' }).textContent).toContain('30%')
})

it('resolves missing and small content to 100 percent', () => {
  expect(fitWidthZoom(200, undefined, 24)).toBe(1)
  expect(fitWidthZoom(200, 0, 24)).toBe(1)
  expect(fitWidthZoom(200, 100, 24)).toBe(1)
})

it('fits the initial pane and allows fixed zoom without resize observation', () => {
  vi.stubGlobal('ResizeObserver', undefined)
  const onPreference = vi.fn()
  render(<ZoomViewport preference={FIT_WIDTH} intrinsicWidth={1000} horizontalInset={20}
    labels={{ controls: 'Zoom controls', menu: 'Choose zoom', out: 'Zoom out', into: 'Zoom in',
      fitWidth: 'Fit width', value: percent => `${String(percent)}%` }} signal={new AbortController().signal}
    scrollportRef={() => {}} onPreference={onPreference}>
    <div className={zoomSurfaceClass} />
  </ZoomViewport>)
  const menu = screen.getByRole('button', { name: 'Choose zoom' })
  expect(menu.textContent).toContain('48%')
  fireEvent.click(menu)
  fireEvent.click(screen.getByRole('menuitemradio', { name: '100%' }))
  expect(onPreference).toHaveBeenCalledExactlyOnceWith({ kind: 'fixed', scale: 1 })
  expect(menu.textContent).toContain('100%')
})

it('keeps a centred surface point under the pointer while crossing into overflow', () => {
  const onPreference = vi.fn()
  const view = render(<ZoomViewport preference={{ kind: 'fixed', scale: 0.5 }} intrinsicWidth={400}
    labels={{ controls: 'Zoom controls', menu: 'Choose zoom', out: 'Zoom out', into: 'Zoom in',
      fitWidth: 'Fit width', value: percent => `${String(percent)}%` }} signal={new AbortController().signal}
    scrollportRef={() => {}} onPreference={onPreference}>
    <div className={zoomSurfaceClass} data-document-zoom-surface
      style={{ '--document-zoom-width': '400px' } as CSSProperties} />
  </ZoomViewport>)
  const frame = view.container.querySelector('[data-document-zoom-frame]') as HTMLElement
  const scrollport = view.container.querySelector('[data-document-zoom-scrollport]') as HTMLDivElement
  const surface = view.container.querySelector('[data-document-zoom-surface]') as HTMLDivElement
  Object.defineProperties(scrollport, {
    clientWidth: { configurable: true, value: 600 },
    clientHeight: { configurable: true, value: 400 },
  })
  scrollport.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 400,
    width: 600, height: 400, toJSON: () => ({}) })
  surface.getBoundingClientRect = () => {
    const scale = Number(frame.style.getPropertyValue('--document-zoom'))
    const surfaceWidth = 400 * scale
    const surfaceHeight = 200 * scale
    const left = (surfaceWidth < 600 ? (600 - surfaceWidth) / 2 : 0) - scrollport.scrollLeft
    const top = (400 - surfaceHeight) / 2 - scrollport.scrollTop
    return { x: left, y: top, left, top, right: left + surfaceWidth, bottom: top + surfaceHeight,
      width: surfaceWidth, height: surfaceHeight, toJSON: () => ({}) }
  }
  const elementFromPoint = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => surface })
  try {
    for (let index = 0; index < 3; index++) {
      scrollport.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true,
        deltaY: -40, clientX: 300, clientY: 200 }))
    }
    const scale = 0.5 * Math.exp(1.2)
    expect(Number(frame.style.getPropertyValue('--document-zoom'))).toBeCloseTo(scale)
    expect(scrollport.scrollLeft).toBeCloseTo((400 * scale - 600) / 2)
    expect(scrollport.scrollTop).toBeCloseTo(0)
    expect(onPreference).not.toHaveBeenCalled()
  } finally {
    if (elementFromPoint === undefined) Reflect.deleteProperty(document, 'elementFromPoint')
    else Object.defineProperty(document, 'elementFromPoint', elementFromPoint)
  }
})

it('keeps the pointer over the same scroll position when a virtual spacer has no page', () => {
  const view = render(<ZoomViewport preference={{ kind: 'fixed', scale: 1 }} intrinsicWidth={300}
    labels={{ controls: 'Zoom controls', menu: 'Choose zoom', out: 'Zoom out', into: 'Zoom in',
      fitWidth: 'Fit width', value: percent => `${String(percent)}%` }} signal={new AbortController().signal}
    onPreference={() => {}}>
    <div data-document-zoom-row><div hidden data-document-zoom-surface /></div>
  </ZoomViewport>)
  const scrollport = view.container.querySelector('[data-document-zoom-scrollport]') as HTMLElement
  const row = view.container.querySelector('[data-document-zoom-row]')
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => row })
  scrollport.scrollTop = 80
  fireEvent.wheel(scrollport, { ctrlKey: true, clientX: 50, clientY: 20, deltaY: -20 })
  expect(scrollport.scrollTop).toBeCloseTo(100 * Math.exp(0.2) - 20)
})

it.each(['button', 'wheel'])('enlarges the current page from its own fitted width using %s', (method) => {
  const view = render(<ZoomViewport preference={FIT_WIDTH} intrinsicWidth={1000}
    labels={{ controls: 'Zoom controls', menu: 'Choose zoom', out: 'Zoom out', into: 'Zoom in',
      fitWidth: 'Fit width', value: percent => `${String(percent)}%` }} signal={new AbortController().signal}
    onPreference={() => {}}>
    <div data-document-zoom-surface style={{ '--document-zoom-width': '625px' } as CSSProperties} />
  </ZoomViewport>)
  const frame = view.container.querySelector('[data-document-zoom-frame]') as HTMLElement
  const scrollport = view.container.querySelector('[data-document-zoom-scrollport]') as HTMLElement
  const surface = view.container.querySelector('[data-document-zoom-surface]') as HTMLElement
  surface.getBoundingClientRect = () => {
    const measured = frame.dataset.documentZoomMode === 'fit-width' ? 500 : 625 * Number(frame.style.getPropertyValue('--document-zoom'))
    return new DOMRect(0, 0, measured, 2 * measured)
  }
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => surface })
  if (method === 'button') fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
  else fireEvent.wheel(scrollport, { ctrlKey: true, clientX: 80, clientY: 90, deltaY: -10 })
  expect(surface.getBoundingClientRect().width).toBeCloseTo(method === 'button' ? 625 : 500 * Math.exp(0.1))
})

it.each([true, false])('anchors a fitted page across a zoom (new width measurable: %s)', (measurable) => {
  const view = render(<ZoomViewport preference={FIT_WIDTH} intrinsicWidth={1000}
    labels={{ controls: 'Zoom controls', menu: 'Choose zoom', out: 'Zoom out', into: 'Zoom in',
      fitWidth: 'Fit width', value: percent => `${String(percent)}%` }} signal={new AbortController().signal}
    onPreference={() => {}}>
    <div data-document-zoom-surface />
  </ZoomViewport>)
  const frame = view.container.querySelector('[data-document-zoom-frame]') as HTMLElement
  const scrollport = view.container.querySelector('[data-document-zoom-scrollport]') as HTMLElement
  const surface = view.container.querySelector('[data-document-zoom-surface]') as HTMLElement
  surface.getBoundingClientRect = () => {
    const measured = frame.dataset.documentZoomMode === 'fit-width' ? 500 : (measurable ? 750 : 0) * Number(frame.style.getPropertyValue('--document-zoom'))
    return new DOMRect(0, -100, measured, 2 * measured)
  }
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => surface })
  fireEvent.click(screen.getByRole('button', { name: 'Choose zoom' }))
  fireEvent.click(screen.getByRole('menuitemradio', { name: '100%' }))
  const delta = measurable ? 0.5 : 1
  expect(scrollport.scrollLeft).toBeCloseTo(scrollport.clientWidth / 2 * delta)
  expect(scrollport.scrollTop).toBeCloseTo((scrollport.clientHeight / 2 + 100) * delta)
  const top = scrollport.scrollTop
  fireEvent.click(screen.getByRole('button', { name: 'Choose zoom' }))
  fireEvent.click(screen.getByRole('menuitemradio', { name: '100%' }))
  expect(scrollport.scrollTop).toBe(top)
})

it.each([20, 480])('anchors the current page across a fixed virtual spacer at margin x=%i', (clientX) => {
  const view = render(<ZoomViewport preference={{ kind: 'fixed', scale: 1 }} intrinsicWidth={300}
    labels={{ controls: 'Zoom controls', menu: 'Choose zoom', out: 'Zoom out', into: 'Zoom in',
      fitWidth: 'Fit width', value: percent => `${String(percent)}%` }} signal={new AbortController().signal}
    onPreference={() => {}}>
    <div style={{ height: 50_000 }} />
    <div data-document-zoom-row><div data-document-zoom-surface /></div>
  </ZoomViewport>)
  const frame = view.container.querySelector('[data-document-zoom-frame]') as HTMLElement
  const scrollport = view.container.querySelector('[data-document-zoom-scrollport]') as HTMLElement
  const row = view.container.querySelector('[data-document-zoom-row]') as HTMLElement
  const surface = view.container.querySelector('[data-document-zoom-surface]') as HTMLElement
  scrollport.scrollTop = 50_120
  surface.getBoundingClientRect = () => {
    const scale = Number(frame.style.getPropertyValue('--document-zoom'))
    return new DOMRect((width - 300 * scale) / 2, 50_000 - scrollport.scrollTop, 300 * scale, 600 * scale)
  }
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => row })
  fireEvent.wheel(scrollport, { ctrlKey: true, clientX, clientY: 100, deltaY: -20 })
  expect(scrollport.scrollTop).toBeCloseTo(50_000 + 220 * Math.exp(0.2) - 100)
})

it('reveals from the bottom zone and delays hiding while controls stay active', async () => {
  vi.useFakeTimers()
  const view = render(<ZoomViewport preference={FIT_WIDTH} intrinsicWidth={400}
    labels={{ controls: 'Zoom controls', menu: 'Choose zoom', out: 'Zoom out', into: 'Zoom in',
      fitWidth: 'Fit width', value: percent => `${String(percent)}%` }} signal={new AbortController().signal}
    scrollportRef={() => {}} onPreference={() => {}}>
    <div className={zoomSurfaceClass} style={{ '--document-zoom-width': '400px' } as CSSProperties} />
  </ZoomViewport>)
  const frame = view.container.querySelector('[data-document-zoom-frame]') as HTMLElement
  const controls = view.container.querySelector('[data-document-zoom-controls]') as HTMLElement
  frame.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 500, bottom: 400,
    width: 500, height: 400, toJSON: () => ({}) })
  expect(controls.hasAttribute('data-document-zoom-visible')).toBe(false)
  fireEvent.pointerMove(frame, { pointerType: 'mouse', clientY: 350 })
  expect(controls.getAttribute('data-document-zoom-visible')).toBe('true')
  fireEvent.pointerMove(frame, { pointerType: 'mouse', clientY: 100 })
  await act(async () => { await vi.advanceTimersByTimeAsync(419) })
  expect(controls.getAttribute('data-document-zoom-visible')).toBe('true')
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  expect(controls.hasAttribute('data-document-zoom-visible')).toBe(false)

  fireEvent.pointerMove(frame, { pointerType: 'mouse', clientY: 350 })
  fireEvent.pointerEnter(controls)
  fireEvent.pointerMove(frame, { pointerType: 'mouse', clientY: 100 })
  await act(async () => { await vi.advanceTimersByTimeAsync(500) })
  expect(controls.getAttribute('data-document-zoom-visible')).toBe('true')
  fireEvent.pointerLeave(controls)
  await act(async () => { await vi.advanceTimersByTimeAsync(420) })
  expect(controls.hasAttribute('data-document-zoom-visible')).toBe(false)

  const menuButton = screen.getByRole('button', { name: 'Choose zoom' })
  fireEvent.focus(menuButton)
  expect(controls.getAttribute('data-document-zoom-visible')).toBe('true')
  fireEvent.pointerLeave(frame)
  await act(async () => { await vi.advanceTimersByTimeAsync(500) })
  expect(controls.getAttribute('data-document-zoom-visible')).toBe('true')
  fireEvent.blur(menuButton)
  await act(async () => { await vi.advanceTimersByTimeAsync(420) })
  expect(controls.hasAttribute('data-document-zoom-visible')).toBe(false)

  fireEvent.pointerMove(frame, { pointerType: 'mouse', clientY: 350 })
  fireEvent.click(menuButton)
  fireEvent.pointerLeave(frame)
  await act(async () => { await vi.advanceTimersByTimeAsync(500) })
  expect(controls.getAttribute('data-document-zoom-visible')).toBe('true')
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  await act(async () => { await vi.advanceTimersByTimeAsync(420) })
  expect(controls.hasAttribute('data-document-zoom-visible')).toBe(false)
  view.unmount()
  expect(vi.getTimerCount()).toBe(0)
})
