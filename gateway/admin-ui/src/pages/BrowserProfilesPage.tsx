/** Administrator console for Managed Browser Profiles, persistent plaintext fingerprints, Runtime grants, and audit. */
import { ArrowLeft, Copy, Globe, MonitorPlay, Plus, RefreshCw, RotateCcw, Shield, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import {
  AdminRequestError,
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
  type AdminBrowserProfileEngineInfo,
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
type ProfileAction = 'profile' | 'forceRelease' | 'restart' | 'proxy' | 'fingerprint' | 'grant' | 'policy'

type Detail = Awaited<ReturnType<typeof getAdminBrowserProfileDetail>>
type Selection = {
  id: string
  detail: Detail | null
  status: 'loading' | 'ready' | 'failed' | 'releaseUnconfirmed'
}

type Directory<T> = { status: 'loading' | 'failed' } | { status: 'ready'; rows: T[] }

function readUsers(signal: AbortSignal): Promise<AdminUser[]> {
  return listUsers('organization', signal)
}

function readProjects(signal: AbortSignal): Promise<Project[]> {
  return listProjects(undefined, undefined, signal)
}

/** Re-read only on a new system profile, explicit refresh or this directory's retry. */
function useGrantDirectory<T>(read: (signal: AbortSignal) => Promise<T[]>, profileId: string | null, refresh: number) {
  const [attempt, setAttempt] = useState(0)
  const [directory, setDirectory] = useState<Directory<T>>({ status: 'loading' })
  useLayoutEffect(() => {
    setDirectory({ status: 'loading' })
    if (profileId === null) return
    const controller = new AbortController()
    const { signal } = controller
    void read(signal).then(rows => {
      if (!signal.aborted) setDirectory(Array.isArray(rows) ? { status: 'ready', rows } : { status: 'failed' })
    }, () => {
      if (!signal.aborted) setDirectory({ status: 'failed' })
    })
    return () => controller.abort()
  }, [profileId, refresh, attempt, read])
  return { ...directory, retry: () => setAttempt(v => v + 1) }
}

const DEFAULT_IDLE_MINUTES = '30'

function formatIdleDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return remainder === 0 ? String(minutes) : minutes + ':' + String(remainder).padStart(2, '0')
}

/** A finite decimal minute gives whole seconds only in multiples of 0.05. Scale before dividing to avoid float rounding. */
function parseIdleSeconds(input: string): number | null {
  const match = /^(\d+)(?::([0-5]\d)|\.(\d{0,2})0*)?$/u.exec(input.trim())
  if (!match) return null
  const [, minutes, seconds, fraction] = match
  const extra = fraction === undefined ? Number(seconds ?? 0) : Number(fraction.padEnd(2, '0')) * 60 / 100
  const total = Number(minutes) * 60 + extra
  return Number.isInteger(total) && total >= 60 && total <= 86400 ? total : null
}

function policyFromProfile(profile: AdminBrowserProfile) {
  return {
    disableDevtools: profile.policy.disableDevtools,
    mode: profile.policy.urlPolicyMode,
    allowedText: profile.policy.allowedDomains.join('\n'),
    deniedText: profile.policy.deniedUrlPatterns.join('\n'),
    idleDuration: formatIdleDuration(profile.idleReleaseSeconds),
  }
}

/** Keep only edited fields so a new server value supplies every untouched field. */
function changedFields<T extends object>(saved: T, draft: T): Partial<T> {
  const edits: Partial<T> = {}
  for (const key in draft) {
    if (draft[key] !== saved[key]) edits[key] = draft[key]
  }
  return edits
}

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

type ProxyProbe = { status: 'checking' | 'failed' } | { status: 'ready'; check: AdminProxyExitCheckResult }

interface FingerprintEditor {
  open: boolean
  edits: Partial<FingerprintDraft>
  aligned: Partial<Pick<FingerprintDraft, 'timezoneId' | 'locale'>>
  probe: ProxyProbe | null
}

function newFingerprintEditor(): FingerprintEditor {
  return { open: false, edits: {}, aligned: {}, probe: null }
}

/** Compare the full address, including credentials, before adopting a new masked value. */
function rebaseProxy(edits: Partial<FingerprintDraft>, previousAddress: string): Partial<FingerprintDraft> {
  if (edits.proxyServer?.trim() !== previousAddress) return edits
  const retained = { ...edits }
  delete retained.proxyServer
  return retained
}

function retireProbe(editor: FingerprintEditor): FingerprintEditor {
  return { ...editor, aligned: {}, probe: null }
}

/** Compare the Gateway's credential-free display address without retaining the submitted URL in the result. */
function matchesProxy(address: string, check: AdminProxyExitCheckResult): boolean {
  if (!address) return check.proxyServer === null
  let url: URL
  try {
    url = new URL(address)
  } catch {
    // An unparseable address cannot identify the exit.
    return false
  }
  return check.proxyServer === url.protocol + '//' + url.host
}

/** Manual edits survive withdrawal of an alignment. Each pending object identifies one check, even across identical inputs. */
function useFingerprintEditor(profile: AdminBrowserProfile | null) {
  const [editor, setEditor] = useState(newFingerprintEditor)
  const saved = profile ? draftFromFingerprint(profile.fingerprint) : emptyFingerprintDraft()
  const draft = { ...saved, ...editor.edits, ...editor.aligned }
  const address = draft.proxyServer.trim()
  const stored = profile !== null && address === saved.proxyServer
  const probe = editor.probe

  function edit(field: Partial<FingerprintDraft>) {
    setEditor(current => {
      const edits = changedFields(saved, { ...saved, ...current.edits, ...field })
      if (field.proxyServer !== undefined) return retireProbe({ ...current, edits })
      const aligned = { ...current.aligned }
      if (field.timezoneId !== undefined) delete aligned.timezoneId
      if (field.locale !== undefined) delete aligned.locale
      return { ...current, edits, aligned }
    })
  }

  function beginCheck() {
    const request: ProxyProbe = { status: 'checking' }
    setEditor(current => ({ ...current, probe: request, aligned: {} }))
    return (check: AdminProxyExitCheckResult | null, receipt?: AdminBrowserProfile) => {
      const valid = check && matchesProxy(address, check) && (!stored || (
        receipt?.id === profile.id && receipt.lastProxyCheckedAt === check.checkedAt
        && (receipt.fingerprint.proxyServer ?? null) === check.proxyServer
      ))
      setEditor(current => current.probe !== request ? current : {
        ...current, probe: valid ? { status: 'ready', check } : { status: 'failed' },
      })
    }
  }

  async function checkDraft() {
    const finish = beginCheck()
    try {
      const result = await checkAdminBrowserProxy(address || null)
      finish(result.check)
    } catch {
      // The transport error may contain proxy credentials.
      finish(null)
    }
  }

  function align() {
    setEditor(current => {
      if (current.probe !== probe || probe?.status !== 'ready') return current
      const { suggestedTimezone, suggestedLocale } = probe.check
      if (!suggestedTimezone) return current
      return {
        ...current, open: true,
        aligned: { timezoneId: suggestedTimezone, ...(suggestedLocale ? { locale: suggestedLocale } : {}) },
      }
    })
  }

  function receive(previous: AdminBrowserProfile, next: AdminBrowserProfile, savedDraft: boolean) {
    setEditor(current => {
      if (savedDraft) {
        if (current.edits === editor.edits) return newFingerprintEditor()
        const latest = { ...saved, ...current.edits, ...current.aligned }
        if (current.probe !== editor.probe) {
          // A blank field normally omits the update. After a proxy edit that would retain the just-saved suggestion.
          for (const key of ['timezoneId', 'locale'] as const) {
            if (editor.aligned[key] !== undefined && !latest[key].trim()) latest[key] = saved[key]
          }
        }
        const edits = rebaseProxy(changedFields(draft, latest), address)
        return { ...newFingerprintEditor(), open: true, edits }
      }
      const before = previous.fingerprint.proxyServer ?? ''
      const after = next.fingerprint.proxyServer ?? ''
      const edits = before === after ? current.edits : rebaseProxy(current.edits, before)
      if (edits.proxyServer !== undefined && edits.proxyServer.trim() !== after) return current
      // A fingerprint update can replace credentials without changing the displayed address.
      if (before !== after || previous.fingerprint.lockedAt !== next.fingerprint.lockedAt) return retireProbe({ ...current, edits })
      if (current.probe?.status === 'ready' && current.probe.check.checkedAt !== next.lastProxyCheckedAt) return retireProbe(current)
      return current
    })
  }

  return {
    draft, stored, probe, edit, beginCheck, checkDraft, align, receive,
    open: editor.open,
    aligned: editor.aligned.timezoneId !== undefined || editor.aligned.locale !== undefined,
    toggle: () => setEditor(current => current.open ? retireProbe({ ...current, open: false }) : { ...current, open: true }),
    dismiss: () => setEditor(retireProbe),
    reset: () => setEditor(newFingerprintEditor()),
  }
}

function formatTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString()
}

