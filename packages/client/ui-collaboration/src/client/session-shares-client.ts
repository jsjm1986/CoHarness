/**
 * Client-side state and HTTP transport for time-bounded external session sharing:
 * per-session active indicators, sharer management, incoming shares, and the
 * isolated external share view (`?dshShare=...`).
 */
import {
  addressRuntimeUrl,
  parseClientSessionKey,
  type SessionId,
  type SessionRuntimeTarget,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { UserSummary } from './collaboration-client.ts'
import type { CollaborationKey } from './locales.ts'

/** Audience kind for one time-bounded session share. */
export type SessionShareAudience = 'guest' | 'user'
/** Effective permission tier for one time-bounded session share. */
export type SessionShareMode = 'ro' | 'rw'

/** Organization-wide governance policy returned by Gateway. */
export interface SessionSharePolicy {
  readonly enabled: boolean
  readonly allowGuestLinks: boolean
  readonly allowPersonalShares: boolean
  readonly allowRwShares: boolean
  readonly maxTtlSeconds: number
  readonly defaultTtlSeconds: number
  readonly updatedAt?: string
}

/** Compact per-session share indicator record for sidebar rows and headers. */
export interface SessionShareSummaryEntry {
  readonly canRevokeAll: boolean
  readonly count: number
  readonly mode: SessionShareMode
  readonly soonestExpiresAt: string
  readonly latestExpiresAt: string
  readonly hasGuest: boolean
  readonly hasNamedUser: boolean
}

/** Detailed share grant record returned for sharer management and incoming inbox. */
export interface SessionShareView {
  readonly id: string
  readonly runtimeId: string
  readonly runtimeKind: 'user' | 'project'
  readonly nodeId: string
  readonly nodeName: string
  readonly projectId?: number
  readonly projectName?: string
  readonly sessionId: string
  readonly sessionTitle?: string
  readonly sharerUserId: number
  readonly sharerUsername: string
  readonly sharerDisplayName: string
  readonly audience: SessionShareAudience
  readonly targetUserId?: number
  readonly targetUsername?: string
  readonly targetDisplayName?: string
  readonly mode: SessionShareMode
  readonly tokenPrefix: string
  readonly hasPasscode: boolean
  readonly label?: string
  readonly expiresAt: string
  readonly createdAt: string
  readonly revokedAt?: string
  readonly revokeReason?: string
  readonly lastAccessedAt?: string
  readonly accessCount: number
  readonly lastAccessorLabel?: string
  readonly canRevoke?: boolean
  readonly active: boolean
}

/** One-time creation receipt carrying the redemption path and raw secret token. */
export interface SessionShareCreatedView {
  readonly share: SessionShareView
  readonly token: string
  readonly sharePath: string
}

/** Active external share view context returned by `/share/api/context`. */
export interface ExternalShareContext {
  readonly shareId: string
  readonly sessionId: SessionId
  readonly sessionTitle?: string
  readonly label?: string
  readonly mode: SessionShareMode
  readonly audience: SessionShareAudience
  readonly expiresAt: string
  readonly sharerDisplayName: string
  readonly actorDisplayName: string
  readonly actorUserId?: number
  readonly runtimeId: NonNullable<SessionRuntimeTarget['runtimeId']>
  readonly nodeId: NonNullable<SessionRuntimeTarget['nodeId']>
  readonly nodeName: string
  readonly runtimeKind: 'user' | 'project'
  readonly projectId?: number
  readonly projectName?: string
}

/** Input payload submitted when creating a time-bounded session share. */
export interface CreateSessionSharePayload {
  readonly sessionId: string
  readonly sessionTitle?: string
  readonly audience: SessionShareAudience
  readonly targetUserId?: number
  readonly mode: SessionShareMode
  readonly ttlSeconds: number
  readonly passcode?: string
  readonly label?: string
}

/** Transient app-wide toast shown in `shell.overlay` after share mutations. */
export interface SessionShareToast {
  readonly id: number
  readonly tone: 'success' | 'error'
  readonly text: string
}

/** Target Session opened inside the `shell.overlay` share management dialog. */
export interface SessionShareDialogTarget {
  readonly sessionId: SessionId
  readonly title: string
}

/** Immutable snapshot published by {@link SessionSharesClient}. */
export interface SessionSharesSnapshot {
  readonly isShareView: boolean
  readonly denial?: 'revoked' | 'viewer-disabled' | 'expired'
  readonly shareViewStatus: 'idle' | 'loading' | 'active' | 'expired' | 'error'
  readonly shareContext?: ExternalShareContext
  readonly policy?: SessionSharePolicy
  readonly summaryLoaded: boolean
  readonly summaryBySession: Readonly<Record<string, SessionShareSummaryEntry>>
  readonly incomingShares: readonly SessionShareView[]
  readonly incomingLoaded: boolean
  readonly dialogTarget: SessionShareDialogTarget | null
  readonly toast: SessionShareToast | null
  readonly now: number
}

/** Authorizations visible to this caller and the actions permitted in this session. */
export interface SessionShareListing {
  readonly policy: SessionSharePolicy
  readonly items: SessionShareView[]
  readonly canCreate: boolean
}

/** Transport seam backing {@link SessionSharesClient}. */
export interface SessionSharesTransport {
  readonly shareId: string | null
  readonly loadSummary: (
    signal: AbortSignal,
  ) => Promise<{ policy: SessionSharePolicy; sessions: Record<string, SessionShareSummaryEntry> } | null>
  readonly loadIncoming: (signal: AbortSignal) => Promise<readonly SessionShareView[] | null>
  readonly loadForSession: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<SessionShareListing>
  readonly createShare: (input: CreateSessionSharePayload) => Promise<SessionShareCreatedView>
  readonly revokeAll: (sessionId: string) => Promise<number>
  readonly revokeShare: (shareId: string) => Promise<SessionShareView>
  readonly listUsers: () => Promise<readonly UserSummary[]>
  readonly loadShareContext: (
    signal: AbortSignal,
  ) => Promise<{ status: 'active'; context: ExternalShareContext } | { status: 'expired' | 'error'; denial?: 'revoked' | 'viewer-disabled' | 'expired' }>
  readonly leaveShare: () => Promise<void>
  readonly redirectHome: () => void
}

/** Structured HTTP failure raised by share API calls. */
export class SessionShareRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message ?? code)
    this.name = 'SessionShareRequestError'
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function parsePolicy(value: unknown): SessionSharePolicy | undefined {
  const obj = record(value)
  if (obj === undefined || typeof obj.enabled !== 'boolean'
    || typeof obj.allowGuestLinks !== 'boolean'
    || typeof obj.allowPersonalShares !== 'boolean'
    || typeof obj.allowRwShares !== 'boolean'
    || typeof obj.maxTtlSeconds !== 'number'
    || typeof obj.defaultTtlSeconds !== 'number') return undefined
  return {
    enabled: obj.enabled,
    allowGuestLinks: obj.allowGuestLinks,
    allowPersonalShares: obj.allowPersonalShares,
    allowRwShares: obj.allowRwShares,
    maxTtlSeconds: obj.maxTtlSeconds,
    defaultTtlSeconds: obj.defaultTtlSeconds,
    ...(typeof obj.updatedAt === 'string' ? { updatedAt: obj.updatedAt } : {}),
  }
}

