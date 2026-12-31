/**
 * Node-local Managed Chromium Daemon and Filtered CDP Proxy.
 *
 * Owns the lifecycle of per-profile Chromium processes, explicit plaintext
 * fingerprint enforcement (Chrome flags + CDP Emulation overrides), host Chrome
 * `SingletonLock` detection, `Fetch`-based server-side URL allowlist/denylist
 * enforcement, DevTools/cookie-export blocking, graceful `Browser.close` WAL
 * flush for durable login persistence, and the lease-gated Filtered CDP Proxy.
 * @module
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import WebSocket, { WebSocketServer } from 'ws'
import { AgentBrowser, type BrowserAction } from './agent-browser.ts'
import {
  writeFingerprintManifest,
  type BrowserFingerprintConfig,
} from './browser-profile-fingerprint.ts'
import {
  launchVncBrowserSession,
  probeHostBrowserEngines,
  type HostBrowserEngineProbe,
  type RunningVncBrowserSession,
  type VncBrowserRunnerConfig,
} from './browser-profile-vnc-runner.ts'
import {
  evaluateAgentCdpCommand,
  evaluateBrowserUrlPolicy,
  type BrowserUrlPolicy,
} from './browser-profile-policy.ts'
import {
  BrowserProfileError,
  type BrowserAuditEventType,
  type BrowserControlOwner,
  type BrowserLeaseHolderKind,
  type BrowserProfileView,
} from './browser-profiles.ts'

function pageTitle(tab: { title: string; url: string }): string {
  return tab.title === tab.url || tab.title === tab.url.replace(/^https?:\/\//u, '') ? '' : tab.title
}

/** Lightweight tab descriptor projected to the right-sidebar browser UI. */
export interface ManagedBrowserTabInfo {
  readonly tabId: string
  readonly window: number
  readonly targetId: string
  readonly title: string
  readonly url: string
  readonly active: boolean
}

/** One screencast JPEG frame emitted by Chrome for an active tab. */
export interface ManagedBrowserFrame {
  readonly targetId: string
  readonly data: string
  readonly width: number
  readonly height: number
  readonly sessionId: string
  readonly frameAckId: number
}

/** Callback hooks connecting the node daemon to PostgreSQL audit & live lease state. */
export interface ManagedBrowserDaemonCallbacks {
  readonly onAgentActivity?: (profileId: string, leaseId: string, fencing: number) => void
  readonly onAudit: (event: {
    readonly profileId: string
    readonly actorUserId: string | null
    readonly runtimeId: string | null
    readonly sessionId: string | null
    readonly leaseId: string | null
    readonly actorMode: 'human' | 'agent' | 'admin_maintenance' | 'system'
    readonly eventType: BrowserAuditEventType
    readonly targetDomain?: string | null
    readonly targetPath?: string | null
    readonly detail?: Record<string, unknown>
  }) => void
  readonly getLiveLeaseContext: (profileId: string) => {
    readonly leaseId: string
    readonly fencing: number
    readonly holderKind: BrowserLeaseHolderKind
    readonly controlOwner: BrowserControlOwner
    readonly handoffReason: string | null
    readonly actorUserId: string
    readonly runtimeId: string | null
    readonly rootSessionId: string | null
    readonly policy: BrowserUrlPolicy
  } | undefined
}

/** Configuration for the node-local Managed Browser Daemon. */
export interface ManagedBrowserDaemonConfig {
  readonly profilesRoot: string
  readonly chromeExecutablePath?: string
  readonly camoucatExecutablePath?: string
  readonly camoucatDockerDir?: string
  readonly fingerprintChromiumExecutablePath?: string
  readonly vncDisplayBackend?: 'auto' | 'xvfb_native' | 'docker_xvfb' | 'native_headed'
  readonly vncDockerImage?: string
  readonly nativeVncHost?: string
  readonly nativeVncPort?: number
  readonly nativeVncPassword?: string
  readonly startupTimeoutMs?: number
}

const DEFAULT_STARTUP_TIMEOUT_MS = 25_000
const GRACEFUL_CLOSE_TIMEOUT_MS = 5_000
const CDP_REQUEST_TIMEOUT_MS = 15_000

/** Locate a real Chrome/Chromium/Edge binary on macOS, Linux, or Windows. */
export function detectChromeExecutable(configured?: string): string | undefined {
  if (configured !== undefined && configured.trim() !== '') {
    return existsSync(configured.trim()) ? configured.trim() : undefined
  }
  const candidates: string[] = process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      ]
    : process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : [
          '/usr/bin/google-chrome-stable',
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
        ]
  return candidates.find(candidate => existsSync(candidate))
}

const chromeVersionCache = new Map<string, { readonly major: string; readonly full: string } | null>()

/** Probe the real installed Chrome/Chromium version so plaintext fingerprints match the binary's TLS/JS stack. */
export function detectChromeVersion(executablePath?: string): { readonly major: string; readonly full: string } | undefined {
  const exe = detectChromeExecutable(executablePath)
  if (exe === undefined) return undefined
  const cached = chromeVersionCache.get(exe)
  if (cached !== undefined) return cached ?? undefined
  try {
    const out = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const match = /(\d{2,3})\.(\d+\.\d+\.\d+)/u.exec(out)
    if (match?.[1] && match[2]) {
      const parsed = { major: match[1], full: `${match[1]}.${match[2]}` }
      chromeVersionCache.set(exe, parsed)
      return parsed
    }
  } catch {
    // Fall back to default fingerprint Chrome version when --version cannot be queried.
  }
  chromeVersionCache.set(exe, null)
  return undefined
}

/**
 * Probe whether a host Chrome `user-data-dir` is currently locked by an active
 * external Chrome process so we fail loudly instead of corrupting its SQLite store.
 * @param userDataDir - absolute Chrome user-data-dir path.
 * @returns `{ locked: true, detail }` when another live process owns the profile.
 */
export function detectHostProfileLock(userDataDir: string): { readonly locked: boolean; readonly detail?: string } {
  if (process.platform === 'win32') {
    const lockfile = join(userDataDir, 'lockfile')
    if (!existsSync(lockfile)) return { locked: false }
    try {
      const fd = openSync(lockfile, 'r+')
      closeSync(fd)
      return { locked: false }
    } catch {
      return { locked: true, detail: `Windows Chrome lockfile is held by an active process: ${lockfile}` }
    }
  }
  const singletonLock = join(userDataDir, 'SingletonLock')
  try {
    const stat = lstatSync(singletonLock)
    if (!stat.isSymbolicLink()) return { locked: false }
    const target = readlinkSync(singletonLock)
    const match = /-(\d+)$/u.exec(target)
    if (match === null) return { locked: false }
    const pid = Number(match[1])
    if (!Number.isSafeInteger(pid) || pid <= 0) return { locked: false }
    try {
      process.kill(pid, 0)
      return { locked: true, detail: `Host Chrome process (PID ${pid}) is currently using this profile; close that browser window first.` }
    } catch (error) {
      // ESRCH means stale lock left by a previously exited Chrome process.
      const code = (error as NodeJS.ErrnoException).code
      return code === 'ESRCH' ? { locked: false } : { locked: true, detail: `Cannot verify host Chrome PID ${pid} lock (${code ?? 'error'})` }
    }
  } catch {
    return { locked: false }
  }
}

/** Build Chrome launch arguments applying the explicit plaintext fingerprint in background New Headless mode. */
export function buildChromeLaunchArgs(options: {
  readonly userDataDir: string
  readonly profileDirectory?: string
  readonly fingerprint: BrowserFingerprintConfig
  readonly headlessFallback?: boolean
}): string[] {
  const { userDataDir, profileDirectory, fingerprint, headlessFallback = true } = options
  const args = [
    `--user-data-dir=${userDataDir}`,
    ...(profileDirectory ? [`--profile-directory=${profileDirectory}`] : []),
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-sync-preferences',
    '--disable-blink-features=AutomationControlled',
    `--lang=${fingerprint.locale}`,
    `--window-size=${fingerprint.viewport.width},${fingerprint.viewport.height}`,
    `--force-device-scale-factor=${fingerprint.viewport.deviceScaleFactor}`,
    ...(headlessFallback
      ? [
        `--screen-info={${Math.round(fingerprint.screen.width * fingerprint.viewport.deviceScaleFactor)}x${Math.round(fingerprint.screen.height * fingerprint.viewport.deviceScaleFactor)} devicePixelRatio=${fingerprint.viewport.deviceScaleFactor}}`,
      ]
      : []),
    `--user-agent=${fingerprint.userAgent}`,
    ...(fingerprint.webrtcPolicy === 'disable_non_proxied_udp'
      ? ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp']
      : []),
    ...(fingerprint.proxyServer ? [`--proxy-server=${fingerprint.proxyServer}`] : []),
    ...(headlessFallback ? ['--headless=new'] : []),
    'about:blank',
  ]
  return args
}