type PolicyDraft = ReturnType<typeof policyFromProfile>
type PolicyEdits = Partial<PolicyDraft>
type PolicyEditor = { edits: PolicyEdits; unconfirmed: PolicyEdits }

function parseLines(raw: string): string[] {
  return [...new Set(raw.split(/\r?\n/u).map(s => s.trim()).filter(Boolean))]
}

/** Compare the values the Gateway stores without rewriting in-progress text. */
function policyChanges(saved: PolicyDraft, draft: PolicyDraft): PolicyEdits {
  const edits = changedFields(saved, draft)
  if (edits.idleDuration !== undefined && parseIdleSeconds(edits.idleDuration) === parseIdleSeconds(saved.idleDuration)) {
    delete edits.idleDuration
  }
  for (const key of ['allowedText', 'deniedText'] as const) {
    if (edits[key] !== undefined && parseLines(edits[key]).join('\n') === parseLines(saved[key]).join('\n')) delete edits[key]
  }
  return edits
}

/** Keep raw text while its saved value is stable. A reversal of a submitted edit survives a late commit. */
function reconcilePolicy(editor: PolicyEditor, saved: PolicyDraft, incoming: PolicyDraft, submitted: PolicyEdits): PolicyEditor {
  const edits = changedFields(submitted, editor.edits)
  const unconfirmed = { ...editor.unconfirmed }
  const changedRemotely = policyChanges(saved, incoming)
  const changedLocally = policyChanges(saved, { ...saved, ...edits })
  let key: keyof PolicyDraft
  for (key in saved) {
    if (submitted[key] === undefined && changedRemotely[key] === undefined) continue
    if (submitted[key] === undefined && unconfirmed[key] === undefined && changedLocally[key] === undefined) delete edits[key]
    delete unconfirmed[key]
  }
  return { edits, unconfirmed }
}

/** Validation and admission failures precede mutation. A missing profile or failed invalidation can follow commit. */
function policyRejected(cause: unknown): boolean {
  return cause instanceof AdminRequestError && (
    [400, 401, 403, 413].includes(cause.status)
    || cause.code === 'profile-unavailable'
    || cause.code === 'browser-profiles-disabled'
    || cause.code === 'browser-profiles-unavailable'
  )
}

