/** Administrator console for Managed Browser Profiles, persistent plaintext fingerprints, Runtime grants, and audit. */
import { ArrowLeft, Copy, Globe, MonitorPlay, Plus, RefreshCw, RotateCcw, Shield, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import {
  checkAdminBrowserProfileProxy,
  confirmAdminBrowserLogin,
  checkAdminBrowserProxy,
  createAdminBrowserProfile,
  createAdminBrowserProfileGrant,
  deleteAdminBrowserProfile,
  forceReleaseAdminBrowserProfile,
  getAdminBrowserProfileDetail,
  getAdminBrowserProfileEngine,
  listAdminBrowserProfiles,
  listProjects,
  listUsers,
  resetAdminBrowserProfile,
  restartAdminBrowserMaintenanceSession,
  revokeAdminBrowserProfileGrant,
  startAdminBrowserMaintenanceSession,
  updateAdminBrowserProfile,
  type AdminBrowserEngineKind,
  type AdminBrowserFingerprintInput,
  type AdminBrowserFingerprintView,
  type AdminBrowserProfile,
  type AdminBrowserProfileAuditEvent,
  type AdminBrowserProfileEngineInfo,
  type AdminBrowserProfileGrant,
  type AdminBrowserProfileQueueEntry,
  type AdminMaintenanceSessionResponse,
  type AdminProxyExitCheckResult,
  type AdminUser,
  type Project,
} from '../api.ts'
import { BrowserVncViewer } from '../components/BrowserVncViewer.tsx'
import {
  Button,
  ConfirmDialog,
  Dialog,
  EmptyState,
  ErrorBanner,
  Field,
  LoadingState,
  PageHeader,
  Section,
  StatusBadge,
} from '../components/ui.tsx'
import { adminLanguage, translateCopy } from '../language.ts'
import { zh as bpZh, en as bpEn } from './browser-profiles.copy.ts'
import './browser-profiles.css'

type DetailTab = 'overview' | 'grants' | 'policy' | 'audit'

interface FingerprintDraft {
  platform: '' | 'macOS' | 'Windows' | 'Linux'
  chromeMajorVersion: string
  chromeFullVersion: string
  userAgent: string
  locale: string
  acceptLanguage: string
  timezoneId: string
  viewportWidth: string
  viewportHeight: string
  viewportDpr: string
  screenWidth: string
  screenHeight: string
  hardwareConcurrency: string
  deviceMemory: string
  webrtcPolicy: 'default' | 'disable_non_proxied_udp'
  proxyServer: string
}

function emptyFingerprintDraft(): FingerprintDraft {
  return {
    platform: '',
    chromeMajorVersion: '',
    chromeFullVersion: '',
    userAgent: '',
    locale: '',
    acceptLanguage: '',
    timezoneId: '',
    viewportWidth: '',
    viewportHeight: '',
    viewportDpr: '',
    screenWidth: '',
    screenHeight: '',
    hardwareConcurrency: '',
    deviceMemory: '',
    webrtcPolicy: 'default',
    proxyServer: '',
  }
}

function draftFromFingerprint(fp: AdminBrowserFingerprintView): FingerprintDraft {
  return {
    platform: fp.platform,
    chromeMajorVersion: fp.chromeMajorVersion,
    chromeFullVersion: fp.chromeFullVersion,
    userAgent: fp.userAgent,
    locale: fp.locale,
    acceptLanguage: fp.acceptLanguage,
    timezoneId: fp.timezoneId,
    viewportWidth: String(fp.viewport.width),
    viewportHeight: String(fp.viewport.height),
    viewportDpr: String(fp.viewport.deviceScaleFactor),
    screenWidth: String(fp.screen.width),
    screenHeight: String(fp.screen.height),
    hardwareConcurrency: String(fp.hardwareConcurrency),
    deviceMemory: String(fp.deviceMemory),
    webrtcPolicy: fp.webrtcPolicy,
    proxyServer: fp.proxyServer ?? '',
  }
}

function buildFingerprintInput(draft: FingerprintDraft, includeEmptyProxyAsNull: boolean): AdminBrowserFingerprintInput | undefined {
  const out: AdminBrowserFingerprintInput = {}
  if (draft.platform) out.platform = draft.platform
  if (draft.chromeMajorVersion.trim()) out.chromeMajorVersion = draft.chromeMajorVersion.trim()
  if (draft.chromeFullVersion.trim()) out.chromeFullVersion = draft.chromeFullVersion.trim()
  if (draft.userAgent.trim()) out.userAgent = draft.userAgent.trim()
  if (draft.locale.trim()) out.locale = draft.locale.trim()
  if (draft.acceptLanguage.trim()) out.acceptLanguage = draft.acceptLanguage.trim()
  if (draft.timezoneId.trim()) out.timezoneId = draft.timezoneId.trim()
  const vw = Number(draft.viewportWidth)
  const vh = Number(draft.viewportHeight)
  const dpr = Number(draft.viewportDpr || '1')
  if (Number.isFinite(vw) && vw > 0 && Number.isFinite(vh) && vh > 0) {
    out.viewport = { width: Math.round(vw), height: Math.round(vh), deviceScaleFactor: Number.isFinite(dpr) && dpr >= 1 ? dpr : 1 }
  }
  const sw = Number(draft.screenWidth)
  const sh = Number(draft.screenHeight)
  if (Number.isFinite(sw) && sw > 0 && Number.isFinite(sh) && sh > 0) {
    out.screen = { width: Math.round(sw), height: Math.round(sh), colorDepth: 24 }
  }
  const cores = Number(draft.hardwareConcurrency)
  if (Number.isInteger(cores) && cores >= 2) out.hardwareConcurrency = cores
  const mem = Number(draft.deviceMemory)
  if (mem === 2 || mem === 4 || mem === 8 || mem === 16 || mem === 32) out.deviceMemory = mem
  if (draft.webrtcPolicy) out.webrtcPolicy = draft.webrtcPolicy
  const proxy = draft.proxyServer.trim()
  if (proxy) out.proxyServer = proxy
  else if (includeEmptyProxyAsNull) out.proxyServer = null
  return Object.keys(out).length === 0 ? undefined : out
}

function formatTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString()
}

function parseLines(raw: string): string[] {
  return raw.split(/\r?\n/u).map(s => s.trim()).filter(Boolean)
}

function parseTags(raw: string): string[] {
  return raw.split(/[,，\s]+/u).map(s => s.trim()).filter(Boolean)
}