function parseSummaryEntry(value: unknown): SessionShareSummaryEntry | undefined {
  const obj = record(value)
  if (obj === undefined || typeof obj.count !== 'number'
    || (obj.mode !== 'ro' && obj.mode !== 'rw')
    || typeof obj.soonestExpiresAt !== 'string'
    || typeof obj.latestExpiresAt !== 'string'
    || typeof obj.hasGuest !== 'boolean'
    || typeof obj.hasNamedUser !== 'boolean') return undefined
  return {
    canRevokeAll: obj.canRevokeAll === true,
    count: obj.count,
    mode: obj.mode,
    soonestExpiresAt: obj.soonestExpiresAt,
    latestExpiresAt: obj.latestExpiresAt,
    hasGuest: obj.hasGuest,
    hasNamedUser: obj.hasNamedUser,
  }
}

function parseSessionShareView(value: unknown): SessionShareView | undefined {
  const obj = record(value)
  if (obj === undefined
    || typeof obj.id !== 'string'
    || typeof obj.runtimeId !== 'string'
    || (obj.runtimeKind !== 'user' && obj.runtimeKind !== 'project')
    || typeof obj.nodeId !== 'string'
    || typeof obj.nodeName !== 'string'
    || typeof obj.sessionId !== 'string'
    || typeof obj.sharerUserId !== 'number'
    || typeof obj.sharerUsername !== 'string'
    || typeof obj.sharerDisplayName !== 'string'
    || (obj.audience !== 'guest' && obj.audience !== 'user')
    || (obj.mode !== 'ro' && obj.mode !== 'rw')
    || typeof obj.tokenPrefix !== 'string'
    || typeof obj.hasPasscode !== 'boolean'
    || typeof obj.expiresAt !== 'string'
    || typeof obj.createdAt !== 'string'
    || typeof obj.accessCount !== 'number'
    || typeof obj.active !== 'boolean') return undefined
  return {
    id: obj.id,
    runtimeId: obj.runtimeId,
    runtimeKind: obj.runtimeKind,
    nodeId: obj.nodeId,
    nodeName: obj.nodeName,
    ...(typeof obj.projectId === 'number' ? { projectId: obj.projectId } : {}),
    ...(typeof obj.projectName === 'string' ? { projectName: obj.projectName } : {}),
    sessionId: obj.sessionId,
    ...(typeof obj.sessionTitle === 'string' ? { sessionTitle: obj.sessionTitle } : {}),
    sharerUserId: obj.sharerUserId,
    sharerUsername: obj.sharerUsername,
    sharerDisplayName: obj.sharerDisplayName,
    audience: obj.audience,
    ...(typeof obj.targetUserId === 'number' ? { targetUserId: obj.targetUserId } : {}),
    ...(typeof obj.targetUsername === 'string' ? { targetUsername: obj.targetUsername } : {}),
    ...(typeof obj.targetDisplayName === 'string' ? { targetDisplayName: obj.targetDisplayName } : {}),
    mode: obj.mode,
    tokenPrefix: obj.tokenPrefix,
    hasPasscode: obj.hasPasscode,
    ...(typeof obj.label === 'string' ? { label: obj.label } : {}),
    expiresAt: obj.expiresAt,
    createdAt: obj.createdAt,
    ...(typeof obj.revokedAt === 'string' ? { revokedAt: obj.revokedAt } : {}),
    ...(typeof obj.revokeReason === 'string' ? { revokeReason: obj.revokeReason } : {}),
    ...(typeof obj.lastAccessedAt === 'string' ? { lastAccessedAt: obj.lastAccessedAt } : {}),
    accessCount: obj.accessCount,
    ...(typeof obj.lastAccessorLabel === 'string' ? { lastAccessorLabel: obj.lastAccessorLabel } : {}),
    ...(obj.canRevoke === true ? { canRevoke: true } : {}),
    active: obj.active,
  }
}

