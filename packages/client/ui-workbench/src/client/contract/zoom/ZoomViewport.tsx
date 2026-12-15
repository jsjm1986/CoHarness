/** Shared zoom viewport, gesture handling, anchoring, and fit-width measurement. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent,
  type ReactNode, type RefCallback } from 'react'
import { ZoomControls, type ZoomControlsHandle } from './ZoomControls.tsx'
import { FIT_WIDTH, MAX_FIXED_ZOOM, MIN_FIXED_ZOOM, type ZoomLabels, type ZoomPreference } from './types.ts'
import css from './ZoomViewport.module.css'

const PINCH_SETTLE_DELAY_MS = 120
const CONTROLS_HIDE_DELAY_MS = 420
const CONTROLS_REVEAL_HEIGHT_PX = 72

interface PointerAnchor {
  readonly surface: HTMLElement
  readonly width: number
  readonly x: number
  readonly y: number
  readonly clientX: number
  readonly clientY: number
}

function pointerAnchor(scrollport: HTMLElement, clientX: number, clientY: number): PointerAnchor | undefined {
  const lookup: unknown = Reflect.get(document, 'elementFromPoint')
  if (typeof lookup !== 'function') return undefined
  const hit: unknown = Reflect.apply(lookup, document, [clientX, clientY])
  if (!(hit instanceof Element) || !scrollport.contains(hit)) return undefined
  // A page margin shares its row's vertical scale. Virtual spacers outside the row stay fixed.
  const surface = hit.closest<HTMLElement>('[data-document-zoom-surface]')
    ?? hit.closest('[data-document-zoom-row]')?.querySelector<HTMLElement>('[data-document-zoom-surface]:not([hidden])')
  if (surface == null) return undefined
  const bounds = surface.getBoundingClientRect()
  return { surface, width: bounds.width, x: clientX - bounds.left, y: clientY - bounds.top, clientX, clientY }
}

/** @returns an actual-size scale that only shrinks content wider than the viewport. */
export function fitWidthZoom(viewportWidth: number, intrinsicWidth: number | undefined, horizontalInset = 0): number {
  if (intrinsicWidth === undefined || intrinsicWidth <= 0) return 1
  return Math.min(1, Math.max(1, viewportWidth - horizontalInset) / intrinsicWidth)
}

/** Shared viewport inputs for renderer-owned content and tab state. */
export interface ZoomViewportProps {
  readonly preference: ZoomPreference
  readonly intrinsicWidth: number | undefined
  readonly horizontalInset?: number
  readonly labels: ZoomLabels
  readonly signal: AbortSignal
  /** External consumers of the owned scrolling element; optional when the viewport owns scrolling alone. */
  readonly scrollportRef?: RefCallback<HTMLElement>
  readonly onPreference: (preference: ZoomPreference) => void
  /** Resolved scale after a gesture settles or fit-width measurement changes. */
  readonly onRenderZoom?: (zoom: number) => void
  readonly children: ReactNode
}

/**
 * Keep zoom controls and trackpad gestures independent from document rendering.
 * @param props - renderer content, intrinsic width, tab preference, and localized labels.
 * @returns the owned scrollport and zoom controls, with a separate touch control row.
 */
