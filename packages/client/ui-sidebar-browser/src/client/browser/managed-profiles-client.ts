/**
 * React-free Account API client for Managed Browser Profiles in the right-sidebar browser.
 * Preserves Gateway scope query selectors (`dshTarget`, `dshRuntime`, `dshNode`) and
 * stays disabled inside external session-share views (`?dshShare=`).
 * @module
 */

import { parseClientSessionKey } from '@deepseek-ai/dsh-client-runtime/client'

/** Browser engine tier selectable for a managed profile. */
export type ManagedBrowserEngineKind = 'chromium_lite' | 'chromium_headed_vnc' | 'camoucat_vnc' | 'fingerprint_chromium_vnc'

/** Honest fingerprint enforcement level reported by the engine. */
export type ManagedFingerprintEnforcementLevel = 'basic_flags' | 'native_headed' | 'cpp_kernel'

/** Classified proxy exit-IP risk tier. */
export type ManagedProxyExitRiskLevel = 'low_isp_or_residential' | 'high_datacenter' | 'unknown'

/** Plaintext persistent browser fingerprint exposed verbatim to the user (proxy password stripped). */
export interface ManagedFingerprintView {
  readonly version: 1
  readonly seed: string
  readonly platform: 'macOS' | 'Windows' | 'Linux'
  readonly platformString: string
  readonly chromeMajorVersion: string
  readonly chromeFullVersion: string
  readonly userAgent: string
  readonly secChUa: string
  readonly secChUaPlatform: string
  readonly secChUaArch: 'arm' | 'x86'
  readonly locale: string
  readonly acceptLanguage: string
  readonly timezoneId: string
  readonly viewport: { readonly width: number; readonly height: number; readonly deviceScaleFactor: number }
  readonly screen: { readonly width: number; readonly height: number; readonly colorDepth: number }
  readonly hardwareConcurrency: number
  readonly deviceMemory: 2 | 4 | 8 | 16 | 32
  readonly webrtcPolicy: 'default' | 'disable_non_proxied_udp'
  readonly proxyServer?: string
  readonly fingerprintSeed?: number
  readonly webglVendor?: string
  readonly webglRenderer?: string
  readonly cpuManufacturer?: 'Apple' | 'Intel' | 'AMD'
  readonly audioSampleRate?: 44100 | 48000
  readonly audioMaxChannelCount?: 2 | 6
  readonly lockedAt: string
  readonly collisionKey: string
  readonly enforcementLevel?: ManagedFingerprintEnforcementLevel
}

/** Partial fingerprint overrides when creating or explicitly editing a personal profile. */
export interface ManagedFingerprintPatch {
  readonly platform?: 'macOS' | 'Windows' | 'Linux'
  readonly chromeMajorVersion?: string
  readonly userAgent?: string
  readonly locale?: string
  readonly acceptLanguage?: string
  readonly timezoneId?: string
  readonly hardwareConcurrency?: number
  readonly deviceMemory?: 2 | 4 | 8 | 16 | 32
  readonly webrtcPolicy?: 'default' | 'disable_non_proxied_udp'
  readonly proxyServer?: string | null
}

/** Active exclusive lease summary returned by `/account/api/browser-profiles`. */
export interface ManagedBrowserLease {
  readonly id: string
  readonly fencing: number
  readonly holderKind: 'session' | 'admin_maintenance'
  readonly actorUsername: string | null
  readonly controlOwner: 'human' | 'agent'
  readonly handoffReason: string | null
}

