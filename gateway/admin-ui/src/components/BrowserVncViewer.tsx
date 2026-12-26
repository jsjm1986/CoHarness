/** Embedded noVNC RFB viewer for zero-CDP L2/L3 headed browser maintenance login. */
import * as rfbModule from '@novnc/novnc/lib/rfb.js'
import { ClipboardPaste, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button, StatusBadge } from './ui.tsx'

const nestedRfb = rfbModule.default as { default?: typeof rfbModule.default }
const DefaultRFB: typeof rfbModule.default = nestedRfb.default ?? rfbModule.default

/** Injectable RFB instance shape for deterministic component tests. */
export interface VncRfbHandle extends EventTarget {
  viewOnly: boolean
  scaleViewport: boolean
  resizeSession: boolean
  focusOnClick: boolean
  clipboardPasteFrom(text: string): void
  disconnect(): void
}

/** Factory signature for constructing a noVNC RFB instance. */
export type VncRfbFactory = (target: HTMLElement, wsUrl: string, password: string) => VncRfbHandle

const defaultCreateRfb: VncRfbFactory = (target, wsUrl, password) =>
  new DefaultRFB(target, wsUrl, password ? { credentials: { password } } : undefined)

/**
 * Render an isolated zero-CDP headed browser via `@novnc/novnc` over Gateway's
 * authenticated `/api/browser-profiles/vnc` WebSocket tunnel.
 * @param props - VNC stream path, password, labels, and toolbar callbacks.
 * @returns Interactive VNC canvas with status, clipboard paste, graceful restart, and release controls.
 */
export function BrowserVncViewer({
  vncWsPath,
  vncPassword,
  engineLabel,
  restartBusy,
  onRestart,
  onClose,
  connectingLabel,
  connectedLabel,
  disconnectedLabel,
  pasteLabel,
  restartLabel,
  stopLabel,
  createRfb = defaultCreateRfb,
}: {
  readonly vncWsPath: string
  readonly vncPassword: string
  readonly engineLabel: string
  readonly restartBusy?: boolean
  readonly onRestart?: () => void
  readonly onClose: () => void
  readonly connectingLabel: string
  readonly connectedLabel: string
  readonly disconnectedLabel: string
  readonly pasteLabel: string
  readonly restartLabel: string
  readonly stopLabel: string
  readonly createRfb?: VncRfbFactory
}) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const rfbRef = useRef<VncRfbHandle | null>(null)
  const [state, setState] = useState<'connecting' | 'connected' | 'disconnected'>('connecting')
  const [statusDetail, setStatusDetail] = useState('')

  useEffect(() => {
    const stage = stageRef.current
    if (stage === null) return
    setState('connecting')
    setStatusDetail('')
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const wsUrl = `${proto}//${window.location.host}${vncWsPath}`
    const rfb = createRfb(stage, wsUrl, vncPassword)
    rfb.viewOnly = false
    rfb.scaleViewport = true
    rfb.resizeSession = false
    rfb.focusOnClick = true
    rfbRef.current = rfb

    let closed = false
    const onConnect = () => { setState('connected'); setStatusDetail('') }
    const onDisconnect = (ev: Event) => {
      closed = true
      const detail = (ev as CustomEvent<{ clean?: boolean }>).detail
      setState('disconnected')
      setStatusDetail(detail?.clean ? '' : 'VNC stream closed')
    }
    const onSecFail = (ev: Event) => {
      closed = true
      const detail = (ev as CustomEvent<{ reason?: string }>).detail
      setState('disconnected')
      setStatusDetail(detail?.reason ?? 'VNC auth failed')
    }
    rfb.addEventListener('connect', onConnect)
    rfb.addEventListener('disconnect', onDisconnect)
    rfb.addEventListener('securityfailure', onSecFail)

    return () => {
      rfb.removeEventListener('connect', onConnect)
      rfb.removeEventListener('disconnect', onDisconnect)
      rfb.removeEventListener('securityfailure', onSecFail)
      if (rfbRef.current === rfb) rfbRef.current = null
      if (!closed) {
        closed = true
        try { rfb.disconnect() } catch {}
      }
    }
  }, [createRfb, vncPassword, vncWsPath])

  const handleClipboardSync = async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (text && rfbRef.current !== null) rfbRef.current.clipboardPasteFrom(text)
    } catch {
      // Ignore clipboard permission denial; user can paste inside VNC directly.
    }
  }

  return (
    <div className="bp-viewer-shell" data-testid="maintenance-vnc-viewer">
      <div className="bp-viewer-toolbar">
        <StatusBadge tone={state === 'connected' ? 'success' : state === 'connecting' ? 'warning' : 'danger'}>
          {state === 'connected' ? connectedLabel : state === 'connecting' ? connectingLabel : disconnectedLabel}
        </StatusBadge>
        <span className="bp-tag">{engineLabel}</span>
        {statusDetail ? <span className="muted" style={{ fontSize: 12 }}>{statusDetail}</span> : null}
        <div style={{ marginLeft: 'auto', display: 'inline-flex', gap: 8, flexWrap: 'wrap' }}>
          <Button type="button" variant="secondary" icon={ClipboardPaste} onClick={() => void handleClipboardSync()}>
            {pasteLabel}
          </Button>
          {onRestart ? (
            <Button type="button" variant="secondary" icon={RefreshCw} loading={Boolean(restartBusy)} onClick={onRestart}>
              {restartLabel}
            </Button>
          ) : null}
          <Button type="button" variant="primary" onClick={onClose}>
            {stopLabel}
          </Button>
        </div>
      </div>
      <div ref={stageRef} className="bp-viewer-vnc-stage" data-testid="maintenance-vnc-stage" />
    </div>
  )
}
