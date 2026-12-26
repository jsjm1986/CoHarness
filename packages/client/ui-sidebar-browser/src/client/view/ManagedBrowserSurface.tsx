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
import { ManagedBrowserVncCanvas, type SidebarVncFactory } from './ManagedBrowserVncCanvas.tsx'
import css from './Browser.module.css'

interface TabInfo {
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
  sessionId,
  engineAvailable,
  onReleased,
  onRefreshProfiles,
  createVncRfb,
  t,
}: {
  readonly profile: ManagedBrowserProfileItem
  readonly sessionId: string
  readonly engineAvailable: boolean
  readonly onReleased: () => void
  readonly onRefreshProfiles: () => void
  readonly createVncRfb?: SidebarVncFactory
  readonly t: TranslateFn
}): ReactNode {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const lastMoveSentRef = useRef(0)
  const waiting = useRef<string | null>(null)
  const attempt = useRef(0)
  const ending = useRef(false)
  const mounted = useRef(false)
  const onRefreshProfilesRef = useRef(onRefreshProfiles)
  onRefreshProfilesRef.current = onRefreshProfiles
  const tRef = useRef(t)
  tRef.current = t
  const [phase, setPhase] = useState<'connecting' | 'active' | 'queued' | 'error'>('connecting')
  const [errorText, setErrorText] = useState('')
  const [noticeText, setNoticeText] = useState('')
  const [streamMode, setStreamMode] = useState<'screencast' | 'vnc'>('screencast')
  const [wsPath, setWsPath] = useState<string | null>(null)
  const [vncPassword, setVncPassword] = useState('')
  const [lease, setLease] = useState<ManagedBrowserLease | null>(null)
  const [queueInfo, setQueueInfo] = useState<{ id: string; position: number; holder: string } | null>(null)
  const [tabs, setTabs] = useState<readonly TabInfo[]>([])
  const [urlDraft, setUrlDraft] = useState('')
  const [frameSize, setFrameSize] = useState<{ w: number; h: number }>({
    w: profile.fingerprint.viewport.width,
    h: profile.fingerprint.viewport.height,
  })
  const [connectAttempt, setConnectAttempt] = useState(0)

  const acquire = useCallback(async () => {
    if (ending.current) return
    const request = ++attempt.current
    if (!engineAvailable) {
      setPhase('error')
      setErrorText(tRef.current('managed.engineMissing'))
      return
    }
    if (!waiting.current) {
      setPhase('connecting')
      setErrorText('')
      setNoticeText('')
    }
    try {
      const res = await acquireManagedBrowserLease(profile.id, sessionId, 'human')
      if (request !== attempt.current) {
        if (res.status === 'queued' && !mounted.current && res.queueId !== waiting.current) {
          await cancelManagedBrowserQueue(profile.id, sessionId, res.queueId)
        }
        return
      }
      if (res.status === 'queued') {
        setNoticeText('')
        waiting.current = res.queueId
        setPhase('queued')
        setWsPath(null)
        setLease(null)
        setQueueInfo({ id: res.queueId, position: res.position, holder: res.holderUsername ?? '—' })
        return
      }
      waiting.current = null
      setQueueInfo(null)
      setLease(res.lease)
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
      if (waiting.current) {
        setNoticeText(errorMessage(error, tRef.current('managed.disconnected')))
        return
      }
      setPhase('error')
      setErrorText(errorMessage(error, tRef.current('managed.disconnected')))
    }
  }, [engineAvailable, profile.id, sessionId])

  useEffect(() => {
    mounted.current = true
    void acquire()
    return () => {
      mounted.current = false
      ++attempt.current
      const id = waiting.current
      waiting.current = null
      if (id) void cancelManagedBrowserQueue(profile.id, sessionId, id).catch(() => {
        // The unmounted view cannot retry. Refresh the catalog to show the outstanding wait.
        onRefreshProfilesRef.current()
      })
    }
  }, [acquire, connectAttempt, profile.id, sessionId])

  // While strictly queued, poll politely every 4s until promoted (zero preview exposure).
  useEffect(() => {
    if (phase === 'queued') {
      let pending = false
      const timer = window.setInterval(() => {
        if (pending) return
        pending = true
        void acquire().finally(() => { pending = false })
      }, 4_000)
      return () => { window.clearInterval(timer) }
    }
    return undefined
  }, [acquire, phase])

  useEffect(() => {
    if (phase !== 'active' || wsPath === null || streamMode === 'vnc') return
    const ws = new WebSocket(buildManagedBrowserWsUrl(wsPath))
    wsRef.current = ws
    ws.onmessage = (event) => {
      if (wsRef.current !== ws) return
      try {
        const msg = JSON.parse(String(event.data)) as {
          type?: string
          data?: string
          width?: number
          height?: number
          tabs?: TabInfo[]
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
            if (canvas.width !== w || canvas.height !== h) {
              canvas.width = w
              canvas.height = h
              setFrameSize({ w, h })
            }
            canvas.getContext('2d')?.drawImage(img, 0, 0, w, h)
          }
          img.src = `data:image/jpeg;base64,${msg.data}`
        } else if (msg.type === 'tabs' && Array.isArray(msg.tabs)) {
          setTabs(msg.tabs)
          const active = msg.tabs.find(tab => tab.active)
          if (active?.url) setUrlDraft(active.url)
        } else if ((msg.type === 'control' || msg.type === 'state') && (msg.controlOwner === 'human' || msg.controlOwner === 'agent')) {
          const nextOwner = msg.controlOwner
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
    ws.onclose = () => {
      /* v8 ignore next -- guard against late close after unmount */
      if (wsRef.current === ws) {
        wsRef.current = null
        const canvas = canvasRef.current
        if (canvas) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height)
        setTabs([])
        setUrlDraft('')
        onRefreshProfilesRef.current()
        setNoticeText(prev => prev || tRef.current('managed.disconnected'))
      }
    }
    return () => {
      if (wsRef.current === ws) wsRef.current = null
      ws.close()
    }
  }, [phase, streamMode, wsPath])

  const sendCmd = useCallback((cmd: Record<string, unknown>) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(cmd))
    }
  }, [])

  const canvasCoords = (event: MouseEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const scaleX = rect.width > 0 ? frameSize.w / rect.width : 1
    const scaleY = rect.height > 0 ? frameSize.h / rect.height : 1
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

  const handingOff = useRef(false)
  const handleHandoff = async (nextOwner: 'human' | 'agent') => {
    if (handingOff.current) return
    handingOff.current = true
    try {
      const res = await handoffManagedBrowserLease(profile.id, sessionId, nextOwner, undefined, lease?.id)
      setLease(res.lease)
      setNoticeText('')
    } catch (error) {
      setNoticeText(errorMessage(error, t('managed.disconnected')))
    } finally {
      handingOff.current = false
    }
  }

  const leave = async (action: 'release' | 'cancel', id: string) => {
    if (ending.current) return
    ending.current = true
    ++attempt.current
    try {
      if (action === 'cancel') {
        const result = await cancelManagedBrowserQueue(profile.id, sessionId, id)
        if (!result.cancelled && result.promoted) {
          ending.current = false
          await acquire()
          return
        }
        waiting.current = null
      } else {
        await releaseManagedBrowserLease(profile.id, sessionId, id)
      }
    } catch (error) {
      ending.current = false
      setNoticeText(errorMessage(error, t('managed.disconnected')))
      return
    }
    wsRef.current?.close()
    onRefreshProfiles()
    onReleased()
  }

  if (phase === 'queued' && queueInfo !== null) {
    const detail = t('managed.queueDetail')
      .replace('{position}', String(queueInfo.position))
      .replace('{holder}', queueInfo.holder)
    return (
      <section className={css.queueCard} data-testid="managed-browser-queue">
        <p className={css.queueTitle}>{t('managed.queueTitle')}</p>
        <p className={css.queueDetail}>{detail}</p>
        {noticeText && <p role="alert">{noticeText}</p>}
        <Button variant="soft" size="sm" onClick={() => void leave('cancel', queueInfo.id)}>
          {t('managed.queueCancel')}
        </Button>
      </section>
    )
  }

  if (phase === 'error') {
    return (
      <section className={css.queueCard} data-testid="managed-browser-error">
        <p className={css.queueDetail} role="alert">{errorText}</p>
        <Button variant="primary" size="sm" onClick={() => { setConnectAttempt(v => v + 1) }}>
          {t('managed.reconnect')}
        </Button>
      </section>
    )
  }

  const isAgentControl = lease?.controlOwner === 'agent'

  return (
    <>
      <div
        className={`${css.handoffBar} ${isAgentControl ? css.handoffAgent : css.handoffHuman}`}
        data-testid="managed-browser-handoff"
      >
        <span>
          {isAgentControl ? t('managed.controlAgent') : t('managed.controlHuman')}
          {lease?.handoffReason ? <span className={css.handoffReason}> — {lease.handoffReason}</span> : null}
        </span>
        <span style={{ display: 'inline-flex', gap: 6 }}>
          {isAgentControl ? (
            <button type="button" className={css.identityAction} onClick={() => void handleHandoff('human')}>
              {t('managed.takeOver')}
            </button>
          ) : lease !== null && profile.allowAgentUse && streamMode !== 'vnc' ? (
            <button type="button" className={css.identityAction} onClick={() => void handleHandoff('agent')}>
              {t('managed.handToAgent')}
            </button>
          ) : null}
          {lease !== null && (
            <button type="button" className={css.identityAction} onClick={() => void leave('release', lease.id)}>
              {t('managed.releaseBtn')}
            </button>
          )}
        </span>
      </div>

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
              <div className={css.start}>{t('managed.connecting')}</div>
            ) : (
              <canvas
                ref={canvasRef}
                tabIndex={0}
                width={frameSize.w}
                height={frameSize.h}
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
  const [copied, setCopied] = useState(false)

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
    try {
      await navigator.clipboard.writeText(JSON.stringify(profile.fingerprint, null, 2))
    } catch {
      // Clipboard unavailable in jsdom.
    }
    setCopied(true)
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
              <button type="button" className={css.identityAction} onClick={() => void copyFp(modal.profile)}>
                {copied ? t('managed.modalCopiedFp') : t('managed.modalCopyFp')}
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