function blockedPageHtml(url: string, reason: string, rule?: string): string {
  const esc = (s: string) => s.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;')
  return `<!doctype html><html><head><meta charset="utf-8"><title>Blocked by Profile Policy</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#111318;color:#e5e7eb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px}
.card{max-width:520px;background:#1a1d24;border:1px solid #303642;border-radius:12px;padding:24px}
h1{font-size:18px;margin:0 0 12px;font-weight:500;color:#fbbf24}p{margin:8px 0;font-size:14px;line-height:1.5;color:#cbd5e1}
code{background:#0d0f13;padding:2px 6px;border-radius:4px;font-size:12px;word-break:break-all}</style></head>
<body><div class="card"><h1>此页面已被浏览器身份安全策略拦截</h1>
<p>当前受管浏览器身份不允许访问目标地址：</p>
<p><code>${esc(url)}</code></p>
<p>原因：<code>${esc(reason)}${rule ? ` (${esc(rule)})` : ''}</code></p></div></body></html>`
}

interface PendingCdp {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

interface ManagedChromeInstance {
  readonly temporary: boolean
  readonly profileId: string
  readonly userDataDir: string
  readonly sourceKind: 'managed' | 'mounted_host_profile'
  readonly child: ChildProcess
  readonly xvfb?: ChildProcess
  readonly rawWsUrl: string
  readonly rawPort: number
  readonly cdp: WebSocket
  readonly pending: Map<number, PendingCdp>
  nextId: number
  fingerprint: BrowserFingerprintConfig
  policy: BrowserUrlPolicy
  activeTargetId: string | undefined
  readonly initializing: Set<Promise<void>>
  readonly sessionsByTarget: Map<string, string>
  readonly targetsBySession: Map<string, { targetId: string; title: string; url: string; tabId: string; window: number }>
  readonly windows: Map<number, number>
  nextTab: number
  acting: boolean
  readonly lastAuditedUrlByFrame: Map<string, string>
  readonly frameListeners: Set<(frame: ManagedBrowserFrame) => void>
  readonly tabListeners: Set<(tabs: readonly ManagedBrowserTabInfo[]) => void>
  readonly noticeListeners: Set<(notice: { kind: 'blocked' | 'closed'; message: string; url?: string }) => void>
  latestFrame?: ManagedBrowserFrame
  screencastSessionId: string | undefined
  closing: boolean
}

interface CdpProxyLease {
  readonly driver: AgentBrowser
  readonly token: string
  readonly profileId: string
  readonly leaseId: string
  readonly fencing: number
  readonly actorUserId: string
  readonly runtimeId: string | null
  readonly rootSessionId: string | null
}

/**
 * Node-local daemon managing per-profile Chromium processes, persistent
 * fingerprint enforcement, URL/DevTools guardrails, and the Filtered CDP Proxy.
 */
export class ManagedBrowserDaemon {
  private readonly stopping = new Map<string, Promise<void>>()
  private probe?: { readonly expires: number; readonly result: Promise<HostBrowserEngineProbe> }
  private proxyStarting?: Promise<number>
  private readonly instances = new Map<string, ManagedChromeInstance>()
  private readonly starting = new Map<string, Promise<ManagedChromeInstance>>()
  private readonly vncSessions = new Map<string, RunningVncBrowserSession>()
  private readonly vncStarting = new Map<string, Promise<RunningVncBrowserSession>>()
  private readonly cdpProxyLeases = new Map<string, CdpProxyLease>()
  private readonly retiringDrivers = new Set<Promise<void>>()
  private readonly cdpProxySockets = new Map<string, Set<WebSocket>>()
  private cdpProxyServer: Server | undefined
  private cdpProxyWss: WebSocketServer | undefined
  private cdpProxyPort: number | undefined
  private disposed = false

  constructor(
    private readonly config: ManagedBrowserDaemonConfig,
    private readonly callbacks: ManagedBrowserDaemonCallbacks,
  ) {}

  private vncRunnerConfig(): VncBrowserRunnerConfig {
    return {
      ...(this.config.camoucatExecutablePath ? { camoucatExecutablePath: this.config.camoucatExecutablePath } : {}),
      ...(this.config.camoucatDockerDir ? { camoucatDockerDir: this.config.camoucatDockerDir } : {}),
      ...(this.config.fingerprintChromiumExecutablePath ? { fingerprintChromiumExecutablePath: this.config.fingerprintChromiumExecutablePath } : {}),
      ...(this.config.chromeExecutablePath ? { chromeExecutablePath: this.config.chromeExecutablePath } : {}),
      vncDisplayBackend: this.config.vncDisplayBackend ?? 'auto',
      vncDockerImage: this.config.vncDockerImage ?? 'coharness-browser-xvfb:poc',
      ...(this.config.nativeVncHost ? { nativeVncHost: this.config.nativeVncHost } : {}),
      ...(this.config.nativeVncPort !== undefined ? { nativeVncPort: this.config.nativeVncPort } : {}),
      ...(this.config.nativeVncPassword ? { nativeVncPassword: this.config.nativeVncPassword } : {}),
      ...(this.config.startupTimeoutMs !== undefined ? { startupTimeoutMs: this.config.startupTimeoutMs } : {}),
    }
  }

  /** Resolve the absolute on-disk `user-data-dir` for a managed or mounted profile. */
  resolveUserDataDir(profile: Pick<BrowserProfileView, 'sourceKind' | 'storageSubpath' | 'hostUserDataDir'>): string {
    if (profile.sourceKind === 'mounted_host_profile') {
      if (!profile.hostUserDataDir) throw new BrowserProfileError(500, 'missing-host-dir', 'Mounted profile has no host directory')
      return profile.hostUserDataDir
    }
    if (!profile.storageSubpath) throw new BrowserProfileError(500, 'missing-storage-subpath', 'Managed profile has no storage subpath')
    return resolve(this.config.profilesRoot, profile.storageSubpath)
  }

  /** Return availability across L1 (`chromium_lite`), L2 (`chromium_headed_vnc`), and L3 (`camoucat_vnc`, `fingerprint_chromium_vnc`) engines. */
  probeHostEngine(): Promise<HostBrowserEngineProbe> {
    if (this.probe && this.probe.expires > Date.now()) return this.probe.result
    const result = probeHostBrowserEngines(detectChromeExecutable(this.config.chromeExecutablePath), this.vncRunnerConfig())
    this.probe = { expires: Date.now() + 30_000, result }
    void result.catch(() => { if (this.probe?.result === result) this.probe = undefined })
    return result
  }

  /** Ensure one L2/L3 zero-CDP headed VNC browser session is running for `profile`. */
  async ensureVncRunning(
    profile: BrowserProfileView,
    rawFingerprint: BrowserFingerprintConfig,
    startUrl?: string,
  ): Promise<RunningVncBrowserSession> {
    if (this.disposed) throw new BrowserProfileError(503, 'daemon-disposed', 'Browser daemon is shutting down')
    if (this.stopping.has(profile.id)) throw new BrowserProfileError(409, 'browser-stopping', 'Browser is shutting down')
    if (profile.activeLease?.holderKind !== 'admin_maintenance' &&
      (profile.policy.disableDevtools || profile.policy.urlPolicyMode === 'allowlist' || profile.policy.deniedUrlPatterns.length)) {
      throw new BrowserProfileError(409, 'vnc-policy-unsupported', 'This browser policy requires the Chromium Lite engine')
    }
    const existing = this.vncSessions.get(profile.id)
    if (existing !== undefined) return existing
    const inflight = this.vncStarting.get(profile.id)
    if (inflight !== undefined) return inflight
    const userDataDir = this.resolveUserDataDir(profile)
    const exe = detectChromeExecutable(this.config.chromeExecutablePath)
    if (profile.sourceKind === 'mounted_host_profile' && detectHostProfileLock(userDataDir).locked) {
      throw new BrowserProfileError(409, 'host-profile-in-use', 'Mounted Chrome profile is in use')
    }
    const promise = launchVncBrowserSession({
      profile,
      userDataDir,
      fingerprint: rawFingerprint,
      config: this.vncRunnerConfig(),
      ...(exe ? { chromeExecutablePath: exe } : {}),
      ...(startUrl ? { startUrl } : {}),
    }).then(async (session) => {
      if (this.disposed || this.stopping.has(profile.id)) {
        await session.stop()
        throw new BrowserProfileError(409, 'browser-stopping', 'Launch cancelled during shutdown')
      }
      this.vncSessions.set(profile.id, session)
      return session
    }).finally(() => {
      if (this.vncStarting.get(profile.id) === promise) this.vncStarting.delete(profile.id)
    })
    this.vncStarting.set(profile.id, promise)
    return promise
  }