export function ZoomViewport(props: ZoomViewportProps): ReactNode {
  const [viewportWidth, setViewportWidth] = useState(0)
  const [controlsVisible, setControlsVisible] = useState(false)
  const fitZoom = fitWidthZoom(viewportWidth, props.intrinsicWidth, props.horizontalInset)
  const zoom = props.preference.kind === 'fit-width' ? fitZoom : props.preference.scale
  const zoomRef = useRef(zoom)
  const modeRef = useRef(props.preference.kind)
  const frame = useRef<HTMLElement | null>(null)
  const scrollport = useRef<HTMLDivElement | null>(null)
  const controls = useRef<ZoomControlsHandle>(null)
  const pinchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const controlsHideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pointerInRevealZone = useRef(false)
  const controlsActive = useRef(false)
  const clearControlsHide = useCallback((): void => {
    clearTimeout(controlsHideTimer.current)
    controlsHideTimer.current = undefined
  }, [])
  const showControls = useCallback((): void => {
    clearControlsHide()
    setControlsVisible(true)
  }, [clearControlsHide])
  const scheduleControlsHide = useCallback((): void => {
    clearControlsHide()
    if (pointerInRevealZone.current || controlsActive.current || pinchTimer.current !== undefined) return
    controlsHideTimer.current = setTimeout(() => {
      controlsHideTimer.current = undefined
      setControlsVisible(false)
    }, CONTROLS_HIDE_DELAY_MS)
  }, [clearControlsHide])
  const handleControlsActive = useCallback((active: boolean): void => {
    controlsActive.current = active
    if (active) showControls()
    else scheduleControlsHide()
  }, [scheduleControlsHide, showControls])
  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLElement>): void => {
    const inRevealZone = event.pointerType === 'mouse'
      && event.clientY >= event.currentTarget.getBoundingClientRect().bottom - CONTROLS_REVEAL_HEIGHT_PX
    pointerInRevealZone.current = inRevealZone
    if (inRevealZone) showControls()
    else scheduleControlsHide()
  }, [scheduleControlsHide, showControls])
  const handlePointerLeave = useCallback((): void => {
    pointerInRevealZone.current = false
    scheduleControlsHide()
  }, [scheduleControlsHide])
  const attachFrame = useCallback((node: HTMLElement | null): void => {
    frame.current = node
    node?.style.setProperty('--document-zoom', String(zoomRef.current))
  }, [])
  const attachScrollport = useCallback((node: HTMLDivElement | null): void => {
    scrollport.current = node
    props.scrollportRef?.(node)
  }, [props.scrollportRef])
  const showZoom = useCallback((target: number | ((current: number) => number), clientX?: number, clientY?: number): number => {
    const node = scrollport.current as HTMLDivElement
    const previous = zoomRef.current
    const bounds = node.getBoundingClientRect()
    const x = clientX === undefined ? node.clientWidth / 2 : clientX - bounds.left
    const y = clientY === undefined ? node.clientHeight / 2 : clientY - bounds.top
    const anchor = pointerAnchor(node, bounds.left + x, bounds.top + y)
    const intrinsic = anchor && modeRef.current === 'fit-width'
      ? Number.parseFloat(anchor.surface.style.getPropertyValue('--document-zoom-width')) : 0
    const current = anchor && intrinsic > 0 && anchor.width > 0 ? anchor.width / intrinsic : previous
    const requested = typeof target === 'number' ? target : target(current)
    const next = Math.min(MAX_FIXED_ZOOM, Math.max(MIN_FIXED_ZOOM, requested))
    if (next === previous && modeRef.current === 'fixed') return previous
    const previousScrollLeft = node.scrollLeft
    const previousScrollTop = node.scrollTop
    const ratio = next / previous
    zoomRef.current = next
    modeRef.current = 'fixed'
    frame.current?.setAttribute('data-document-zoom-mode', 'fixed')
    frame.current?.style.setProperty('--document-zoom', String(next))
    controls.current?.showZoom(next)
    if (anchor === undefined) {
      node.scrollLeft = (previousScrollLeft + x) * ratio - x
      node.scrollTop = (previousScrollTop + y) * ratio - y
    } else {
      const nextBounds = anchor.surface.getBoundingClientRect()
      // Fitted pages can start at different scales within the same document.
      const pageRatio = anchor.width > 0 && nextBounds.width > 0 ? nextBounds.width / anchor.width : ratio
      node.scrollLeft += nextBounds.left + anchor.x * pageRatio - anchor.clientX
      node.scrollTop += nextBounds.top + anchor.y * pageRatio - anchor.clientY
    }
    return next
  }, [])
  const setZoom = useCallback((next: number | ((current: number) => number)): void => {
    clearTimeout(pinchTimer.current)
    pinchTimer.current = undefined
    props.onPreference({ kind: 'fixed', scale: showZoom(next) })
  }, [props.onPreference, showZoom])
  const fitWidth = useCallback((): void => {
    clearTimeout(pinchTimer.current)
    pinchTimer.current = undefined
    const node = frame.current
    zoomRef.current = fitZoom
    modeRef.current = 'fit-width'
    node?.setAttribute('data-document-zoom-mode', 'fit-width')
    node?.style.setProperty('--document-zoom', String(fitZoom))
    controls.current?.showZoom(fitZoom)
    props.onPreference(FIT_WIDTH)
  }, [fitZoom, props.onPreference])

  useLayoutEffect(() => {
    const node = scrollport.current as HTMLDivElement
    const measure = (): void => { setViewportWidth(node.clientWidth) }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => { observer.disconnect() }
  }, [])
  useEffect(() => {
    if (pinchTimer.current !== undefined) return
    zoomRef.current = zoom
    modeRef.current = props.preference.kind
    frame.current?.setAttribute('data-document-zoom-mode', props.preference.kind)
    frame.current?.style.setProperty('--document-zoom', String(zoom))
    controls.current?.showZoom(zoom)
    props.onRenderZoom?.(zoom)
  }, [props.onRenderZoom, props.preference.kind, zoom])
  useEffect(() => {
    const node = scrollport.current as HTMLDivElement
    const clearPendingPinch = (): void => {
      clearTimeout(pinchTimer.current)
      pinchTimer.current = undefined
      clearControlsHide()
    }
    const wheel = (event: WheelEvent): void => {
      if (!event.ctrlKey || props.signal.aborted) return
      event.preventDefault()
      showControls()
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? node.clientHeight : 1
      const delta = Math.max(-40, Math.min(40, event.deltaY * unit))
      // A wide page can fit below the fixed range. Keep that fit on zoom-out.
      if (delta === 0 || (delta > 0 && zoomRef.current <= MIN_FIXED_ZOOM)) {
        scheduleControlsHide()
        return
      }
      showZoom(current => current * Math.exp(-delta * 0.01), event.clientX, event.clientY)
      clearTimeout(pinchTimer.current)
      pinchTimer.current = setTimeout(() => {
        pinchTimer.current = undefined
        props.onPreference({ kind: 'fixed', scale: zoomRef.current })
        scheduleControlsHide()
      }, PINCH_SETTLE_DELAY_MS)
    }
    node.addEventListener('wheel', wheel, { passive: false })
    props.signal.addEventListener('abort', clearPendingPinch, { once: true })
    return () => {
      node.removeEventListener('wheel', wheel)
      props.signal.removeEventListener('abort', clearPendingPinch)
      clearPendingPinch()
    }
  }, [clearControlsHide, props.onPreference, props.signal, scheduleControlsHide, showControls, showZoom])

  return <section ref={attachFrame} className={css.frame} data-document-zoom-frame
    data-document-zoom-mode={modeRef.current} style={{ '--document-zoom': zoomRef.current,
      '--document-zoom-reveal-height': `${String(CONTROLS_REVEAL_HEIGHT_PX)}px` } as CSSProperties}
    onPointerMove={handlePointerMove} onPointerLeave={handlePointerLeave}>
    <div ref={attachScrollport} className={css.scrollport} data-document-zoom-scrollport>{props.children}</div>
    <div className={css.revealZone} data-document-zoom-reveal-zone aria-hidden="true" />
    {props.intrinsicWidth !== undefined && <ZoomControls ref={controls} zoom={zoomRef.current}
      fitWidth={modeRef.current === 'fit-width'} labels={props.labels} visible={controlsVisible}
      onZoom={setZoom} onFitWidth={fitWidth} onActiveChange={handleControlsActive} />}
  </section>
}

/** Shared surface class for actual-size and fit-width layout. */
export const zoomSurfaceClass = css.surface as string
