/** The conversation's desktop request, queue position and window picture, floating on wide pages and docked on narrow ones. */
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { Button, IconChevronDownOutline14, IconChevronUpOutline14, IconFollowsystemOutline16 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { DesktopWindowState } from './desktop-window-source.ts'
import { initialPlacement, nextCorner, within, type FloatBounds, type FloatCorner, type FloatPlacement } from './float-geometry.ts'
import css from './DesktopWindow.module.css'

/** Session source and decisions supplied by the permission plugin. */
export interface DesktopWindowInjected {
  hooks: { desktopWindow: HostObservable<DesktopWindowState> }
  decide: (confirmed: boolean) => Promise<void>
  collapse: (collapsed: boolean) => void
}
/** Session kit, localized copy and the pane's desktop source. */
export type DesktopWindowProps = PropsRuntime<'conversation.input.dock'> & PropsLocale<'permission.desktop'> & InjectFace<DesktopWindowInjected>

/** Below this width the window would cover the conversation, so it docks above the input instead. */
const NARROW = '(max-width: 767px)'
const STEP: Record<string, readonly [number, number] | undefined> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
}
const KEY_DISTANCE = 16
/** Pointer travel that distinguishes a drag from activating the control. */
const DRAG_THRESHOLD = 4

const whole = (state: DesktopWindowState): DesktopWindowState => state

/**
 * Show one conversation's desktop activity. The window disappears when the desktop is released.
 * @param props - pane source, page services, copy and decisions.
 * @returns a floating or docked window, or nothing without desktop activity.
 */
export function DesktopWindow(props: DesktopWindowProps): ReactNode {
  const { useDesktopWindow, useMediaQuery, useDocumentPortal, useDocumentViewport } = props
  const state = useDesktopWindow(whole)
  const narrow = useMediaQuery?.(NARROW) ?? false
  const Portal = useDocumentPortal?.(), viewport = useDocumentViewport?.()
  if (state.status?.activity === undefined) return null
  if (narrow || Portal === undefined || viewport === undefined) return <div className={css.dock}><section className={css.card} aria-label={props.t('windowTitle')}>
    <WindowContent {...props} state={state} />
  </section></div>
  return <Portal><FloatingWindow {...props} state={state} viewport={viewport} /></Portal>
}

type ContentProps = DesktopWindowProps & { readonly state: DesktopWindowState; readonly handle?: ReactNode }

function WindowContent({ state, t, decide, collapse, handle }: ContentProps): ReactNode {
  const { status, frame, collapsed, busy, failed } = state, activity = status?.activity
  /* v8 ignore next -- DesktopWindow renders content only while the conversation has desktop activity. */
  if (status === undefined || activity === undefined) return null
  const applying = activity.phase === 'applying'
  const heading = applying ? t(status.confirmed ? 'windowOthers' : 'windowApply')
    : activity.phase === 'waiting' ? t('windowWaiting', { position: activity.position }) : t('windowHeld')
  const name = [frame?.app, frame?.title].filter(Boolean).join(' · ')
  return <>
    <header className={css.header}>
      {handle ?? <span className={css.glyph} aria-hidden><IconFollowsystemOutline16 /></span>}
      <p className={css.heading} role="status">{heading}</p>
      {activity.phase === 'held' && status.preview !== undefined && <button type="button" className={css.toggle} aria-expanded={!collapsed}
        aria-label={t(collapsed ? 'windowExpand' : 'windowCollapse')} onClick={() => { collapse(!collapsed) }}>
        {collapsed ? <IconChevronDownOutline14 /> : <IconChevronUpOutline14 />}
      </button>}
    </header>
    {applying && !status.confirmed && <div className={css.body}>
      <p className={css.text}>{status.eligible ? t('windowApplyDetail', { minutes: Math.max(1, Math.round(status.idleTtlMs / 60_000)) }) : t('ineligible')}</p>
      <div className={css.actions}>
        <Button disabled={busy} onClick={() => { void decide(false) }}>{t('decline')}</Button>
        {status.eligible && <Button variant="primary" disabled={busy} onClick={() => { void decide(true) }}>{t(busy ? 'saving' : 'confirm')}</Button>}
      </div>
    </div>}
    {activity.phase === 'waiting' && status.confirmed && <div className={css.body}>
      <p className={css.text}>{t('windowWaitingDetail')}</p>
      <div className={css.actions}><Button disabled={busy} onClick={() => { void decide(false) }}>{t(busy ? 'saving' : 'cancelRequest')}</Button></div>
    </div>}
    {activity.phase === 'held' && status.preview !== undefined && !collapsed && <figure className={css.figure}>
      {frame === undefined ? <p className={css.text}>{t('windowNoFrame')}</p> : <>
        <img className={css.frame} src={`data:${frame.mediaType};base64,${frame.data}`} alt={t('previewImage', { name: name || t('desktop') })} draggable={false} />
        <figcaption className={css.caption}>
          <span className={css.name} title={name}>{name}</span>
          <time dateTime={new Date(frame.capturedAt).toISOString()}>{t('windowUpdated', { time: new Date(frame.capturedAt).toLocaleTimeString() })}</time>
        </figcaption>
      </>}
    </figure>}
    {failed && <p role="alert" className={css.error}>{t('windowFailed')}</p>}
  </>
}