  /** Ensure one managed Chromium process is running for `profile` with its exact persistent fingerprint. */
  async ensureRunning(profile: BrowserProfileView, rawFingerprint: BrowserFingerprintConfig): Promise<ManagedChromeInstance> {
    if (this.disposed) throw new BrowserProfileError(503, 'daemon-disposed', 'Browser daemon is shutting down')
    if (this.stopping.has(profile.id)) throw new BrowserProfileError(409, 'browser-stopping', 'Browser is shutting down')
    const existing = this.instances.get(profile.id)
    if (existing !== undefined && !existing.closing && existing.cdp.readyState === WebSocket.OPEN) {
      existing.policy = profile.policy
      return existing
    }
    const inflight = this.starting.get(profile.id)
    if (inflight !== undefined) return inflight
    const promise = this.launchProfile(profile, rawFingerprint).finally(() => {
      if (this.starting.get(profile.id) === promise) this.starting.delete(profile.id)
    })
    this.starting.set(profile.id, promise)
    return promise
  }

  /** A promoted queue entry can own a lease before its first browser has started. */
  hasBrowser(profileId: string): boolean {
    return this.instances.has(profileId) || this.vncSessions.has(profileId) ||
      this.starting.has(profileId) || this.vncStarting.has(profileId)
  }

  private publishedLease(lease: { profileId: string; leaseId: string; fencing: number }) {
    const live = this.callbacks.getLiveLeaseContext(lease.profileId)
    if (!this.disposed && live && live.leaseId === lease.leaseId && live.fencing === lease.fencing) return live
    return undefined
  }

  /** Only the currently published generation may exchange data with a browser. */
  ownsLease(lease: { profileId: string; leaseId: string; fencing: number }, owner?: BrowserControlOwner): boolean {
    const live = this.publishedLease(lease)
    return live !== undefined && (owner === undefined || live.controlOwner === owner)
  }

  /**
   * Read the control state for the first frame after a viewer finishes connecting.
   * @param lease - Profile, lease ID and generation from the authorized stream ticket.
   * @returns Only the two viewer fields, or undefined if the lease is no longer live.
   */
  viewerControl(
    lease: { profileId: string; leaseId: string; fencing: number },
  ): { controlOwner: BrowserControlOwner; handoffReason: string | null } | undefined {
    const live = this.publishedLease(lease)
    if (!live) return undefined
    return { controlOwner: live.controlOwner, handoffReason: live.handoffReason }
  }

  /** Subscribe to live Screencast frames and tab list updates for one running profile. */
  async attachInteractiveViewer(
    profile: BrowserProfileView,
    rawFingerprint: BrowserFingerprintConfig,
    handlers: {
      readonly onFrame: (frame: ManagedBrowserFrame) => void
      readonly onTabs: (tabs: readonly ManagedBrowserTabInfo[]) => void
      readonly onNotice: (notice: { kind: 'blocked' | 'closed'; message: string; url?: string }) => void
    },
  ): Promise<{ readonly instance: ManagedChromeInstance; readonly replayFrame: () => void; readonly detach: () => void }> {
    const instance = await this.ensureRunning(profile, rawFingerprint)
    instance.frameListeners.add(handlers.onFrame)
    instance.tabListeners.add(handlers.onTabs)
    instance.noticeListeners.add(handlers.onNotice)
    const detach = () => {
      instance.frameListeners.delete(handlers.onFrame)
      instance.tabListeners.delete(handlers.onTabs)
      instance.noticeListeners.delete(handlers.onNotice)
      if (instance.frameListeners.size === 0 && instance.screencastSessionId !== undefined) {
        const sid = instance.screencastSessionId
        instance.screencastSessionId = undefined
        delete instance.latestFrame
        void this.sendCdp(instance, 'Page.stopScreencast', {}, sid).catch(() => {})
      }
    }
    try {
      await this.ensureScreencast(instance)
    } catch (error) {
      detach()
      throw error
    }
    return {
      instance, detach,
      replayFrame: () => {
        // Chrome may emit no new frame while the shared page is still.
        const frame = instance.latestFrame
        if (frame && frame.targetId === instance.activeTargetId && frame.sessionId === instance.screencastSessionId) {
          handlers.onFrame(frame)
        }
      },
    }
  }

  /** List current page tabs of one running profile. */
  listTabs(instance: ManagedChromeInstance): ManagedBrowserTabInfo[] {
    const tabs: ManagedBrowserTabInfo[] = []
    for (const info of instance.targetsBySession.values()) {
      tabs.push({
        targetId: info.targetId,
        tabId: info.tabId,
        window: info.window,
        title: pageTitle(info),
        url: info.url,
        active: info.targetId === instance.activeTargetId,
      })
    }
    return tabs
  }

  /** Send a validated human navigation/input/tab command to the running profile. */
  async dispatchHumanCommand(
    instance: ManagedChromeInstance,
    command:
      | { readonly type: 'navigate'; readonly url: string }
      | { readonly type: 'back' | 'forward' | 'reload' }
      | { readonly type: 'tab.new'; readonly url?: string }
      | { readonly type: 'tab.select'; readonly targetId: string }
      | { readonly type: 'tab.close'; readonly targetId: string }
      | { readonly type: 'mouse'; readonly action: 'mousePressed' | 'mouseReleased' | 'mouseMoved'; readonly x: number; readonly y: number; readonly button?: 'left' | 'right' | 'middle'; readonly clickCount?: number; readonly modifiers?: number }
      | { readonly type: 'wheel'; readonly x: number; readonly y: number; readonly deltaX: number; readonly deltaY: number }
      | { readonly type: 'key'; readonly action: 'keyDown' | 'keyUp' | 'rawKeyDown'; readonly key: string; readonly code?: string; readonly text?: string; readonly modifiers?: number; readonly windowsVirtualKeyCode?: number }
      | { readonly type: 'text'; readonly text: string }
      | { readonly type: 'resize'; readonly width: number; readonly height: number },
    actorMode: 'human' | 'admin_maintenance',
  ): Promise<void> {
    const ctx = this.callbacks.getLiveLeaseContext(instance.profileId)
    const activeSessionId = instance.activeTargetId ? instance.sessionsByTarget.get(instance.activeTargetId) : undefined

    if (command.type === 'navigate') {
      const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(command.url.trim()) ? command.url.trim() : `https://${command.url.trim()}`
      const verdict = evaluateBrowserUrlPolicy(normalized, instance.policy, actorMode === 'admin_maintenance' ? 'admin_maintenance' : 'normal')
      if (!verdict.allowed) {
        this.callbacks.onAudit({
          profileId: instance.profileId,
          actorUserId: ctx?.actorUserId ?? null,
          runtimeId: ctx?.runtimeId ?? null,
          sessionId: ctx?.rootSessionId ?? null,
          leaseId: ctx?.leaseId ?? null,
          actorMode,
          eventType: verdict.reason === 'devtools-blocked' ? 'devtools.blocked' : 'navigation.blocked',
          targetDomain: verdict.domain,
          targetPath: verdict.path,
          detail: { reason: verdict.reason, matchedRule: verdict.matchedRule ?? null },
        })
        for (const l of instance.noticeListeners) {
          l({ kind: 'blocked', message: `策略拦截：不允许访问 ${normalized} (${verdict.reason})`, url: normalized })
        }
        return
      }
      if (activeSessionId) await this.sendCdp(instance, 'Page.navigate', { url: normalized }, activeSessionId)
      return
    }

    if (command.type === 'tab.new') {
      const targetUrl = command.url ?? 'about:blank'
      const verdict = evaluateBrowserUrlPolicy(targetUrl, instance.policy, actorMode === 'admin_maintenance' ? 'admin_maintenance' : 'normal')
      if (!verdict.allowed) return
      const res = await this.sendCdp(instance, 'Target.createTarget', { url: targetUrl }) as { targetId?: string }
      if (res.targetId) {
        instance.activeTargetId = res.targetId
        await this.sendCdp(instance, 'Target.activateTarget', { targetId: res.targetId }).catch(() => {})
        await this.ensureScreencast(instance)
        this.emitTabs(instance)
      }
      return
    }

    if (command.type === 'tab.select') {
      if (!instance.sessionsByTarget.has(command.targetId)) return
      instance.activeTargetId = command.targetId
      await this.sendCdp(instance, 'Target.activateTarget', { targetId: command.targetId }).catch(() => {})
      await this.ensureScreencast(instance)
      this.emitTabs(instance)
      return
    }

    if (command.type === 'tab.close') {
      if (instance.targetsBySession.size <= 1) return
      await this.sendCdp(instance, 'Target.closeTarget', { targetId: command.targetId }).catch(() => {})
      return
    }

    if (!activeSessionId) return

    if (command.type === 'back' || command.type === 'forward') {
      const hist = await this.sendCdp(instance, 'Page.getNavigationHistory', {}, activeSessionId) as { currentIndex: number; entries: { id: number }[] }
      const nextIdx = command.type === 'back' ? hist.currentIndex - 1 : hist.currentIndex + 1
      const entry = hist.entries[nextIdx]
      if (entry !== undefined) await this.sendCdp(instance, 'Page.navigateToHistoryEntry', { entryId: entry.id }, activeSessionId)
      return
    }

    if (command.type === 'reload') {
      await this.sendCdp(instance, 'Page.reload', {}, activeSessionId)
      return
    }

    if (command.type === 'mouse') {
      await this.sendCdp(instance, 'Input.dispatchMouseEvent', {
        type: command.action,
        x: Math.round(command.x),
        y: Math.round(command.y),
        button: command.button ?? 'left',
        clickCount: command.clickCount ?? (command.action === 'mouseMoved' ? 0 : 1),
        modifiers: command.modifiers ?? 0,
      }, activeSessionId)
      return
    }

    if (command.type === 'wheel') {
      await this.sendCdp(instance, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: Math.round(command.x),
        y: Math.round(command.y),
        deltaX: command.deltaX,
        deltaY: command.deltaY,
      }, activeSessionId)
      return
    }