function policyPatch(edits: PolicyEdits) {
  const patch: Parameters<typeof updateAdminBrowserProfile>[1] = {}
  if (edits.disableDevtools !== undefined) patch.disableDevtools = edits.disableDevtools
  if (edits.mode !== undefined) patch.urlPolicyMode = edits.mode
  if (edits.allowedText !== undefined) patch.allowedDomains = parseLines(edits.allowedText)
  if (edits.deniedText !== undefined) patch.deniedUrlPatterns = parseLines(edits.deniedText)
  if (edits.idleDuration !== undefined) {
    const seconds = parseIdleSeconds(edits.idleDuration)
    if (seconds === null) return null
    patch.idleReleaseSeconds = seconds
  }
  return patch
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
 * Manage one computer's browser profiles. Only the latest read can replace a selection.
 * A write keeps its target until acknowledgement. Retrying a read never repeats a write.
 * @returns The browser profiles management page.
 */
export function BrowserProfilesPage() {
  const t = useMemo(() => translateCopy(adminLanguage(), { zh: bpZh, en: bpEn }), [])
  const [engineInfo, setEngineInfo] = useState<AdminBrowserProfileEngineInfo | null>(null)
  const [items, setItems] = useState<AdminBrowserProfile[]>([])
  const [scopeFilter, setScopeFilter] = useState<'all' | 'system' | 'user'>('all')
  const [loading, setLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [reloadTick, setReloadTick] = useState(0)

  // Create dialog state
  const [createOpen, setCreateOpen] = useState(false)
  const [createSourceKind, setCreateSourceKind] = useState<'managed' | 'mounted_host_profile'>('managed')
  const [createEngineKind, setCreateEngineKind] = useState<AdminBrowserEngineKind>('camoucat_vnc')
  const [createName, setCreateName] = useState('')
  const [createTags, setCreateTags] = useState('')
  const [createNotes, setCreateNotes] = useState('')
  const [createHostDir, setCreateHostDir] = useState('')
  const [createHostProfileDir, setCreateHostProfileDir] = useState('Default')
  const [createIdleDuration, setCreateIdleDuration] = useState(DEFAULT_IDLE_MINUTES)
  const createIdleSeconds = parseIdleSeconds(createIdleDuration)
  const createFp = useFingerprintEditor(null)
  const [showClashGuide, setShowClashGuide] = useState(false)

  // Detail view state
  const [selection, setSelection] = useState<Selection | null>(null)
  const detailRequest = useRef<AbortController | null>(null)
  const detailProfile = selection?.detail?.profile ?? null
  const detailGrants = selection?.detail?.grants ?? []
  const detailQueue = selection?.detail?.queue ?? []
  const detailAudit = selection?.detail?.audit ?? []
  const [detailTab, setDetailTab] = useState<DetailTab>('overview')
  const fpEditor = useFingerprintEditor(detailProfile)

  // Maintenance session state (Screencast or zero-CDP VNC RFB)
  const [maintenanceSession, setMaintenanceSession] = useState<AdminMaintenanceSessionResponse | null>(null)

  // Grants form state
  const [directoryRefresh, setDirectoryRefresh] = useState(0)
  const systemId = detailProfile?.scope === 'system' ? detailProfile.id : null
  const users = useGrantDirectory(readUsers, systemId, directoryRefresh)
  const projects = useGrantDirectory(readProjects, systemId, directoryRefresh)
  const [grantKind, setGrantKind] = useState<'user_runtime' | 'project_runtime'>('user_runtime')
  const [grantTargetId, setGrantTargetId] = useState('')
  const [grantAllowAgent, setGrantAllowAgent] = useState(true)
  const [grantAllowRo, setGrantAllowRo] = useState(false)
  const [grantExpiresHours, setGrantExpiresHours] = useState('')
  const directoriesReady = users.status === 'ready' && projects.status === 'ready'
  const targets = directoriesReady ? (grantKind === 'user_runtime' ? users.rows : projects.rows) : []
  const targetAvailable = targets.some(row => String(row.id) === grantTargetId)

  // Policy form state
  const [policyEditor, setPolicyEditor] = useState<PolicyEditor>({ edits: {}, unconfirmed: {} })
  const savedPolicy = detailProfile && policyFromProfile(detailProfile)
  const policy = savedPolicy && { ...savedPolicy, ...policyEditor.edits }
  const policyDelta = savedPolicy && policy && policyChanges(savedPolicy, policy)
  const patch = policyDelta && policyPatch(policyDelta)
  const canSavePolicy = patch !== null && Object.keys(patch).length > 0

  // Confirmations
  const [confirmReset, setConfirmReset] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const writeRequest = useRef<AbortController | null>(null)
  const [pending, setPending] = useState<ProfileAction | 'create' | null>(null)
  const creating = pending === 'create'
  const writing = pending !== null
  const actionsDisabled = writing || selection?.status !== 'ready'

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
        setListError('')
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setListError(cause instanceof Error ? cause.message : t('readFailed'))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [scopeFilter, reloadTick, t])

  useLayoutEffect(() => () => {
    detailRequest.current?.abort()
    writeRequest.current?.abort()
  }, [])

  function receiveProfile(previous: AdminBrowserProfile, next: AdminBrowserProfile, submitted?: PolicyEdits | 'fingerprint') {
    fpEditor.receive(previous, next, submitted === 'fingerprint')
    const saved = policyFromProfile(previous)
    const incoming = policyFromProfile(next)
    setPolicyEditor(current => reconcilePolicy(current, saved, incoming, submitted === 'fingerprint' ? {} : submitted ?? {}))
  }

  async function loadDetail(id: string, previous: Detail | null): Promise<void> {
    detailRequest.current?.abort()
    detailRequest.current = new AbortController()
    const { signal } = detailRequest.current
    setSelection({ id, detail: previous, status: 'loading' })
    try {
      const detail = await getAdminBrowserProfileDetail(id, signal)
      if (signal.aborted) return
      if (detail.profile.id !== id) {
        setSelection({ id, detail: previous, status: 'failed' })
        return
      }
      if (previous) receiveProfile(previous.profile, detail.profile)
      setSelection({
        id, status: 'ready',
        detail: {
          profile: detail.profile,
          grants: Array.isArray(detail.grants) ? detail.grants : [],
          queue: Array.isArray(detail.queue) ? detail.queue : [],
          audit: Array.isArray(detail.audit) ? detail.audit : [],
        },
      })
    } catch {
      if (!signal.aborted) setSelection({ id, detail: previous, status: 'failed' })
    }
  }

  function selectProfile(id: string | null) {
    detailRequest.current?.abort()
    setDetailTab('overview')
    setMaintenanceSession(null)
    fpEditor.reset()
    setPolicyEditor({ edits: {}, unconfirmed: {} })
    setGrantKind('user_runtime')
    setGrantTargetId('')
    setGrantAllowAgent(true)
    setGrantAllowRo(false)
    setGrantExpiresHours('')
    setConfirmReset(false)
    setConfirmDelete(false)
    setError('')
    setNotice('')
    if (id === null) setSelection(null)
    else void loadDetail(id, null)
  }

  function refresh() {
    setReloadTick(v => v + 1)
    if (selection === null) return
    setGrantTargetId('')
    setDirectoryRefresh(v => v + 1)
    void loadDetail(selection.id, selection.detail)
  }

  // The signal retires this page's callbacks only. A submitted write can still commit.
  async function runWrite<T>(kind: ProfileAction | 'create', submit: () => Promise<T>, apply: (result: T) => void) {
    if (writeRequest.current) return
    writeRequest.current = new AbortController()
    const { signal } = writeRequest.current
    setPending(kind)
    setError('')
    setNotice('')
    try {
      const result = await submit()
      if (!signal.aborted) apply(result)
    } catch (cause: unknown) {
      if (signal.aborted) return
      // Force release acts on the current holder, who may already have changed.
      if (kind === 'forceRelease' && selection) setSelection({ ...selection, status: 'releaseUnconfirmed' })
      else if (kind === 'policy' && policyDelta && !policyRejected(cause)) {
        // A read after a lost response can precede the commit. Keep the submitted fields until a change is observed.
        setPolicyEditor(current => ({ ...current, unconfirmed: { ...current.unconfirmed, ...policyDelta } }))
        setError(t('policyUnconfirmed'))
        readBack()
      } else setError(cause instanceof Error ? cause.message : t('actionFailed'))
    } finally {
      if (!signal.aborted) {
        writeRequest.current = null
        setPending(null)
        setConfirmReset(false)
        setConfirmDelete(false)
      }
    }
  }

  function runAction<T>(kind: ProfileAction, submit: (id: string) => Promise<T>, apply: (result: T) => void) {
    if (!selection?.detail || actionsDisabled) return
    void runWrite(kind, () => submit(selection.id), apply)
  }

  function readBack() {
    if (selection !== null) void loadDetail(selection.id, selection.detail)
  }

  function replaceProfile(profile: AdminBrowserProfile, followUp: 'list' | 'listAndDetail', submitted?: PolicyEdits | 'fingerprint') {
    if (!selection?.detail || profile.id !== selection.id) throw new Error(t('actionFailed'))
    receiveProfile(selection.detail.profile, profile, submitted)
    const detail = { ...selection.detail, profile }
    if (followUp === 'listAndDetail') void loadDetail(selection.id, detail)
    else setSelection({ ...selection, detail })
    setReloadTick(v => v + 1)
  }

  function closeCreate() {
    createFp.dismiss()
    setCreateOpen(false)
  }

  function handleCreate() {
    if (!createName.trim() || createIdleSeconds === null) return
    void runWrite('create', () => {
      const fp = buildFingerprintInput(createFp.draft, false)
      return createAdminBrowserProfile({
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
        idleReleaseSeconds: createIdleSeconds,
      })
    }, created => {
      closeCreate()
      setCreateName('')
      setCreateIdleDuration(DEFAULT_IDLE_MINUTES)
      setCreateTags('')
      setCreateNotes('')
      setCreateHostDir('')
      createFp.reset()
      selectProfile(created.profile.id)
      setNotice(t('createdNotice'))
      setReloadTick(v => v + 1)
    })
  }

  function handleSaveFingerprint() {
    const fp = buildFingerprintInput(fpEditor.draft, true)
    if (!fp) return
    if (fpEditor.stored) delete fp.proxyServer
    runAction('fingerprint', id => updateAdminBrowserProfile(id, { fingerprint: fp }), res => {
      replaceProfile(res.profile, 'list', 'fingerprint')
    })
  }

  function showMaintenance(session: AdminMaintenanceSessionResponse) {
    setMaintenanceSession(session)
    readBack()
  }

  function handleCheckDetailProxy() {
    if (!fpEditor.stored) {
      void fpEditor.checkDraft()
      return
    }
    const finish = fpEditor.beginCheck()
    // Only the ID route writes history. Its receipt remains authoritative even if the draft has moved on.
    runAction('proxy', id => checkAdminBrowserProfileProxy(id).catch(() => null), res => {
      finish(res?.check ?? null, res?.profile)
      if (res) replaceProfile(res.profile, 'list')
    })
  }

  function handleForceRelease(confirmedLease?: string) {
    runAction(confirmedLease ? 'profile' : 'forceRelease', async id => {
      if (confirmedLease) await confirmAdminBrowserLogin(id, confirmedLease)
      else await forceReleaseAdminBrowserProfile(id)
    }, () => {
      setMaintenanceSession(null)
      setNotice(t(confirmedLease ? 'loginConfirmed' : 'forceReleasedNotice'))
      readBack()
      setReloadTick(v => v + 1)
    })
  }

  function handleConfirmReset() {
    runAction('profile', resetAdminBrowserProfile, () => {
      setMaintenanceSession(null)
      setNotice(t('resetDoneNotice'))
      readBack()
      setReloadTick(v => v + 1)
    })
  }

  function handleToggleStatus() {
    if (!detailProfile) return
    const status = detailProfile.status === 'active' ? 'disabled' : 'active'
    runAction('profile', id => updateAdminBrowserProfile(id, { status }), res => {
      replaceProfile(res.profile, 'listAndDetail')
    })
  }

  function handleConfirmDelete() {
    runAction('profile', deleteAdminBrowserProfile, () => {
      selectProfile(null)
      setNotice(t('deletedNotice'))
      setReloadTick(v => v + 1)
    })
  }

  function handleAddGrant() {
    if (!systemId || !targetAvailable) return
    const targetNum = Number(grantTargetId)
    if (!Number.isSafeInteger(targetNum) || targetNum <= 0) return
    const input = grantExpiresHours.trim()
    const hours = Number(input)
    const expiry = new Date(Date.now() + hours * 3_600_000)
    if (input && (!/^(?:\d+\.?\d*|\.\d+)$/u.test(input) || !Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now())) {
      setNotice('')
      setError(t('invalidGrantExpiry'))
      return
    }
    const expiresAt = input ? expiry.toISOString() : null
    runAction('grant', id => createAdminBrowserProfileGrant(id, {
      targetKind: grantKind,
      ...(grantKind === 'user_runtime' ? { targetPublicUserId: targetNum } : { targetPublicProjectId: targetNum }),
      allowAgentUse: grantAllowAgent,
      allowProjectRoMembers: grantKind === 'project_runtime' ? grantAllowRo : false,
      expiresAt,
    }), () => {
      setGrantTargetId('')
      setGrantExpiresHours('')
      setNotice(t('grantAddedNotice'))
      readBack()
    })
  }

  function handleRevokeGrant(grantId: string) {
    runAction('grant', id => revokeAdminBrowserProfileGrant(id, grantId), () => {
      setNotice(t('grantRevokedNotice'))
      readBack()
    })
  }

  function editPolicy(edit: PolicyEdits) {
    setPolicyEditor(current => ({ ...current, edits: { ...current.edits, ...edit } }))
  }

  function handleSavePolicy() {
    if (!policyDelta || !canSavePolicy) return
    runAction('policy', id => updateAdminBrowserProfile(id, patch), res => {
      replaceProfile(res.profile, 'listAndDetail', policyDelta)
      setNotice(t('policySavedNotice'))
    })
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

  const renderIdleDuration = (value: string, invalid: boolean, onChange: (text: string) => void) => (
    <Field label={t('fieldIdleDuration')} hint={t('idleDurationHint')}>
      {props => (
        <>
          <input
            {...props} className="input" value={value} onChange={e => onChange(e.target.value)}
            aria-invalid={invalid || undefined} aria-errormessage={invalid ? props.id + '-error' : undefined}
          />
          {invalid && <span id={props.id + '-error'} role="alert" style={{ color: 'var(--danger)' }}>{t('invalidIdleDuration')}</span>}
        </>
      )}
    </Field>
  )

  const renderProxyCheck = (editor: ReturnType<typeof useFingerprintEditor>, onCheck: () => void, disabled: boolean) => {
    const { probe, stored } = editor
    const checking = probe?.status === 'checking'
    const result = probe?.status === 'ready' ? probe.check : null
    return (
      <div data-testid={stored ? undefined : 'draft-proxy-check'}>
        <div className="bp-action-row">
          {!stored ? <span>{t(editor.draft.proxyServer.trim() ? 'proxyDraft' : 'proxyDirect')}</span> : null}
          <Button type="button" variant="secondary" loading={checking} disabled={disabled} onClick={onCheck}>
            {checking ? t('proxyChecking') : t('proxyCheckBtn')}
          </Button>
          {result?.suggestedTimezone ? (
            <Button type="button" variant="secondary" disabled={disabled} onClick={editor.align}>
              {t('proxyAlignGeo')}
            </Button>
          ) : null}
        </div>
        {probe?.status === 'failed' ? <ErrorBanner message={t('proxyCheckFailed')} /> : null}
        {!stored && result ? (
          <div className="bp-mono-cell" role="status">
            <StatusBadge tone={result.risk === 'high_datacenter' ? 'danger' : result.risk === 'low_isp_or_residential' ? 'success' : 'neutral'}>
              {result.risk === 'high_datacenter' ? t('proxyRiskHigh') : result.risk === 'low_isp_or_residential' ? t('proxyRiskLow') : t('proxyRiskUnknown')}
            </StatusBadge>
            <div style={{ marginTop: 4 }}>
              {result.exitIp} · {result.countryCode ?? '—'} · {result.asn ?? '—'} {result.org ?? ''}
            </div>
          </div>
        ) : null}
        {editor.aligned ? <div role="status">{t('proxyAlignedNotice')}</div> : null}
      </div>
    )
  }

  const renderFingerprintFields = (draft: FingerprintDraft, setDraft: (next: Partial<FingerprintDraft>) => void) => (
    <div className="bp-form-grid">
      <Field label={t('fpPlatform')}>
        <select className="input" value={draft.platform} onChange={e => setDraft({ platform: e.target.value as FingerprintDraft['platform'] })}>
          <option value="">Auto (Host OS)</option>
          <option value="macOS">macOS</option>
          <option value="Windows">Windows</option>
          <option value="Linux">Linux</option>
        </select>
      </Field>
      <Field label={t('fpChromeMajor')}>
        <input className="input" value={draft.chromeMajorVersion} placeholder="136" onChange={e => setDraft({ chromeMajorVersion: e.target.value })} />
      </Field>
      <Field label={t('fpLocale')}>
        <input className="input" value={draft.locale} placeholder="zh-CN / en-US" onChange={e => setDraft({ locale: e.target.value })} />
      </Field>
      <Field label={t('fpTimezone')}>
        <input className="input" value={draft.timezoneId} placeholder="Asia/Shanghai" onChange={e => setDraft({ timezoneId: e.target.value })} />
      </Field>
      <Field label={t('fpAcceptLanguage')}>
        <input className="input" value={draft.acceptLanguage} placeholder="zh-CN,zh;q=0.9,en;q=0.8" onChange={e => setDraft({ acceptLanguage: e.target.value })} />
      </Field>
      <Field label={t('fpWebrtc')}>
        <select className="input" value={draft.webrtcPolicy} onChange={e => setDraft({ webrtcPolicy: e.target.value as FingerprintDraft['webrtcPolicy'] })}>
          <option value="default">default</option>
          <option value="disable_non_proxied_udp">disable_non_proxied_udp</option>
        </select>
      </Field>
      <Field label="Viewport W / H / DPR">
        <div className="bp-action-row">
          <input className="input" style={{ width: 82 }} value={draft.viewportWidth} placeholder="1440" onChange={e => setDraft({ viewportWidth: e.target.value })} />
          <input className="input" style={{ width: 82 }} value={draft.viewportHeight} placeholder="900" onChange={e => setDraft({ viewportHeight: e.target.value })} />
          <input className="input" style={{ width: 64 }} value={draft.viewportDpr} placeholder="2" onChange={e => setDraft({ viewportDpr: e.target.value })} />
        </div>
      </Field>
      <Field label={t('fpCpuMem')}>
        <div className="bp-action-row">
          <input className="input" style={{ width: 82 }} value={draft.hardwareConcurrency} placeholder="8" onChange={e => setDraft({ hardwareConcurrency: e.target.value })} />
          <select className="input" style={{ width: 92 }} value={draft.deviceMemory} onChange={e => setDraft({ deviceMemory: e.target.value })}>
            <option value="">Auto</option>
            <option value="4">4 GiB</option>
            <option value="8">8 GiB</option>
            <option value="16">16 GiB</option>
            <option value="32">32 GiB</option>
          </select>
        </div>
      </Field>
      <Field label={t('fpProxy')} className="bp-form-wide">
        <input className="input" value={draft.proxyServer} placeholder="http://user:pass@proxy.example:8080" onChange={e => setDraft({ proxyServer: e.target.value })} />
      </Field>
      <Field label={t('fpUserAgent')} className="bp-form-wide">
        <input className="input" value={draft.userAgent} placeholder="Auto-generated OS-coherent Chrome UA" onChange={e => setDraft({ userAgent: e.target.value })} />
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
            <Button type="button" variant="secondary" icon={RefreshCw} disabled={writing} onClick={refresh}>
              {t('refresh')}
            </Button>
            <Button type="button" variant="primary" icon={Plus} disabled={writing} onClick={() => setCreateOpen(true)}>
              {t('createButton')}
            </Button>
          </div>
        }
      />

      <ErrorBanner message={listError} />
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

      {selection?.status === 'failed' || selection?.status === 'releaseUnconfirmed' ? (
        <div className="bp-action-row">
          <ErrorBanner message={t(selection.status === 'releaseUnconfirmed' ? 'releaseUnconfirmed' : detailProfile ? 'refreshFailed' : 'detailFailed')} />
          <Button type="button" disabled={writing} onClick={() => void loadDetail(selection.id, selection.detail)}>
            {t('retryDetail')}
          </Button>
        </div>
      ) : null}
      {selection?.status === 'loading' ? <LoadingState label={t('loading')} /> : null}
      {selection && !detailProfile ? (
        <Button type="button" disabled={writing} icon={ArrowLeft} onClick={() => selectProfile(null)}>{t('closeDetail')}</Button>
      ) : null}

      {detailProfile !== null ? (
        <Section
          className="stackedTable"
          title={detailProfile.displayName}
          meta={occupancyBadge(detailProfile)}
          actions={
            <Button
              type="button"
              variant="secondary"
              icon={ArrowLeft}
              disabled={writing}
              onClick={() => selectProfile(null)}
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

          {detailTab === 'overview' ? (
            <div>
              <div className="bp-action-row" style={{ marginBottom: 14 }}>
                <Button type="button" variant="primary" icon={MonitorPlay} loading={pending === 'profile'} disabled={actionsDisabled} onClick={() => runAction('profile', startAdminBrowserMaintenanceSession, showMaintenance)}>
                  {t('maintenanceStart')}
                </Button>
                {detailProfile.activeLease !== null ? (
                  <Button type="button" variant="secondary" loading={pending === 'forceRelease'} disabled={actionsDisabled} onClick={() => handleForceRelease()}>
                    {t('forceRelease')}
                  </Button>
                ) : null}
                {detailProfile.sourceKind === 'managed' && (
                  <Button type="button" variant="secondary" icon={RotateCcw} loading={pending === 'profile'} disabled={actionsDisabled} onClick={() => setConfirmReset(true)}>
                    {t('resetSession')}
                  </Button>
                )}
                <Button type="button" variant="secondary" loading={pending === 'profile'} disabled={actionsDisabled} onClick={handleToggleStatus}>
                  {detailProfile.status === 'active' ? t('toggleDisable') : t('toggleEnable')}
                </Button>
                <Button type="button" variant="danger" icon={Trash2} loading={pending === 'profile'} disabled={actionsDisabled} onClick={() => setConfirmDelete(true)}>
                  {detailProfile.sourceKind === 'mounted_host_profile' ? t('detachProfile') : t('deleteProfile')}
                </Button>
              </div>
              <p className="muted" style={{ fontSize: 13, marginBottom: 12 }}>{t('maintenanceHint')}</p>

              <div className="bp-proxy-card" data-testid="detail-proxy-risk-card">
                <div className="bp-action-row">
                  <span className="bp-tag">{engineLabel(detailProfile.engineKind)}</span>
                  <StatusBadge tone={detailProfile.fingerprint.enforcementLevel === 'cpp_kernel' ? 'success' : detailProfile.fingerprint.enforcementLevel === 'native_headed' ? 'info' : 'neutral'}>
                    {enforcementLabel(detailProfile.fingerprint.enforcementLevel)}
                  </StatusBadge>
                  {detailProfile.lastExitIp ? <span>{t('proxyHistory')}</span> : null}
                  {detailProfile.lastExitRisk === 'high_datacenter' ? (
                    <StatusBadge tone="danger">{t('proxyRiskHigh')}</StatusBadge>
                  ) : detailProfile.lastExitRisk === 'low_isp_or_residential' ? (
                    <StatusBadge tone="success">{t('proxyRiskLow')}</StatusBadge>
                  ) : null}
                </div>
                {detailProfile.lastExitIp ? (
                  <div className="bp-mono-cell">
                    Exit IP: {detailProfile.lastExitIp}
                    {' · '}{detailProfile.lastExitCountry ?? '—'}
                    {' · '}{detailProfile.lastExitAsn ?? '—'}
                    {' '}{detailProfile.lastExitOrg ?? ''}
                  </div>
                ) : null}
                {(detailProfile.ipCollisions?.length ?? 0) > 0 ? (
                  <div className="bp-warning-box" style={{ marginBottom: 0 }}>
                    {t('proxyCollisionWarn')}: {detailProfile.ipCollisions!.map(c => c.displayName).join(', ')}
                  </div>
                ) : null}
                {renderProxyCheck(fpEditor, handleCheckDetailProxy, actionsDisabled)}
              </div>

              {maintenanceSession !== null ? (
                <div inert={actionsDisabled} aria-busy={writing || selection?.status === 'loading'}>
                  {maintenanceSession.streamMode === 'vnc' && maintenanceSession.vncWsPath ? (
                    <BrowserVncViewer
                      vncWsPath={maintenanceSession.vncWsPath}
                      vncPassword={maintenanceSession.vncPassword ?? ''}
                      engineLabel={`${engineLabel(detailProfile.engineKind)}${maintenanceSession.vncBackend ? ` · ${maintenanceSession.vncBackend}` : ''}`}
                      restartBusy={pending === 'restart'}
                      onRestart={() => runAction('restart', restartAdminBrowserMaintenanceSession, showMaintenance)}
                      onClose={() => handleForceRelease(maintenanceSession.lease.id)}
                      connectingLabel={t('vncConnecting')}
                      connectedLabel={t('vncConnected')}
                      disconnectedLabel={t('vncDisconnected')}
                      pasteLabel={t('vncPasteClipboard')}
                      restartLabel={t('vncGracefulRestart')}
                      stopLabel={t('maintenanceStop')}
                    />
                  ) : (
                    <MaintenanceViewer wsPath={maintenanceSession.wsPath} onClose={() => handleForceRelease(maintenanceSession.lease.id)} t={t} />
                  )}
                </div>
              ) : null}

              <div style={{ marginTop: 16 }}>
                <div className="bp-action-row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
                  <h3 style={{ margin: 0, fontSize: 14, fontWeight: 500 }}>{t('fpSectionTitle')}</h3>
                  <div className="bp-action-row">
                    <FingerprintCopyButton key={`${detailProfile.id}/${detailProfile.updatedAt}`} fingerprint={detailProfile.fingerprint} t={t} />
                    <Button type="button" variant="secondary" disabled={pending === 'fingerprint'} onClick={fpEditor.toggle}>
                      {t('fpEdit')}
                    </Button>
                  </div>
                </div>

                {fpEditor.open ? (
                  <div>
                    <div className="bp-warning-box">{t('fpDriftWarning')}</div>
                    {renderFingerprintFields(fpEditor.draft, fpEditor.edit)}
                    <div className="bp-action-row" style={{ marginTop: 12 }}>
                      <Button type="button" variant="primary" loading={pending === 'fingerprint'} disabled={actionsDisabled} onClick={handleSaveFingerprint}>
                        {t('fpSave')}
                      </Button>
                      <Button type="button" variant="secondary" disabled={pending === 'fingerprint'} onClick={fpEditor.reset}>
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
                  {users.status === 'loading' || projects.status === 'loading' ? (
                    <div className="bp-form-wide"><LoadingState label={t('directoryLoading')} /></div>
                  ) : null}
                  {users.status === 'failed' ? (
                    <div className="bp-form-wide bp-action-row">
                      <ErrorBanner message={t('usersFailed')} />
                      <Button type="button" onClick={users.retry}>{t('retryUsers')}</Button>
                    </div>
                  ) : null}
                  {projects.status === 'failed' ? (
                    <div className="bp-form-wide bp-action-row">
                      <ErrorBanner message={t('projectsFailed')} />
                      <Button type="button" onClick={projects.retry}>{t('retryProjects')}</Button>
                    </div>
                  ) : null}
                  <Field label={t('grantTargetKind')}>
                    <select className="input" disabled={pending === 'grant'} value={grantKind} onChange={e => { setGrantKind(e.target.value as 'user_runtime' | 'project_runtime'); setGrantTargetId('') }}>
                      <option value="user_runtime">{t('grantUserRuntime')}</option>
                      <option value="project_runtime">{t('grantProjectRuntime')}</option>
                    </select>
                  </Field>
                  <Field label={grantKind === 'user_runtime' ? t('grantSelectUser') : t('grantSelectProject')}>
                    <select className="input" disabled={pending === 'grant' || targets.length === 0} value={grantTargetId} onChange={e => setGrantTargetId(e.target.value)}>
                      <option value="">{directoriesReady && targets.length === 0 ? t(grantKind === 'user_runtime' ? 'noUsers' : 'noProjects') : '—'}</option>
                      {targets.map(row => (
                        <option key={row.id} value={String(row.id)}>
                          {'username' in row ? `${row.displayName} (@${row.username})` : `${row.name} (#${row.id})`}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label={t('grantExpiresHours')}>
                    <input className="input" disabled={pending === 'grant'} value={grantExpiresHours} placeholder="24" onChange={e => setGrantExpiresHours(e.target.value)} />
                  </Field>
                  <div className="bp-form-wide bp-action-row">
                    <label className="checkboxRow">
                      <input type="checkbox" disabled={pending === 'grant'} checked={grantAllowAgent} onChange={e => setGrantAllowAgent(e.target.checked)} />
                      <span>{t('grantAllowAgent')}</span>
                    </label>
                    {grantKind === 'project_runtime' ? (
                      <label className="checkboxRow">
                        <input type="checkbox" disabled={pending === 'grant'} checked={grantAllowRo} onChange={e => setGrantAllowRo(e.target.checked)} />
                        <span>{t('grantAllowRo')}</span>
                      </label>
                    ) : null}
                    <Button type="button" variant="primary" loading={pending === 'grant'} disabled={actionsDisabled || !targetAvailable} onClick={handleAddGrant}>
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
                          <Button type="button" variant="danger" loading={pending === 'grant'} disabled={actionsDisabled} onClick={() => handleRevokeGrant(g.id)}>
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

          {detailTab === 'policy' && policy ? (
            <div className="bp-form-grid">
              {detailProfile.engineKind !== 'chromium_lite' && <p className="bp-form-wide muted">{t('vncPolicy')}</p>}
              <div className="bp-form-wide">
                <label className="checkboxRow">
                  <input type="checkbox" checked={policy.disableDevtools} onChange={e => editPolicy({ disableDevtools: e.target.checked })} />
                  <span>{t('policyDisableDevtools')}</span>
                </label>
              </div>
              <Field label={t('policyMode')}>
                <select className="input" value={policy.mode} onChange={e => editPolicy({ mode: e.target.value as 'denylist' | 'allowlist' })}>
                  <option value="denylist">{t('policyModeDenylist')}</option>
                  <option value="allowlist">{t('policyModeAllowlist')}</option>
                </select>
              </Field>
              {renderIdleDuration(policy.idleDuration, patch === null, idleDuration => editPolicy({ idleDuration }))}
              {policy.mode === 'allowlist' ? (
                <Field label={t('policyAllowedDomains')} className="bp-form-wide">
                  <textarea className="input" rows={4} value={policy.allowedText} onChange={e => editPolicy({ allowedText: e.target.value })} />
                </Field>
              ) : null}
              <Field label={t('policyDeniedPatterns')} className="bp-form-wide">
                <textarea className="input" rows={6} value={policy.deniedText} onChange={e => editPolicy({ deniedText: e.target.value })} />
              </Field>
              <div className="bp-form-wide bp-action-row">
                <Button type="button" variant="primary" loading={pending === 'policy'} disabled={actionsDisabled || !canSavePolicy} onClick={handleSavePolicy}>
                  {t('policySave')}
                </Button>
                {engineInfo ? (
                  <Button type="button" variant="secondary" onClick={() => editPolicy({ deniedText: engineInfo.defaultDeniedUrlPatterns.join('\n') })}>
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
                      <Button type="button" variant="secondary" disabled={writing} onClick={() => selectProfile(profile.id)}>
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
        onClose={() => { if (!creating) closeCreate() }}
        footer={
          <>
            <Button type="button" variant="secondary" disabled={creating} onClick={closeCreate}>Cancel</Button>
            <Button type="button" variant="primary" loading={creating} disabled={!createName.trim() || createIdleSeconds === null} onClick={handleCreate}>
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
          {renderIdleDuration(createIdleDuration, createIdleSeconds === null, setCreateIdleDuration)}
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
          {renderFingerprintFields(createFp.draft, createFp.edit)}
          <div className="bp-proxy-card">
            {renderProxyCheck(createFp, () => void createFp.checkDraft(), creating)}
            {engineInfo?.clashMultiportGuide ? (
              <div className="bp-action-row">
                <Button type="button" variant="secondary" onClick={() => setShowClashGuide(v => !v)}>
                  {t('clashGuideToggle')}
                </Button>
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
        pending={writing}
        onConfirm={handleConfirmReset}
        onClose={() => setConfirmReset(false)}
      />

      <ConfirmDialog
        open={confirmDelete}
        title={t('deleteConfirmTitle')}
        description={detailProfile?.sourceKind === 'mounted_host_profile' ? t('deleteConfirmMounted') : t('deleteConfirmManaged')}
        confirmLabel={t('deleteConfirmAction')}
        pending={writing}
        onConfirm={handleConfirmDelete}
        onClose={() => setConfirmDelete(false)}
      />
    </div>
  )
}