function parseUserSummary(value: unknown): UserSummary | undefined {
  const obj = record(value)
  if (obj === undefined
    || typeof obj.id !== 'number'
    || typeof obj.username !== 'string'
    || typeof obj.displayName !== 'string') return undefined
  return { id: obj.id, username: obj.username, displayName: obj.displayName }
}

function currentSearchShareId(): string | null {
  if (typeof window === 'undefined') return null
  const value = new URLSearchParams(window.location.search).get('dshShare')
  return value !== null && value.trim() !== '' ? value : null
}

/**
 * Extract the bare host Session id from a possibly runtime-qualified client key.
 * @param sessionId - raw or runtime-qualified Session id.
 * @returns the underlying host Session id.
 */
export function bareShareSessionId(sessionId: SessionId | string): string {
  const parsed = parseClientSessionKey(String(sessionId))
  return parsed === undefined ? String(sessionId) : String(parsed.sessionId)
}

/**
 * Look up an active, non-expired share summary for one Session row or header.
 * @param snapshot - current share store snapshot.
 * @param sessionId - raw or runtime-qualified Session id.
 * @param currentRuntimeId - currently active base runtime id when known.
 * @returns active summary entry, or undefined when unshared or expired.
 */
export function activeShareSummaryFor(
  snapshot: SessionSharesSnapshot,
  sessionId: SessionId | string | undefined,
  currentRuntimeId?: string,
): SessionShareSummaryEntry | undefined {
  if (sessionId === undefined || snapshot.isShareView) return undefined
  const parsed = parseClientSessionKey(String(sessionId))
  if (parsed !== undefined && currentRuntimeId !== undefined
    && parsed.runtime.runtimeId !== undefined && parsed.runtime.runtimeId !== currentRuntimeId) {
    return undefined
  }
  const bare = parsed === undefined ? String(sessionId) : String(parsed.sessionId)
  const entry = snapshot.summaryBySession[bare]
  if (entry === undefined || entry.count <= 0) return undefined
  if (Date.parse(entry.latestExpiresAt) <= snapshot.now) return undefined
  return entry
}