    if (command.type === 'key') {
      // Enforce DevTools shortcut blocking when disableDevtools is active.
      const mods = command.modifiers ?? 0
      const hasCtrlOrMeta = (mods & 2) !== 0 || (mods & 4) !== 0
      const hasShiftOrAlt = (mods & 1) !== 0 || (mods & 8) !== 0
      const isDevtoolsShortcut = command.key === 'F12'
        || (hasCtrlOrMeta && hasShiftOrAlt && ['I', 'i', 'J', 'j', 'C', 'c'].includes(command.key))
      if (instance.policy.disableDevtools && isDevtoolsShortcut) {
        this.callbacks.onAudit({
          profileId: instance.profileId,
          actorUserId: ctx?.actorUserId ?? null,
          runtimeId: ctx?.runtimeId ?? null,
          sessionId: ctx?.rootSessionId ?? null,
          leaseId: ctx?.leaseId ?? null,
          actorMode,
          eventType: 'devtools.blocked',
          detail: { key: command.key, modifiers: mods },
        })
        for (const l of instance.noticeListeners) {
          l({ kind: 'blocked', message: '当前浏览器身份已禁用开发者工具（DevTools）' })
        }
        return
      }
      await this.sendCdp(instance, 'Input.dispatchKeyEvent', {
        type: command.action,
        key: command.key,
        ...(command.code ? { code: command.code } : {}),
        ...(command.text ? { text: command.text } : {}),
        ...(command.windowsVirtualKeyCode ? { windowsVirtualKeyCode: command.windowsVirtualKeyCode } : {}),
        modifiers: mods,
      }, activeSessionId)
      return
    }

    if (command.type === 'text') {
      await this.sendCdp(instance, 'Input.insertText', { text: command.text }, activeSessionId)
      return
    }

    if (command.type === 'resize') {
      // Keep the profile's persistent fingerprint viewport intact while adjusting Screencast frame max dimensions.
      const w = Math.min(Math.max(Math.round(command.width), 360), 1920)
      const h = Math.min(Math.max(Math.round(command.height), 320), 1200)
      await this.sendCdp(instance, 'Page.stopScreencast', {}, activeSessionId).catch(() => {})
      await this.sendCdp(instance, 'Page.startScreencast', { format: 'jpeg', quality: 78, maxWidth: w, maxHeight: h, everyNthFrame: 1 }, activeSessionId)
    }
  }

  /**
   * Attach a private driver only while the same agent-owned browser is live.
   * @param lease - authenticated holder of an open managed Chromium profile.
   * @param action - validated browser operation.
   * @param signal - request cancellation.
   * @param scope - maximum page access of this instruction.
   * @param expectedTarget - sidebar tab captured at submission, if any.
   * @returns bounded, untrusted page text with no connection metadata.
   */
  async runBrowserAction(
    lease: Omit<CdpProxyLease, 'token' | 'driver'>,
    action: BrowserAction,
    signal: AbortSignal,
    scope: 'browser' | 'page',
    expectedTarget?: string,
  ): Promise<{ page: string; targetId: string }> {
    const port = await this.ensureCdpProxyServer()
    signal.throwIfAborted()
    const { profileId } = lease
    if (!this.ownsLease(lease, 'agent') || !this.instances.has(profileId) || this.stopping.has(profileId)) {
      throw new BrowserProfileError(409, 'lease-changed', 'Open the agent-controlled profile with browser_profile_use first.')
    }
    const instance = this.instances.get(profileId)!
    if (instance.acting) throw new BrowserProfileError(409, 'browser-action-busy', 'Wait for the current browser action to finish.')
    const entry = this.agentDriver(lease, port)
    const stop = AbortSignal.any([signal, AbortSignal.timeout(20000)])
    const cancel = () => {
      if (this.cdpProxyLeases.get(entry.token) === entry) this.revokeCdpProxyForProfile(profileId)
    }
    const check = () => {
      stop.throwIfAborted()
      if (this.instances.get(profileId) !== instance || instance.closing || !this.isLeaseValidForAgent(entry)) {
        throw new BrowserProfileError(409, 'lease-changed', 'Browser control changed.')
      }
    }
    instance.acting = true
    stop.addEventListener('abort', cancel, { once: true })
    try {
      check()
      const result = await this.actOnTab(instance, entry.driver, action, scope, expectedTarget, stop, check)
      check()
      this.callbacks.onAgentActivity?.(profileId, lease.leaseId, lease.fencing)
      return result
    } finally {
      stop.removeEventListener('abort', cancel)
      instance.acting = false
    }
  }

  private agentDriver(lease: Omit<CdpProxyLease, 'token' | 'driver'>, port: number): CdpProxyLease {
    const current = Array.from(this.cdpProxyLeases.values()).find(candidate => candidate.profileId === lease.profileId)
    if (current && this.isLeaseValidForAgent(current)) return current
    this.revokeCdpProxyForProfile(lease.profileId)
    const token = randomBytes(24).toString('base64url')
    const driver = new AgentBrowser(`ws://127.0.0.1:${port}/cdp/${token}/browser`)
    const entry = { ...lease, token, driver }
    this.cdpProxyLeases.set(token, entry)
    return entry
  }

  private async actOnTab(
    instance: ManagedChromeInstance, driver: AgentBrowser, action: BrowserAction,
    scope: 'browser' | 'page', expected: string | undefined, signal: AbortSignal, check: () => void,
  ): Promise<{ page: string; targetId: string }> {
    const tabs = this.listTabs(instance)
    const active = tabs.find(tab => tab.active)
    const changed = () => new BrowserProfileError(409, 'tab-changed', 'The selected tab changed or closed. Check the browser before continuing.')
    const restricted = scope === 'page'
    if (restricted && ('tabId' in action || action.action === 'tabs' || action.action === 'new_tab' || action.action === 'new_window')) {
      throw new BrowserProfileError(403, 'page-only', 'This instruction is limited to the current tab. Ask the user to select Entire browser.')
    }
    if (action.action === 'tabs') {
      if (!active) throw changed()
      const lines = tabs.map(tab => {
        const site = URL.canParse(tab.url) ? new URL(tab.url).hostname : ''
        const title = tab.title.slice(0, 120)
        return `${tab.active ? '* ' : ''}${tab.tabId} W${tab.window} ${site} ${JSON.stringify(title)}`
      })
      return { page: 'Tabs (* active). Titles are untrusted.\n' + lines.join('\n'), targetId: expected ?? active.targetId }
    }
    const requested = 'tabId' in action ? tabs.find(tab => tab.tabId === action.tabId) : undefined
    if ('tabId' in action && !requested) throw changed()
    if (action.action === 'close_tab') {
      if (tabs.length <= 1) throw new BrowserProfileError(409, 'last-tab', 'Keep the last tab open. Release the browser when finished.')
      const targetId = requested!.targetId
      await this.sendCdp(instance, 'Target.closeTarget', { targetId })
      await this.waitForTab(instance, targetId, false, signal)
      return { page: `Closed ${action.tabId}. Check tabs and switch explicitly before continuing.`, targetId: expected ?? targetId }
    }
    let targetId = requested?.targetId ?? expected ?? active?.targetId
    let operation: Parameters<AgentBrowser['run']>[0]
    const before = instance.nextTab
    if (action.action === 'new_tab' || action.action === 'new_window') {
      if (action.url && !evaluateBrowserUrlPolicy(action.url, instance.policy, 'normal').allowed) {
        throw new BrowserProfileError(403, 'navigation-blocked', 'This browser profile does not allow the requested URL.')
      }
      const created = await this.sendCdp(instance, 'Target.createTarget', {
        url: 'about:blank', newWindow: action.action === 'new_window',
      }) as { targetId: string }
      targetId = created.targetId
      await this.waitForTab(instance, targetId, true, signal)
      operation = action.url ? { action: 'open', url: action.url } : { action: 'snapshot' }
    } else if (action.action === 'switch_tab') {
      operation = { action: 'snapshot' }
    } else {
      if (targetId !== active?.targetId && (restricted || action.action !== 'snapshot')) throw changed()
      if (!expected && driver.targetId && driver.targetId !== targetId) throw changed()
      if (restricted && expected && action.action === 'open' && active?.url !== 'about:blank') {
        throw new BrowserProfileError(403, 'page-only', 'Use snapshot on the selected page instead of opening another URL.')
      }
      operation = action
    }

    check()
    if (!targetId || !instance.sessionsByTarget.has(targetId)) throw changed()
    if (instance.activeTargetId !== targetId) {
      await this.sendCdp(instance, 'Target.activateTarget', { targetId })
      check()
      if (!instance.sessionsByTarget.has(targetId)) throw changed()
      instance.activeTargetId = targetId
      this.emitTabs(instance)
      await this.ensureScreencast(instance)
    }
    check()
    if (targetId !== instance.activeTargetId) throw changed()
    const result = await driver.run(operation, targetId, signal)
    if (instance.activeTargetId !== targetId) throw changed()
    const tab = instance.targetsBySession.get(instance.sessionsByTarget.get(targetId)!)
    if (!tab) throw changed()
    if (restricted) return { page: result, targetId }
    const added = instance.nextTab > before && instance.targetsBySession.size > tabs.length
    const hint = added && action.action !== 'new_tab' && action.action !== 'new_window'
      ? ' New page opened in the background. Use tabs to find it.' : ''
    const count = instance.targetsBySession.size
    return { targetId, page: `[${tab.tabId} W${tab.window} · ${count} ${count === 1 ? 'tab' : 'tabs'}]${hint}\n${result}` }
  }