function FingerprintCopyButton({ fingerprint, t }: {
  fingerprint: AdminBrowserFingerprintView
  t: (key: keyof typeof bpZh) => string
}) {
  const [state, setState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle')

  async function copy(): Promise<void> {
    setState('copying')
    try {
      await navigator.clipboard.writeText(JSON.stringify(fingerprint, null, 2))
    } catch {
      // The browser may omit the clipboard API or reject the write.
      setState('failed')
      return
    }
    setState('copied')
  }

  return <>
    <Button type="button" variant="secondary" icon={Copy} loading={state === 'copying'} onClick={() => void copy()}>
      {t('fpCopyJson')}
    </Button>
    {state === 'copied' ? <span role="status">{t('fpCopied')}</span> : null}
    {state === 'failed' ? <ErrorBanner message={t('fpCopyFailed')} /> : null}
  </>
}

/** Live interactive maintenance viewer for Admin Google/2FA sign-in over Screencast WS. */
function MaintenanceViewer({
  wsPath,
  onClose,
  t,
}: {
  wsPath: string
  onClose: () => void
  t: (key: keyof typeof bpZh) => string
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const lastMoveSentRef = useRef(0)
  const [tabs, setTabs] = useState<readonly { targetId: string; title: string; url: string; active: boolean }[]>([])
  const [urlInput, setUrlInput] = useState('https://accounts.google.com')
  const [notice, setNotice] = useState('')
  const [frameSize, setFrameSize] = useState<{ w: number; h: number }>({ w: 1280, h: 720 })

  useEffect(() => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(`${proto}//${window.location.host}${wsPath}`)
    wsRef.current = ws
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          type?: string
          data?: string
          width?: number
          height?: number
          tabs?: Array<{ targetId?: string; title?: string; url: string; active: boolean }>
          message?: string
        }
        if (msg.type === 'frame' && typeof msg.data === 'string' && canvasRef.current !== null) {
          const img = new Image()
          img.onload = () => {
            const canvas = canvasRef.current
            if (canvas === null) return
            const w = msg.width ?? img.width
            const h = msg.height ?? img.height
            if (canvas.width !== w || canvas.height !== h) {
              canvas.width = w
              canvas.height = h
              setFrameSize({ w, h })
            }
            const ctx = canvas.getContext('2d')
            ctx?.drawImage(img, 0, 0, w, h)
          }
          img.src = `data:image/jpeg;base64,${msg.data}`
        } else if (msg.type === 'tabs' && Array.isArray(msg.tabs)) {
          const list = msg.tabs.filter((tab): tab is { targetId: string; title: string; url: string; active: boolean } =>
            typeof tab.targetId === 'string' && typeof tab.url === 'string')
          setTabs(list)
          const active = list.find(tab => tab.active)
          if (active?.url) setUrlInput(active.url)
        } else if (msg.type === 'notice' && msg.message) {
          setNotice(msg.message)
        }
      } catch {
        // Ignore malformed non-JSON frames from test stubs.
      }
    }
    ws.onclose = () => { setNotice(prev => prev || 'WebSocket disconnected') }
    return () => {
      wsRef.current = null
      ws.close()
    }
  }, [wsPath])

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
      return // Allow native paste handler to insert exact clipboard text (passwords / 2FA codes).
    }
    event.preventDefault()
    const specialVk: Readonly<Record<string, number>> = {
      Backspace: 8, Tab: 9, Enter: 13, Escape: 27, PageUp: 33, PageDown: 34,
      End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
    }
    const modifiers = (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
    const vk = specialVk[event.key]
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

  return (
    <div className="bp-viewer-shell" data-testid="maintenance-viewer">
      {tabs.length > 1 ? (
        <div className="bp-viewer-toolbar" role="tablist">
          {tabs.map(tab => (
            <Button
              key={tab.targetId}
              type="button"
              variant={tab.active ? 'primary' : 'secondary'}
              onClick={() => sendCmd({ type: 'tab.select', targetId: tab.targetId })}
            >
              {(tab.title || tab.url).slice(0, 28)}
            </Button>
          ))}
        </div>
      ) : null}
      <div className="bp-viewer-toolbar">
        <Button type="button" variant="secondary" onClick={() => sendCmd({ type: 'back' })}>←</Button>
        <Button type="button" variant="secondary" onClick={() => sendCmd({ type: 'forward' })}>→</Button>
        <Button type="button" variant="secondary" onClick={() => sendCmd({ type: 'reload' })}>↻</Button>
        <input
          className="input bp-viewer-url"
          value={urlInput}
          placeholder={t('maintenanceUrlPlaceholder')}
          onChange={e => setUrlInput(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') sendCmd({ type: 'navigate', url: urlInput.trim() }) }}
        />
        <Button type="button" variant="primary" onClick={() => sendCmd({ type: 'navigate', url: urlInput.trim() })}>
          {t('maintenanceGo')}
        </Button>
        <Button type="button" variant="secondary" onClick={onClose}>
          {t('maintenanceStop')}
        </Button>
      </div>
      {notice ? <div className="bp-viewer-notice">{notice}</div> : null}
      <div className="bp-viewer-canvas-wrap">
        <canvas
          ref={canvasRef}
          tabIndex={0}
          width={frameSize.w}
          height={frameSize.h}
          className="bp-viewer-canvas"
          onMouseDown={e => handleMouse('mousePressed', e)}
          onMouseUp={e => handleMouse('mouseReleased', e)}
          onMouseMove={e => {
            const now = Date.now()
            if (e.buttons !== 0 || now - lastMoveSentRef.current >= 33) {
              lastMoveSentRef.current = now
              handleMouse('mouseMoved', e)
            }
          }}
          onWheel={e => {
            const { x, y } = canvasCoords(e)
            sendCmd({ type: 'wheel', x, y, deltaX: e.deltaX, deltaY: e.deltaY })
          }}
          onKeyDown={e => handleKey('keyDown', e)}
          onKeyUp={e => handleKey('keyUp', e)}
          onCompositionEnd={e => { if (e.data) sendCmd({ type: 'text', text: e.data }) }}
          onPaste={e => {
            const pasted = e.clipboardData.getData('text')
            if (pasted) {
              e.preventDefault()
              sendCmd({ type: 'text', text: pasted })
            }
          }}
          onContextMenu={e => e.preventDefault()}
        />
      </div>
    </div>
  )
}

/**
 * Render the Managed Browser Profiles governance page in the Admin console.
 * @returns The browser profiles management page.
 */
export function BrowserProfilesPage() {
  const t = useMemo(() => translateCopy(adminLanguage(), { zh: bpZh, en: bpEn }), [])
  const [engineInfo, setEngineInfo] = useState<AdminBrowserProfileEngineInfo | null>(null)
  const [items, setItems] = useState<AdminBrowserProfile[]>([])
  const [scopeFilter, setScopeFilter] = useState<'all' | 'system' | 'user'>('all')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [reloadTick, setReloadTick] = useState(0)

  // Create dialog state
  const [createOpen, setCreateOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [createSourceKind, setCreateSourceKind] = useState<'managed' | 'mounted_host_profile'>('managed')
  const [createEngineKind, setCreateEngineKind] = useState<AdminBrowserEngineKind>('camoucat_vnc')
  const [createName, setCreateName] = useState('')
  const [createTags, setCreateTags] = useState('')
  const [createNotes, setCreateNotes] = useState('')
  const [createHostDir, setCreateHostDir] = useState('')
  const [createHostProfileDir, setCreateHostProfileDir] = useState('Default')
  const [createIdleMinutes, setCreateIdleMinutes] = useState('30')
  const [createFp, setCreateFp] = useState<FingerprintDraft>(emptyFingerprintDraft)
  const [createProxyCheck, setCreateProxyCheck] = useState<AdminProxyExitCheckResult | null>(null)
  const [createProxyChecking, setCreateProxyChecking] = useState(false)
  const [showClashGuide, setShowClashGuide] = useState(false)

  // Detail view state
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detailTab, setDetailTab] = useState<DetailTab>('overview')
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailProfile, setDetailProfile] = useState<AdminBrowserProfile | null>(null)
  const [detailGrants, setDetailGrants] = useState<AdminBrowserProfileGrant[]>([])
  const [detailQueue, setDetailQueue] = useState<AdminBrowserProfileQueueEntry[]>([])
  const [detailAudit, setDetailAudit] = useState<AdminBrowserProfileAuditEvent[]>([])
  const [detailProxyCheck, setDetailProxyCheck] = useState<AdminProxyExitCheckResult | null>(null)
  const [detailProxyChecking, setDetailProxyChecking] = useState(false)

  // Fingerprint editor state
  const [editingFp, setEditingFp] = useState(false)
  const [editFpDraft, setEditFpDraft] = useState<FingerprintDraft>(emptyFingerprintDraft)
  const [savingFp, setSavingFp] = useState(false)

  // Maintenance session state (Screencast or zero-CDP VNC RFB)
  const [maintenanceSession, setMaintenanceSession] = useState<AdminMaintenanceSessionResponse | null>(null)
  const [maintenanceRestarting, setMaintenanceRestarting] = useState(false)

  // Grants form state
  const [users, setUsers] = useState<AdminUser[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [grantKind, setGrantKind] = useState<'user_runtime' | 'project_runtime'>('user_runtime')
  const [grantTargetId, setGrantTargetId] = useState('')
  const [grantAllowAgent, setGrantAllowAgent] = useState(true)
  const [grantAllowRo, setGrantAllowRo] = useState(false)
  const [grantExpiresHours, setGrantExpiresHours] = useState('')
  const [grantBusy, setGrantBusy] = useState(false)

  // Policy form state
  const [policyDisableDevtools, setPolicyDisableDevtools] = useState(true)
  const [policyMode, setPolicyMode] = useState<'denylist' | 'allowlist'>('denylist')
  const [policyAllowedText, setPolicyAllowedText] = useState('')
  const [policyDeniedText, setPolicyDeniedText] = useState('')
  const [policyIdleMinutes, setPolicyIdleMinutes] = useState('30')
  const [savingPolicy, setSavingPolicy] = useState(false)

  // Confirmations
  const [confirmReset, setConfirmReset] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    void Promise.all([
      getAdminBrowserProfileEngine(controller.signal),
      listAdminBrowserProfiles(scopeFilter === 'all' ? {} : { scope: scopeFilter }, controller.signal),
    ])
      .then(([engine, list]) => {
        if (controller.signal.aborted) return
        setEngineInfo(engine)
        if (engine.engine.engines && !engine.engine.engines.camoucat_vnc.available) {
          setCreateEngineKind('chromium_lite')
        }
        setItems(Array.isArray(list.items) ? list.items : [])
        setError('')
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t('readFailed'))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [scopeFilter, reloadTick, t])

  const loadDetail = useCallback(async (profileId: string) => {
    setDetailLoading(true)
    try {
      const [detail, userList, projectList] = await Promise.all([
        getAdminBrowserProfileDetail(profileId),
        users.length > 0 ? Promise.resolve(users) : listUsers('organization').catch(() => [] as AdminUser[]),
        projects.length > 0 ? Promise.resolve(projects) : listProjects().catch(() => [] as Project[]),
      ])
      setDetailProfile(detail.profile)
      setDetailGrants(Array.isArray(detail.grants) ? detail.grants : [])
      setDetailQueue(Array.isArray(detail.queue) ? detail.queue : [])
      setDetailAudit(Array.isArray(detail.audit) ? detail.audit : [])
      if (users.length === 0 && userList.length > 0) setUsers(userList)
      if (projects.length === 0 && projectList.length > 0) setProjects(projectList)
      setEditFpDraft(draftFromFingerprint(detail.profile.fingerprint))
      setPolicyDisableDevtools(detail.profile.policy.disableDevtools)
      setPolicyMode(detail.profile.policy.urlPolicyMode)
      setPolicyAllowedText(detail.profile.policy.allowedDomains.join('\n'))
      setPolicyDeniedText(detail.profile.policy.deniedUrlPatterns.join('\n'))
      setPolicyIdleMinutes(String(Math.max(1, Math.round(detail.profile.idleReleaseSeconds / 60))))
      setError('')
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('readFailed'))
    } finally {
      setDetailLoading(false)
    }
  }, [projects, t, users])

  useEffect(() => {
    if (selectedId !== null) void loadDetail(selectedId)
  }, [selectedId, loadDetail])

  async function handleCreate(): Promise<void> {
    if (creating || !createName.trim()) return
    setCreating(true)
    setError('')
    setNotice('')
    try {
      const idleMin = Math.max(1, Math.min(1440, Number(createIdleMinutes) || 30))
      const fp = buildFingerprintInput(createFp, false)
      const created = await createAdminBrowserProfile({
        sourceKind: createSourceKind,
        engineKind: createSourceKind === 'mounted_host_profile' && createEngineKind === 'camoucat_vnc' ? 'chromium_lite' : createEngineKind,
        displayName: createName.trim(),
        siteTags: parseTags(createTags),
        notes: createNotes.trim() || null,
        ...(createSourceKind === 'mounted_host_profile' ? {
          hostUserDataDir: createHostDir.trim(),
          hostProfileDirectory: createHostProfileDir.trim() || 'Default',
        } : {}),
        ...(fp ? { fingerprint: fp } : {}),
        idleReleaseSeconds: idleMin * 60,
      })
      setCreateOpen(false)
      setCreateName('')
      setCreateTags('')
      setCreateNotes('')
      setCreateHostDir('')
      setCreateFp(emptyFingerprintDraft())
      setCreateProxyCheck(null)
      setNotice(t('createdNotice'))
      setReloadTick(v => v + 1)
      setSelectedId(created.profile.id)
      setDetailTab('overview')
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setCreating(false)
    }
  }

  async function handleSaveFingerprint(): Promise<void> {
    if (detailProfile === null || savingFp) return
    setSavingFp(true)
    setError('')
    setNotice('')
    try {
      const fp = buildFingerprintInput(editFpDraft, true)
      if (fp && editFpDraft.proxyServer.trim() === (detailProfile.fingerprint.proxyServer ?? '')) delete fp.proxyServer
      if (fp) {
        const res = await updateAdminBrowserProfile(detailProfile.id, { fingerprint: fp })
        setDetailProfile(res.profile)
        setEditFpDraft(draftFromFingerprint(res.profile.fingerprint))
      }
      setEditingFp(false)
      setReloadTick(v => v + 1)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setSavingFp(false)
    }
  }

  async function handleStartMaintenance(): Promise<void> {
    if (detailProfile === null || actionBusy) return
    setActionBusy(true)
    setError('')
    try {
      const res = await startAdminBrowserMaintenanceSession(detailProfile.id)
      setMaintenanceSession(res)
      await loadDetail(detailProfile.id)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleRestartMaintenance(): Promise<void> {
    if (detailProfile === null || maintenanceRestarting) return
    setMaintenanceRestarting(true)
    setError('')
    try {
      const res = await restartAdminBrowserMaintenanceSession(detailProfile.id)
      setMaintenanceSession(res)
      await loadDetail(detailProfile.id)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setMaintenanceRestarting(false)
    }
  }

  async function handleCheckCreateProxy(): Promise<void> {
    if (createProxyChecking) return
    setCreateProxyChecking(true)
    setError('')
    try {
      const res = await checkAdminBrowserProxy(createFp.proxyServer.trim() || null)
      setCreateProxyCheck(res.check)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setCreateProxyChecking(false)
    }
  }

  async function handleCheckDetailProxy(): Promise<void> {
    if (detailProfile === null || detailProxyChecking) return
    setDetailProxyChecking(true)
    setError('')
    try {
      const res = await checkAdminBrowserProfileProxy(detailProfile.id)
      setDetailProxyCheck(res.check)
      setDetailProfile(res.profile)
      setReloadTick(v => v + 1)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setDetailProxyChecking(false)
    }
  }

  async function handleForceRelease(confirmedLease?: string): Promise<void> {
    if (detailProfile === null || actionBusy) return
    setActionBusy(true)
    setError('')
    try {
      if (confirmedLease) await confirmAdminBrowserLogin(detailProfile.id, confirmedLease)
      else await forceReleaseAdminBrowserProfile(detailProfile.id)
      setMaintenanceSession(null)
      setNotice(t(confirmedLease ? 'loginConfirmed' : 'forceReleasedNotice'))
      await loadDetail(detailProfile.id)
      setReloadTick(v => v + 1)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleConfirmReset(): Promise<void> {
    if (detailProfile === null || actionBusy) return
    setActionBusy(true)
    setError('')
    try {
      await resetAdminBrowserProfile(detailProfile.id)
      setConfirmReset(false)
      setMaintenanceSession(null)
      setNotice(t('resetDoneNotice'))
      await loadDetail(detailProfile.id)
      setReloadTick(v => v + 1)
    } catch (cause: unknown) {
      setConfirmReset(false)
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleToggleStatus(): Promise<void> {
    if (detailProfile === null || actionBusy) return
    setActionBusy(true)
    setError('')
    try {
      const next = detailProfile.status === 'active' ? 'disabled' : 'active'
      await updateAdminBrowserProfile(detailProfile.id, { status: next })
      await loadDetail(detailProfile.id)
      setReloadTick(v => v + 1)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleConfirmDelete(): Promise<void> {
    if (detailProfile === null || actionBusy) return
    setActionBusy(true)
    setError('')
    try {
      await deleteAdminBrowserProfile(detailProfile.id)
      setConfirmDelete(false)
      setMaintenanceSession(null)
      setSelectedId(null)
      setDetailProfile(null)
      setNotice(t('deletedNotice'))
      setReloadTick(v => v + 1)
    } catch (cause: unknown) {
      setConfirmDelete(false)
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleAddGrant(): Promise<void> {
    if (detailProfile === null || grantBusy) return
    const targetNum = Number(grantTargetId)
    if (!Number.isSafeInteger(targetNum) || targetNum <= 0) return
    setGrantBusy(true)
    setError('')
    setNotice('')
    try {
      const input = grantExpiresHours.trim()
      const hours = Number(input)
      const expiry = new Date(Date.now() + hours * 3_600_000)
      if (input && (!/^(?:\d+\.?\d*|\.\d+)$/u.test(input) || !Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now())) {
        setError(t('invalidGrantExpiry'))
        return
      }
      const expiresAt = input ? expiry.toISOString() : null
      await createAdminBrowserProfileGrant(detailProfile.id, {
        targetKind: grantKind,
        ...(grantKind === 'user_runtime' ? { targetPublicUserId: targetNum } : { targetPublicProjectId: targetNum }),
        allowAgentUse: grantAllowAgent,
        allowProjectRoMembers: grantKind === 'project_runtime' ? grantAllowRo : false,
        expiresAt,
      })
      setGrantTargetId('')
      setGrantExpiresHours('')
      setNotice(t('grantAddedNotice'))
      await loadDetail(detailProfile.id)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setGrantBusy(false)
    }
  }

  async function handleRevokeGrant(grantId: string): Promise<void> {
    if (detailProfile === null || grantBusy) return
    setGrantBusy(true)
    setError('')
    try {
      await revokeAdminBrowserProfileGrant(detailProfile.id, grantId)
      setNotice(t('grantRevokedNotice'))
      await loadDetail(detailProfile.id)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setGrantBusy(false)
    }
  }

  async function handleSavePolicy(): Promise<void> {
    if (detailProfile === null || savingPolicy) return
    setSavingPolicy(true)
    setError('')
    setNotice('')
    try {
      const idleMin = Math.max(1, Math.min(1440, Number(policyIdleMinutes) || 30))
      await updateAdminBrowserProfile(detailProfile.id, {
        disableDevtools: policyDisableDevtools,
        urlPolicyMode: policyMode,
        allowedDomains: parseLines(policyAllowedText),
        deniedUrlPatterns: parseLines(policyDeniedText),
        idleReleaseSeconds: idleMin * 60,
      })
      setNotice(t('policySavedNotice'))
      await loadDetail(detailProfile.id)
      setReloadTick(v => v + 1)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      setSavingPolicy(false)
    }
  }

  const engineLabel = (kind: AdminBrowserEngineKind | undefined): string => {
    if (kind === 'camoucat_vnc') return t('engineBadgeL3Camoucat')
    if (kind === 'fingerprint_chromium_vnc') return t('engineBadgeL3FpChromium')
    if (kind === 'chromium_headed_vnc') return t('engineBadgeL2')
    return t('engineBadgeL1')
  }

  const enforcementLabel = (level: AdminBrowserFingerprintView['enforcementLevel']): string => {
    if (level === 'cpp_kernel') return t('enforcementCpp')
    if (level === 'native_headed') return t('enforcementHeaded')
    return t('enforcementBasic')
  }

  const occupancyBadge = (profile: AdminBrowserProfile) => {
    if (profile.status !== 'active') return <StatusBadge tone="neutral">{t('statusDisabled')}</StatusBadge>
    if (profile.activeLease === null) return <StatusBadge tone="success">{t('stateIdle')}</StatusBadge>
    if (profile.activeLease.holderKind === 'admin_maintenance') {
      return <StatusBadge tone="warning">{t('stateMaintenance')}</StatusBadge>
    }
    return profile.activeLease.controlOwner === 'agent'
      ? <StatusBadge tone="info">{t('stateOccupiedAgent')}</StatusBadge>
      : <StatusBadge tone="warning">{t('stateOccupiedHuman')}</StatusBadge>
  }

  const renderFingerprintFields = (draft: FingerprintDraft, setDraft: (next: FingerprintDraft) => void) => (
    <div className="bp-form-grid">
      <Field label={t('fpPlatform')}>
        <select className="input" value={draft.platform} onChange={e => setDraft({ ...draft, platform: e.target.value as FingerprintDraft['platform'] })}>
          <option value="">Auto (Host OS)</option>
          <option value="macOS">macOS</option>
          <option value="Windows">Windows</option>
          <option value="Linux">Linux</option>
        </select>
      </Field>
      <Field label={t('fpChromeMajor')}>
        <input className="input" value={draft.chromeMajorVersion} placeholder="136" onChange={e => setDraft({ ...draft, chromeMajorVersion: e.target.value })} />
      </Field>
      <Field label={t('fpLocale')}>
        <input className="input" value={draft.locale} placeholder="zh-CN / en-US" onChange={e => setDraft({ ...draft, locale: e.target.value })} />
      </Field>
      <Field label={t('fpTimezone')}>
        <input className="input" value={draft.timezoneId} placeholder="Asia/Shanghai" onChange={e => setDraft({ ...draft, timezoneId: e.target.value })} />
      </Field>
      <Field label={t('fpAcceptLanguage')}>
        <input className="input" value={draft.acceptLanguage} placeholder="zh-CN,zh;q=0.9,en;q=0.8" onChange={e => setDraft({ ...draft, acceptLanguage: e.target.value })} />
      </Field>
      <Field label={t('fpWebrtc')}>
        <select className="input" value={draft.webrtcPolicy} onChange={e => setDraft({ ...draft, webrtcPolicy: e.target.value as FingerprintDraft['webrtcPolicy'] })}>
          <option value="default">default</option>
          <option value="disable_non_proxied_udp">disable_non_proxied_udp</option>
        </select>
      </Field>
      <Field label="Viewport W / H / DPR">
        <div className="bp-action-row">
          <input className="input" style={{ width: 82 }} value={draft.viewportWidth} placeholder="1440" onChange={e => setDraft({ ...draft, viewportWidth: e.target.value })} />
          <input className="input" style={{ width: 82 }} value={draft.viewportHeight} placeholder="900" onChange={e => setDraft({ ...draft, viewportHeight: e.target.value })} />
          <input className="input" style={{ width: 64 }} value={draft.viewportDpr} placeholder="2" onChange={e => setDraft({ ...draft, viewportDpr: e.target.value })} />
        </div>
      </Field>
      <Field label={t('fpCpuMem')}>
        <div className="bp-action-row">
          <input className="input" style={{ width: 82 }} value={draft.hardwareConcurrency} placeholder="8" onChange={e => setDraft({ ...draft, hardwareConcurrency: e.target.value })} />
          <select className="input" style={{ width: 92 }} value={draft.deviceMemory} onChange={e => setDraft({ ...draft, deviceMemory: e.target.value })}>
            <option value="">Auto</option>
            <option value="4">4 GiB</option>
            <option value="8">8 GiB</option>
            <option value="16">16 GiB</option>
            <option value="32">32 GiB</option>
          </select>
        </div>
      </Field>
      <Field label={t('fpProxy')} className="bp-form-wide">
        <input className="input" value={draft.proxyServer} placeholder="http://user:pass@proxy.example:8080" onChange={e => setDraft({ ...draft, proxyServer: e.target.value })} />
      </Field>
      <Field label={t('fpUserAgent')} className="bp-form-wide">
        <input className="input" value={draft.userAgent} placeholder="Auto-generated OS-coherent Chrome UA" onChange={e => setDraft({ ...draft, userAgent: e.target.value })} />
      </Field>
    </div>
  )

  return (
    <div className="page bp-page">
      <PageHeader
        title={t('pageTitle')}
        description={t('pageDescription')}
        actions={
          <div className="bp-action-row">
            <Button type="button" variant="secondary" icon={RefreshCw} onClick={() => setReloadTick(v => v + 1)}>
              {t('refresh')}
            </Button>
            <Button type="button" variant="primary" icon={Plus} onClick={() => setCreateOpen(true)}>
              {t('createButton')}
            </Button>
          </div>
        }
      />

      <ErrorBanner message={error} />
      {notice ? <p role="status">{notice}</p> : null}

      {engineInfo !== null ? (
        <div className="bp-engine-bar" data-testid="engine-status">
          {!engineInfo.enabled ? (
            <StatusBadge tone="warning">{t('engineDisabled')}</StatusBadge>
          ) : engineInfo.engine.available ? (
            <>
              <StatusBadge tone="success">{t('engineReady')}</StatusBadge>
              {engineInfo.engine.engines ? (
                <>
                  {(['camoucat_vnc', 'fingerprint_chromium_vnc', 'chromium_headed_vnc', 'chromium_lite'] as AdminBrowserEngineKind[]).map(kind => {
                    const entry = engineInfo.engine.engines?.[kind]
                    if (!entry) return null
                    return (
                      <StatusBadge key={kind} tone={entry.available ? 'info' : 'neutral'}>
                        {engineLabel(kind)}
                      </StatusBadge>
                    )
                  })}
                </>
              ) : (
                <span className="bp-engine-path">{engineInfo.engine.executablePath}</span>
              )}
              {engineInfo.engine.resolvedVncBackend ? <span className="bp-tag">VNC: {engineInfo.engine.resolvedVncBackend}</span> : null}
            </>
          ) : (
            <StatusBadge tone="danger">{t('engineMissing')}</StatusBadge>
          )}
          <span className="bp-engine-path">
            {engineInfo.hostMountAllowedRoots.length > 0
              ? `${t('hostMountRoots')}: ${engineInfo.hostMountAllowedRoots.join(', ')}`
              : t('hostMountDisabled')}
          </span>
        </div>
      ) : null}

      {selectedId !== null && detailProfile !== null ? (
        <Section
          className="stackedTable"
          title={detailProfile.displayName}
          meta={occupancyBadge(detailProfile)}
          actions={
            <Button
              type="button"
              variant="secondary"
              icon={ArrowLeft}
              onClick={() => { setSelectedId(null); setDetailProfile(null); setMaintenanceSession(null); setDetailProxyCheck(null); setEditingFp(false) }}
            >
              {t('closeDetail')}
            </Button>
          }
        >
          <div className="bp-tab-bar" role="tablist">
            {(['overview', 'grants', 'policy', 'audit'] as DetailTab[]).map(tab => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={detailTab === tab}
                className={`bp-tab-btn ${detailTab === tab ? 'active' : ''}`}
                onClick={() => setDetailTab(tab)}
              >
                {tab === 'overview' ? t('tabOverview')
                  : tab === 'grants' ? `${t('tabGrants')} (${detailGrants.length})`
                  : tab === 'policy' ? t('tabPolicy')
                  : `${t('tabAudit')} (${detailAudit.length})`}
              </button>
            ))}
          </div>

          {detailLoading ? <LoadingState label={t('loading')} /> : null}

          {detailTab === 'overview' ? (
            <div>
              <div className="bp-action-row" style={{ marginBottom: 14 }}>
                <Button type="button" variant="primary" icon={MonitorPlay} loading={actionBusy} onClick={() => void handleStartMaintenance()}>
                  {t('maintenanceStart')}
                </Button>
                {detailProfile.activeLease !== null ? (
                  <Button type="button" variant="secondary" loading={actionBusy} onClick={() => void handleForceRelease()}>
                    {t('forceRelease')}
                  </Button>
                ) : null}
                {detailProfile.sourceKind === 'managed' && (
                  <Button type="button" variant="secondary" icon={RotateCcw} loading={actionBusy} onClick={() => setConfirmReset(true)}>
                    {t('resetSession')}
                  </Button>
                )}
                <Button type="button" variant="secondary" loading={actionBusy} onClick={() => void handleToggleStatus()}>
                  {detailProfile.status === 'active' ? t('toggleDisable') : t('toggleEnable')}
                </Button>
                <Button type="button" variant="danger" icon={Trash2} loading={actionBusy} onClick={() => setConfirmDelete(true)}>
                  {detailProfile.sourceKind === 'mounted_host_profile' ? t('detachProfile') : t('deleteProfile')}
                </Button>
              </div>
              <p className="muted" style={{ fontSize: 13, marginBottom: 12 }}>{t('maintenanceHint')}</p>

              <div className="bp-proxy-card" data-testid="detail-proxy-risk-card">
                <div className="bp-action-row" style={{ justifyContent: 'space-between' }}>
                  <div className="bp-action-row">
                    <span className="bp-tag">{engineLabel(detailProfile.engineKind)}</span>
                    <StatusBadge tone={detailProfile.fingerprint.enforcementLevel === 'cpp_kernel' ? 'success' : detailProfile.fingerprint.enforcementLevel === 'native_headed' ? 'info' : 'neutral'}>
                      {enforcementLabel(detailProfile.fingerprint.enforcementLevel)}
                    </StatusBadge>
                    {(detailProxyCheck?.risk ?? detailProfile.lastExitRisk) === 'high_datacenter' ? (
                      <StatusBadge tone="danger">{t('proxyRiskHigh')}</StatusBadge>
                    ) : (detailProxyCheck?.risk ?? detailProfile.lastExitRisk) === 'low_isp_or_residential' ? (
                      <StatusBadge tone="success">{t('proxyRiskLow')}</StatusBadge>
                    ) : null}
                  </div>
                  <div className="bp-action-row">
                    <Button type="button" variant="secondary" loading={detailProxyChecking} onClick={() => void handleCheckDetailProxy()}>
                      {detailProxyChecking ? t('proxyChecking') : t('proxyCheckBtn')}
                    </Button>
                    {detailProxyCheck?.suggestedTimezone ? (
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => {
                          setEditingFp(true)
                          setEditFpDraft(prev => ({
                            ...prev,
                            timezoneId: detailProxyCheck.suggestedTimezone ?? prev.timezoneId,
                            ...(detailProxyCheck.suggestedLocale ? { locale: detailProxyCheck.suggestedLocale } : {}),
                          }))
                          setNotice(t('proxyAlignedNotice'))
                        }}
                      >
                        {t('proxyAlignGeo')}
                      </Button>
                    ) : null}
                  </div>
                </div>
                {(detailProxyCheck?.exitIp ?? detailProfile.lastExitIp) ? (
                  <div className="bp-mono-cell">
                    Exit IP: {detailProxyCheck?.exitIp ?? detailProfile.lastExitIp}
                    {' · '}{detailProxyCheck?.countryCode ?? detailProfile.lastExitCountry ?? '—'}
                    {' · '}{detailProxyCheck?.asn ?? detailProfile.lastExitAsn ?? '—'}
                    {' '}{detailProxyCheck?.org ?? detailProfile.lastExitOrg ?? ''}
                  </div>
                ) : null}
                {(detailProfile.ipCollisions?.length ?? 0) > 0 ? (
                  <div className="bp-warning-box" style={{ marginBottom: 0 }}>
                    {t('proxyCollisionWarn')}: {detailProfile.ipCollisions!.map(c => c.displayName).join(', ')}
                  </div>
                ) : null}
              </div>

              {maintenanceSession !== null ? (
                maintenanceSession.streamMode === 'vnc' && maintenanceSession.vncWsPath ? (
                  <BrowserVncViewer
                    vncWsPath={maintenanceSession.vncWsPath}
                    vncPassword={maintenanceSession.vncPassword ?? ''}
                    engineLabel={`${engineLabel(detailProfile.engineKind)}${maintenanceSession.vncBackend ? ` · ${maintenanceSession.vncBackend}` : ''}`}
                    restartBusy={maintenanceRestarting}
                    onRestart={() => void handleRestartMaintenance()}
                    onClose={() => void handleForceRelease(maintenanceSession.lease.id)}
                    connectingLabel={t('vncConnecting')}
                    connectedLabel={t('vncConnected')}
                    disconnectedLabel={t('vncDisconnected')}
                    pasteLabel={t('vncPasteClipboard')}
                    restartLabel={t('vncGracefulRestart')}
                    stopLabel={t('maintenanceStop')}
                  />
                ) : (
                  <MaintenanceViewer wsPath={maintenanceSession.wsPath} onClose={() => void handleForceRelease(maintenanceSession.lease.id)} t={t} />
                )
              ) : null}

              <div style={{ marginTop: 16 }}>
                <div className="bp-action-row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
                  <h3 style={{ margin: 0, fontSize: 14, fontWeight: 500 }}>{t('fpSectionTitle')}</h3>
                  <div className="bp-action-row">
                    <FingerprintCopyButton key={`${detailProfile.id}/${detailProfile.updatedAt}`} fingerprint={detailProfile.fingerprint} t={t} />
                    <Button type="button" variant="secondary" onClick={() => setEditingFp(v => !v)}>
                      {t('fpEdit')}
                    </Button>
                  </div>
                </div>

                {editingFp ? (
                  <div>
                    <div className="bp-warning-box">{t('fpDriftWarning')}</div>
                    {renderFingerprintFields(editFpDraft, setEditFpDraft)}
                    <div className="bp-action-row" style={{ marginTop: 12 }}>
                      <Button type="button" variant="primary" loading={savingFp} onClick={() => void handleSaveFingerprint()}>
                        {t('fpSave')}
                      </Button>
                      <Button type="button" variant="secondary" onClick={() => { setEditingFp(false); setEditFpDraft(draftFromFingerprint(detailProfile.fingerprint)) }}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="bp-fp-grid" data-testid="plaintext-fingerprint-inspector">
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpEnforcementLevel')}</span>
                      <span className="bp-fp-value">{enforcementLabel(detailProfile.fingerprint.enforcementLevel)} ({engineLabel(detailProfile.engineKind)})</span>
                    </div>
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpPlatform')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.platform} ({detailProfile.fingerprint.platformString} / {detailProfile.fingerprint.secChUaArch})</span>
                    </div>
                    {detailProfile.fingerprint.webglRenderer ? (
                      <div className="bp-fp-item">
                        <span className="bp-fp-label">{t('fpWebgl')}</span>
                        <span className="bp-fp-value">{detailProfile.fingerprint.webglVendor ?? ''} / {detailProfile.fingerprint.webglRenderer}</span>
                      </div>
                    ) : null}
                    {detailProfile.fingerprint.audioSampleRate ? (
                      <div className="bp-fp-item">
                        <span className="bp-fp-label">{t('fpAudio')}</span>
                        <span className="bp-fp-value">{detailProfile.fingerprint.audioSampleRate} Hz / {detailProfile.fingerprint.audioMaxChannelCount ?? 2} ch</span>
                      </div>
                    ) : null}
                    {detailProfile.fingerprint.cpuManufacturer ? (
                      <div className="bp-fp-item">
                        <span className="bp-fp-label">{t('fpCpuVendor')}</span>
                        <span className="bp-fp-value">{detailProfile.fingerprint.secChUaArch} / {detailProfile.fingerprint.cpuManufacturer}</span>
                      </div>
                    ) : null}
                    {detailProfile.fingerprint.fingerprintSeed ? (
                      <div className="bp-fp-item">
                        <span className="bp-fp-label">{t('fpNumericSeed')}</span>
                        <span className="bp-fp-value">{detailProfile.fingerprint.fingerprintSeed}</span>
                      </div>
                    ) : null}
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpChromeFull')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.chromeFullVersion} (major {detailProfile.fingerprint.chromeMajorVersion})</span>
                    </div>
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpLocale')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.locale}</span>
                    </div>
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpTimezone')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.timezoneId}</span>
                    </div>
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpViewport')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.viewport.width} × {detailProfile.fingerprint.viewport.height} @ {detailProfile.fingerprint.viewport.deviceScaleFactor}x</span>
                    </div>
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpScreen')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.screen.width} × {detailProfile.fingerprint.screen.height} × {detailProfile.fingerprint.screen.colorDepth}bit</span>
                    </div>
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpCpuMem')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.hardwareConcurrency} cores / {detailProfile.fingerprint.deviceMemory} GiB</span>
                    </div>
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpWebrtc')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.webrtcPolicy}</span>
                    </div>
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpProxy')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.proxyServer ?? 'direct'}</span>
                    </div>
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpLockedAt')}</span>
                      <span className="bp-fp-value">{formatTime(detailProfile.fingerprint.lockedAt)}</span>
                    </div>
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpSeed')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.seed}</span>
                    </div>
                    <div className="bp-fp-item">
                      <span className="bp-fp-label">{t('fpAcceptLanguage')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.acceptLanguage}</span>
                    </div>
                    <div className="bp-fp-item bp-fp-item-wide">
                      <span className="bp-fp-label">{t('fpUserAgent')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.userAgent}</span>
                    </div>
                    <div className="bp-fp-item bp-fp-item-wide">
                      <span className="bp-fp-label">{t('fpSecChUa')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.secChUa} ({detailProfile.fingerprint.secChUaPlatform})</span>
                    </div>
                    <div className="bp-fp-item bp-fp-item-wide">
                      <span className="bp-fp-label">{t('fpCollisionKey')}</span>
                      <span className="bp-fp-value">{detailProfile.fingerprint.collisionKey}</span>
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : null}

          {detailTab === 'grants' ? (
            <div>
              {detailProfile.scope === 'system' ? (
                <div className="bp-form-grid" style={{ marginBottom: 16 }}>
                  <Field label={t('grantTargetKind')}>
                    <select className="input" value={grantKind} onChange={e => { setGrantKind(e.target.value as 'user_runtime' | 'project_runtime'); setGrantTargetId('') }}>
                      <option value="user_runtime">{t('grantUserRuntime')}</option>
                      <option value="project_runtime">{t('grantProjectRuntime')}</option>
                    </select>
                  </Field>
                  <Field label={grantKind === 'user_runtime' ? t('grantSelectUser') : t('grantSelectProject')}>
                    <select className="input" value={grantTargetId} onChange={e => setGrantTargetId(e.target.value)}>
                      <option value="">—</option>
                      {grantKind === 'user_runtime'
                        ? users.map(u => <option key={u.id} value={String(u.id)}>{u.displayName} (@{u.username})</option>)
                        : projects.map(p => <option key={p.id} value={String(p.id)}>{p.name} (#{p.id})</option>)}
                    </select>
                  </Field>
                  <Field label={t('grantExpiresHours')}>
                    <input className="input" value={grantExpiresHours} placeholder="24" onChange={e => setGrantExpiresHours(e.target.value)} />
                  </Field>
                  <div className="bp-form-wide bp-action-row">
                    <label className="checkboxRow">
                      <input type="checkbox" checked={grantAllowAgent} onChange={e => setGrantAllowAgent(e.target.checked)} />
                      <span>{t('grantAllowAgent')}</span>
                    </label>
                    {grantKind === 'project_runtime' ? (
                      <label className="checkboxRow">
                        <input type="checkbox" checked={grantAllowRo} onChange={e => setGrantAllowRo(e.target.checked)} />
                        <span>{t('grantAllowRo')}</span>
                      </label>
                    ) : null}
                    <Button type="button" variant="primary" loading={grantBusy} disabled={!grantTargetId} onClick={() => void handleAddGrant()}>
                      {t('grantAdd')}
                    </Button>
                  </div>
                </div>
              ) : null}

              {detailGrants.length === 0 ? (
                <EmptyState icon={Shield} title={t('grantsEmpty')} />
              ) : (
                <table className="dataTable">
                  <thead>
                    <tr>
                      <th>{t('grantTargetKind')}</th>
                      <th>{t('colTarget')}</th>
                      <th>{t('colAgent')}</th>
                      <th>{t('colExpires')}</th>
                      <th>{t('colActions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detailGrants.map(g => (
                      <tr key={g.id}>
                        <td data-label={t('grantTargetKind')}>{g.targetKind === 'user_runtime' ? t('grantUserRuntime') : t('grantProjectRuntime')}</td>
                        <td data-label={t('colTarget')}>{g.targetKind === 'user_runtime' ? (g.targetUsername ?? g.targetUserId) : (g.targetProjectName ?? g.targetProjectId)}</td>
                        <td data-label={t('colAgent')}>{t(g.allowAgentUse ? 'agentYes' : 'agentNo')}</td>
                        <td data-label={t('colExpires')}>{formatTime(g.expiresAt)}</td>
                        <td className="tableActionCell">
                          <Button type="button" variant="danger" loading={grantBusy} onClick={() => void handleRevokeGrant(g.id)}>
                            {t('grantRevoke')}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          ) : null}

          {detailTab === 'policy' ? (
            <div className="bp-form-grid">
              {detailProfile.engineKind !== 'chromium_lite' && <p className="bp-form-wide muted">{t('vncPolicy')}</p>}
              <div className="bp-form-wide">
                <label className="checkboxRow">
                  <input type="checkbox" checked={policyDisableDevtools} onChange={e => setPolicyDisableDevtools(e.target.checked)} />
                  <span>{t('policyDisableDevtools')}</span>
                </label>
              </div>
              <Field label={t('policyMode')}>
                <select className="input" value={policyMode} onChange={e => setPolicyMode(e.target.value as 'denylist' | 'allowlist')}>
                  <option value="denylist">{t('policyModeDenylist')}</option>
                  <option value="allowlist">{t('policyModeAllowlist')}</option>
                </select>
              </Field>
              <Field label={t('fieldIdleMinutes')}>
                <input className="input" value={policyIdleMinutes} onChange={e => setPolicyIdleMinutes(e.target.value)} />
              </Field>
              {policyMode === 'allowlist' ? (
                <Field label={t('policyAllowedDomains')} className="bp-form-wide">
                  <textarea className="input" rows={4} value={policyAllowedText} onChange={e => setPolicyAllowedText(e.target.value)} />
                </Field>
              ) : null}
              <Field label={t('policyDeniedPatterns')} className="bp-form-wide">
                <textarea className="input" rows={6} value={policyDeniedText} onChange={e => setPolicyDeniedText(e.target.value)} />
              </Field>
              <div className="bp-form-wide bp-action-row">
                <Button type="button" variant="primary" loading={savingPolicy} onClick={() => void handleSavePolicy()}>
                  {t('policySave')}
                </Button>
                {engineInfo ? (
                  <Button type="button" variant="secondary" onClick={() => setPolicyDeniedText(engineInfo.defaultDeniedUrlPatterns.join('\n'))}>
                    {t('policyLoadGooglePreset')}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {detailTab === 'audit' ? (
            <div>
              <h3 style={{ margin: '0 0 8px', fontSize: 14, fontWeight: 500 }}>{t('queueTitle')}</h3>
              {detailQueue.length === 0 ? <p className="muted" style={{ fontSize: 13 }}>{t('queueEmpty')}</p> : (
                <table className="dataTable" style={{ marginBottom: 16 }}>
                  <thead><tr><th>{t('colPosition')}</th><th>{t('colUser')}</th><th>{t('colMode')}</th><th>{t('colQueued')}</th></tr></thead>
                  <tbody>
                    {detailQueue.map(q => (
                      <tr key={q.id}>
                        <td data-label={t('colPosition')}>{q.position}</td>
                        <td data-label={t('colUser')}>{q.actorUsername ?? q.actorUserId}</td>
                        <td data-label={t('colMode')}>{q.requestedMode}</td>
                        <td data-label={t('colQueued')}>{formatTime(q.enqueuedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <h3 style={{ margin: '12px 0 8px', fontSize: 14, fontWeight: 500 }}>{t('auditTitle')}</h3>
              {detailAudit.length === 0 ? <p className="muted" style={{ fontSize: 13 }}>{t('auditEmpty')}</p> : (
                <table className="dataTable">
                  <thead><tr><th>{t('colTime')}</th><th>{t('colActor')}</th><th>{t('colMode')}</th><th>{t('colEvent')}</th><th>{t('colTarget')}</th></tr></thead>
                  <tbody>
                    {detailAudit.map(ev => (
                      <tr key={ev.id}>
                        <td data-label={t('colTime')}>{formatTime(ev.createdAt)}</td>
                        <td data-label={t('colActor')}>{ev.actorUsername ?? 'system'}</td>
                        <td data-label={t('colMode')}>{ev.actorMode}</td>
                        <td data-label={t('colEvent')} className="bp-mono-cell">{ev.eventType}</td>
                        <td data-label={t('colTarget')} className="bp-mono-cell">{ev.targetDomain ? `${ev.targetDomain}${ev.targetPath ?? ''}` : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          ) : null}
        </Section>
      ) : (
        <Section flush className="stackedTable bp-profile-list">
          <div style={{ padding: '12px 16px 0' }}>
            <div className="bp-filter-row">
              {(['all', 'system', 'user'] as const).map(scope => (
                <Button
                  key={scope}
                  type="button"
                  variant={scopeFilter === scope ? 'primary' : 'secondary'}
                  onClick={() => setScopeFilter(scope)}
                >
                  {scope === 'all' ? t('filterScopeAll') : scope === 'system' ? t('filterScopeSystem') : t('filterScopeUser')}
                </Button>
              ))}
            </div>
          </div>

          {loading ? <LoadingState label={t('loading')} /> : items.length === 0 ? (
            <EmptyState
              icon={Globe}
              title={t('emptyTitle')}
              detail={t('emptyDescription')}
              action={<Button type="button" variant="primary" icon={Plus} onClick={() => setCreateOpen(true)}>{t('createButton')}</Button>}
            />
          ) : (
            <table className="dataTable">
              <thead>
                <tr>
                  <th>{t('colName')}</th>
                  <th>{t('colScope')}</th>
                  <th>{t('colFingerprint')}</th>
                  <th>{t('colOccupancy')}</th>
                  <th>{t('colActions')}</th>
                </tr>
              </thead>
              <tbody>
                {items.map(profile => (
                  <tr key={profile.id}>
                    <td data-label={t('colName')}>
                      <div style={{ fontWeight: 500 }}>{profile.displayName}</div>
                      {profile.notes ? <div className="muted" style={{ fontSize: 12 }}>{profile.notes}</div> : null}
                      {profile.siteTags.length > 0 ? (
                        <div className="bp-tags">
                          {profile.siteTags.map(tag => <span key={tag} className="bp-tag">{tag}</span>)}
                        </div>
                      ) : null}
                    </td>
                    <td data-label={t('colScope')}>
                      <div className="bp-tags">
                        <span className="bp-tag">{profile.scope === 'system' ? t('scopeSystem') : `${t('scopeUser')} (${profile.ownerUsername ?? ''})`}</span>
                        <span className="bp-tag">{profile.sourceKind === 'mounted_host_profile' ? t('sourceMounted') : t('sourceManaged')}</span>
                        <span className="bp-tag">{engineLabel(profile.engineKind)}</span>
                        {profile.lastExitRisk === 'high_datacenter' ? <StatusBadge tone="danger">VPS IP</StatusBadge> : null}
                        {(profile.ipCollisions?.length ?? 0) > 0 ? <StatusBadge tone="warning">IP 冲突</StatusBadge> : null}
                      </div>
                    </td>
                    <td data-label={t('colFingerprint')} className="bp-mono-cell">
                      <div>{profile.fingerprint.platform} · Chrome {profile.fingerprint.chromeMajorVersion} · {profile.fingerprint.locale} · {profile.fingerprint.timezoneId}</div>
                      <div className="muted">{profile.fingerprint.viewport.width}×{profile.fingerprint.viewport.height}@{profile.fingerprint.viewport.deviceScaleFactor}x · {profile.fingerprint.hardwareConcurrency}c/{profile.fingerprint.deviceMemory}G · {profile.fingerprint.proxyServer ?? 'direct'}</div>
                    </td>
                    <td data-label={t('colOccupancy')}>
                      <div>{occupancyBadge(profile)}</div>
                      {profile.activeLease?.actorUsername ? <div className="muted" style={{ fontSize: 12 }}>{profile.activeLease.actorUsername}</div> : null}
                      {profile.queueDepth > 0 ? <div className="muted" style={{ fontSize: 12 }}>{t('queueWaiting').replace('{count}', String(profile.queueDepth))}</div> : null}
                    </td>
                    <td className="tableActionCell">
                      <Button type="button" variant="secondary" onClick={() => { setSelectedId(profile.id); setDetailTab('overview') }}>
                        {t('openDetail')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>
      )}

      <Dialog
        open={createOpen}
        wide
        title={t('createDialogTitle')}
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button type="button" variant="primary" loading={creating} disabled={!createName.trim()} onClick={() => void handleCreate()}>
              {t('createSubmit')}
            </Button>
          </>
        }
      >
        <div className="bp-form-grid">
          <Field label={t('fieldSourceKind')} className="bp-form-wide">
            <select className="input" value={createSourceKind} onChange={e => setCreateSourceKind(e.target.value as 'managed' | 'mounted_host_profile')}>
              <option value="managed">{t('sourceManagedDesc')}</option>
              <option value="mounted_host_profile">{t('sourceMountedDesc')}</option>
            </select>
          </Field>
          <Field label={t('fieldEngineKind')} className="bp-form-wide">
            <select className="input" value={createEngineKind} onChange={e => setCreateEngineKind(e.target.value as AdminBrowserEngineKind)}>
              <option value="camoucat_vnc" disabled={createSourceKind === 'mounted_host_profile'}>{t('engineL3Camoucat')}</option>
              <option value="fingerprint_chromium_vnc">{t('engineL3FpChromium')}</option>
              <option value="chromium_headed_vnc">{t('engineL2Headed')}</option>
              <option value="chromium_lite">{t('engineL1Lite')}</option>
            </select>
          </Field>
          {createEngineKind !== 'chromium_lite' && <p className="bp-form-wide muted">{t('vncPolicy')}</p>}
          <Field label={t('fieldDisplayName')}>
            <input className="input" value={createName} placeholder={t('fieldDisplayNamePlaceholder')} onChange={e => setCreateName(e.target.value)} />
          </Field>
          <Field label={t('fieldIdleMinutes')}>
            <input className="input" value={createIdleMinutes} onChange={e => setCreateIdleMinutes(e.target.value)} />
          </Field>
          <Field label={t('fieldSiteTags')} className="bp-form-wide">
            <input className="input" value={createTags} placeholder={t('fieldSiteTagsPlaceholder')} onChange={e => setCreateTags(e.target.value)} />
          </Field>
          <Field label={t('fieldNotes')} className="bp-form-wide">
            <input className="input" value={createNotes} placeholder={t('fieldNotesPlaceholder')} onChange={e => setCreateNotes(e.target.value)} />
          </Field>
          {createSourceKind === 'mounted_host_profile' ? (
            <>
              <Field label={t('fieldHostUserDataDir')} className="bp-form-wide">
                <input className="input" value={createHostDir} placeholder="/Users/ops/Library/Application Support/Google/Chrome" onChange={e => setCreateHostDir(e.target.value)} />
              </Field>
              <Field label={t('fieldHostProfileDir')}>
                <input className="input" value={createHostProfileDir} placeholder="Default" onChange={e => setCreateHostProfileDir(e.target.value)} />
              </Field>
            </>
          ) : null}
        </div>
        <div style={{ marginTop: 16 }}>
          <h3 style={{ margin: '0 0 4px', fontSize: 14, fontWeight: 500 }}>{t('fpSectionTitle')}</h3>
          <p className="muted" style={{ margin: '0 0 10px', fontSize: 12 }}>{t('fpSectionHint')}</p>
          {renderFingerprintFields(createFp, setCreateFp)}
          <div className="bp-proxy-card">
            <div className="bp-action-row">
              <Button type="button" variant="secondary" loading={createProxyChecking} onClick={() => void handleCheckCreateProxy()}>
                {createProxyChecking ? t('proxyChecking') : t('proxyCheckBtn')}
              </Button>
              {createProxyCheck?.suggestedTimezone ? (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    setCreateFp(prev => ({
                      ...prev,
                      timezoneId: createProxyCheck.suggestedTimezone ?? prev.timezoneId,
                      ...(createProxyCheck.suggestedLocale ? { locale: createProxyCheck.suggestedLocale } : {}),
                    }))
                  }}
                >
                  {t('proxyAlignGeo')}
                </Button>
              ) : null}
              {engineInfo?.clashMultiportGuide ? (
                <Button type="button" variant="secondary" onClick={() => setShowClashGuide(v => !v)}>
                  {t('clashGuideToggle')}
                </Button>
              ) : null}
            </div>
            {createProxyCheck ? (
              <div className="bp-mono-cell">
                <StatusBadge tone={createProxyCheck.risk === 'high_datacenter' ? 'danger' : createProxyCheck.risk === 'low_isp_or_residential' ? 'success' : 'neutral'}>
                  {createProxyCheck.risk === 'high_datacenter' ? t('proxyRiskHigh') : createProxyCheck.risk === 'low_isp_or_residential' ? t('proxyRiskLow') : t('proxyRiskUnknown')}
                </StatusBadge>
                <div style={{ marginTop: 4 }}>
                  {createProxyCheck.exitIp} · {createProxyCheck.countryCode ?? '—'} · {createProxyCheck.asn ?? '—'} {createProxyCheck.org ?? ''}
                </div>
              </div>
            ) : null}
            {showClashGuide && engineInfo?.clashMultiportGuide ? (
              <pre className="bp-clash-guide">{engineInfo.clashMultiportGuide}</pre>
            ) : null}
          </div>
        </div>
      </Dialog>

      <ConfirmDialog
        open={confirmReset}
        title={t('resetConfirmTitle')}
        description={t('resetConfirmBody')}
        confirmLabel={t('resetConfirmAction')}
        pending={actionBusy}
        onConfirm={() => void handleConfirmReset()}
        onClose={() => setConfirmReset(false)}
      />

      <ConfirmDialog
        open={confirmDelete}
        title={t('deleteConfirmTitle')}
        description={detailProfile?.sourceKind === 'mounted_host_profile' ? t('deleteConfirmMounted') : t('deleteConfirmManaged')}
        confirmLabel={t('deleteConfirmAction')}
        pending={actionBusy}
        onConfirm={() => void handleConfirmDelete()}
        onClose={() => setConfirmDelete(false)}
      />
    </div>
  )
}