/** One authorized managed browser profile shown in the right-sidebar switcher. */
export interface ManagedBrowserProfileItem {
  readonly id: string
  readonly scope: 'system' | 'user' | 'temporary'
  readonly sourceKind: 'managed' | 'mounted_host_profile'
  readonly engineKind?: ManagedBrowserEngineKind
  readonly policy?: { readonly disableDevtools: boolean }
  readonly displayName: string
  readonly siteTags: readonly string[]
  readonly notes: string | null
  readonly fingerprint: ManagedFingerprintView
  readonly idleReleaseSeconds: number
  readonly status: 'active' | 'disabled'
  readonly lastExitIp?: string | null
  readonly lastExitCountry?: string | null
  readonly lastExitAsn?: string | null
  readonly lastExitOrg?: string | null
  readonly lastExitRisk?: ManagedProxyExitRiskLevel | null
  readonly activeLease: ManagedBrowserLease | null
  readonly queueDepth: number
  readonly allowAgentUse?: boolean
  readonly callerHoldsLease?: boolean
  readonly callerQueuePosition?: number | null
  readonly callerAgentQueueId?: string
}

/** Result of listing authorized managed browser profiles for the active session. */
export interface ManagedBrowserProfileList {
  readonly items: readonly ManagedBrowserProfileItem[]
  readonly engineAvailable: boolean
  readonly canCreatePersonal: boolean
  readonly temporaryAvailable?: boolean
}

/** Result of attempting to acquire or reuse an exclusive lease on a profile. */
export type ManagedLeaseAcquireResponse =
  | {
    readonly status: 'acquired'
    readonly lease: ManagedBrowserLease
    readonly reused: boolean
    readonly engineKind?: ManagedBrowserEngineKind
    readonly streamMode?: 'screencast' | 'vnc'
    readonly vncBackend?: 'xvfb_native' | 'docker_xvfb' | 'native_headed'
    readonly vncPassword?: string
    readonly vncWsPath?: string
    readonly streamTicket: string
    readonly wsPath: string
  }
  | {
    readonly status: 'queued'
    /** Older Gateways omit ticket ownership. Unmounting then leaves the wait in place. */
    readonly reused?: boolean
    readonly queueId: string
    readonly requestedControl: 'human' | 'agent'
    readonly position: number
    readonly aheadCount: number
    readonly holderUsername: string | null
  }

/**
 * Check whether the current window is an external shared-session view (`?dshShare=`).
 * @returns true when external share isolation is active.
 */
export function isExternalShareView(): boolean {
  if (document.documentElement.dataset.dshShareView === 'true') return true
  return new URLSearchParams(window.location.search).has('dshShare')
}

/**
 * Build the absolute WebSocket URL for a one-time managed browser Screencast path.
 * @param wsPath - Gateway-returned relative WebSocket path and ticket query.
 * @param loc - browser location used to choose `wss:` vs `ws:` and host.
 * @returns absolute `ws://` or `wss://` endpoint URL.
 */