/**
 * Build the same-origin destination URL for opening a shared session grant.
 * @param share - active share record.
 * @returns relative navigation URL carrying the share and runtime selectors.
 */
export function sharedSessionUrl(share: Pick<SessionShareView, 'id' | 'runtimeId' | 'nodeId' | 'runtimeKind' | 'projectId'>): string {
  const target = share.runtimeKind === 'project' && share.projectId !== undefined
    ? `project:${String(share.projectId)}`
    : 'personal'
  const query = new URLSearchParams({
    dshShare: share.id,
    dshRuntime: share.runtimeId,
    dshNode: share.nodeId,
    dshTarget: target,
  })
  return `/?${query.toString()}`
}

/**
 * Format remaining authorization time into compact localized text.
 * @param expiresAtIso - ISO-8601 expiry timestamp.
 * @param nowMs - reference epoch milliseconds.
 * @param labels - localized formatting callbacks.
 * @returns compact remaining duration label.
 */
export function formatShareCountdown(
  expiresAtIso: string,
  nowMs: number,
  labels: {
    readonly expired: string
    readonly underMinute: string
    readonly minutes: (m: number) => string
    readonly hours: (h: number) => string
    readonly hoursMinutes: (h: number, m: number) => string
    readonly daysHours: (d: number, h: number) => string
  },
): string {
  const remainingMs = Date.parse(expiresAtIso) - nowMs
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return labels.expired
  const totalMinutes = Math.ceil(remainingMs / 60_000)
  if (remainingMs < 60_000) return labels.underMinute
  if (totalMinutes < 60) return labels.minutes(totalMinutes)
  const totalHours = Math.floor(totalMinutes / 60)
  const remMinutes = totalMinutes % 60
  if (totalHours < 24) {
    return remMinutes === 0 ? labels.hours(totalHours) : labels.hoursMinutes(totalHours, remMinutes)
  }
  const days = Math.floor(totalHours / 24)
  const remHours = totalHours % 24
  return labels.daysHours(days, remHours)
}

/**
 * Format remaining authorization time using the collaboration locale translator.
 * @param expiresAtIso - ISO-8601 expiry timestamp.
 * @param nowMs - reference epoch milliseconds.
 * @param t - localized translation function for the collaboration namespace.
 * @returns compact localized remaining duration label.
 */
export function formatLocalizedShareCountdown(
  expiresAtIso: string,
  nowMs: number,
  t: (key: CollaborationKey, params?: Record<string, string | number>) => string,
): string {
  return formatShareCountdown(expiresAtIso, nowMs, {
    expired: t('share.time.expired'),
    underMinute: t('share.time.underMinute'),
    minutes: m => t('share.time.minutes', { n: m }),
    hours: h => t('share.time.hours', { n: h }),
    hoursMinutes: (h, m) => t('share.time.hoursMinutes', { h, m }),
    daysHours: (d, h) => t('share.time.daysHours', { d, h }),
  })
}

async function readJsonError(response: Response): Promise<SessionShareRequestError> {
  try {
    const body = record(await response.json())
    const code = typeof body?.error === 'string' ? body.error : `http-${String(response.status)}`
    const message = typeof body?.message === 'string' ? body.message : undefined
    return new SessionShareRequestError(response.status, code, message)
  } catch {
    return new SessionShareRequestError(response.status, `http-${String(response.status)}`)
  }
}

/**
 * Create the production browser HTTP transport for time-bounded session shares.
 * @param options - optional fetch implementation and share id override for tests.
 * @returns a transport talking to `/account/api/session-shares*` and `/share/api/*`.
 */
