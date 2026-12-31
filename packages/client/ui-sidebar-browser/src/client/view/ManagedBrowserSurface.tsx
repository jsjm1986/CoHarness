/**
 * Live interactive Chromium surface, human-agent handoff bar, strict exclusive
 * wait-queue card, and plaintext fingerprint / personal profile modal for
 * Managed Browser Profiles inside the right-sidebar browser.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import {
  Button,
  IconChevronLeftOutline14,
  IconChevronRightOutline14,
  IconLinkOutline14,
  IconRefreshOutline14,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  acquireManagedBrowserLease,
  buildManagedBrowserWsUrl,
  cancelManagedBrowserQueue,
  createPersonalBrowserProfile,
  deletePersonalBrowserProfile,
  formatFingerprintGeometry,
  formatFingerprintPlatform,
  handoffManagedBrowserLease,
  releaseManagedBrowserLease,
  resetPersonalBrowserProfile,
  updatePersonalBrowserProfile,
  type ManagedBrowserEngineKind,
  type ManagedBrowserLease,
  type ManagedBrowserProfileItem,
  type ManagedFingerprintPatch,
} from '../browser/managed-profiles-client.ts'
import { BrowserInstruction, type BrowserTask } from './BrowserInstruction.tsx'
import { ManagedBrowserVncCanvas, type SidebarVncFactory } from './ManagedBrowserVncCanvas.tsx'
import css from './Browser.module.css'

interface TabInfo {
  readonly window?: number
  readonly tabId?: string
  readonly targetId: string
  readonly title: string
  readonly url: string
  readonly active: boolean
}

type TranslateFn = PropsLocale<'sidebarBrowser'>['t']

const SPECIAL_VIRTUAL_KEY_CODES: Readonly<Record<string, number>> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
}

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback
}

/**
 * Render one shared browser or its queue status.
 * @param props - Identity, root session, display capabilities and user actions.
 * @returns The interactive viewer or its waiting and recovery controls.
 */