export function buildManagedBrowserWsUrl(
  wsPath: string,
  loc: Pick<Location, 'protocol' | 'host'> = window.location,
): string {
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${loc.host}${wsPath}`
}

/**
 * Format the platform and Chrome build fields of one plaintext fingerprint for display.
 * @param fp - plaintext fingerprint view.
 * @returns formatted platform and Chrome version string.
 */
export function formatFingerprintPlatform(fp: ManagedFingerprintView): string {
  return `${fp.platform} (${fp.platformString} / ${fp.secChUaArch}) · Chrome ${fp.chromeFullVersion}`
}

/**
 * Format the viewport, hardware, and WebRTC fields of one plaintext fingerprint for display.
 * @param fp - plaintext fingerprint view.
 * @returns formatted geometry, hardware, and WebRTC policy string.
 */
export function formatFingerprintGeometry(fp: ManagedFingerprintView): string {
  return `${fp.viewport.width}×${fp.viewport.height}@${fp.viewport.deviceScaleFactor}x`
    + ` · ${fp.hardwareConcurrency}c / ${fp.deviceMemory}GiB · ${fp.webrtcPolicy}`
}

function scopedAccountUrl(pathname: string, sessionKey?: string, list = false): string {
  const params = new URLSearchParams()
  const current = new URLSearchParams(window.location.search)
  for (const key of ['dshTarget', 'dshRuntime', 'dshNode']) {
    const val = current.get(key)
    if (val) params.set(key, val)
  }
  if (sessionKey !== undefined) {
    const address = parseClientSessionKey(sessionKey)
    if (address) {
      const { runtime } = address
      params.set('dshTarget', runtime.kind === 'personal' ? 'personal' : 'project:' + String(runtime.projectId))
      if (runtime.runtimeId) {
        params.set('dshRuntime', runtime.runtimeId)
        params.delete('dshNode')
      }
    }
    if (list) params.set('sessionId', address?.sessionId ?? sessionKey)
  }
  const qs = params.toString()
  return qs ? `${pathname}?${qs}` : pathname
}

async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  const response = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
    headers,
  })
  const text = await response.text()
  let parsed: unknown = undefined
  try { parsed = text ? JSON.parse(text) : undefined } catch { parsed = undefined }
  if (!response.ok) {
    const rec = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined
    const msg = typeof rec?.message === 'string'
      ? rec.message
      : typeof rec?.error === 'string'
        ? rec.error
        : `HTTP ${response.status}`
    throw Object.assign(new Error(msg), { status: response.status })
  }
  return parsed as T
}

/**
 * Fetch managed browser profiles authorized for this session.
 * Returns `null` when unavailable (standalone non-Gateway runtime or external share view).
 * @param sessionId - active conversation session identifier.
 * @param signal - optional request cancellation signal.
 * @returns authorized profile catalog or null when unavailable.
 */
export async function listManagedBrowserProfiles(
  sessionId: string,
  signal?: AbortSignal,
): Promise<ManagedBrowserProfileList | null> {
  if (isExternalShareView()) return null
  try {
    const url = scopedAccountUrl('/account/api/browser-profiles', sessionId, true)
    const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) })
    if (!res.ok) return null
    const data = await res.json() as Partial<ManagedBrowserProfileList>
    if (!Array.isArray(data.items)) return null
    return {
      items: data.items,
      engineAvailable: data.engineAvailable === true,
      canCreatePersonal: data.canCreatePersonal === true,
      temporaryAvailable: data.temporaryAvailable === true,
    }
  } catch {
    return null
  }
}

/**
 * Create a personal managed browser profile in the user's personal environment.
 * @param input - profile metadata and optional explicit plaintext fingerprint overrides.
 * @returns newly persisted personal profile view.
 */
export function createPersonalBrowserProfile(input: {
  readonly displayName: string
  readonly engineKind?: ManagedBrowserEngineKind
  readonly disableDevtools?: boolean
  readonly siteTags?: readonly string[]
  readonly notes?: string | null
  readonly fingerprint?: ManagedFingerprintPatch
  readonly idleReleaseSeconds?: number
}): Promise<{ readonly profile: ManagedBrowserProfileItem }> {
  return fetchJson(scopedAccountUrl('/account/api/browser-profiles/personal'), {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

/**
 * Update a personal browser profile's metadata or explicit plaintext fingerprint.
 * @param profileId - personal browser profile UUID.
 * @param patch - fields to update without drifting untouched fingerprint properties.
 * @returns updated personal profile view.
 */
export function updatePersonalBrowserProfile(
  profileId: string,
  patch: {
    readonly displayName?: string
    readonly disableDevtools?: boolean
    readonly siteTags?: readonly string[]
    readonly notes?: string | null
    readonly fingerprint?: ManagedFingerprintPatch
    readonly idleReleaseSeconds?: number
  },
): Promise<{ readonly profile: ManagedBrowserProfileItem }> {
  return fetchJson(scopedAccountUrl(`/account/api/browser-profiles/personal/${encodeURIComponent(profileId)}`), {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
}

/**
 * Reset a personal browser profile's cookies/storage while preserving its fixed fingerprint.
 * @param profileId - personal browser profile UUID.
 * @returns reset status and refreshed profile view.
 */
export function resetPersonalBrowserProfile(
  profileId: string,
): Promise<{ readonly reset: boolean; readonly profile: ManagedBrowserProfileItem | null }> {
  return fetchJson(scopedAccountUrl(`/account/api/browser-profiles/personal/${encodeURIComponent(profileId)}/reset`), {
    method: 'POST',
    body: '{}',
  })
}

/**
 * Delete a personal managed browser profile.
 * @param profileId - personal browser profile UUID.
 * @returns deletion acknowledgement.
 */
export function deletePersonalBrowserProfile(profileId: string): Promise<{ readonly deleted: boolean }> {
  return fetchJson(scopedAccountUrl(`/account/api/browser-profiles/personal/${encodeURIComponent(profileId)}`), {
    method: 'DELETE',
  })
}

// Account routes select the Runtime separately. Host tools and the sidebar must send the same durable Session ID.
function postSession<T>(path: string, sessionKey: string, payload: object): Promise<T> {
  const sessionId = parseClientSessionKey(sessionKey)?.sessionId ?? sessionKey
  return fetchJson(scopedAccountUrl(path, sessionKey), {
    method: 'POST',
    body: JSON.stringify({ sessionId, ...payload }),
  })
}

/**
 * Acquire or reuse the exclusive lease for one profile and obtain a one-time Screencast WS path.
 * @param profileId - target profile UUID or `temporary` for this session.
 * @param sessionId - active conversation session identifier.
 * @param controlOwner - requested initial control owner.
 * @param queueId - refresh only this live wait, without joining a replacement queue.
 * @param leaseId - reconnect only the lease displayed by this viewer, without acquiring a new one.
 * @returns acquired lease with one-time WS stream path or FIFO queue position.
 */
export function acquireManagedBrowserLease(
  profileId: string,
  sessionId: string,
  controlOwner: 'human' | 'agent' = 'human',
  queueId?: string,
  leaseId?: string,
): Promise<ManagedLeaseAcquireResponse> {
  return postSession(`/account/api/browser-profiles/${encodeURIComponent(profileId)}/lease/acquire`, sessionId, { controlOwner, queueId, leaseId })
}

/**
 * Hand off control between human and Agent on an already-held lease.
 * @param profileId - target profile UUID or `temporary` for this session.
 * @param sessionId - active conversation session identifier.
 * @param controlOwner - next active controller.
 * @param reason - optional handoff explanation.
 * @param leaseId - Only change control of the lease displayed by this window.
 * @returns updated exclusive lease view.
 */
export function handoffManagedBrowserLease(
  profileId: string,
  sessionId: string,
  controlOwner: 'human' | 'agent',
  reason?: string,
  leaseId?: string,
): Promise<{ readonly lease: ManagedBrowserLease }> {
  return postSession(`/account/api/browser-profiles/${encodeURIComponent(profileId)}/lease/handoff`, sessionId, { controlOwner, leaseId, ...(reason ? { reason } : {}) })
}

/**
 * Release the caller's active lease on a managed browser profile.
 * @param profileId - target profile UUID or `temporary` for this session.
 * @param sessionId - active conversation session identifier.
 * @param leaseId - The lease shown in this window. Omit only when releasing by session.
 * @returns released lease ID or null if not held.
 */
export function releaseManagedBrowserLease(
  profileId: string,
  sessionId: string,
  leaseId?: string,
): Promise<{ readonly releasedLeaseId: string | null }> {
  return postSession(`/account/api/browser-profiles/${encodeURIComponent(profileId)}/lease/release`, sessionId, { leaseId })
}

/**
 * Leave the wait queue for a managed browser profile.
 * @param profileId - target profile UUID or `temporary` for this session.
 * @param sessionId - active conversation session identifier.
 * @param queueId - Limit cancellation to this waiting entry when supplied.
 * @returns Whether cancellation succeeded and, on promotion, the active lease of this caller's exact ticket.
 */
export function cancelManagedBrowserQueue(
  profileId: string,
  sessionId: string,
  queueId?: string,
): Promise<{ readonly cancelled: boolean; readonly promoted: boolean; readonly promotedLeaseId?: string }> {
  return postSession(`/account/api/browser-profiles/${encodeURIComponent(profileId)}/queue/cancel`, sessionId, { queueId })
}