export function createBrowserSessionSharesTransport(options: {
  readonly fetcher?: typeof fetch
  readonly shareId?: string | null
  readonly redirectHome?: () => void
} = {}): SessionSharesTransport {
  const runFetch = options.fetcher ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init))
  const shareId = options.shareId === undefined ? currentSearchShareId() : options.shareId
  // A share operation belongs to the Runtime its Session lives in, which is
  // not necessarily the page's pinned one (project space, cross-Runtime
  // view). The runtime-qualified key carries that target; the wire payload
  // keeps the bare Host id either way.
  const scopedPath = (path: string, sessionId: string): string => {
    const parsed = parseClientSessionKey(sessionId)
    if (parsed === undefined) return path
    const url = new URL(path, 'http://gateway')
    addressRuntimeUrl(url, parsed.runtime)
    return `${url.pathname}${url.search}`
  }
  return {
    shareId,
    async loadSummary(signal) {
      const response = await runFetch('/account/api/session-shares/summary', {
        credentials: 'same-origin',
        signal,
      })
      if (response.status === 204 || response.status === 404 || response.status === 501 || response.status === 503) return null
      if (!response.ok) return null
      const body = record(await response.json().catch(() => undefined))
      const policy = parsePolicy(body?.policy)
      const rawSessions = record(body?.sessions)
      if (policy === undefined || rawSessions === undefined) return null
      const sessions: Record<string, SessionShareSummaryEntry> = {}
      for (const [key, value] of Object.entries(rawSessions)) {
        const entry = parseSummaryEntry(value)
        if (entry !== undefined) sessions[key] = entry
      }
      return { policy, sessions }
    },
    async loadIncoming(signal) {
      const response = await runFetch('/account/api/session-shares/incoming', {
        credentials: 'same-origin',
        signal,
      })
      if (response.status === 204 || response.status === 404 || response.status === 501 || response.status === 503) return null
      if (!response.ok) return null
      const body = record(await response.json().catch(() => undefined))
      if (!Array.isArray(body?.items)) return null
      const items: SessionShareView[] = []
      for (const raw of body.items) {
        const parsedItem = parseSessionShareView(raw)
        if (parsedItem !== undefined) items.push(parsedItem)
      }
      return items
    },
    async loadForSession(sessionId, signal) {
      const path = scopedPath(`/account/api/session-shares?sessionId=${encodeURIComponent(bareShareSessionId(sessionId))}`, sessionId)
      const response = await runFetch(path, {
        credentials: 'same-origin',
        signal,
      })
      if (!response.ok) throw await readJsonError(response)
      const body = record(await response.json())
      const policy = parsePolicy(body?.policy)
      if (policy === undefined || !Array.isArray(body?.items)) {
        throw new SessionShareRequestError(502, 'invalid-response')
      }
      const items: SessionShareView[] = []
      for (const raw of body.items) {
        const parsedItem = parseSessionShareView(raw)
        if (parsedItem !== undefined) items.push(parsedItem)
      }
      return { policy, items, canCreate: body.canCreate === true }
    },
    async createShare(input) {
      const response = await runFetch(scopedPath('/account/api/session-shares', input.sessionId), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...input, sessionId: bareShareSessionId(input.sessionId) }),
      })
      if (!response.ok) throw await readJsonError(response)
      const body = record(await response.json())
      const share = parseSessionShareView(body?.share)
      if (share === undefined || typeof body?.token !== 'string' || typeof body.sharePath !== 'string') {
        throw new SessionShareRequestError(502, 'invalid-response')
      }
      return {
        share,
        token: body.token,
        sharePath: body.sharePath,
      }
    },
    async revokeAll(sessionId) {
      const path = scopedPath(`/account/api/session-shares?sessionId=${encodeURIComponent(bareShareSessionId(sessionId))}`, sessionId)
      const response = await runFetch(path, { method: 'DELETE', credentials: 'same-origin' })
      if (!response.ok) throw await readJsonError(response)
      const count = record(await response.json())?.revokedCount
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
        throw new SessionShareRequestError(502, 'invalid-response')
      }
      return count
    },
    async revokeShare(id) {
      const response = await runFetch(`/account/api/session-shares/${encodeURIComponent(id)}/revoke`, {
        method: 'POST',
        credentials: 'same-origin',
      })
      if (!response.ok) throw await readJsonError(response)
      const body = record(await response.json())
      const share = parseSessionShareView(body?.share)
      if (share === undefined) throw new SessionShareRequestError(502, 'invalid-response')
      return share
    },
    async listUsers() {
      const response = await runFetch('/account/api/users', { credentials: 'same-origin' })
      if (!response.ok) throw await readJsonError(response)
      const body: unknown = await response.json()
      if (!Array.isArray(body)) return []
      const users: UserSummary[] = []
      for (const raw of body) {
        const parsedUser = parseUserSummary(raw)
        if (parsedUser !== undefined) users.push(parsedUser)
      }
      return users
    },
    async loadShareContext(signal) {
      if (shareId === null) return { status: 'error' }
      const response = await runFetch(`/share/api/context?dshShare=${encodeURIComponent(shareId)}`, {
        credentials: 'same-origin',
        signal,
      })
      if (response.status === 401 || response.status === 403 || response.status === 404 || response.status === 410) {
        const reason = record(await response.json().catch(() => undefined))?.reason
        return { status: 'expired', ...(reason === 'revoked' || reason === 'viewer-disabled' || reason === 'expired' ? { denial:reason } : {}) }
      }
      if (!response.ok) return { status: 'error' }
      const body = record(await response.json().catch(() => undefined))
      const share = record(body?.share)
      if (share === undefined || typeof share.shareId !== 'string' || typeof share.sessionId !== 'string'
        || (share.mode !== 'ro' && share.mode !== 'rw')
        || (share.audience !== 'guest' && share.audience !== 'user')
        || typeof share.expiresAt !== 'string'
        || typeof share.sharerDisplayName !== 'string'
        || typeof share.actorDisplayName !== 'string'
        || typeof share.runtimeId !== 'string'
        || typeof share.nodeId !== 'string'
        || typeof share.nodeName !== 'string'
        || (share.runtimeKind !== 'user' && share.runtimeKind !== 'project')) {
        return { status: 'error' }
      }
      return {
        status: 'active',
        context: {
          shareId: share.shareId,
          sessionId: share.sessionId as SessionId,
          ...(typeof share.sessionTitle === 'string' ? { sessionTitle: share.sessionTitle } : {}),
          ...(typeof share.label === 'string' ? { label: share.label } : {}),
          mode: share.mode,
          audience: share.audience,
          expiresAt: share.expiresAt,
          sharerDisplayName: share.sharerDisplayName,
          actorDisplayName: share.actorDisplayName,
          ...(typeof share.actorUserId === 'number' ? { actorUserId: share.actorUserId } : {}),
          runtimeId: share.runtimeId as NonNullable<SessionRuntimeTarget['runtimeId']>,
          nodeId: share.nodeId as NonNullable<SessionRuntimeTarget['nodeId']>,
          nodeName: share.nodeName,
          runtimeKind: share.runtimeKind,
          ...(typeof share.projectId === 'number' ? { projectId: share.projectId } : {}),
          ...(typeof share.projectName === 'string' ? { projectName: share.projectName } : {}),
        },
      }
    },
    async leaveShare() {
      await runFetch('/share/api/leave', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined)
    },
    redirectHome: options.redirectHome ?? (() => {
      if (typeof window !== 'undefined') window.location.assign('/')
    }),
  }
}