  /** CDP acknowledges create/close independently of the corresponding attach/detach notification. */
  private async waitForTab(instance: ManagedChromeInstance, id: string, open: boolean, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (instance.sessionsByTarget.has(id) !== open) {
      await new Promise<void>((resolve, reject) => {
        const finish = () => {
          instance.tabListeners.delete(update)
          signal.removeEventListener('abort', finish)
          if (signal.aborted) reject(signal.reason)
          else resolve()
        }
        const update = () => { if (instance.sessionsByTarget.has(id) === open) finish() }
        instance.tabListeners.add(update)
        signal.addEventListener('abort', finish, { once: true })
      })
    }
    if (open) await Promise.all(instance.initializing)
  }

  /** Revoke all Filtered CDP Proxy tokens and sockets for one profile (on release, handoff invalidation, or revocation). */
  revokeCdpProxyForProfile(profileId: string): void {
    for (const [token, entry] of this.cdpProxyLeases) {
      if (entry.profileId !== profileId) continue
      this.cdpProxyLeases.delete(token)
      const closing = entry.driver.close().catch(() => console.warn('[browser-profiles] driver cleanup failed'))
      this.retiringDrivers.add(closing)
      void closing.then(() => this.retiringDrivers.delete(closing))
    }
    const sockets = this.cdpProxySockets.get(profileId)
    if (sockets !== undefined) {
      for (const ws of sockets) {
        try { ws.close(4003, 'Lease or authorization revoked') } catch {}
      }
      this.cdpProxySockets.delete(profileId)
    }
  }

  /**
   * Gracefully shut down one profile's Chromium process using CDP `Browser.close`
   * first so Cookies/Preferences SQLite WAL flush cleanly to disk.
   */
  stopProfile(profileId: string): Promise<void> {
    const current = this.stopping.get(profileId)
    if (current) return current
    const closing = this.finishStop(profileId).finally(() => this.stopping.delete(profileId))
    this.stopping.set(profileId, closing)
    return closing
  }

  private async finishStop(profileId: string): Promise<void> {
    this.revokeCdpProxyForProfile(profileId)
    await Promise.allSettled([this.starting.get(profileId), this.vncStarting.get(profileId)])
    const vnc = this.vncSessions.get(profileId)
    if (vnc !== undefined) {
      await vnc.stop()
      this.vncSessions.delete(profileId)
    }
    const inst = this.instances.get(profileId)
    if (inst === undefined) return
    inst.closing = true
    delete inst.latestFrame
    for (const l of inst.noticeListeners) l({ kind: 'closed', message: '浏览器会话已停止' })

    // Ask Chrome to close cleanly so Cookies / Local Storage WAL flush completely.
    if (inst.cdp.readyState === WebSocket.OPEN) {
      await this.sendCdp(inst, 'Browser.close', {}).catch(() => {})
    }
    await this.waitChildExit(inst.child, GRACEFUL_CLOSE_TIMEOUT_MS)
    await this.terminateChild(inst.child)
    this.instances.delete(profileId)
    try { inst.cdp.terminate() } catch {}
    for (const pending of inst.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Browser instance closed'))
    }
    inst.pending.clear()
    if (inst.xvfb) await this.terminateChild(inst.xvfb)
    if (inst.temporary) await rm(inst.userDataDir, { recursive: true, force: true, maxRetries: 3 })
  }

  /**
   * Clear login session state (Cookies, Storage, Cache) after cleanly stopping
   * Chrome while preserving the profile's persistent `fingerprint.json`.
   */
  async resetProfileSessionData(profile: Pick<BrowserProfileView, 'id' | 'sourceKind' | 'storageSubpath' | 'hostUserDataDir' | 'hostProfileDirectory'>): Promise<void> {
    if (profile.sourceKind !== 'managed') {
      throw new BrowserProfileError(409, 'mounted-profile-reset-forbidden', 'Only Gateway-managed directories can be reset')
    }
    await this.stopProfile(profile.id)
    const userDataDir = this.resolveUserDataDir(profile)
    const profileSubdir = join(userDataDir, profile.hostProfileDirectory ?? 'Default')
    const sessionArtifacts = [
      'Cookies', 'Cookies-journal', 'Network/Cookies', 'Network/Cookies-journal',
      'Local Storage', 'Session Storage', 'IndexedDB', 'Service Worker',
      ...['LocalStorage', 'SessionStorage'].flatMap(db => [db, db + '-wal', db + '-shm', db + '-journal']),
      'Sessions', 'Network/Cookies-wal', 'Network/Cookies-shm', 'Cookies-wal', 'Cookies-shm',
      'Cache', 'Code Cache', 'GPUCache',
    ]
    for (const rel of sessionArtifacts) {
      const target = join(profileSubdir, rel)
      if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    }
    // Also clean Firefox/Camoucat root-level session artifacts while preserving fingerprint.json.
    const firefoxArtifacts = [
      'cookies.sqlite', 'cookies.sqlite-wal', 'cookies.sqlite-shm',
      'storage', 'webappsstore.sqlite', 'webappsstore.sqlite-wal', 'webappsstore.sqlite-shm',
      'sessionstore.jsonlz4', 'sessionstore-backups', 'cache2',
    ]
    for (const rel of firefoxArtifacts) {
      const target = join(userDataDir, rel)
      if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    }
  }

  /** Remove durable directory of a soft-deleted `managed` profile (never touches `mounted_host_profile` directories!). */
  async deleteManagedProfileStorage(profile: { readonly id: string; readonly sourceKind: 'managed' | 'mounted_host_profile'; readonly storageSubpath: string | null }): Promise<void> {
    await this.stopProfile(profile.id)
    if (profile.sourceKind !== 'managed' || !profile.storageSubpath) return
    const dir = resolve(this.config.profilesRoot, profile.storageSubpath)
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }

  /** Gracefully stop all running Chrome instances and close the Filtered CDP Proxy on Gateway shutdown. */
  async dispose(): Promise<void> {
    this.disposed = true
    const allIds = new Set([...this.instances.keys(), ...this.vncSessions.keys(), ...this.stopping.keys(),
      ...this.starting.keys(), ...this.vncStarting.keys()])
    const outcomes = await Promise.allSettled([...allIds].map(id => this.stopProfile(id)))
    await Promise.all(this.retiringDrivers)
    await this.proxyStarting?.catch(() => undefined)
    this.cdpProxyWss?.close()
    await new Promise<void>(resolveClose => {
      if (this.cdpProxyServer === undefined) { resolveClose(); return }
      this.cdpProxyServer.close(() => resolveClose())
    })
    const errors = outcomes.filter(outcome => outcome.status === 'rejected')
    if (errors.length) throw new AggregateError(errors.map(e => e.reason), 'Browser shutdown failed')
  }

