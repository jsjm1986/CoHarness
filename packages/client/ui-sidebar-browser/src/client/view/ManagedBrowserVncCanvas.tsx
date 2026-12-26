/**
 * Embedded `@novnc/novnc` RFB viewer for L2/L3 zero-CDP headed browser profiles
 * inside the right-sidebar browser.
 * @module
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { buildManagedBrowserWsUrl } from '../browser/managed-profiles-client.ts'
import css from './Browser.module.css'

/** Minimal RFB handle consumed by ManagedBrowserVncCanvas (injectable for tests). */
export interface SidebarVncHandle extends EventTarget {
  viewOnly: boolean
  scaleViewport: boolean
  resizeSession: boolean
  focusOnClick: boolean
  clipboardPasteFrom(text: string): void
  disconnect(): void
}

/** Factory signature constructing one RFB session over a Gateway VNC WebSocket path. */
export type SidebarVncFactory = (target: HTMLElement, wsUrl: string, password: string) => SidebarVncHandle | Promise<SidebarVncHandle>

/* v8 ignore start -- browser-only dynamic import of @novnc/novnc; tests inject createRfb */
const defaultCreateRfb: SidebarVncFactory = async (target, wsUrl, password) => {
  const rfbModule = await import('@novnc/novnc/lib/rfb.js')
  const nested = rfbModule.default as { default?: typeof rfbModule.default }
  const RFB = nested.default ?? rfbModule.default
  return new RFB(target, wsUrl, password ? { credentials: { password } } : undefined)
}
/* v8 ignore stop */

/**
 * Render an isolated zero-CDP headed browser inside the right sidebar via `@novnc/novnc`.
 * Lazily imports `@novnc/novnc` only when a VNC session mounts and dynamically toggles
 * `viewOnly` when Agent control is active.
 * @param props - VNC WebSocket path, password, viewOnly flag, labels, and optional RFB factory.
 * @returns Interactive VNC canvas container.
 */
export function ManagedBrowserVncCanvas({
  vncWsPath,
  vncPassword,
  viewOnly,
  connectingLabel,
  disconnectedLabel,
  createRfb = defaultCreateRfb,
}: {
  readonly vncWsPath: string
  readonly vncPassword: string
  readonly viewOnly: boolean
  readonly connectingLabel: string
  readonly disconnectedLabel: string
  readonly createRfb?: SidebarVncFactory | undefined
}): ReactNode {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const rfbRef = useRef<SidebarVncHandle | null>(null)
  const viewOnlyRef = useRef(viewOnly)
  viewOnlyRef.current = viewOnly
  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting')

  useEffect(() => {
    const stage = stageRef.current
    /* v8 ignore next -- ref is always attached after mount */
    if (stage === null) return
    let cancelled = false
    let closed = false
    let activeRfb: SidebarVncHandle | null = null
    setStatus('connecting')

    const onConnect = () => { setStatus('connected') }
    const onDisconnect = () => {
      closed = true
      setStatus('disconnected')
    }

    void Promise.resolve(createRfb(stage, buildManagedBrowserWsUrl(vncWsPath), vncPassword)).then((rfb) => {
      if (cancelled) {
        rfb.disconnect()
        return
      }
      activeRfb = rfb
      rfb.viewOnly = viewOnlyRef.current
      rfb.scaleViewport = true
      rfb.resizeSession = false
      rfb.focusOnClick = true
      rfbRef.current = rfb
      rfb.addEventListener('connect', onConnect)
      rfb.addEventListener('disconnect', onDisconnect)
      rfb.addEventListener('securityfailure', onDisconnect)
    }).catch(() => {
      if (!cancelled) setStatus('disconnected')
    })

    return () => {
      cancelled = true
      if (activeRfb !== null) {
        activeRfb.removeEventListener('connect', onConnect)
        activeRfb.removeEventListener('disconnect', onDisconnect)
        activeRfb.removeEventListener('securityfailure', onDisconnect)
        rfbRef.current = null
        if (!closed) {
          closed = true
          activeRfb.disconnect()
        }
      }
    }
  }, [createRfb, vncPassword, vncWsPath])

  useEffect(() => {
    if (rfbRef.current !== null) rfbRef.current.viewOnly = viewOnly
  }, [viewOnly])

  return (
    <div className={css.managedStage} data-testid="managed-browser-vnc-stage">
      {status !== 'connected' ? (
        <div className={css.start}>
          {status === 'connecting' ? connectingLabel : disconnectedLabel}
        </div>
      ) : null}
      <div
        ref={stageRef}
        style={{
          width: '100%',
          height: '100%',
          display: status === 'connected' ? 'flex' : 'none',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      />
    </div>
  )
}