export function ManagedBrowserSurface({
  profile,
  instruction,
  sessionId,
  engineAvailable,
  onReleased,
  onRefreshProfiles,
  createVncRfb,
  t,
}: {
  readonly instruction?: BrowserTask | undefined
  readonly profile: Pick<ManagedBrowserProfileItem, 'id' | 'allowAgentUse' | 'callerAgentQueueId'>
  readonly sessionId: string
  readonly engineAvailable: boolean
  readonly onReleased: (reason?: 'stale') => void
  readonly onRefreshProfiles: (reason?: 'cleanup') => void
  readonly createVncRfb?: SidebarVncFactory
  readonly t: TranslateFn
}): ReactNode {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const lastMoveSentRef = useRef(0)
  const waiting = useRef<{ queueId: string; requestedControl: 'agent' | 'human'; owned: boolean } | null>(null)
  // Keep the original wait through promotion. A stale catalog must never acquire a new lease.
  const firstTicket = useRef(profile.callerAgentQueueId)
  const [cancellableTicket, setCancellableTicket] = useState(profile.callerAgentQueueId)
  const heldLeaseId = useRef<string | undefined>(undefined)
  const attempt = useRef(0)
  const acquiring = useRef<number | null>(null)
  const available = useRef(engineAvailable)
  available.current = engineAvailable
  const ending = useRef(false)
  const mounted = useRef(false)
  const onReleasedRef = useRef(onReleased)
  onReleasedRef.current = onReleased
  const onRefreshProfilesRef = useRef(onRefreshProfiles)
  onRefreshProfilesRef.current = onRefreshProfiles
  const tRef = useRef(t)
  tRef.current = t
  const [phase, setPhase] = useState<'connecting' | 'active' | 'queued' | 'error'>('connecting')
  const [errorText, setErrorText] = useState('')
  const [noticeText, setNoticeText] = useState('')
  const [streamMode, setStreamMode] = useState<'screencast' | 'vnc'>('screencast')
  const [wsPath, setWsPath] = useState<string | null>(null)
  const [controlStream, setControlStream] = useState<WebSocket | null>(null)
  const [vncPassword, setVncPassword] = useState('')
  const [lease, setLease] = useState<ManagedBrowserLease | null>(null)
  const [queueInfo, setQueueInfo] = useState<{ id: string; position: number; holder: string } | null>(null)
  const [tabs, setTabs] = useState<readonly TabInfo[]>([])
  // A single React commit can include a round trip through another page or controller.
  const activePage = useRef<TabInfo | undefined>(undefined)
  const liveRevision = useRef(0)
  const [displayRevision, setDisplayRevision] = useState(0)
  const controlUpdates = useRef({ human: 0, agent: 0 })
  const [urlDraft, setUrlDraft] = useState('')
  const [connectAttempt, setConnectAttempt] = useState(0)

  const withdraw = useCallback(async (id: string) => {
    try {
      await cancelManagedBrowserQueue(profile.id, sessionId, id)
    } catch {
      // The retired viewer cannot retry. Its parent may refresh the list without changing the current selection.
      onRefreshProfilesRef.current('cleanup')
    }
  }, [profile.id, sessionId])

  useEffect(() => {
    if (!profile.callerAgentQueueId || firstTicket.current || ending.current || waiting.current || heldLeaseId.current) return
    // Recovery can start in this commit. An earlier unbound request still owns its outcome.
    firstTicket.current = profile.callerAgentQueueId
    if (acquiring.current === null) setCancellableTicket(firstTicket.current)
  }, [profile.callerAgentQueueId])

  const acquire = useCallback(async () => {
    if (ending.current) return
    if (!engineAvailable) {
      if (waiting.current) {
        setNoticeText(tRef.current('managed.engineMissing'))
        return
      }
      setPhase('error')
      setNoticeText('')
      setErrorText(tRef.current('managed.engineMissing'))
      return
    }
    if (acquiring.current === attempt.current) return
    // Recovery and polling share the same request until an explicit departure retires it.
    const request = ++attempt.current
    acquiring.current = request
    if (!waiting.current) {
      setPhase('connecting')
      setErrorText('')
      setNoticeText('')
    }
    const leaseId = heldLeaseId.current
    const queueId = leaseId ? undefined : waiting.current?.queueId ?? firstTicket.current
    try {
      const res = await acquireManagedBrowserLease(profile.id, sessionId, 'human', queueId, leaseId)
      if (request !== attempt.current) {
        if (!mounted.current && res.status === 'queued' && res.requestedControl === 'human' && res.reused === false) {
          await withdraw(res.queueId)
        }
        return
      }
      setNoticeText(available.current ? '' : tRef.current('managed.engineMissing'))
      if (res.status === 'queued') {
        const previous = waiting.current
        const owned = res.requestedControl === 'human'
          && (res.reused === false || previous?.queueId === res.queueId && previous.owned)
        waiting.current = { queueId: res.queueId, requestedControl: res.requestedControl, owned }
        setPhase('queued')
        setWsPath(null)
        setLease(null)
        setQueueInfo({ id: res.queueId, position: res.position, holder: res.holderUsername ?? '—' })
        return
      }
      waiting.current = null
      heldLeaseId.current = res.lease.id
      setQueueInfo(null)
      setLease(res.lease)
      if (!available.current) {
        setPhase('error')
        setErrorText(tRef.current('managed.engineMissing'))
        return
      }
      if (res.streamMode === 'vnc' && res.vncWsPath) {
        setStreamMode('vnc')
        setWsPath(res.vncWsPath)
        setVncPassword(res.vncPassword ?? '')
      } else {
        setStreamMode('screencast')
        setWsPath(res.wsPath)
        setVncPassword('')
      }
      setPhase('active')
      onRefreshProfilesRef.current()
    } catch (error) {
      if (request !== attempt.current) return
      if ((queueId || leaseId)
        && error instanceof Error && 'status' in error && [403, 404, 409].includes(Number(error.status))) {
        waiting.current = null
        onReleasedRef.current('stale')
        onRefreshProfilesRef.current()
        return
      }
      if (waiting.current) {
        setNoticeText(errorMessage(error, tRef.current('managed.disconnected')))
        return
      }
      if (!leaseId) setCancellableTicket(firstTicket.current)
      setPhase('error')
      setErrorText(errorMessage(error, tRef.current('managed.disconnected')))
    } finally {
      if (acquiring.current === request) acquiring.current = null
    }
  }, [engineAvailable, profile.id, sessionId, withdraw])

  // An engine change may retry acquisition. Only retiring this viewer invalidates an explicit departure.
  useEffect(() => {
    mounted.current = true
    ending.current = false
    return () => {
      mounted.current = false
      ++attempt.current
      const id = !ending.current && waiting.current?.owned ? waiting.current.queueId : null
      waiting.current = null
      if (id) void withdraw(id)
    }
  }, [withdraw])

  useEffect(() => {
    void acquire()
  }, [acquire, connectAttempt])

  // While strictly queued, poll politely every 4s until promoted (zero preview exposure).
  useEffect(() => {
    if (phase === 'queued' && engineAvailable) {
      const timer = window.setInterval(() => { void acquire() }, 4_000)
      return () => { window.clearInterval(timer) }
    }
    return undefined
  }, [acquire, engineAvailable, phase])

  const streamLeaseId = lease?.id
  const streamFencing = lease?.fencing
  useEffect(() => {
    if (phase !== 'active' || wsPath === null || streamMode === 'vnc') return
    const ws = new WebSocket(buildManagedBrowserWsUrl(wsPath))
    wsRef.current = ws
    let initialized = false
    ws.onmessage = (event) => {
      if (wsRef.current !== ws) return
      try {
        const msg = JSON.parse(String(event.data)) as {
          type?: string
          data?: string
          width?: number
          height?: number
          tabs?: TabInfo[]
          leaseId?: string
          fencing?: number
          controlOwner?: 'human' | 'agent'
          handoffReason?: string | null
          message?: string
        }
        if (msg.type === 'frame' && typeof msg.data === 'string' && canvasRef.current !== null) {
          const img = new Image()
          img.onload = () => {
            const canvas = canvasRef.current
            /* v8 ignore next -- unmount race before async image decode settles */
            if (canvas === null || wsRef.current !== ws) return
            const w = msg.width ?? img.width
            const h = msg.height ?? img.height
            // React writing the dimensions again after drawImage clears a still page's only frame.
            if (canvas.width !== w || canvas.height !== h) {
              canvas.width = w
              canvas.height = h
            }
            canvas.getContext('2d')?.drawImage(img, 0, 0, w, h)
          }
          img.src = `data:image/jpeg;base64,${msg.data}`
        } else if (msg.type === 'tabs' && Array.isArray(msg.tabs)) {
          setTabs(msg.tabs)
          const active = msg.tabs.find(tab => tab.active)
          if (active?.targetId !== activePage.current?.targetId || active?.url !== activePage.current?.url) {
            activePage.current = active
            setDisplayRevision(++liveRevision.current)
          }
          if (active?.url) setUrlDraft(active.url)
        } else if ((msg.type === 'control' || msg.type === 'state') && (msg.controlOwner === 'human' || msg.controlOwner === 'agent')) {
          const nextOwner = msg.controlOwner
          // Only a registered viewer receives subsequent control changes on this stream.
          if (msg.type === 'state') {
            if (initialized || msg.leaseId !== streamLeaseId || msg.fencing !== streamFencing) return
            initialized = true
            setControlStream(ws)
          } else {
            if (!initialized) return
            controlUpdates.current[nextOwner]++
            if (nextOwner === 'human') setDisplayRevision(++liveRevision.current)
          }
          setLease(prev => (prev === null
            ? /* v8 ignore next -- lease is set before socket opens */ null
            : {
              ...prev,
              controlOwner: nextOwner,
              handoffReason: msg.handoffReason ?? null,
            }))
        } else if (msg.type === 'notice' && typeof msg.message === 'string') {
          setNoticeText(msg.message)
        }
      } catch {
        // Ignore non-JSON frames.
      }
    }
    ws.onclose = (event) => {
      /* v8 ignore next -- guard against late close after unmount */
      if (wsRef.current === ws) {
        wsRef.current = null
        setControlStream(null)
        setWsPath(null)
        const canvas = canvasRef.current
        if (canvas) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
        activePage.current = undefined
        setDisplayRevision(++liveRevision.current)
        setTabs([])
        setUrlDraft('')
        // The Gateway can close the stream before acknowledging our release.
        if (ending.current) return
        if (event.reason === 'lease-released' || event.reason === 'lease-changed') {
          onReleasedRef.current('stale')
        }
        onRefreshProfilesRef.current()
      }
    }
    return () => {
      if (wsRef.current === ws) {
        wsRef.current = null
        setControlStream(null)
        activePage.current = undefined
        setDisplayRevision(++liveRevision.current)
        setTabs([])
      }
      ws.close()
    }
  }, [phase, streamMode, wsPath, streamLeaseId, streamFencing])

  const sendCmd = useCallback((cmd: Record<string, unknown>) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(cmd))
    }
  }, [])

  const canvasCoords = (event: MouseEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const scaleX = rect.width > 0 ? event.currentTarget.width / rect.width : 1
    const scaleY = rect.height > 0 ? event.currentTarget.height / rect.height : 1
    return {
      x: Math.max(0, Math.round((event.clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.round((event.clientY - rect.top) * scaleY)),
    }
  }

  const handleMouse = (action: 'mousePressed' | 'mouseReleased' | 'mouseMoved', event: MouseEvent<HTMLCanvasElement>) => {
    if (action === 'mousePressed') event.currentTarget.focus()
    const { x, y } = canvasCoords(event)
    const button = event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left'
    sendCmd({ type: 'mouse', action, x, y, button, clickCount: action === 'mouseMoved' ? 0 : 1 })
  }

  const handleKey = (action: 'keyDown' | 'keyUp', event: KeyboardEvent<HTMLCanvasElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') {
      return // Allow native paste handler to dispatch exact clipboard text.
    }
    event.preventDefault()
    const modifiers = (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
    const vk = SPECIAL_VIRTUAL_KEY_CODES[event.key]
    const text = action === 'keyDown'
      ? (event.key === 'Enter' ? '\r' : (!event.ctrlKey && !event.metaKey && event.key.length === 1 ? event.key : undefined))
      : undefined
    sendCmd({
      type: 'key',
      action,
      key: event.key,
      code: event.code,
      modifiers,
      ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
      ...(text !== undefined ? { text } : {}),
    })
  }

  const handingOff = useRef<number | null>(null)
  const handleHandoff = async (nextOwner: 'human' | 'agent') => {
    const request = attempt.current
    const stream = wsRef.current
    if (!lease || !stream || stream !== controlStream || ending.current || handingOff.current === request) return false
    // A matching broadcast may precede the HTTP receipt. A conflicting one retires it.
    const otherOwner = nextOwner === 'human' ? 'agent' : 'human'
    const prior = controlUpdates.current[otherOwner]
    const current = () => attempt.current === request && available.current && wsRef.current === stream
      && controlUpdates.current[otherOwner] === prior
    handingOff.current = request
    try {
      const res = await handoffManagedBrowserLease(profile.id, sessionId, nextOwner, undefined, lease.id)
      if (!current() || res.lease.id !== lease.id
        || res.lease.fencing !== lease.fencing || res.lease.controlOwner !== nextOwner) return false
      setLease(res.lease)
      setNoticeText('')
      return true
    } catch (error) {
      if (current()) setNoticeText(errorMessage(error, t('managed.disconnected')))
      return false
    } finally {
      if (handingOff.current === request) handingOff.current = null
    }
  }

  const leave = async (action: 'release' | 'cancel', id: string) => {
    if (ending.current) return
    ending.current = true
    const request = ++attempt.current
    let stale: boolean
    try {
      if (action === 'cancel') {
        const result = await cancelManagedBrowserQueue(profile.id, sessionId, id)
        if (request !== attempt.current) return
        if (!result.cancelled && result.promoted) {
          if (result.promotedLeaseId) {
            waiting.current = null
            heldLeaseId.current = result.promotedLeaseId
            setQueueInfo(null)
            setCancellableTicket(undefined)
            setPhase(available.current ? 'connecting' : 'error')
          }
          ending.current = false
          setConnectAttempt(value => value + 1)
          return
        }
        stale = !result.cancelled
        waiting.current = null
      } else {
        const { releasedLeaseId } = await releaseManagedBrowserLease(profile.id, sessionId, id)
        stale = releasedLeaseId !== id
      }
    } catch (error) {
      if (request !== attempt.current) return
      ending.current = false
      if (action === 'release') setPhase(current => current === 'connecting' ? 'error' : current)
      setNoticeText(errorMessage(error, t('managed.disconnected')))
      return
    }
    if (request !== attempt.current) return
    wsRef.current?.close()
    onRefreshProfilesRef.current()
    onReleasedRef.current(stale ? 'stale' : undefined)
  }

  const reconnect = () => {
    if (ending.current) return
    if (engineAvailable) setConnectAttempt(value => value + 1)
    else onRefreshProfilesRef.current()
  }

  if (phase === 'queued' && queueInfo !== null) {
    const detail = t('managed.queueDetail')
      .replace('{position}', String(queueInfo.position))
      .replace('{holder}', queueInfo.holder)
    return (
      <section className={css.queueCard} data-testid="managed-browser-queue">
        <p className={css.queueTitle}>{t('managed.queueTitle')}</p>
        <p className={css.queueDetail}>{detail}</p>
        {waiting.current?.requestedControl === 'agent' && <p className={css.queueDetail}>{t('managed.waitResume')}</p>}
        {noticeText && <p role="alert">{noticeText}</p>}
        {!engineAvailable && <Button variant="primary" size="sm" onClick={reconnect}>{t('managed.reconnect')}</Button>}
        <Button variant="soft" size="sm" onClick={() => void leave('cancel', queueInfo.id)}>
          {t('managed.queueCancel')}
        </Button>
      </section>
    )
  }

  const leaseId = heldLeaseId.current
  const awaitingLease = phase === 'connecting' && leaseId !== undefined
  if (phase === 'error' || awaitingLease) {
    return (
      <section className={css.queueCard} data-testid={awaitingLease ? 'managed-browser-connecting' : 'managed-browser-error'}>
        {awaitingLease
          ? <p className={css.queueDetail} role="status">{t('managed.connecting')}</p>
          : <p className={css.queueDetail} role="alert">{noticeText || errorText}</p>}
        {leaseId ? (
          <Button variant="soft" size="sm" onClick={() => void leave('release', leaseId)}>{t('managed.releaseBtn')}</Button>
        ) : cancellableTicket && (
          <Button variant="soft" size="sm" onClick={() => void leave('cancel', cancellableTicket)}>{t('managed.queueCancel')}</Button>
        )}
        {!awaitingLease && (
          <Button variant="primary" size="sm" onClick={reconnect}>
            {t('managed.reconnect')}
          </Button>
        )}
      </section>
    )
  }

  const multipleWindows = tabs.some(tab => tab.window !== tabs[0]?.window)
  const activeTab = tabs.find(tab => tab.active)
  const ready = streamMode === 'vnc' || controlStream !== null
  const isAgentControl = lease?.controlOwner === 'agent'
  const canHandBack = ready && lease !== null && !isAgentControl && profile.allowAgentUse && streamMode !== 'vnc'

  return (
    <>
      <div
        className={`${css.handoffBar} ${isAgentControl ? css.handoffAgent : css.handoffHuman}`}
        data-testid="managed-browser-handoff"
      >
        <span aria-live="polite">
          {phase === 'connecting' ? null
            : !ready ? (wsPath === null ? t('managed.disconnected') : t('managed.connecting'))
              : isAgentControl ? t('managed.controlAgent') : canHandBack ? t('managed.agentPaused') : t('managed.controlHuman')}
          {ready && lease?.handoffReason ? <span className={css.handoffReason}> — {lease.handoffReason}</span> : null}
        </span>
        <span className={css.browserActions}>
          {controlStream && instruction && lease && activeTab && profile.allowAgentUse && streamMode !== 'vnc' ? (
            <BrowserInstruction {...instruction} t={t}
              view={{
                profile: profile.id, lease, tab: activeTab,
                isCurrent: () => wsRef.current === controlStream && !ending.current && available.current
                  && heldLeaseId.current === lease.id && displayRevision === liveRevision.current,
                giveControl: () => handleHandoff('agent'),
              }} />
          ) : null}
          {ready && isAgentControl ? (
            <button type="button" className={css.identityAction} onClick={() => void handleHandoff('human')}>
              {t('managed.takeOver')}
            </button>
          ) : canHandBack ? (
            <button type="button" className={css.identityAction} onClick={() => void handleHandoff('agent')}>
              {t('managed.handToAgent')}
            </button>
          ) : null}
          {phase === 'active' && streamMode === 'screencast' && wsPath === null && (
            <button type="button" className={css.identityAction} onClick={reconnect}>{t('managed.reconnect')}</button>
          )}
          {lease !== null && (
            <button type="button" className={css.identityAction} onClick={() => void leave('release', lease.id)}>
              {t('managed.releaseBtn')}
            </button>
          )}
        </span>
      </div>

      {instruction && (!profile.allowAgentUse || streamMode === 'vnc') && <p className={css.limit}>{t('managed.manualOnly')}</p>}
      {streamMode === 'vnc' && noticeText && <div role="status">{noticeText}</div>}
      {streamMode === 'vnc' && wsPath !== null ? (
        <ManagedBrowserVncCanvas
          vncWsPath={wsPath}
          vncPassword={vncPassword}
          viewOnly={isAgentControl}
          connectingLabel={t('managed.connecting')}
          disconnectedLabel={t('managed.disconnected')}
          createRfb={createVncRfb}
        />
      ) : (
        <>
          {tabs.length > 0 ? (
            <div className={css.tabStrip} role="tablist">
              {tabs.map(tab => (
                <div
                  key={tab.targetId}
                  role="tab"
                  aria-selected={tab.active}
                  className={`${css.tabChip} ${tab.active ? css.tabChipActive : ''}`}
                  onClick={() => { sendCmd({ type: 'tab.select', targetId: tab.targetId }) }}
                >
                  {multipleWindows && tab.window !== undefined ? (
                    <span className={css.windowLabel}>{t('managed.window').replace('{n}', String(tab.window))}</span>
                  ) : null}
                  <span className={css.tabTitle}>{tab.title || tab.url || t('managed.tabUntitled')}</span>
                  {tabs.length > 1 ? (
                    <button
                      type="button"
                      className={css.tabCloseBtn}
                      aria-label={t('managed.tabClose')}
                      onClick={(e) => { e.stopPropagation(); sendCmd({ type: 'tab.close', targetId: tab.targetId }) }}
                    >
                      ×
                    </button>
                  ) : null}
                </div>
              ))}
              <button
                type="button"
                className={css.identityAction}
                aria-label={t('managed.tabNew')}
                onClick={() => { sendCmd({ type: 'tab.new' }) }}
              >
                +
              </button>
            </div>
          ) : null}

          <form
            className={css.toolbar}
            onSubmit={(e) => {
              e.preventDefault()
              const target = urlDraft.trim()
              if (target) sendCmd({ type: 'navigate', url: /^https?:\/\//iu.test(target) ? target : `https://${target}` })
            }}
          >
            <div className={css.addressBox}>
              <input
                className={css.address}
                value={urlDraft}
                aria-label={t('address.placeholder')}
                placeholder={t('address.placeholder')}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                onChange={(e) => { setUrlDraft(e.currentTarget.value) }}
              />
              <button type="submit" className={`${css.tool} ${css.addressGo}`} aria-label={t('go')} title={t('go')}>
                <IconLinkOutline14 />
              </button>
            </div>
            <button type="button" className={css.tool} aria-label={t('back')} title={t('back')} onClick={() => { sendCmd({ type: 'back' }) }}>
              <IconChevronLeftOutline14 />
            </button>
            <button type="button" className={css.tool} aria-label={t('forward')} title={t('forward')} onClick={() => { sendCmd({ type: 'forward' }) }}>
              <IconChevronRightOutline14 />
            </button>
            <button type="button" className={css.tool} aria-label={t('reload')} title={t('reload')} onClick={() => { sendCmd({ type: 'reload' }) }}>
              <IconRefreshOutline14 />
            </button>
          </form>

          {noticeText ? <div className={css.sandboxWarning} role="status">{noticeText}</div> : null}

          <div className={css.managedStage} data-testid="managed-browser-stage">
            {phase === 'connecting' ? (
              <div className={css.start} role="status">{t('managed.connecting')}</div>
            ) : (
              <canvas
                ref={canvasRef}
                tabIndex={0}
                className={css.managedCanvas}
                onMouseDown={(e) => { handleMouse('mousePressed', e) }}
                onMouseUp={(e) => { handleMouse('mouseReleased', e) }}
                onMouseMove={(e) => {
                  const now = Date.now()
                  if (e.buttons !== 0 || now - lastMoveSentRef.current >= 33) {
                    lastMoveSentRef.current = now
                    handleMouse('mouseMoved', e)
                  }
                }}
                onWheel={(e) => {
                  const { x, y } = canvasCoords(e)
                  sendCmd({ type: 'wheel', x, y, deltaX: e.deltaX, deltaY: e.deltaY })
                }}
                onKeyDown={(e) => { handleKey('keyDown', e) }}
                onKeyUp={(e) => { handleKey('keyUp', e) }}
                onCompositionEnd={(e) => {
                  if (e.data) sendCmd({ type: 'text', text: e.data })
                }}
                onPaste={(e) => {
                  const pasted = e.clipboardData.getData('text')
                  if (pasted) {
                    e.preventDefault()
                    sendCmd({ type: 'text', text: pasted })
                  }
                }}
                onContextMenu={(e) => { e.preventDefault() }}
              />
            )}
          </div>
        </>
      )}
    </>
  )
}

/** Discriminated modal target for ManagedProfileModal. */
export type ManagedProfileModalTarget =
  | { readonly kind: 'create' }
  | { readonly kind: 'inspect'; readonly profile: ManagedBrowserProfileItem }

/** Modal for inspecting/editing plaintext persistent fingerprints and creating/managing personal profiles. */
export function ManagedProfileModal({
  modal,
  onClose,
  onChanged,
  t,
}: {
  readonly modal: ManagedProfileModalTarget
  readonly onClose: () => void
  readonly onChanged: (selectedProfileId: string | null) => void
  readonly t: TranslateFn
}): ReactNode {
  const inspected = modal.kind === 'inspect' ? modal.profile : null
  const [displayName, setDisplayName] = useState(inspected?.displayName ?? '')
  const [engineKind, setEngineKind] = useState<ManagedBrowserEngineKind>(inspected?.engineKind ?? 'chromium_lite')
  const [siteTags, setSiteTags] = useState(inspected?.siteTags.join(', ') ?? '')
  const [notes, setNotes] = useState(inspected?.notes ?? '')
  const [acceptVnc, setAcceptVnc] = useState(false)
  const needsVncConsent = engineKind !== 'chromium_lite' && (modal.kind === 'create' || inspected?.policy?.disableDevtools === true)
  const [editingFp, setEditingFp] = useState(modal.kind === 'create')
  const [platform, setPlatform] = useState<'' | 'macOS' | 'Windows' | 'Linux'>(inspected?.fingerprint.platform ?? '')
  const [locale, setLocale] = useState(inspected?.fingerprint.locale ?? '')
  const [timezoneId, setTimezoneId] = useState(inspected?.fingerprint.timezoneId ?? '')
  const [proxyServer, setProxyServer] = useState(inspected?.fingerprint.proxyServer ?? '')
  const [userAgent, setUserAgent] = useState(inspected?.fingerprint.userAgent ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copy, setCopy] = useState<'idle' | 'writing' | 'copied' | 'failed'>('idle')

  const canEdit = modal.kind === 'create' || modal.profile.scope === 'user'

  const buildFp = (): ManagedFingerprintPatch | undefined => {
    const out: Record<string, unknown> = {}
    if (platform) out.platform = platform
    if (locale.trim()) out.locale = locale.trim()
    if (timezoneId.trim()) out.timezoneId = timezoneId.trim()
    if (userAgent.trim()) out.userAgent = userAgent.trim()
    if (proxyServer.trim() !== (inspected?.fingerprint.proxyServer ?? '')) {
      out.proxyServer = proxyServer.trim() || null
    }
    return Object.keys(out).length === 0 ? undefined : out
  }

  const handleSubmit = async () => {
    setBusy(true)
    setError('')
    try {
      const tags = siteTags.split(/[,，\s]+/u).map(s => s.trim()).filter(Boolean)
      const fp = buildFp()
      if (modal.kind === 'create') {
        const res = await createPersonalBrowserProfile({
          displayName: displayName.trim(),
          engineKind,
          ...(needsVncConsent && acceptVnc ? { disableDevtools: false } : {}),
          siteTags: tags,
          notes: notes.trim() || null,
          ...(fp ? { fingerprint: fp } : {}),
        })
        onChanged(res.profile.id)
        onClose()
      } else {
        await updatePersonalBrowserProfile(modal.profile.id, {
          displayName: displayName.trim() || modal.profile.displayName,
          ...(needsVncConsent && acceptVnc ? { disableDevtools: false } : {}),
          siteTags: tags,
          notes: notes.trim() || null,
          ...(fp ? { fingerprint: fp } : {}),
        })
        onChanged(modal.profile.id)
        onClose()
      }
    } catch (cause) {
      setError(errorMessage(cause, t('managed.disconnected')))
    } finally {
      setBusy(false)
    }
  }

  const handleReset = async (profileId: string) => {
    setBusy(true)
    setError('')
    try {
      await resetPersonalBrowserProfile(profileId)
      onChanged(profileId)
      onClose()
    } catch (cause) {
      setError(errorMessage(cause, t('managed.disconnected')))
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (profileId: string) => {
    setBusy(true)
    setError('')
    try {
      await deletePersonalBrowserProfile(profileId)
      onChanged(null)
      onClose()
    } catch (cause) {
      setError(errorMessage(cause, t('managed.disconnected')))
    } finally {
      setBusy(false)
    }
  }

  const copyFp = async (profile: ManagedBrowserProfileItem) => {
    setCopy('writing')
    try {
      await navigator.clipboard.writeText(JSON.stringify(profile.fingerprint, null, 2))
    } catch {
      // The clipboard may be unavailable or denied. Keep plaintext out of fallback DOM controls and errors.
      setCopy('failed')
      return
    }
    setCopy('copied')
  }

  return (
    <div
      className={css.modalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={modal.kind === 'create' ? t('managed.modalCreateTitle') : t('managed.modalFpTitle')}
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className={css.modalPanel}>
        <div className={css.modalHeader}>
          <h3 className={css.modalTitle}>
            {modal.kind === 'create' ? t('managed.modalCreateTitle') : `${modal.profile.displayName} — ${t('managed.modalFpTitle')}`}
          </h3>
          <button type="button" className={css.identityAction} onClick={onClose}>
            {t('managed.modalClose')}
          </button>
        </div>

        {error ? <div className={css.failure} role="alert" style={{ marginBottom: 10 }}>{error}</div> : null}

        {modal.kind === 'inspect' && !editingFp ? (
          <div className={css.modalGrid} data-testid="sidebar-plaintext-fingerprint">
            <div className={css.modalField}>
              <span className={css.modalLabel}>{t('managed.modalPlatform')}</span>
              <div className={css.fpMono}>{formatFingerprintPlatform(modal.profile.fingerprint)}</div>
            </div>
            <div className={css.modalField}>
              <span className={css.modalLabel}>{`${t('managed.modalLocale')} / ${t('managed.modalTimezone')}`}</span>
              <div className={css.fpMono}>{`${modal.profile.fingerprint.locale} · ${modal.profile.fingerprint.timezoneId}`}</div>
            </div>
            <div className={css.modalField}>
              <span className={css.modalLabel}>{t('managed.modalGeometry')}</span>
              <div className={css.fpMono}>{formatFingerprintGeometry(modal.profile.fingerprint)}</div>
            </div>
            <div className={css.modalField}>
              <span className={css.modalLabel}>{t('managed.modalProxy')}</span>
              <div className={css.fpMono}>{modal.profile.fingerprint.proxyServer ?? t('managed.proxyDirect')}</div>
            </div>
            {modal.profile.fingerprint.webglRenderer ? (
              <div className={`${css.modalField} ${css.modalFieldWide}`}>
                <span className={css.modalLabel}>{t('managed.modalWebgl')}</span>
                <div className={css.fpMono}>
                  {`${modal.profile.fingerprint.webglVendor ?? ''} / ${modal.profile.fingerprint.webglRenderer}`}
                  {modal.profile.fingerprint.audioSampleRate ? t('managed.audioFormat')
                    .replace('{rate}', String(modal.profile.fingerprint.audioSampleRate))
                    .replace('{channels}', String(modal.profile.fingerprint.audioMaxChannelCount ?? 2)) : ''}
                </div>
              </div>
            ) : null}
            <div className={`${css.modalField} ${css.modalFieldWide}`}>
              <span className={css.modalLabel}>{t('managed.modalUserAgent')}</span>
              <div className={css.fpMono}>{modal.profile.fingerprint.userAgent}</div>
            </div>
            <div className={`${css.modalField} ${css.modalFieldWide}`}>
              <span className={css.modalLabel}>{t('managed.modalSeed')}</span>
              <div className={css.fpMono}>{modal.profile.fingerprint.seed}</div>
            </div>
            <div className={`${css.modalField} ${css.modalFieldWide}`}>
              <span className={css.modalLabel}>{t('managed.modalCollisionKey')}</span>
              <div className={css.fpMono}>{modal.profile.fingerprint.collisionKey}</div>
            </div>
          </div>
        ) : (
          <div className={css.modalGrid}>
            <div className={`${css.modalField} ${css.modalFieldWide}`}>
              <label className={css.modalLabel}>{t('managed.modalName')}</label>
              <input className={css.modalInput} value={displayName} placeholder={t('managed.modalNamePlaceholder')} onChange={(e) => { setDisplayName(e.target.value) }} />
            </div>
            {modal.kind === 'create' ? (
              <div className={`${css.modalField} ${css.modalFieldWide}`}>
                <label className={css.modalLabel}>{t('managed.modalEngine')}</label>
                <select
                  className={css.modalInput}
                  value={engineKind}
                  onChange={(e) => { setEngineKind(e.target.value as ManagedBrowserEngineKind) }}
                >
                  <option value="camoucat_vnc">{t('managed.engineL3Camoucat')}</option>
                  <option value="fingerprint_chromium_vnc">{t('managed.engineL3FpChromium')}</option>
                  <option value="chromium_headed_vnc">{t('managed.engineL2Headed')}</option>
                  <option value="chromium_lite">{t('managed.engineL1Lite')}</option>
                </select>
              </div>
            ) : null}
            {needsVncConsent && (
              <label className={css.modalFieldWide}>
                <input type="checkbox" checked={acceptVnc} onChange={(event) => { setAcceptVnc(event.currentTarget.checked) }} />
                {t('managed.vncConsent')}
              </label>
            )}
            <div className={css.modalField}>
              <label className={css.modalLabel}>{t('managed.modalTags')}</label>
              <input className={css.modalInput} value={siteTags} placeholder={t('managed.tagsPlaceholder')} onChange={(e) => { setSiteTags(e.target.value) }} />
            </div>
            <div className={css.modalField}>
              <label className={css.modalLabel}>{t('managed.modalNotes')}</label>
              <input className={css.modalInput} value={notes} onChange={(e) => { setNotes(e.target.value) }} />
            </div>
            <div className={`${css.modalField} ${css.modalFieldWide}`}>
              <span className={css.modalLabel}>{modal.kind === 'create' ? t('managed.modalFpHint') : t('managed.modalFpDriftWarn')}</span>
            </div>
            <div className={css.modalField}>
              <label className={css.modalLabel}>{t('managed.modalPlatform')}</label>
              <select className={css.modalInput} value={platform} onChange={(e) => { setPlatform(e.target.value as '' | 'macOS' | 'Windows' | 'Linux') }}>
                <option value="">{t('managed.modalAuto')}</option>
                <option value="macOS">{t('managed.platformMac')}</option>
                <option value="Windows">{t('managed.platformWin')}</option>
                <option value="Linux">{t('managed.platformLinux')}</option>
              </select>
            </div>
            <div className={css.modalField}>
              <label className={css.modalLabel}>{t('managed.modalLocale')}</label>
              <input className={css.modalInput} value={locale} placeholder={t('managed.localePlaceholder')} onChange={(e) => { setLocale(e.target.value) }} />
            </div>
            <div className={css.modalField}>
              <label className={css.modalLabel}>{t('managed.modalTimezone')}</label>
              <input className={css.modalInput} value={timezoneId} placeholder={t('managed.timezonePlaceholder')} onChange={(e) => { setTimezoneId(e.target.value) }} />
            </div>
            <div className={css.modalField}>
              <label className={css.modalLabel}>{t('managed.modalProxy')}</label>
              <input className={css.modalInput} value={proxyServer} placeholder={t('managed.proxyPlaceholder')} onChange={(e) => { setProxyServer(e.target.value) }} />
            </div>
            <div className={`${css.modalField} ${css.modalFieldWide}`}>
              <label className={css.modalLabel}>{t('managed.modalUserAgent')}</label>
              <input className={css.modalInput} value={userAgent} placeholder={t('managed.uaPlaceholder')} onChange={(e) => { setUserAgent(e.target.value) }} />
            </div>
          </div>
        )}

        <div className={css.modalFooter}>
          {modal.kind === 'inspect' ? (
            <>
              <button type="button" className={css.identityAction} aria-live="polite" disabled={copy === 'writing'}
                onClick={() => void copyFp(modal.profile)}>
                {copy === 'copied' ? t('managed.modalCopiedFp')
                  : copy === 'failed' ? t('managed.modalCopyFailed') : t('managed.modalCopyFp')}
              </button>
              {canEdit && !editingFp ? (
                <button type="button" className={css.identityAction} onClick={() => { setEditingFp(true) }}>
                  {t('managed.modalEditFp')}
                </button>
              ) : null}
              {canEdit ? (
                <>
                  <button type="button" className={css.identityAction} disabled={busy} onClick={() => void handleReset(modal.profile.id)}>
                    {t('managed.modalReset')}
                  </button>
                  <button type="button" className={css.identityAction} disabled={busy} onClick={() => void handleDelete(modal.profile.id)}>
                    {t('managed.modalDelete')}
                  </button>
                </>
              ) : null}
            </>
          ) : null}
          {canEdit && (modal.kind === 'create' || editingFp) ? (
            <Button variant="primary" size="sm" disabled={busy || (needsVncConsent && !acceptVnc) || (modal.kind === 'create' && !displayName.trim())} onClick={() => void handleSubmit()}>
              {modal.kind === 'create' ? t('managed.modalCreate') : t('managed.modalSave')}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