  private async launchProfile(profile: BrowserProfileView, fingerprint: BrowserFingerprintConfig): Promise<ManagedChromeInstance> {
    if (profile.scope !== 'temporary') return this.launchChrome(profile, fingerprint, this.resolveUserDataDir(profile))
    // A restart must never reuse another process's cookies, even after an unclean shutdown.
    const parent = join(this.config.profilesRoot, 'temporary')
    await mkdir(parent, { recursive: true, mode: 0o700 })
    const dir = await mkdtemp(join(parent, 'session-'))
    try {
      return await this.launchChrome(profile, fingerprint, dir)
    } catch (error) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      throw error
    }
  }

  private async launchChrome(profile: BrowserProfileView, fingerprint: BrowserFingerprintConfig, userDataDir: string): Promise<ManagedChromeInstance> {
    const exe = detectChromeExecutable(this.config.chromeExecutablePath)
    if (exe === undefined) {
      throw new BrowserProfileError(503, 'chrome-not-installed', 'No Chrome or Chromium executable found on this node; configure HGW_BROWSER_CHROME_PATH')
    }
    if (profile.scope !== 'temporary' && profile.sourceKind === 'managed') {
      mkdirSync(userDataDir, { recursive: true, mode: 0o700 })
      writeFingerprintManifest(userDataDir, fingerprint)
    } else if (profile.sourceKind === 'mounted_host_profile') {
      const lock = detectHostProfileLock(userDataDir)
      if (lock.locked) {
        throw new BrowserProfileError(409, 'host-profile-in-use', lock.detail ?? 'Host Chrome profile is currently locked by another browser process')
      }
    }

    // Run Chrome in modern `--headless=new` so remote Web-streamed browsers never pop up
    // local desktop windows or steal OS focus on macOS/Windows/Linux.
    const childEnv: NodeJS.ProcessEnv = { ...process.env, TZ: fingerprint.timezoneId }
    const headlessFallback = true

    // Record (and for managed profiles, remove) any stale DevToolsActivePort left by an
    // earlier Chrome run so waitForDevToolsUrl never dials a closed port from a prior process.
    const portFilePath = join(userDataDir, 'DevToolsActivePort')
    let stalePortContent: string | undefined
    let stalePortMtimeMs = 0
    if (existsSync(portFilePath)) {
      if (profile.sourceKind === 'managed') {
        try { rmSync(portFilePath, { force: true }) } catch {}
      } else {
        try {
          stalePortContent = readFileSync(portFilePath, 'utf8')
          stalePortMtimeMs = statSync(portFilePath).mtimeMs
        } catch {}
      }
    }

    const args = buildChromeLaunchArgs({
      userDataDir,
      ...(profile.hostProfileDirectory ? { profileDirectory: profile.hostProfileDirectory } : {}),
      fingerprint,
      headlessFallback,
    })

    if (profile.scope === 'temporary') args.unshift('--incognito', '--disable-sync', '--disable-background-networking')
    const child = spawn(exe, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    let cdp: WebSocket | undefined
    try {
      const rawWsUrl = await this.waitForDevToolsUrl(
        child,
        userDataDir,
        this.config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
        stalePortContent,
        stalePortMtimeMs,
      )
      const rawPort = Number(new URL(rawWsUrl).port)
      cdp = new WebSocket(rawWsUrl, { perMessageDeflate: false })
      await once(cdp, 'open')

      const instance: ManagedChromeInstance = {
        temporary: profile.scope === 'temporary',
        profileId: profile.id,
        userDataDir,
        sourceKind: profile.sourceKind,
        child,
        rawWsUrl,
        rawPort,
        cdp,
        pending: new Map(),
        nextId: 1,
        fingerprint,
        policy: profile.policy,
        activeTargetId: undefined,
        initializing: new Set(),
        sessionsByTarget: new Map(),
        targetsBySession: new Map(),
        windows: new Map(),
        nextTab: 1,
        acting: false,
        lastAuditedUrlByFrame: new Map(),
        frameListeners: new Set(),
        tabListeners: new Set(),
        noticeListeners: new Set(),
        screencastSessionId: undefined,
        closing: false,
      }

      cdp.on('message', (raw) => { this.handleCdpMessage(instance, raw.toString()) })
      cdp.on('close', () => {
        if (!instance.closing) {
          instance.closing = true
          if (this.instances.get(profile.id) === instance) {
            void this.stopProfile(profile.id).catch(error => console.warn('[browser-profiles] Chrome cleanup failed', error))
          }
          for (const l of instance.noticeListeners) l({ kind: 'closed', message: '浏览器进程已退出' })
        }
      })
      child.once('exit', () => {
        if (!instance.closing) {
          instance.closing = true
          if (this.instances.get(profile.id) === instance) {
            void this.stopProfile(profile.id).catch(error => console.warn('[browser-profiles] Chrome cleanup failed', error))
          }
        }
      })

      const restricted = profile.activeLease?.holderKind !== 'admin_maintenance'
        && (profile.policy.urlPolicyMode === 'allowlist' || profile.policy.deniedUrlPatterns.length > 0)
      await this.sendCdp(instance, 'Target.setDiscoverTargets', { discover: true })
      await this.sendCdp(instance, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: restricted, flatten: true })
      const targets = await this.sendCdp(instance, 'Target.getTargets', {}) as { targetInfos: { targetId: string; type: string; url: string; title: string }[] }
      for (const info of targets.targetInfos) {
        if (info.type !== 'page') continue
        if (!instance.sessionsByTarget.has(info.targetId)) {
          const attached = await this.sendCdp(instance, 'Target.attachToTarget', { targetId: info.targetId, flatten: true }) as { sessionId: string }
          await this.initializePageSession(instance, attached.sessionId, info.targetId, info.title, info.url, false)
        }
      }

      await Promise.all(instance.initializing)
      if (this.disposed || this.stopping.has(profile.id) || instance.closing) {
        throw new BrowserProfileError(409, 'browser-stopping', 'Launch cancelled during shutdown')
      }
      this.instances.set(profile.id, instance)
      return instance
    } catch (error) {
      try { cdp?.terminate() } catch {}
      await this.terminateChild(child)
      throw error
    }
  }

  private async initializePageSession(
    instance: ManagedChromeInstance,
    sessionId: string,
    targetId: string,
    title: string,
    url: string,
    waitingForDebugger: boolean,
    focusNewTarget = false,
    openerId?: string,
  ): Promise<void> {
    instance.sessionsByTarget.set(targetId, sessionId)
    const info = { targetId, title, url, tabId: 't' + instance.nextTab++, window: 1 }
    instance.targetsBySession.set(sessionId, info)
    if (instance.activeTargetId === undefined || focusNewTarget) instance.activeTargetId = targetId

    const fp = instance.fingerprint
    const liveCtx = this.callbacks.getLiveLeaseContext(instance.profileId)
    const isAdminMaintenance = liveCtx?.holderKind === 'admin_maintenance'
    const hasUrlPolicyRules = instance.policy.urlPolicyMode === 'allowlist' || instance.policy.deniedUrlPatterns.length > 0

    // Purified L1 chromium_lite: NEVER forge contradictory Sec-CH-UA GREASE brands
    // (`Emulation.setUserAgentOverride`) or hardwareConcurrency overrides via CDP.
    // Only apply authentic timezone/locale overrides and attach `Fetch.enable` when
    // non-admin URL policy enforcement actually has active rules.
    await Promise.all([
      this.sendCdp(instance, 'Browser.getWindowForTarget', { targetId }).then(result => {
        const { windowId } = result as { windowId: number }
        info.window = instance.windows.get(windowId) ?? instance.windows.size + 1
        instance.windows.set(windowId, info.window)
      }),
      this.sendCdp(instance, 'Page.enable', {}, sessionId),
      this.sendCdp(instance, 'Emulation.setTimezoneOverride', { timezoneId: fp.timezoneId }, sessionId),
      this.sendCdp(instance, 'Emulation.setLocaleOverride', { locale: fp.locale }, sessionId).catch((error: unknown) => {
        // A popup can share its opener's renderer and the locale already set there.
        if (!openerId || !instance.sessionsByTarget.has(openerId) || !(error instanceof Error)
          || error.message !== 'Another locale override is already in effect') throw error
      }),
      ...(!isAdminMaintenance && hasUrlPolicyRules
        ? [this.sendCdp(instance, 'Fetch.enable', {
            patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }],
          }, sessionId)]
        : []),
    ])

    if (waitingForDebugger) {
      await this.sendCdp(instance, 'Runtime.runIfWaitingForDebugger', {}, sessionId)
    }
    if (focusNewTarget) {
      await this.sendCdp(instance, 'Target.activateTarget', { targetId }).catch(() => {})
      await this.ensureScreencast(instance).catch(() => {})
    }
    this.emitTabs(instance)
  }

  private handleCdpMessage(instance: ManagedChromeInstance, raw: string): void {
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { message?: string } }
    try { msg = JSON.parse(raw) } catch { return }

    if (typeof msg.id === 'number') {
      const pending = instance.pending.get(msg.id)
      if (pending !== undefined) {
        instance.pending.delete(msg.id)
        clearTimeout(pending.timer)
        if (msg.error !== undefined) pending.reject(new Error(msg.error.message ?? 'CDP error'))
        else pending.resolve(msg.result)
      }
      return
    }

    const method = msg.method
    const params = msg.params ?? {}
    const sid = msg.sessionId

    if (method === 'Target.attachedToTarget') {
      const targetInfo = params.targetInfo as { targetId?: string; type?: string; title?: string; url?: string; openerId?: string } | undefined
      const attachedSid = params.sessionId as string | undefined
      if (attachedSid && targetInfo?.targetId && targetInfo.type === 'page') {
        const ready = this.initializePageSession(
          instance,
          attachedSid,
          targetInfo.targetId,
          targetInfo.title ?? '',
          targetInfo.url ?? 'about:blank',
          params.waitingForDebugger === true,
          this.callbacks.getLiveLeaseContext(instance.profileId)?.controlOwner !== 'agent',
          targetInfo.openerId,
        ).catch(() => {
          // A closed tab needs no policy. A live tab must never resume unprotected.
          if (!instance.closing && instance.targetsBySession.has(attachedSid)) {
            instance.closing = true
            if (this.instances.get(instance.profileId) === instance) {
              void this.stopProfile(instance.profileId).catch(error => console.warn('[browser-profiles] page cleanup failed', error))
            }
          }
        }).finally(() => instance.initializing.delete(ready))
        instance.initializing.add(ready)
      } else if (attachedSid && params.waitingForDebugger === true) {
        // Immediately resume cross-origin iframes (OOPIFs), Web Workers, and Service Workers
        // so embedded login/OAuth/verification widgets never stall paused at attach.
        void this.sendCdp(instance, 'Runtime.runIfWaitingForDebugger', {}, attachedSid).catch(() => {})
      }
      return
    }

    if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo as { targetId?: string; type?: string; title?: string; url?: string } | undefined
      if (info?.targetId && info.type === 'page') {
        const targetSid = instance.sessionsByTarget.get(info.targetId)
        if (targetSid) {
          const tab = instance.targetsBySession.get(targetSid)!
          tab.title = info.title ?? ''
          tab.url = info.url ?? ''
          this.emitTabs(instance)
        }
      }
      return
    }

    if (method === 'Target.detachedFromTarget') {
      const detachedSid = params.sessionId as string | undefined
      if (detachedSid) {
        const entry = instance.targetsBySession.get(detachedSid)
        instance.targetsBySession.delete(detachedSid)
        if (entry) {
          instance.sessionsByTarget.delete(entry.targetId)
          if (instance.activeTargetId === entry.targetId) {
            instance.activeTargetId = [...instance.sessionsByTarget.keys()][0]
            void this.ensureScreencast(instance).catch(() => {})
          }
        }
        this.emitTabs(instance)
      }
      return
    }

    if (method === 'Fetch.requestPaused' && sid) {
      const requestId = params.requestId as string | undefined
      const request = params.request as { url?: string } | undefined
      if (!requestId || !request?.url) return
      const ctx = this.callbacks.getLiveLeaseContext(instance.profileId)
      const mode = ctx?.holderKind === 'admin_maintenance' ? 'admin_maintenance' : 'normal'
      const verdict = evaluateBrowserUrlPolicy(request.url, instance.policy, mode)
      if (!verdict.allowed) {
        const html = blockedPageHtml(request.url, verdict.reason, verdict.matchedRule)
        void this.sendCdp(instance, 'Fetch.fulfillRequest', {
          requestId,
          responseCode: 403,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(html, 'utf8').toString('base64'),
        }, sid).catch(() => {})
        this.callbacks.onAudit({
          profileId: instance.profileId,
          actorUserId: ctx?.actorUserId ?? null,
          runtimeId: ctx?.runtimeId ?? null,
          sessionId: ctx?.rootSessionId ?? null,
          leaseId: ctx?.leaseId ?? null,
          actorMode: ctx?.holderKind === 'admin_maintenance' ? 'admin_maintenance' : (ctx?.controlOwner ?? 'system'),
          eventType: verdict.reason === 'devtools-blocked' ? 'devtools.blocked' : 'navigation.blocked',
          targetDomain: verdict.domain,
          targetPath: verdict.path,
          detail: { reason: verdict.reason, matchedRule: verdict.matchedRule ?? null },
        })
        for (const l of instance.noticeListeners) {
          l({ kind: 'blocked', message: `策略拦截：不允许访问 ${request.url} (${verdict.reason})`, url: request.url })
        }
      } else {
        void this.sendCdp(instance, 'Fetch.continueRequest', { requestId }, sid).catch(() => {})
      }
      return
    }

    if (method === 'Page.loadEventFired' && sid) {
      // Chrome sometimes emits only the provisional URL as the title during navigation.
      const tab = instance.targetsBySession.get(sid)
      if (!tab || pageTitle(tab)) return
      const previous = tab.title
      void this.sendCdp(instance, 'Target.getTargetInfo', { targetId: tab.targetId }).then(result => {
        const { targetInfo } = result as { targetInfo: { url: string; title: string } }
        if (instance.targetsBySession.get(sid) !== tab || tab.url !== targetInfo.url
          || tab.title !== previous || previous === targetInfo.title) return
        tab.title = targetInfo.title
        this.emitTabs(instance)
      }, () => { /* An already closed tab needs no title refresh. */ })
      return
    }

    if (method === 'Page.frameNavigated' && sid) {
      const frame = params.frame as { id?: string; parentId?: string; url?: string } | undefined
      if (!frame?.id || frame.parentId !== undefined || !frame.url) return
      const prev = instance.lastAuditedUrlByFrame.get(frame.id)
      if (prev === frame.url) return
      instance.lastAuditedUrlByFrame.set(frame.id, frame.url)
      const entry = instance.targetsBySession.get(sid)
      if (entry) {
        if (entry.url !== frame.url) entry.title = ''
        entry.url = frame.url
        this.emitTabs(instance)
      }
      if (/^https?:/iu.test(frame.url)) {
        try {
          const parsed = new URL(frame.url)
          const ctx = this.callbacks.getLiveLeaseContext(instance.profileId)
          this.callbacks.onAudit({
            profileId: instance.profileId,
            actorUserId: ctx?.actorUserId ?? null,
            runtimeId: ctx?.runtimeId ?? null,
            sessionId: ctx?.rootSessionId ?? null,
            leaseId: ctx?.leaseId ?? null,
            actorMode: ctx?.holderKind === 'admin_maintenance' ? 'admin_maintenance' : (ctx?.controlOwner ?? 'system'),
            eventType: 'navigation.allowed',
            targetDomain: parsed.hostname.toLowerCase(),
            targetPath: parsed.pathname.slice(0, 1024),
          })
        } catch {}
      }
      return
    }

    if (method === 'Page.screencastFrame' && sid) {
      const data = params.data as string | undefined
      const frameAckId = params.sessionId as number | undefined
      const meta = params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined
      if (data && typeof frameAckId === 'number') {
        void this.sendCdp(instance, 'Page.screencastFrameAck', { sessionId: frameAckId }, sid).catch(() => {})
        const target = instance.targetsBySession.get(sid)
        if (target && target.targetId === instance.activeTargetId) {
          const frameObj: ManagedBrowserFrame = {
            targetId: target.targetId,
            data,
            width: meta?.deviceWidth ?? instance.fingerprint.viewport.width,
            height: meta?.deviceHeight ?? instance.fingerprint.viewport.height,
            sessionId: sid,
            frameAckId,
          }
          if (instance.frameListeners.size > 0) instance.latestFrame = frameObj
          for (const listener of instance.frameListeners) listener(frameObj)
        }
      }
    }
  }

  private async ensureScreencast(instance: ManagedChromeInstance): Promise<void> {
    if (instance.frameListeners.size === 0 || !instance.activeTargetId) return
    const nextSid = instance.sessionsByTarget.get(instance.activeTargetId)
    if (!nextSid) return
    if (instance.screencastSessionId === nextSid) return
    delete instance.latestFrame
    if (instance.screencastSessionId !== undefined) {
      await this.sendCdp(instance, 'Page.stopScreencast', {}, instance.screencastSessionId).catch(() => {})
    }
    instance.screencastSessionId = nextSid
    await this.sendCdp(instance, 'Page.startScreencast', {
      format: 'jpeg',
      quality: 78,
      maxWidth: Math.min(instance.fingerprint.viewport.width, 1440),
      maxHeight: Math.min(instance.fingerprint.viewport.height, 960),
      everyNthFrame: 1,
    }, nextSid)
  }

  private emitTabs(instance: ManagedChromeInstance): void {
    const tabs = this.listTabs(instance)
    for (const listener of instance.tabListeners) listener(tabs)
  }

  private sendCdp(instance: ManagedChromeInstance, method: string, params: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    return new Promise((resolvePromise, rejectPromise) => {
      if (instance.cdp.readyState !== WebSocket.OPEN) {
        rejectPromise(new Error('Browser CDP connection is closed'))
        return
      }
      const id = instance.nextId++
      const timer = setTimeout(() => {
        instance.pending.delete(id)
        rejectPromise(new Error(`CDP request ${method} timed out`))
      }, CDP_REQUEST_TIMEOUT_MS).unref()
      instance.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
      const payload: Record<string, unknown> = { id, method, params }
      if (sessionId !== undefined) payload.sessionId = sessionId
      instance.cdp.send(JSON.stringify(payload), (err) => {
        if (err) {
          instance.pending.delete(id)
          clearTimeout(timer)
          rejectPromise(err)
        }
      })
    })
  }

  private waitForDevToolsUrl(
    child: ChildProcess,
    userDataDir: string,
    timeoutMs: number,
    stalePortContent?: string,
    stalePortMtimeMs = 0,
  ): Promise<string> {
    return new Promise((resolveUrl, rejectUrl) => {
      let settled = false
      let stderrBuf = ''
      const finish = (err?: Error, url?: string) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearInterval(poll)
        if (err) rejectUrl(err)
        else resolveUrl(url!)
      }
      const timer = setTimeout(() => {
        finish(new BrowserProfileError(504, 'chrome-startup-timeout', `Chrome failed to expose CDP within ${timeoutMs}ms`))
      }, timeoutMs).unref()

      child.stderr?.on('data', (chunk: Buffer) => {
        if (settled) return
        stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-4096)
        const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/u.exec(stderrBuf)
        if (m?.[1]) finish(undefined, m[1])
      })
      child.once('error', () => { finish(new BrowserProfileError(500, 'chrome-spawn-failed', 'Unable to start Chrome')) })
      child.once('exit', (code) => {
        finish(new BrowserProfileError(500, 'chrome-exited-early', `Chrome exited (${String(code)}) before CDP ready`))
      })

      const poll = setInterval(() => {
        const portFile = join(userDataDir, 'DevToolsActivePort')
        if (!existsSync(portFile)) return
        try {
          const stat = statSync(portFile)
          const raw = readFileSync(portFile, 'utf8')
          if (stalePortContent !== undefined && raw === stalePortContent && stat.mtimeMs <= stalePortMtimeMs) return
          const lines = raw.trim().split(/\r?\n/u)
          if (lines.length >= 2 && /^\d+$/u.test(lines[0]!) && lines[1]!.startsWith('/devtools/browser/')) {
            finish(undefined, `ws://127.0.0.1:${lines[0]!}${lines[1]!}`)
          }
        } catch {}
      }, 150).unref()
    })
  }

  private waitChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return Promise.resolve()
    return new Promise((resolveExit) => {
      const timer = setTimeout(() => { child.off('exit', onExit); resolveExit() }, timeoutMs).unref()
      const onExit = () => { clearTimeout(timer); resolveExit() }
      child.once('exit', onExit)
    })
  }

  private async terminateChild(child: ChildProcess): Promise<void> {
    const exited = () => child.pid === undefined || child.exitCode !== null || child.signalCode !== null
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (exited()) return
      child.kill(signal)
      await this.waitChildExit(child, 2_000)
    }
    if (!exited()) throw new BrowserProfileError(503, 'browser-stop-timeout', 'Browser process has not exited')
  }

  private async ensureCdpProxyServer(): Promise<number> {
    if (this.disposed) throw new BrowserProfileError(503, 'daemon-disposed', 'Browser daemon is shutting down')
    if (this.cdpProxyPort !== undefined) return this.cdpProxyPort
    return this.proxyStarting ??= this.openCdpProxy().finally(() => { this.proxyStarting = undefined })
  }

  private async openCdpProxy(): Promise<number> {
    const server = createServer((req, res) => { void this.handleCdpProxyHttp(req, res) })
    const wss = new WebSocketServer({ noServer: true })
    server.on('upgrade', (req, socket, head) => {
      void this.handleCdpProxyUpgrade(wss, req, socket, head)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    if (addr === null || typeof addr === 'string') throw new Error('Failed to bind Filtered CDP Proxy')
    this.cdpProxyServer = server
    this.cdpProxyWss = wss
    this.cdpProxyPort = addr.port
    return addr.port
  }

  private async handleCdpProxyHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const m = /^\/cdp\/([A-Za-z0-9_-]+)(\/.*)?$/u.exec(url.pathname)
    const lease = m?.[1] ? this.cdpProxyLeases.get(m[1]) : undefined
    const inst = lease ? this.instances.get(lease.profileId) : undefined
    if (!lease || !inst || !this.isLeaseValidForAgent(lease)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end('{"error":"cdp-proxy-forbidden"}')
      return
    }
    const subpath = m?.[2] || '/json/version'
    if (subpath === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        Browser: `Chrome/${inst.fingerprint.chromeFullVersion}`,
        'Protocol-Version': '1.3',
        'User-Agent': inst.fingerprint.userAgent,
        webSocketDebuggerUrl: `ws://127.0.0.1:${this.cdpProxyPort}/cdp/${lease.token}/browser`,
      }))
      return
    }
    if (subpath === '/json/list' || subpath === '/json') {
      const tabs = this.listTabs(inst).map(t => ({
        id: t.targetId,
        type: 'page',
        title: t.title,
        url: t.url,
        webSocketDebuggerUrl: `ws://127.0.0.1:${this.cdpProxyPort}/cdp/${lease.token}/page/${t.targetId}`,
      }))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(tabs))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{"error":"not-found"}')
  }

  private async handleCdpProxyUpgrade(
    wss: WebSocketServer,
    req: IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const m = /^\/cdp\/([A-Za-z0-9_-]+)\/(browser|page\/[A-Za-z0-9_-]+)$/u.exec(url.pathname)
    const lease = m?.[1] ? this.cdpProxyLeases.get(m[1]) : undefined
    const inst = lease ? this.instances.get(lease.profileId) : undefined
    if (!lease || !inst || !this.isLeaseValidForAgent(lease)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const targetPath = m?.[2] === 'browser'
      ? new URL(inst.rawWsUrl).pathname
      : `/devtools/${m![2]}`
    const upstreamUrl = `ws://127.0.0.1:${inst.rawPort}${targetPath}`

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      const upstream = new WebSocket(upstreamUrl, { perMessageDeflate: false })
      const pendingToUpstream: string[] = []
      let profileSet = this.cdpProxySockets.get(lease.profileId)
      if (!profileSet) {
        profileSet = new Set()
        this.cdpProxySockets.set(lease.profileId, profileSet)
      }
      profileSet.add(clientWs)

      const cleanup = () => {
        pendingToUpstream.length = 0
        profileSet?.delete(clientWs)
        try { upstream.close() } catch {}
        try { clientWs.close() } catch {}
      }

      upstream.on('open', () => {
        if (!this.isLeaseValidForAgent(lease)) return cleanup()
        for (const queued of pendingToUpstream.splice(0)) {
          if (upstream.readyState === WebSocket.OPEN) upstream.send(queued)
        }
        upstream.on('message', (data) => {
          if (!this.isLeaseValidForAgent(lease)) return cleanup()
          if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data.toString())
        })
      })
      upstream.on('close', cleanup)
      upstream.on('error', cleanup)
      clientWs.on('close', cleanup)
      clientWs.on('error', cleanup)

      clientWs.on('message', (raw) => {
        let parsed: { id?: number; method?: string; params?: Record<string, unknown> }
        try { parsed = JSON.parse(raw.toString()) } catch { return }
        const live = this.callbacks.getLiveLeaseContext(lease.profileId)
        if (this.cdpProxyLeases.get(lease.token) !== lease || !live || live.leaseId !== lease.leaseId || live.fencing !== lease.fencing) {
          if (typeof parsed.id === 'number') {
            clientWs.send(JSON.stringify({ id: parsed.id, error: { code: -32001, message: 'LEASE_REVOKED: Browser profile lease expired or revoked' } }))
          }
          cleanup()
          return
        }
        if (live.controlOwner !== 'agent') {
          if (typeof parsed.id === 'number') {
            clientWs.send(JSON.stringify({ id: parsed.id, error: { code: -32002, message: 'CONTROL_HANDED_TO_HUMAN: Human operator currently controls the browser; wait for handoff.' } }))
          }
          return
        }
        if (typeof parsed.method === 'string') {
          const verdict = evaluateAgentCdpCommand(parsed.method, parsed.params, inst.policy)
          if (!verdict.allowed) {
            this.callbacks.onAudit({
              profileId: lease.profileId,
              actorUserId: lease.actorUserId,
              runtimeId: lease.runtimeId,
              sessionId: lease.rootSessionId,
              leaseId: lease.leaseId,
              actorMode: 'agent',
              eventType: verdict.code === 'cdp-method-blocked' ? 'cdp.blocked' : 'navigation.blocked',
              detail: { method: parsed.method, detail: verdict.detail },
            })
            if (typeof parsed.id === 'number') {
              clientWs.send(JSON.stringify({ id: parsed.id, error: { code: -32000, message: verdict.detail } }))
            }
            return
          }
        }
        const serialized = raw.toString()
        if (upstream.readyState === WebSocket.OPEN) upstream.send(serialized)
        else if (upstream.readyState === WebSocket.CONNECTING) pendingToUpstream.push(serialized)
      })
    })
  }

  private isLeaseValidForAgent(lease: CdpProxyLease): boolean {
    return this.cdpProxyLeases.get(lease.token) === lease && this.ownsLease(lease, 'agent')
  }
}