/** Reactive client store governing session share indicators, dialogs, and external view state. */
export class SessionSharesClient implements HostObservable<SessionSharesSnapshot> {
  private readonly listeners = new Set<() => void>()
  private snapshot: SessionSharesSnapshot
  private summaryAbort: AbortController | undefined
  private incomingAbort: AbortController | undefined
  private shareContextAbort: AbortController | undefined
  private clockTimer: ReturnType<typeof setInterval> | undefined
  private revalidateTimer: ReturnType<typeof setInterval> | undefined
  private lastSummaryRead: number | undefined
  private accountAvailable = true
  private leaving = false
  private nextToastId = 1
  private disposed = false

  constructor(private readonly transport: SessionSharesTransport = createBrowserSessionSharesTransport()) {
    this.snapshot = {
      isShareView: transport.shareId !== null,
      shareViewStatus: transport.shareId !== null ? 'loading' : 'idle',
      summaryLoaded: false,
      summaryBySession: {},
      incomingShares: [],
      incomingLoaded: false,
      dialogTarget: null,
      toast: null,
      now: Date.now(),
    }
    this.clockTimer = setInterval(() => { this.tickClock() }, transport.shareId !== null ? 5_000 : 30_000)
    if (transport.shareId !== null) {
      this.revalidateTimer = setInterval(() => {
        if (!this.disposed && this.shareContextAbort === undefined
          && (this.snapshot.shareViewStatus === 'active' || this.snapshot.shareViewStatus === 'error')) {
          void this.loadShareContext()
        }
      }, 60_000)
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): SessionSharesSnapshot => this.snapshot

  private emit(next: SessionSharesSnapshot): void {
    this.snapshot = next
    for (const listener of [...this.listeners]) listener()
  }

  private tickClock(): void {
    const now = Date.now()
    if (this.snapshot.isShareView && this.snapshot.shareContext !== undefined
      && Date.parse(this.snapshot.shareContext.expiresAt) <= now
      && (this.snapshot.shareViewStatus === 'active' || this.snapshot.shareViewStatus === 'error')) {
      this.shareContextAbort?.abort()
      this.emit({ ...this.snapshot, now, shareViewStatus: 'expired', denial:'expired' })
      return
    }
    const summaries = Object.values(this.snapshot.summaryBySession)
    const hasExpiringSummary = summaries.some(entry => entry.count > 0)
    if (this.lastSummaryRead !== undefined && this.summaryAbort === undefined
      && (typeof document === 'undefined' || !document.hidden)
      && (now - this.lastSummaryRead >= 60_000 || summaries.some(entry => Date.parse(entry.soonestExpiresAt) <= now))) {
      void this.loadSummary()
    }
    const hasIncoming = this.snapshot.incomingShares.length > 0
    if (this.snapshot.isShareView || hasExpiringSummary || hasIncoming) {
      this.emit({ ...this.snapshot, now })
    }
  }

  private isActive(signal: AbortSignal): boolean {
    return !this.disposed && !signal.aborted
  }

  /**
   * Discard permissions and results from the previous account or Runtime.
   * @param verified - whether the next account is ready for authenticated requests.
   */
  resetAccount(verified: boolean): void {
    if (this.disposed || this.snapshot.isShareView) return
    this.accountAvailable = verified
    this.lastSummaryRead = undefined
    this.summaryAbort?.abort()
    this.incomingAbort?.abort()
    this.emit({
      isShareView: false, shareViewStatus: 'idle', summaryLoaded: false, summaryBySession: {},
      incomingShares: [], incomingLoaded: false, dialogTarget: null, toast: null, now: Date.now(),
    })
  }

  /** Refresh on returning to a visible tab unless a summary request is still in flight. */
  refreshVisibleSummary(): void {
    if (this.accountAvailable && this.summaryAbort === undefined) void this.loadSummary()
  }

  /** Load active share summaries for the current Runtime to power sidebar & header indicators. */
  async loadSummary(): Promise<void> {
    if (this.disposed || !this.accountAvailable || this.snapshot.isShareView) return
    this.summaryAbort?.abort()
    const controller = new AbortController()
    this.summaryAbort = controller
    this.lastSummaryRead = Date.now()
    try {
      const result = await this.transport.loadSummary(controller.signal)
      if (!this.isActive(controller.signal)) return
      if (result === null) {
        this.emit({ ...this.snapshot, summaryLoaded: true, now: Date.now() })
        return
      }
      this.emit({
        ...this.snapshot,
        policy: result.policy,
        summaryBySession: result.sessions,
        summaryLoaded: true,
        now: Date.now(),
      })
    } catch {
      if (this.isActive(controller.signal)) {
        this.emit({ ...this.snapshot, summaryLoaded: true })
      }
    } finally {
      if (this.summaryAbort === controller) this.summaryAbort = undefined
    }
  }

  /** Load active sessions shared directly with the signed-in user. */
  async loadIncoming(): Promise<void> {
    if (this.disposed || !this.accountAvailable || this.snapshot.isShareView) return
    this.incomingAbort?.abort()
    const controller = new AbortController()
    this.incomingAbort = controller
    try {
      const items = await this.transport.loadIncoming(controller.signal)
      if (!this.isActive(controller.signal)) return
      this.emit({
        ...this.snapshot,
        incomingShares: items ?? [],
        incomingLoaded: true,
        now: Date.now(),
      })
    } catch {
      if (this.isActive(controller.signal)) {
        this.emit({ ...this.snapshot, incomingLoaded: true })
      }
    }
  }

  /**
   * Load or revalidate external shared-session context when `?dshShare=` is present.
   * @returns active share context, or undefined when expired, failed, or outside share mode.
   */
  async loadShareContext(): Promise<ExternalShareContext | undefined> {
    if (this.disposed || this.leaving || !this.snapshot.isShareView || this.snapshot.shareViewStatus === 'expired') return undefined
    this.shareContextAbort?.abort()
    const controller = new AbortController()
    this.shareContextAbort = controller
    try {
      const result = await this.transport.loadShareContext(controller.signal)
      if (!this.isActive(controller.signal)) return undefined
      if (result.status === 'active') {
        const expired = Date.parse(result.context.expiresAt) <= Date.now()
        this.emit({
          ...this.snapshot,
          shareViewStatus: expired ? 'expired' : 'active',
          ...(expired ? { denial:'expired' as const } : {}),
          shareContext: result.context,
          now: Date.now(),
        })
        return expired ? undefined : result.context
      }
      this.emit({
        ...this.snapshot,
        shareViewStatus: result.status,
        ...(result.denial ? { denial:result.denial } : {}),
        now: Date.now(),
      })
      return undefined
    } catch {
      if (this.isActive(controller.signal)) {
        this.emit({
          ...this.snapshot,
          shareViewStatus: 'error',
        })
      }
      return undefined
    } finally {
      if (this.shareContextAbort === controller) this.shareContextAbort = undefined
    }
  }

  /** Leave the current external share view, revoking any guest cookie and returning to `/`. */
  async leaveShare(): Promise<void> {
    if (this.leaving || !this.snapshot.isShareView || this.disposed) return
    this.leaving = true
    this.shareContextAbort?.abort()
    clearInterval(this.revalidateTimer)
    this.revalidateTimer = undefined
    await this.transport.leaveShare()
    this.transport.redirectHome()
  }

  /**
   * Open the app-wide share management dialog for one Session.
   * @param sessionId - target Session id.
   * @param title - human-readable Session title for the dialog subtitle.
   */
  openDialog(sessionId: SessionId, title: string): void {
    if (this.disposed || this.snapshot.isShareView) return
    this.emit({ ...this.snapshot, dialogTarget: { sessionId, title } })
  }

  /** Close the app-wide share management dialog. */
  closeDialog(): void {
    if (this.disposed || this.snapshot.dialogTarget === null) return
    this.emit({ ...this.snapshot, dialogTarget: null })
  }

  /**
   * Show a transient app-wide Toast rendered in `shell.overlay`.
   * @param text - localized toast body text.
   * @param tone - visual severity tone (`'success'` or `'error'`).
   */
  showToast(text: string, tone: 'success' | 'error' = 'success'): void {
    if (this.disposed) return
    this.emit({ ...this.snapshot, toast: { id: this.nextToastId++, tone, text } })
  }

  /**
   * Dismiss the active Toast once its fade completes.
   * @param id - monotonic toast id emitted by {@link showToast}.
   */
  dismissToast(id: number): void {
    if (this.disposed || this.snapshot.toast?.id !== id) return
    this.emit({ ...this.snapshot, toast: null })
  }

  /**
   * Load full share grant history for one Session inside the management dialog.
   * @param sessionId - raw or runtime-qualified Session id.
   * @param signal - cancellation signal for the request.
   * @returns current share policy and all active/historical share grants for the Session.
   */
  listForSession(
    sessionId: SessionId | string,
    signal: AbortSignal,
  ): Promise<SessionShareListing> {
    // The transport bares the wire id itself; the qualified key must survive
    // so it can scope the request to the Session's own Runtime.
    return this.transport.loadForSession(sessionId, signal)
  }

  /**
   * Create a new share grant and refresh the sidebar/header active summary map.
   * @param input - share creation payload (audience, mode, TTL, optional passcode/label).
   * @returns created share record and one-time raw redemption link/token.
   */
  async createShare(input: CreateSessionSharePayload): Promise<SessionShareCreatedView> {
    const created = await this.transport.createShare(input)
    void this.loadSummary()
    return created
  }

  /**
   * Revoke one share grant immediately and refresh active summaries.
   * @param shareId - share grant UUID to revoke.
   * @returns updated revoked share record.
   */
  async revokeShare(shareId: string): Promise<SessionShareView> {
    const revoked = await this.transport.revokeShare(shareId)
    void this.loadSummary()
    return revoked
  }

  /**
   * Revoke every active share grant on one Session and refresh active summaries.
   * @param sessionId - raw or runtime-qualified Session id whose active shares will be revoked.
   * @returns count of revoked active share grants.
   */
  async revokeAllForSession(sessionId: SessionId | string): Promise<number> {
    try {
      return await this.transport.revokeAll(sessionId)
    } finally {
      await this.loadSummary()
    }
  }

  /**
   * Load active CoHarness accounts for the named-user recipient selector.
   * @returns active organization user summaries.
   */
  listUsers(): Promise<readonly UserSummary[]> {
    return this.transport.listUsers()
  }

  /** Release timers and abort pending HTTP requests on plugin teardown. */
  dispose(): void {
    this.disposed = true
    this.summaryAbort?.abort()
    this.incomingAbort?.abort()
    this.shareContextAbort?.abort()
    if (this.clockTimer !== undefined) {
      clearInterval(this.clockTimer)
      this.clockTimer = undefined
    }
    if (this.revalidateTimer !== undefined) {
      clearInterval(this.revalidateTimer)
      this.revalidateTimer = undefined
    }
    this.listeners.clear()
  }
}