/** A gesture's pointer origin and the placement it started from. */
interface Gesture {
  readonly pointer: number
  readonly x: number
  readonly y: number
  readonly start: FloatPlacement
  readonly resize: boolean
  moved: boolean
}

function FloatingWindow({ viewport, ...props }: ContentProps & { readonly viewport: FloatBounds }): ReactNode {
  const { t, state } = props
  const element = useRef<HTMLElement>(null), gesture = useRef<Gesture | undefined>(undefined)
  const [requested, setRequested] = useState<FloatPlacement>()
  const [height, setHeight] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const placement = within(requested ?? initialPlacement(viewport), height, viewport)
  // Content decides the height; remeasure after each phase, picture and width change so the window stays reachable.
  useLayoutEffect(() => {
    /* v8 ignore else -- React assigns the section before this effect runs. */
    if (element.current !== null) setHeight(element.current.offsetHeight)
  }, [state, placement.width])

  const press = (resize: boolean) => (event: PointerEvent<HTMLElement>): void => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    gesture.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, start: placement, resize, moved: false }
  }
  const move = (event: PointerEvent<HTMLElement>): void => {
    const active = gesture.current
    if (active === undefined || active.pointer !== event.pointerId) return
    const dx = event.clientX - active.x, dy = event.clientY - active.y
    if (!active.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    active.moved = true
    setDragging(true)
    setRequested(within(active.resize ? { ...active.start, width: active.start.width + dx }
      : { ...active.start, x: active.start.x + dx, y: active.start.y + dy }, height, viewport))
  }
  const release = (): void => { setDragging(false) }
  const announce = (corner: FloatCorner): void => { setAnnouncement(t(`windowMoved.${corner}`)) }
  const keys = (resize: boolean) => (event: KeyboardEvent<HTMLElement>): void => {
    const step = STEP[event.key]
    if (step === undefined) return
    event.preventDefault()
    setRequested(within(resize ? { ...placement, width: placement.width + (step[0] || step[1]) * KEY_DISTANCE }
      : { ...placement, x: placement.x + step[0] * KEY_DISTANCE, y: placement.y + step[1] * KEY_DISTANCE }, height, viewport))
  }
  const handle = <button type="button" className={css.handle} data-dragging={dragging || undefined} aria-label={t('windowMove')} title={t('windowMove')}
    onPointerDown={press(false)} onPointerMove={move} onLostPointerCapture={release} onKeyDown={keys(false)}
    onClick={({ detail }) => {
      // A click also follows a drag. Keyboard activation has no click count and always steps through the corners.
      if (detail > 0 && gesture.current?.moved === true) return
      const next = nextCorner(placement, height, viewport)
      setRequested(next.placement)
      announce(next.corner)
    }}>
    <IconFollowsystemOutline16 />
  </button>
  return <section ref={element} className={css.float} aria-label={t('windowTitle')} style={{ left: placement.x, top: placement.y, width: placement.width }}>
    <WindowContent {...props} handle={handle} />
    <button type="button" className={css.resize} aria-label={t('windowResize')} title={t('windowResize')}
      onPointerDown={press(true)} onPointerMove={move} onLostPointerCapture={release} onKeyDown={keys(true)} />
    <span className={css.announcement} aria-live="polite">{announcement}</span>
  </section>
}
