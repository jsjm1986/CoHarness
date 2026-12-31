/**
 * Time-bounded external session sharing service: organization policy governance,
 * single-session grant lifecycle, guest cookie issuance, and fail-closed admission.
 */
import argon2 from 'argon2'
import { createHash, randomBytes } from 'node:crypto'
import type { LinkIdentity } from './external-users.ts'
import type { UserRow } from './auth.ts'
import type { PrincipalScope } from './principal.ts'
import type { RuntimeId, RuntimeNodeId } from './runtime-catalog.ts'
import type { RuntimeTarget } from './instances.ts'
import { transaction, type Queryable } from './postgres/database.ts'
import { internalUserId, publicNumber, type PostgresRuntimeContext } from './postgres/runtime-context.ts'

/** HttpOnly cookie carrying one guest share session credential. */
export const SHARE_COOKIE = 'dsh_share_session'
/** Recognizable prefix on raw session-share redemption tokens. */
export const SHARE_TOKEN_PREFIX = 'dshs_'
export const MIN_SHARE_TTL_SECONDS = 300
export const MAX_SHARE_TTL_SECONDS = 604_800
export const DEFAULT_MAX_SHARE_TTL_SECONDS = 86_400
export const DEFAULT_SHARE_TTL_SECONDS = 3_600

export const PASSCODE_ARGON_OPTIONS = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 }
const DUMMY_PASSCODE_HASH = '$argon2id$v=19$m=19456,t=2,p=1$jXVYi2qhgjpSj3RGmuYeVg$boG4Z6yJ9CoKKvdNf2rURS5weuV0ctWo01r8ITOdopM'
export const MIN_PASSCODE_LENGTH = 4
export const MAX_PASSCODE_LENGTH = 128
export const MAX_PASSCODE_FAILURES = 10
export const PASSCODE_LOCK_WINDOW_MS = 5 * 60_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const SHARE_TOKEN_RE = /^dshs_[A-Za-z0-9_-]{24,128}$/u

/** Target audience type for one time-bounded session share. */
export type SessionShareAudience = 'guest' | 'user'
/** Effective single-session access tier granted by one share. */
export type SessionShareMode = 'ro' | 'rw'

/** Typed service error mapped to HTTP status and machine-readable error code. */
export class SessionShareError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'SessionShareError'
  }
}

/** Organization-wide external session sharing governance policy. */
export interface SessionSharePolicy {
  readonly enabled: boolean
  readonly allowDownloads: boolean
  readonly allowGuestLinks: boolean
  readonly allowPersonalShares: boolean
  readonly allowRwShares: boolean
  readonly maxTtlSeconds: number
  readonly defaultTtlSeconds: number
  readonly updatedAt?: string
}

/** Partial update applied by an administrator to organization share policy. */
export interface SessionSharePolicyPatch {
  /** Full-form saves require the version displayed to the administrator. Null means inherited defaults. */
  readonly expectedUpdatedAt?: string | null
  readonly enabled?: boolean
  readonly allowDownloads?: boolean
  readonly allowGuestLinks?: boolean
  readonly allowPersonalShares?: boolean
  readonly allowRwShares?: boolean
  readonly maxTtlSeconds?: number
  readonly defaultTtlSeconds?: number
}

/** Sanitized share record exposed to sharers, recipients, and administrators. */
export interface SessionShareView {
  readonly id: string
  readonly runtimeId: RuntimeId
  readonly runtimeKind: 'user' | 'project'
  readonly nodeId: RuntimeNodeId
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
  readonly active: boolean
  readonly canRevoke?: boolean
}

/** Creation result including the one-time redemption token and share path. */
export interface SessionShareCreatedView {
  readonly share: SessionShareView
  readonly token: string
  readonly sharePath: string
}

/** Compact per-session summary powering sidebar shared-row visual indicators. */
export interface SessionShareSummaryEntry {
  readonly canRevokeAll: boolean
  readonly count: number
  readonly mode: SessionShareMode
  readonly soonestExpiresAt: string
  readonly latestExpiresAt: string
  readonly hasGuest: boolean
  readonly hasNamedUser: boolean
}

/** Public metadata displayed on the `/s/:token` landing page before redemption. */
export interface SessionSharePublicInfo {
  readonly status: 'active' | 'expired' | 'revoked' | 'disabled' | 'not-found' | 'viewer-disabled'
  readonly shareId?: string
  readonly audience?: SessionShareAudience
  readonly mode?: SessionShareMode
  readonly runtimeKind?: 'user' | 'project'
  readonly runtimeId?: RuntimeId
  readonly nodeId?: RuntimeNodeId
  readonly projectId?: number
  readonly projectName?: string
  readonly sharerDisplayName?: string
  readonly sessionTitle?: string
  readonly label?: string
  readonly hasPasscode?: boolean
  readonly expiresAt?: string
  readonly targetUsername?: string
}

/** Verified live authority assembled for one external shared-session request or stream. */
export interface AuthenticatedShareSession {
  readonly shareId: string
  readonly runtimeId: RuntimeId
  readonly nodeId: RuntimeNodeId
  readonly nodeName: string
  readonly runtimeKind: 'user' | 'project'
  readonly sessionId: string
  readonly sessionTitle?: string
  readonly label?: string
  readonly mode: SessionShareMode
  readonly audience: SessionShareAudience
  readonly expiresAt: number
  readonly sharer: UserRow
  readonly scope: PrincipalScope
  readonly runtime: RuntimeTarget & {
    readonly username?: string
    readonly homePath?: string
    readonly name?: string
    readonly path?: string
    readonly steward?: boolean
  }
  readonly actorDisplayName: string
  readonly actorUserId?: number
  readonly viewer?: { kind: 'internal' | 'external'; username: string; id: string }
  readonly guestSessionId?: string
}

/** Parameters supplied by a sharer when creating a time-bounded share grant. */
export interface CreateSessionShareInput {
  readonly runtimeId: RuntimeId
  readonly runtimeKind: 'user' | 'project'
  readonly projectId?: number
  readonly sessionId: string
  readonly sessionTitle?: string
  readonly audience: SessionShareAudience
  readonly targetUserId?: number
  readonly mode: SessionShareMode
  readonly ttlSeconds: number
  readonly passcode?: string
  readonly label?: string
}

/** Evidence for explaining a denied request. A login alone never grants access to a guest link. */
interface ShareDenialViewer {
  readonly guestCookie?: string
  readonly account?: number
  readonly login?: Pick<LinkIdentity, 'kind' | 'sessionId'>
}

/** Service contract consumed by Gateway HTTP, WebSocket, and Admin handlers. */
export interface SessionShareService {
  getPolicy(): Promise<SessionSharePolicy>
  updatePolicy(adminUserId: number, patch: SessionSharePolicyPatch): Promise<SessionSharePolicy>
  createShare(sharer: UserRow, input: CreateSessionShareInput): Promise<SessionShareCreatedView>
  listForSession(actor: UserRow, runtimeId: RuntimeId, sessionId: string): Promise<SessionShareView[]>
  listActiveSessionSummary(actor: UserRow, runtimeId: RuntimeId): Promise<{
    policy: SessionSharePolicy
    sessions: Record<string, SessionShareSummaryEntry>
  }>
  listIncomingForUser(user: UserRow): Promise<SessionShareView[]>
  listForAdmin(options?: { includeInactive?: boolean; limit?: number }): Promise<SessionShareView[]>
  revokeAllForSession(actor: UserRow, runtimeId: RuntimeId, sessionId: string): Promise<string[]>
  revokeShare(actor: UserRow, shareId: string, reason?: 'sharer' | 'admin'): Promise<SessionShareView>
  inspectToken(rawToken: string): Promise<SessionSharePublicInfo>
  redeemGuest(rawToken: string, input: {
    passcode?: string
    visitor: LinkIdentity
    ip?: string
    userAgent?: string
  }): Promise<{ shareId: string; cookieToken: string; expiresAt: number; destinationPath: string }>
  redeemNamedUser(rawToken: string, user: UserRow): Promise<{ shareId: string; destinationPath: string }>
  authenticateShare(input: {
    shareId: string
    guestCookie?: string
    loggedInUser?: UserRow
  }): Promise<AuthenticatedShareSession | null>
  /** Explain a disconnected page only to the original visitor or named recipient. */
  denialReason(shareId: string, viewer: ShareDenialViewer): Promise<SessionSharePublicInfo['status']>
  /** Resolve the active share bound to one guest cookie (used only for static UI asset loading). */
  authenticateGuestCookie(guestCookie: string): Promise<AuthenticatedShareSession | null>
  revokeGuestCookie(cookieToken: string): Promise<void>
}

export const DEFAULT_SESSION_SHARE_POLICY: SessionSharePolicy = {
  enabled: true,
  allowDownloads: true,
  allowGuestLinks: true,
  allowPersonalShares: true,
  allowRwShares: true,
  maxTtlSeconds: DEFAULT_MAX_SHARE_TTL_SECONDS,
  defaultTtlSeconds: DEFAULT_SHARE_TTL_SECONDS,
}

function sha256Bytes(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

function sanitizeOptionalText(value: unknown, maxLen: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new SessionShareError(400, 'invalid-share-request', 'Expected string field.')
  const trimmed = value.trim().replace(/\s+/gu, ' ')
  if (trimmed === '') return undefined
  return trimmed.slice(0, maxLen)
}

function shareDestinationPath(input: {
  shareId: string
  runtimeId: RuntimeId
  nodeId: RuntimeNodeId
  runtimeKind: 'user' | 'project'
  projectId?: number
}): string {
  const target = input.runtimeKind === 'project' && input.projectId !== undefined
    ? `project:${String(input.projectId)}`
    : 'personal'
  const query = new URLSearchParams({
    dshShare: input.shareId,
    dshRuntime: input.runtimeId,
    dshNode: input.nodeId,
    dshTarget: target,
  })
  return `/?${query.toString()}`
}

interface ShareOwners {
  sharer_user_id: string
  owner_user_id: string | null
  project_owner_id: string | null
}

const SHARE_OWNERS = 's.sharer_user_id, s.owner_user_id, p.owner_user_id AS project_owner_id'
const SHARE_PROJECT = 'LEFT JOIN harness.projects p ON p.organization_id = s.organization_id AND p.id = s.project_id'

function mayRevoke(row: ShareOwners, actor: UserRow, actorId: string): boolean {
  return actor.role === 'admin' || row.sharer_user_id === actorId || row.owner_user_id === actorId || row.project_owner_id === actorId
}

interface ShareRowRecord extends ShareOwners {
  id: string
  runtime_id: string
  runtime_kind: 'user' | 'project'
  node_id: string
  node_name: string
  project_public_id: string | null
  project_name: string | null
  session_id: string
  session_title: string | null
  sharer_public_id: string
  sharer_username: string
  sharer_display_name: string
  audience_kind: SessionShareAudience
  target_public_id: string | null
  target_username: string | null
  target_display_name: string | null
  mode: SessionShareMode
  token_prefix: string
  has_passcode: boolean
  label: string | null
  expires_at: Date | string
  created_at: Date | string
  revoked_at: Date | string | null
  revoke_reason: string | null
  last_accessed_at: Date | string | null
  access_count: number
  last_accessor_label: string | null
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function toMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime()
}

function toShareView(row: ShareRowRecord, nowMs = Date.now()): SessionShareView {
  const expiresMs = toMs(row.expires_at)
  const revokedAt = row.revoked_at === null ? undefined : toIso(row.revoked_at)
  return {
    id: row.id,
    runtimeId: row.runtime_id as RuntimeId,
    runtimeKind: row.runtime_kind,
    nodeId: row.node_id as RuntimeNodeId,
    nodeName: row.node_name,
    ...(row.project_public_id === null ? {} : { projectId: publicNumber(row.project_public_id, 'project') }),
    ...(row.project_name === null ? {} : { projectName: row.project_name }),
    sessionId: row.session_id,
    ...(row.session_title === null ? {} : { sessionTitle: row.session_title }),
    sharerUserId: publicNumber(row.sharer_public_id, 'user'),
    sharerUsername: row.sharer_username,
    sharerDisplayName: row.sharer_display_name,
    audience: row.audience_kind,
    ...(row.target_public_id === null ? {} : { targetUserId: publicNumber(row.target_public_id, 'user') }),
    ...(row.target_username === null ? {} : { targetUsername: row.target_username }),
    ...(row.target_display_name === null ? {} : { targetDisplayName: row.target_display_name }),
    mode: row.mode,
    tokenPrefix: row.token_prefix,
    hasPasscode: row.has_passcode,
    ...(row.label === null ? {} : { label: row.label }),
    expiresAt: toIso(row.expires_at),
    createdAt: toIso(row.created_at),
    ...(revokedAt === undefined ? {} : { revokedAt }),
    ...(row.revoke_reason === null ? {} : { revokeReason: row.revoke_reason }),
    ...(row.last_accessed_at === null ? {} : { lastAccessedAt: toIso(row.last_accessed_at) }),
    accessCount: row.access_count,
    ...(row.last_accessor_label === null ? {} : { lastAccessorLabel: row.last_accessor_label }),
    active: revokedAt === undefined && expiresMs > nowMs,
  }
}

const SHARE_VIEW_SELECT = `SELECT ${SHARE_OWNERS}, s.id, s.runtime_id, s.runtime_kind, e.node_id, n.name::text AS node_name,
  p.public_id::text AS project_public_id, p.name::text AS project_name,
  s.session_id, s.session_title,
  sharer.public_id::text AS sharer_public_id, sharer.username::text AS sharer_username,
  sharer.display_name AS sharer_display_name,
  s.audience_kind,
  target_u.public_id::text AS target_public_id, target_u.username::text AS target_username,
  target_u.display_name AS target_display_name,
  s.mode, s.token_prefix, (s.passcode_hash IS NOT NULL) AS has_passcode,
  s.label, s.expires_at, s.created_at, s.revoked_at, s.revoke_reason,
  s.last_accessed_at, (SELECT count(*)::int FROM harness.link_visits v
    WHERE v.organization_id=s.organization_id AND v.share_id=s.id AND v.action='session') AS access_count, s.last_accessor_label
  FROM harness.session_shares s
  JOIN harness.runtime_environments e ON e.organization_id = s.organization_id AND e.id = s.runtime_id
  JOIN harness.compute_nodes n ON n.organization_id = e.organization_id AND n.id = e.node_id
  JOIN harness.users sharer ON sharer.organization_id = s.organization_id AND sharer.id = s.sharer_user_id
  ${SHARE_PROJECT}
  LEFT JOIN harness.users target_u ON target_u.organization_id = s.organization_id AND target_u.id = s.target_user_id`

/** PostgreSQL implementation of time-bounded session sharing for one organization. */
export class PostgresSessionShareService implements SessionShareService {
  private readonly passcodeFailures = new Map<string, number[]>()

  constructor(private readonly context: PostgresRuntimeContext) {}

  private checkPasscodeRateLimit(shareId: string, ip: string | undefined): void {
    const key = `${shareId}:${ip ?? 'unknown'}`
    const cutoff = Date.now() - PASSCODE_LOCK_WINDOW_MS
    const attempts = (this.passcodeFailures.get(key) ?? []).filter(ts => ts > cutoff)
    if (attempts.length === 0) this.passcodeFailures.delete(key)
    else this.passcodeFailures.set(key, attempts)
    if (attempts.length >= MAX_PASSCODE_FAILURES) {
      throw new SessionShareError(429, 'share-passcode-locked', 'Too many failed passcode attempts. Try again later.')
    }
  }

  private recordPasscodeFailure(shareId: string, ip: string | undefined): void {
    const key = `${shareId}:${ip ?? 'unknown'}`
    const cutoff = Date.now() - PASSCODE_LOCK_WINDOW_MS
    const attempts = (this.passcodeFailures.get(key) ?? []).filter(ts => ts > cutoff)
    attempts.push(Date.now())
    if (this.passcodeFailures.size >= 4_096 && !this.passcodeFailures.has(key)) {
      const oldest = this.passcodeFailures.keys().next().value
      if (oldest !== undefined) this.passcodeFailures.delete(oldest)
    }
    this.passcodeFailures.set(key, attempts)
  }

  async getPolicy(): Promise<SessionSharePolicy> {
    return this.readPolicy(this.context.pool)
  }

  private async readPolicy(db: Queryable): Promise<SessionSharePolicy> {
    const result = await db.query<{
      enabled: boolean
      allow_downloads: boolean
      allow_guest_links: boolean
      allow_personal_shares: boolean
      allow_rw_shares: boolean
      max_ttl_seconds: number
      default_ttl_seconds: number
      updated_at: Date | string
    }>(`SELECT enabled, allow_downloads, allow_guest_links, allow_personal_shares, allow_rw_shares,
        max_ttl_seconds, default_ttl_seconds, updated_at
      FROM harness.session_share_policies
      WHERE organization_id = $1`, [this.context.organizationId])
    const row = result.rows[0]
    if (row === undefined) return { ...DEFAULT_SESSION_SHARE_POLICY }
    return {
      enabled: row.enabled,
      allowDownloads: row.allow_downloads,
      allowGuestLinks: row.allow_guest_links,
      allowPersonalShares: row.allow_personal_shares,
      allowRwShares: row.allow_rw_shares,
      maxTtlSeconds: row.max_ttl_seconds,
      defaultTtlSeconds: row.default_ttl_seconds,
      updatedAt: toIso(row.updated_at),
    }
  }

  async updatePolicy(adminUserId: number, patch: SessionSharePolicyPatch): Promise<SessionSharePolicy> {
    return transaction(this.context.pool, async (client) => {
      // The organization exists even before its first policy row. Lock it before
      // reading defaults so concurrent partial writes merge against the last commit.
      await client.query('SELECT id FROM harness.organizations WHERE id = $1 FOR NO KEY UPDATE', [this.context.organizationId])
      const current = await this.readPolicy(client)
      if (patch.expectedUpdatedAt !== undefined && patch.expectedUpdatedAt !== (current.updatedAt ?? null)) {
        throw new SessionShareError(409, 'share-policy-conflict', 'Sharing policy changed. Refresh before saving.')
      }
      const next: SessionSharePolicy = {
        enabled: patch.enabled ?? current.enabled,
        allowDownloads: patch.allowDownloads ?? current.allowDownloads,
        allowGuestLinks: patch.allowGuestLinks ?? current.allowGuestLinks,
        allowPersonalShares: patch.allowPersonalShares ?? current.allowPersonalShares,
        allowRwShares: patch.allowRwShares ?? current.allowRwShares,
        maxTtlSeconds: patch.maxTtlSeconds ?? current.maxTtlSeconds,
        defaultTtlSeconds: patch.defaultTtlSeconds ?? current.defaultTtlSeconds,
      }
      if (!Number.isSafeInteger(next.maxTtlSeconds) || next.maxTtlSeconds < MIN_SHARE_TTL_SECONDS || next.maxTtlSeconds > MAX_SHARE_TTL_SECONDS) {
        throw new SessionShareError(400, 'invalid-share-policy', 'maxTtlSeconds must be between 300 and 604800 seconds.')
      }
      const clampedDefault = Math.min(next.defaultTtlSeconds, next.maxTtlSeconds)
      if (!Number.isSafeInteger(clampedDefault) || clampedDefault < MIN_SHARE_TTL_SECONDS) {
        throw new SessionShareError(400, 'invalid-share-policy', 'defaultTtlSeconds must be at least 300 seconds.')
      }
      const actorId = await internalUserId(client, this.context.organizationId, adminUserId)
      const result = await client.query<{ updated_at: Date | string }>(`INSERT INTO harness.session_share_policies (
          organization_id, enabled, allow_guest_links, allow_personal_shares, allow_rw_shares,
          max_ttl_seconds, default_ttl_seconds, updated_at, updated_by_user_id, allow_downloads
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9)
        ON CONFLICT (organization_id) DO UPDATE SET
          enabled = EXCLUDED.enabled,
          allow_downloads = EXCLUDED.allow_downloads,
          allow_guest_links = EXCLUDED.allow_guest_links,
          allow_personal_shares = EXCLUDED.allow_personal_shares,
          allow_rw_shares = EXCLUDED.allow_rw_shares,
          max_ttl_seconds = EXCLUDED.max_ttl_seconds,
          default_ttl_seconds = EXCLUDED.default_ttl_seconds,
          updated_at = GREATEST(clock_timestamp(), session_share_policies.updated_at + interval '1 millisecond'),
          updated_by_user_id = EXCLUDED.updated_by_user_id
        RETURNING updated_at`, [
        this.context.organizationId,
        next.enabled,
        next.allowGuestLinks,
        next.allowPersonalShares,
        next.allowRwShares,
        next.maxTtlSeconds,
        clampedDefault,
        actorId,
        next.allowDownloads,
      ])
      if (!next.enabled) {
        await client.query(`UPDATE harness.session_shares SET revoked_at=now(), revoke_reason='policy', revoked_by_user_id=$2
          WHERE organization_id=$1 AND revoked_at IS NULL AND expires_at>now()`, [this.context.organizationId, actorId])
      }
      return {
        ...next,
        defaultTtlSeconds: clampedDefault,
        updatedAt: toIso(result.rows[0]!.updated_at),
      }
    })
  }

  async createShare(sharer: UserRow, input: CreateSessionShareInput): Promise<SessionShareCreatedView> {
    if (!UUID_RE.test(input.runtimeId)) throw new SessionShareError(400, 'invalid-share-request', 'Invalid runtimeId.')
    if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '' || input.sessionId.length > 512) {
      throw new SessionShareError(400, 'invalid-share-request', 'Invalid sessionId.')
    }
    if (input.audience !== 'guest' && input.audience !== 'user') {
      throw new SessionShareError(400, 'invalid-share-request', 'Invalid share audience.')
    }
    if (input.mode !== 'ro' && input.mode !== 'rw') {
      throw new SessionShareError(400, 'invalid-share-request', 'Invalid share mode.')
    }
    const policy = await this.getPolicy()
    if (!policy.enabled) throw new SessionShareError(403, 'share-disabled', 'External session sharing is disabled by your administrator.')
    if (input.audience === 'guest' && !policy.allowGuestLinks) {
      throw new SessionShareError(403, 'share-guest-disabled', 'Registered guest links are disabled by your administrator.')
    }
    if (input.runtimeKind === 'user' && !policy.allowPersonalShares) {
      throw new SessionShareError(403, 'share-personal-disabled', 'Sharing personal sessions is disabled by your administrator.')
    }
    if (input.mode === 'rw' && !policy.allowRwShares) {
      throw new SessionShareError(403, 'share-rw-disabled', 'Interactive read-write sharing is disabled by your administrator.')
    }
    if (!Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < MIN_SHARE_TTL_SECONDS || input.ttlSeconds > policy.maxTtlSeconds) {
      throw new SessionShareError(
        400,
        'invalid-share-ttl',
        `Share duration must be between ${String(MIN_SHARE_TTL_SECONDS)} and ${String(policy.maxTtlSeconds)} seconds.`,
      )
    }

    const label = sanitizeOptionalText(input.label, 120)
    const sessionTitle = sanitizeOptionalText(input.sessionTitle, 160)
    let passcodeHash: string | null = null
    if (input.passcode !== undefined && input.passcode !== '') {
      if (input.audience !== 'guest') {
        throw new SessionShareError(400, 'invalid-share-request', 'Passcodes apply only to guest share links.')
      }
      if (input.passcode.length < MIN_PASSCODE_LENGTH || input.passcode.length > MAX_PASSCODE_LENGTH) {
        throw new SessionShareError(400, 'invalid-passcode', `Passcode must be ${String(MIN_PASSCODE_LENGTH)} to ${String(MAX_PASSCODE_LENGTH)} characters.`)
      }
      passcodeHash = await argon2.hash(input.passcode, PASSCODE_ARGON_OPTIONS)
    }

    const rawToken = `${SHARE_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
    const tokenPrefix = rawToken.slice(0, 12)
    const tokenHash = sha256Bytes(rawToken)

    const created = await transaction(this.context.pool, async (client) => {
      await client.query('SELECT id FROM harness.organizations WHERE id=$1 FOR SHARE', [this.context.organizationId])
      const livePolicy = await this.readPolicy(client)
      if (!livePolicy.enabled || livePolicy.updatedAt !== policy.updatedAt) {
        throw new SessionShareError(409, 'share-policy-conflict', 'Sharing policy changed. Refresh before sharing.')
      }
      const sharerRow = (await client.query<{ id: string; role: 'admin' | 'member' }>(
        `SELECT u.id, m.role
         FROM harness.users u
         JOIN harness.memberships m ON m.organization_id = u.organization_id AND m.user_id = u.id AND m.status = 'active'
         WHERE u.organization_id = $1 AND u.public_id = $2 AND u.status = 'active' AND u.deleted_at IS NULL`,
        [this.context.organizationId, sharer.id],
      )).rows[0]
      if (sharerRow === undefined) throw new SessionShareError(403, 'forbidden', 'Sharer account is not active.')

      let ownerUserId: string | null = null
      let projectInternalId: string | null = null
      if (input.runtimeKind === 'user') {
        const env = (await client.query<{ id: string; node_id: string }>(
          `SELECT e.id, e.node_id
           FROM harness.runtime_environments e
           JOIN harness.compute_nodes n ON n.organization_id = e.organization_id AND n.id = e.node_id AND n.status = 'active'
           JOIN harness.computer_use_permissions g ON (g.organization_id, g.node_id, g.user_id) = (e.organization_id, e.node_id, $3) AND g.enabled
           WHERE e.organization_id = $1 AND e.id = $2 AND e.owner_kind = 'user' AND e.owner_id = $3 AND e.retired_at IS NULL`,
          [this.context.organizationId, input.runtimeId, sharerRow.id],
        )).rows[0]
        if (env === undefined) {
          throw new SessionShareError(403, 'forbidden', 'You can share only sessions in your own active personal Runtime.')
        }
        ownerUserId = sharerRow.id
      } else {
        if (input.projectId === undefined || !Number.isSafeInteger(input.projectId) || input.projectId <= 0) {
          throw new SessionShareError(400, 'invalid-share-request', 'Project share requires a valid projectId.')
        }
        const projectRow = (await client.query<{ id: string; kind: string }>(
          `SELECT p.id, p.kind
           FROM harness.projects p
           JOIN harness.runtime_environments e ON e.organization_id = p.organization_id AND e.id = $2
             AND e.owner_kind = 'project' AND e.owner_id = p.id AND e.retired_at IS NULL
           JOIN harness.compute_nodes n ON n.organization_id = e.organization_id AND n.id = e.node_id AND n.status = 'active'
           JOIN harness.computer_use_permissions g ON (g.organization_id, g.node_id, g.user_id) = (e.organization_id, e.node_id, $4) AND g.enabled
           LEFT JOIN harness.project_members pm ON pm.organization_id = p.organization_id AND pm.project_id = p.id AND pm.user_id = $4
           WHERE p.organization_id = $1 AND p.public_id = $3 AND p.status = 'active'
             AND ($5::boolean OR pm.access_mode = 'rw')`,
          [this.context.organizationId, input.runtimeId, input.projectId, sharerRow.id, sharerRow.role === 'admin'],
        )).rows[0]
        if (projectRow === undefined) {
          throw new SessionShareError(403, 'forbidden', 'You do not have write permission to share sessions in this project.')
        }
        if (projectRow.kind !== 'standard') {
          throw new SessionShareError(403, 'share-steward-forbidden', 'Steward maintenance sessions cannot be shared externally.')
        }
        projectInternalId = projectRow.id
      }

      let targetUserInternalId: string | null = null
      if (input.audience === 'user') {
        if (input.targetUserId === undefined || !Number.isSafeInteger(input.targetUserId) || input.targetUserId <= 0) {
          throw new SessionShareError(400, 'invalid-share-request', 'Named-user share requires a valid targetUserId.')
        }
        if (input.targetUserId === sharer.id) {
          throw new SessionShareError(400, 'invalid-share-request', 'Cannot share a session with yourself.')
        }
        const targetRow = (await client.query<{ id: string }>(
          `SELECT u.id
           FROM harness.users u
           JOIN harness.memberships m ON m.organization_id = u.organization_id AND m.user_id = u.id AND m.status = 'active'
           WHERE u.organization_id = $1 AND u.public_id = $2 AND u.status = 'active' AND u.deleted_at IS NULL`,
          [this.context.organizationId, input.targetUserId],
        )).rows[0]
        if (targetRow === undefined) {
          throw new SessionShareError(404, 'target-user-not-found', 'The selected recipient account does not exist or is disabled.')
        }
        targetUserInternalId = targetRow.id
      }

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO harness.session_shares (
           organization_id, runtime_id, runtime_kind, owner_user_id, project_id,
           session_id, session_title, sharer_user_id, audience_kind, target_user_id,
           mode, token_hash, token_prefix, passcode_hash, label, expires_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10,
           $11, $12, $13, $14, $15, now() + ($16::double precision * interval '1 second')
         )
         RETURNING id`,
        [
          this.context.organizationId,
          input.runtimeId,
          input.runtimeKind,
          ownerUserId,
          projectInternalId,
          input.sessionId,
          sessionTitle ?? null,
          sharerRow.id,
          input.audience,
          targetUserInternalId,
          input.mode,
          tokenHash,
          tokenPrefix,
          passcodeHash,
          label ?? null,
          input.ttlSeconds,
        ],
      )
      if (input.mode === 'rw') {
        await client.query(`SELECT harness.invalidate_access($1, jsonb_build_object('browserProfileId', profile_id::text))
          FROM (SELECT profile_id FROM harness.browser_profile_leases
                WHERE organization_id = $1 AND runtime_id = $2 AND root_session_id = $3 AND state = 'held'
                UNION SELECT profile_id FROM harness.browser_profile_queue
                WHERE organization_id = $1 AND runtime_id = $2 AND root_session_id = $3 AND state = 'queued') affected`,
        [this.context.organizationId, input.runtimeId, input.sessionId])
      }
      const createdId = inserted.rows[0]?.id
      if (createdId === undefined) throw new SessionShareError(500, 'internal', 'Failed to create session share.')
      const viewRow = (await client.query<ShareRowRecord>(
        `${SHARE_VIEW_SELECT} WHERE s.organization_id = $1 AND s.id = $2`,
        [this.context.organizationId, createdId],
      )).rows[0]
      if (viewRow === undefined) throw new SessionShareError(500, 'internal', 'Failed to load created session share.')
      return toShareView(viewRow)
    })

    return {
      share: { ...created, canRevoke: true },
      token: rawToken,
      sharePath: `/s/${encodeURIComponent(rawToken)}`,
    }
  }

  async listForSession(actor: UserRow, runtimeId: RuntimeId, sessionId: string): Promise<SessionShareView[]> {
    if (!UUID_RE.test(runtimeId) || sessionId.trim() === '') return []
    const actorId = await internalUserId(this.context.pool, this.context.organizationId, actor.id)
    if (actorId === null) return []
    const result = await this.context.pool.query<ShareRowRecord>(
      `${SHARE_VIEW_SELECT}
       WHERE s.organization_id = $1 AND s.runtime_id = $2 AND s.session_id = $3
         AND s.revoked_at IS NULL AND s.expires_at > now()
         AND ($4::boolean OR s.sharer_user_id = $5 OR s.owner_user_id = $5 OR p.owner_user_id = $5
           OR EXISTS (
             SELECT 1 FROM harness.project_members pm
             WHERE pm.organization_id = s.organization_id AND pm.project_id = s.project_id
               AND pm.user_id = $5 AND pm.access_mode = 'rw'
           ))
       ORDER BY s.created_at DESC
       LIMIT 100`,
      [this.context.organizationId, runtimeId, sessionId, actor.role === 'admin', actorId],
    )
    return result.rows.map(row => ({ ...toShareView(row), canRevoke: mayRevoke(row, actor, actorId) }))
  }

  async listActiveSessionSummary(actor: UserRow, runtimeId: RuntimeId): Promise<{
    policy: SessionSharePolicy
    sessions: Record<string, SessionShareSummaryEntry>
  }> {
    const policy = await this.getPolicy()
    if (!UUID_RE.test(runtimeId)) return { policy, sessions: {} }
    const actorId = await internalUserId(this.context.pool, this.context.organizationId, actor.id)
    if (actorId === null) return { policy, sessions: {} }
    const result = await this.context.pool.query<ShareOwners & {
      session_id: string
      mode: SessionShareMode
      audience_kind: SessionShareAudience
      expires_at: Date | string
    }>(
      `SELECT ${SHARE_OWNERS}, s.session_id, s.mode, s.audience_kind, s.expires_at
       FROM harness.session_shares s ${SHARE_PROJECT}
       WHERE s.organization_id = $1 AND s.runtime_id = $2
         AND s.revoked_at IS NULL AND s.expires_at > now()
         AND ($3::boolean OR s.sharer_user_id = $4 OR s.owner_user_id = $4
           OR EXISTS (
             SELECT 1 FROM harness.project_members pm
             WHERE pm.organization_id = s.organization_id AND pm.project_id = s.project_id
               AND pm.user_id = $4
           ))`,
      [this.context.organizationId, runtimeId, actor.role === 'admin', actorId],
    )
    const sessions: Record<string, SessionShareSummaryEntry> = {}
    for (const row of result.rows) {
      const expiresIso = toIso(row.expires_at)
      const existing = sessions[row.session_id]
      if (existing === undefined) {
        sessions[row.session_id] = {
          count: 1,
          canRevokeAll: mayRevoke(row, actor, actorId),
          mode: row.mode,
          soonestExpiresAt: expiresIso,
          latestExpiresAt: expiresIso,
          hasGuest: row.audience_kind === 'guest',
          hasNamedUser: row.audience_kind === 'user',
        }
      } else {
        sessions[row.session_id] = {
          count: existing.count + 1,
          canRevokeAll: existing.canRevokeAll && mayRevoke(row, actor, actorId),
          mode: existing.mode === 'rw' || row.mode === 'rw' ? 'rw' : 'ro',
          soonestExpiresAt: expiresIso < existing.soonestExpiresAt ? expiresIso : existing.soonestExpiresAt,
          latestExpiresAt: expiresIso > existing.latestExpiresAt ? expiresIso : existing.latestExpiresAt,
          hasGuest: existing.hasGuest || row.audience_kind === 'guest',
          hasNamedUser: existing.hasNamedUser || row.audience_kind === 'user',
        }
      }
    }
    return { policy, sessions }
  }

  async listIncomingForUser(user: UserRow): Promise<SessionShareView[]> {
    const policy = await this.getPolicy()
    if (!policy.enabled) return []
    const actorId = await internalUserId(this.context.pool, this.context.organizationId, user.id)
    if (actorId === null) return []
    const result = await this.context.pool.query<ShareRowRecord>(
      `${SHARE_VIEW_SELECT}
       WHERE s.organization_id = $1 AND s.audience_kind = 'user' AND s.target_user_id = $2
         AND s.revoked_at IS NULL AND s.expires_at > now()
         AND ($3::boolean OR s.runtime_kind <> 'user')
         AND ($4::boolean OR s.mode <> 'rw')
       ORDER BY s.expires_at ASC
       LIMIT 100`,
      [this.context.organizationId, actorId, policy.allowPersonalShares, policy.allowRwShares],
    )
    return result.rows.map(row => toShareView(row))
  }

  async listForAdmin(options: { includeInactive?: boolean; limit?: number } = {}): Promise<SessionShareView[]> {
    const limit = Math.min(200, Math.max(1, options.limit ?? 100))
    const activeOnly = options.includeInactive !== true
    const result = await this.context.pool.query<ShareRowRecord>(
      `${SHARE_VIEW_SELECT}
       WHERE s.organization_id = $1
         ${activeOnly ? 'AND s.revoked_at IS NULL AND s.expires_at > now()' : ''}
       ORDER BY (s.revoked_at IS NULL AND s.expires_at > now()) DESC, s.created_at DESC
       LIMIT $2`,
      [this.context.organizationId, limit],
    )
    return result.rows.map(row => toShareView(row))
  }

  private async revokeGrants(
    client: Queryable, actor: UserRow,
    target: { shareId: string; reason?: 'sharer' | 'admin' } | { runtimeId: RuntimeId; sessionId: string },
  ): Promise<string[]> {
    const org = this.context.organizationId
    const actorId = await internalUserId(client, org, actor.id)
    if (actorId === null) throw new SessionShareError(403, 'forbidden', 'Account is unavailable.')
    const single = 'shareId' in target
    // Lock the entire active set in a stable order. No partial revocation if
    // even one grant belongs to an owner the caller cannot act for.
    const { rows } = await client.query<ShareOwners & { id: string }>(
      `SELECT s.id, ${SHARE_OWNERS} FROM harness.session_shares s ${SHARE_PROJECT}
       WHERE s.organization_id = $1 AND ${single ? 's.id = $2' :
         's.runtime_id = $2 AND s.session_id = $3 AND s.revoked_at IS NULL AND s.expires_at > now()'}
       ORDER BY s.id FOR UPDATE OF s`,
      single ? [org, target.shareId] : [org, target.runtimeId, target.sessionId],
    )
    if (rows.length === 0) {
      if (single) throw new SessionShareError(404, 'share-not-found', 'Session share not found.')
      return []
    }
    if (rows.some(row => !mayRevoke(row, actor, actorId))) {
      throw new SessionShareError(403, 'forbidden', 'You cannot revoke this session share.')
    }
    const ids = rows.map(row => row.id)
    await client.query(
      `UPDATE harness.session_shares
       SET revoked_at = COALESCE(revoked_at, now()),
           revoked_by_user_id = COALESCE(revoked_by_user_id, $3),
           revoke_reason = COALESCE(revoke_reason, $4, CASE WHEN $5 AND sharer_user_id <> $3 THEN 'admin' ELSE 'sharer' END)
       WHERE organization_id = $1 AND id = ANY($2::uuid[])`,
      [org, ids, actorId, single ? target.reason : null, actor.role === 'admin'],
    )
    await client.query(
      `UPDATE harness.session_share_guests SET revoked_at = now()
       WHERE organization_id = $1 AND share_id = ANY($2::uuid[]) AND revoked_at IS NULL`,
      [org, ids],
    )
    return ids
  }

  async revokeAllForSession(actor: UserRow, runtimeId: RuntimeId, sessionId: string): Promise<string[]> {
    return transaction(this.context.pool, client => this.revokeGrants(client, actor, { runtimeId, sessionId }))
  }

  async revokeShare(actor: UserRow, shareId: string, reason?: 'sharer' | 'admin'): Promise<SessionShareView> {
    if (!UUID_RE.test(shareId)) throw new SessionShareError(400, 'invalid-share-id', 'Invalid share id.')
    return transaction(this.context.pool, async (client) => {
      await this.revokeGrants(client, actor, { shareId, ...(reason === undefined ? {} : { reason }) })
      const viewRow = (await client.query<ShareRowRecord>(
        `${SHARE_VIEW_SELECT} WHERE s.organization_id = $1 AND s.id = $2`,
        [this.context.organizationId, shareId],
      )).rows[0]
      if (viewRow === undefined) throw new SessionShareError(404, 'share-not-found', 'Session share not found.')
      return toShareView(viewRow)
    })
  }

  async inspectToken(rawToken: string): Promise<SessionSharePublicInfo> {
    if (!SHARE_TOKEN_RE.test(rawToken)) return { status: 'not-found' }
    const policy = await this.getPolicy()
    const result = await this.context.pool.query<ShareRowRecord>(
      `${SHARE_VIEW_SELECT} WHERE s.organization_id = $1 AND s.token_hash = $2`,
      [this.context.organizationId, sha256Bytes(rawToken)],
    )
    const row = result.rows[0]
    if (row === undefined) return { status: 'not-found' }
    const view = toShareView(row)
    if (view.revokedAt !== undefined) return { status: 'revoked', shareId: view.id }
    if (!view.active) return { status: 'expired', shareId: view.id }
    if (!policy.enabled
      || (view.audience === 'guest' && !policy.allowGuestLinks)
      || (view.runtimeKind === 'user' && !policy.allowPersonalShares)
      || (view.mode === 'rw' && !policy.allowRwShares)) {
      return { status: 'disabled', shareId: view.id }
    }
    return {
      status: 'active',
      shareId: view.id,
      audience: view.audience,
      mode: view.mode,
      runtimeKind: view.runtimeKind,
      runtimeId: view.runtimeId,
      nodeId: view.nodeId,
      ...(view.projectId === undefined ? {} : { projectId: view.projectId }),
      ...(view.projectName === undefined ? {} : { projectName: view.projectName }),
      sharerDisplayName: view.sharerDisplayName,
      ...(view.sessionTitle === undefined ? {} : { sessionTitle: view.sessionTitle }),
      ...(view.label === undefined ? {} : { label: view.label }),
      hasPasscode: view.hasPasscode,
      expiresAt: view.expiresAt,
      ...(view.targetUsername === undefined ? {} : { targetUsername: view.targetUsername }),
    }
  }

  async redeemGuest(rawToken: string, input: {
    passcode?: string
    visitor: LinkIdentity
    ip?: string
    userAgent?: string
  }): Promise<{ shareId: string; cookieToken: string; expiresAt: number; destinationPath: string }> {
    if (!SHARE_TOKEN_RE.test(rawToken)) {
      throw new SessionShareError(404, 'share-not-found', 'Share link is invalid or expired.')
    }
    const policy = await this.getPolicy()
    if (!policy.enabled || !policy.allowGuestLinks) {
      throw new SessionShareError(403, 'share-disabled', 'External guest sharing is disabled.')
    }
    const lookup = (await this.context.pool.query<{
      id: string
      runtime_id: string
      runtime_kind: 'user' | 'project'
      node_id: string
      project_public_id: string | null
      audience_kind: SessionShareAudience
      mode: SessionShareMode
      passcode_hash: string | null
      expires_at: Date | string
      revoked_at: Date | string | null
    }>(
      `SELECT s.id, s.runtime_id, s.runtime_kind, e.node_id, p.public_id::text AS project_public_id,
              s.audience_kind, s.mode, s.passcode_hash, s.expires_at, s.revoked_at
       FROM harness.session_shares s
       JOIN harness.runtime_environments e ON e.organization_id = s.organization_id AND e.id = s.runtime_id AND e.retired_at IS NULL
       LEFT JOIN harness.projects p ON p.organization_id = s.organization_id AND p.id = s.project_id
       WHERE s.organization_id = $1 AND s.token_hash = $2`,
      [this.context.organizationId, sha256Bytes(rawToken)],
    )).rows[0]
    if (lookup === undefined) throw new SessionShareError(404, 'share-not-found', 'Share link is invalid or expired.')
    if (lookup.revoked_at !== null || toMs(lookup.expires_at) <= Date.now()) {
      throw new SessionShareError(410, 'share-expired', 'This session share has expired or been revoked.')
    }
    if (lookup.audience_kind !== 'guest') {
      throw new SessionShareError(403, 'share-login-required', 'This share link requires signing in with the designated account.')
    }
    if ((lookup.runtime_kind === 'user' && !policy.allowPersonalShares) || (lookup.mode === 'rw' && !policy.allowRwShares)) {
      throw new SessionShareError(403, 'share-disabled', 'This share mode is disabled by organization policy.')
    }

    if (lookup.passcode_hash !== null) {
      this.checkPasscodeRateLimit(lookup.id, input.ip)
      const submitted = input.passcode ?? ''
      const ok = submitted.length >= MIN_PASSCODE_LENGTH && submitted.length <= MAX_PASSCODE_LENGTH
        && await argon2.verify(lookup.passcode_hash, submitted).catch(() => false)
      if (!ok) {
        this.recordPasscodeFailure(lookup.id, input.ip)
        throw new SessionShareError(401, 'invalid-passcode', 'Incorrect share passcode.')
      }
    } else {
      // Equalize timing slightly against absent passcode probes only when a passcode was sent.
      if (input.passcode !== undefined && input.passcode !== '') {
        await argon2.verify(DUMMY_PASSCODE_HASH, input.passcode.slice(0, MAX_PASSCODE_LENGTH)).catch(() => false)
      }
    }

    const { visitor } = input
    const guestName = (visitor.kind === 'external' ? 'external/' : '@') + visitor.username.slice(0, 55)
    const cookieToken = randomBytes(32).toString('base64url')
    const cookieHash = sha256Bytes(cookieToken)
    const expiresAt = Math.min(toMs(lookup.expires_at), visitor.expiresAt.getTime())

    await transaction(this.context.pool, async (client) => {
      await client.query(
        `INSERT INTO harness.session_share_guests (
           organization_id, share_id, cookie_hash, guest_name, source_ip, user_agent, expires_at, viewer_kind, viewer_session
         ) SELECT $1,$2,$3,$4,$5::inet,$6,$7,kind,session_id FROM harness.link_identities
           WHERE organization_id=$1 AND kind=$8 AND session_id=$9 AND user_id=$10`,
        [
          this.context.organizationId,
          lookup.id,
          cookieHash,
          guestName,
          input.ip && input.ip !== '' ? input.ip : null,
          input.userAgent?.slice(0, 512) ?? null,
          new Date(expiresAt),visitor.kind,visitor.sessionId,visitor.userId,
        ],
      )
    })

    // Confirm the full live authority chain (sharer active, computer use allowed, etc.) before handing out the session.
    const verified = await this.authenticateShare({ shareId: lookup.id, guestCookie: cookieToken })
    if (verified === null) {
      await this.revokeGuestCookie(cookieToken)
      throw new SessionShareError(403, 'share-unavailable', 'Sharer permissions are no longer active for this session.')
    }

    await this.recordEntry(verified, visitor)
    return {
      shareId: lookup.id,
      cookieToken,
      expiresAt,
      destinationPath: shareDestinationPath({
        shareId: lookup.id,
        runtimeId: lookup.runtime_id as RuntimeId,
        nodeId: lookup.node_id as RuntimeNodeId,
        runtimeKind: lookup.runtime_kind,
        ...(lookup.project_public_id === null ? {} : { projectId: publicNumber(lookup.project_public_id, 'project') }),
      }),
    }
  }

  async redeemNamedUser(rawToken: string, user: UserRow): Promise<{ shareId: string; destinationPath: string }> {
    if (!SHARE_TOKEN_RE.test(rawToken)) {
      throw new SessionShareError(404, 'share-not-found', 'Share link is invalid or expired.')
    }
    const row = (await this.context.pool.query<{ id: string }>(
      `SELECT id FROM harness.session_shares WHERE organization_id = $1 AND token_hash = $2`,
      [this.context.organizationId, sha256Bytes(rawToken)],
    )).rows[0]
    if (row === undefined) throw new SessionShareError(404, 'share-not-found', 'Share link is invalid or expired.')
    const auth = await this.authenticateShare({ shareId: row.id, loggedInUser: user })
    if (auth === null) {
      throw new SessionShareError(403, 'forbidden', 'This session share is not authorized for your account or has expired.')
    }
    await this.recordEntry(auth)
    return {
      shareId: auth.shareId,
      destinationPath: shareDestinationPath({
        shareId: auth.shareId,
        runtimeId: auth.runtimeId,
        nodeId: auth.nodeId,
        runtimeKind: auth.runtimeKind,
        ...(auth.scope.kind === 'project' ? { projectId: auth.scope.projectId } : {}),
      }),
    }
  }

  private async recordEntry(share: AuthenticatedShareSession, visitor?: LinkIdentity): Promise<void> {
    const recorded = await this.context.pool.query(
      `WITH entered AS (
        UPDATE harness.session_shares s SET last_accessed_at=now(),last_accessor_label=$3,access_count=access_count+1
        WHERE organization_id=$1 AND id=$2 AND revoked_at IS NULL AND expires_at>now() AND (
          (audience_kind='user' AND $4::text IS NULL) OR
          (audience_kind='guest' AND EXISTS (SELECT 1 FROM harness.link_identities i
            WHERE i.organization_id=s.organization_id AND i.kind=$4 AND i.user_id=$5 AND i.session_id=$6)))
        RETURNING organization_id,id,target_user_id)
       INSERT INTO harness.link_visits(organization_id,viewer_kind,viewer_id,share_id,action)
       SELECT organization_id,coalesce($4,'internal'),coalesce($5::uuid,target_user_id),id,'session' FROM entered`,
      [this.context.organizationId,share.shareId,share.actorDisplayName,visitor?.kind,visitor?.userId,visitor?.sessionId])
    if (!recorded.rowCount) throw new SessionShareError(403, 'share-unavailable', 'Access is no longer available.')
  }

  /** Return no identifying details for a mismatched or unrecognized browser.
   * @param shareId - Share selected by the disconnected page.
   * @param viewer - Entry cookie, verified member account and current link login, when present.
   * @returns A display reason without granting access to the conversation.
   */
  async denialReason(shareId: string, viewer: ShareDenialViewer): Promise<SessionSharePublicInfo['status']> {
    const { guestCookie, account, login } = viewer
    // The browser drops the share cookie at expiry. Only the login that entered this link can still explain it.
    const result = await this.context.pool.query<{ reason: SessionSharePublicInfo['status'] }>(
      `SELECT CASE WHEN s.revoked_at IS NOT NULL THEN 'revoked'
        WHEN s.expires_at<=now() THEN 'expired' WHEN g.viewer_disabled THEN 'viewer-disabled'
        ELSE 'not-found' END AS reason FROM harness.session_shares s
       LEFT JOIN harness.session_share_guests g ON g.organization_id=s.organization_id AND g.share_id=s.id AND g.cookie_hash=$3
       WHERE s.organization_id=$1 AND s.id=$2 AND (g.id IS NOT NULL OR EXISTS
         (SELECT 1 FROM harness.users u WHERE u.id=s.target_user_id AND u.organization_id=s.organization_id AND u.public_id=$4)
         OR (s.revoked_at IS NULL AND s.expires_at<=now() AND EXISTS (
           SELECT 1 FROM harness.session_share_guests entry
           WHERE entry.organization_id=s.organization_id AND entry.share_id=s.id AND entry.revoked_at IS NULL
             AND entry.viewer_kind=$5 AND entry.viewer_session=$6)))`,
      [this.context.organizationId, shareId, guestCookie ? sha256Bytes(guestCookie) : null, account, login?.kind, login?.sessionId])
    return result.rows[0]?.reason ?? 'not-found'
  }

  async authenticateShare(input: {
    shareId: string
    guestCookie?: string
    loggedInUser?: UserRow
  }): Promise<AuthenticatedShareSession | null> {
    if (!UUID_RE.test(input.shareId)) return null
    const guestHash = input.guestCookie && input.guestCookie !== '' ? sha256Bytes(input.guestCookie) : null
    const userPublicId = input.loggedInUser?.id ?? null
    if (guestHash === null && userPublicId === null) return null

    const result = await this.context.pool.query<{
      share_id: string
      runtime_id: string
      runtime_kind: 'user' | 'project'
      session_id: string
      session_title: string | null
      label: string | null
      audience_kind: SessionShareAudience
      mode: SessionShareMode
      expires_at: Date | string
      node_id: string
      node_name: string
      sharer_public_id: string
      sharer_username: string
      sharer_display_name: string
      sharer_role: 'admin' | 'member'
      sharer_home_path: string
      sharer_auto_review: boolean
      project_public_id: string | null
      project_name: string | null
      project_path: string | null
      viewer_kind: 'internal' | 'external'
      viewer_username: string
      viewer_id: string
      guest_session_id: string | null
      guest_name: string | null
      guest_expires_at: Date | string | null
      target_public_id: string | null
      target_display_name: string | null
      policy_enabled: boolean
      policy_guest: boolean
      policy_personal: boolean
      policy_rw: boolean
    }>(
      `SELECT
         s.id AS share_id, s.runtime_id, s.runtime_kind, s.session_id, s.session_title, s.label,
         s.audience_kind, s.mode, s.expires_at,
         e.node_id, n.name::text AS node_name,
         sharer.public_id::text AS sharer_public_id,
         sharer.username::text AS sharer_username,
         sharer.display_name AS sharer_display_name,
         sharer_m.role AS sharer_role,
         sharer.home_path AS sharer_home_path,
         sharer.auto_review_eligible AS sharer_auto_review,
         p.public_id::text AS project_public_id,
         p.name::text AS project_name,
         pm.local_path AS project_path,
         COALESCE(viewer.kind, 'internal') AS viewer_kind,
         COALESCE(viewer.username,target_u.username::text) AS viewer_username,
         COALESCE(viewer.account::text,viewer.user_id::text,target_u.public_id::text) AS viewer_id,
         g.id AS guest_session_id,
         g.guest_name,
         g.expires_at AS guest_expires_at,
         target_u.public_id::text AS target_public_id,
         target_u.display_name AS target_display_name,
         COALESCE(pol.enabled, true) AS policy_enabled,
         COALESCE(pol.allow_guest_links, true) AS policy_guest,
         COALESCE(pol.allow_personal_shares, true) AS policy_personal,
         COALESCE(pol.allow_rw_shares, true) AS policy_rw
       FROM harness.session_shares s
       JOIN harness.organizations o ON o.id = s.organization_id AND o.status = 'active'
       JOIN harness.runtime_environments e ON e.organization_id = s.organization_id AND e.id = s.runtime_id AND e.retired_at IS NULL
       JOIN harness.compute_nodes n ON n.organization_id = e.organization_id AND n.id = e.node_id AND n.status = 'active'
       JOIN harness.users sharer ON sharer.organization_id = s.organization_id AND sharer.id = s.sharer_user_id
         AND sharer.status = 'active' AND sharer.deleted_at IS NULL
       JOIN harness.memberships sharer_m ON sharer_m.organization_id = sharer.organization_id
         AND sharer_m.user_id = sharer.id AND sharer_m.status = 'active'
       JOIN harness.password_credentials sharer_c ON sharer_c.user_id = sharer.id AND NOT sharer_c.must_change_password
       JOIN harness.computer_use_permissions grant_row
         ON (grant_row.organization_id, grant_row.node_id, grant_row.user_id) = (s.organization_id, e.node_id, sharer.id)
         AND grant_row.enabled
       LEFT JOIN harness.session_share_policies pol ON pol.organization_id = s.organization_id
       LEFT JOIN harness.projects p ON p.organization_id = s.organization_id AND p.id = s.project_id
         AND p.status = 'active' AND p.kind = 'standard'
       LEFT JOIN harness.project_mounts pm ON pm.organization_id = p.organization_id AND pm.project_id = p.id
         AND pm.node_id = e.node_id AND pm.status = 'active'
       LEFT JOIN harness.project_members sharer_pm ON sharer_pm.organization_id = p.organization_id
         AND sharer_pm.project_id = p.id AND sharer_pm.user_id = sharer.id
       LEFT JOIN harness.session_share_guests g ON g.organization_id = s.organization_id
         AND g.share_id = s.id AND $3::bytea IS NOT NULL AND g.cookie_hash = $3
         AND g.revoked_at IS NULL AND g.expires_at > now()
       LEFT JOIN harness.link_identities viewer ON viewer.organization_id=g.organization_id
         AND viewer.kind=g.viewer_kind AND viewer.session_id=g.viewer_session
       LEFT JOIN harness.users target_u ON target_u.organization_id = s.organization_id
         AND target_u.id = s.target_user_id AND target_u.status = 'active' AND target_u.deleted_at IS NULL
         AND $4::bigint IS NOT NULL AND target_u.public_id = $4
       LEFT JOIN harness.memberships target_m ON target_m.organization_id = target_u.organization_id
         AND target_m.user_id = target_u.id AND target_m.status = 'active'
       WHERE s.organization_id = $1 AND s.id = $2
         AND s.revoked_at IS NULL AND s.expires_at > now()
         AND (
           (s.runtime_kind = 'user' AND s.owner_user_id = sharer.id)
           OR (s.runtime_kind = 'project' AND p.id IS NOT NULL AND pm.local_path IS NOT NULL
             AND (sharer_m.role = 'admin' OR sharer_pm.access_mode = 'rw'))
         )
         AND (
           (s.audience_kind = 'guest' AND viewer.session_id IS NOT NULL)
           OR (s.audience_kind = 'user' AND target_u.id IS NOT NULL AND target_m.user_id IS NOT NULL)
         )`,
      [this.context.organizationId, input.shareId, guestHash, userPublicId],
    )
    const row = result.rows[0]
    if (row === undefined) return null
    if (!row.policy_enabled) return null
    if (row.audience_kind === 'guest' && !row.policy_guest) return null
    if (row.runtime_kind === 'user' && !row.policy_personal) return null
    if (row.mode === 'rw' && !row.policy_rw) return null

    const shareExpiresAt = toMs(row.expires_at)
    const guestExpiresAt = row.guest_expires_at === null ? Infinity : toMs(row.guest_expires_at)
    const expiresAt = Math.min(shareExpiresAt, guestExpiresAt)
    if (expiresAt <= Date.now()) return null

    const sharer: UserRow = {
      id: publicNumber(row.sharer_public_id, 'user'),
      username: row.sharer_username,
      displayName: row.sharer_display_name,
      role: row.sharer_role === 'admin' ? 'admin' : 'user',
      status: 'active',
      homePath: row.sharer_home_path,
      mustChangePassword: false,
      autoReviewEligible: row.sharer_auto_review,
    }
    const runtimeId = row.runtime_id as RuntimeId
    const nodeId = row.node_id as RuntimeNodeId

    let scope: PrincipalScope
    let runtime: AuthenticatedShareSession['runtime']
    if (row.runtime_kind === 'project') {
      if (row.project_public_id === null || row.project_name === null || row.project_path === null) return null
      const projectId = publicNumber(row.project_public_id, 'project')
      scope = {
        kind: 'project',
        projectId,
        projectName: row.project_name,
        mode: row.mode,
        canManage: false,
      }
      runtime = {
        kind: 'project',
        id: projectId,
        runtimeId,
        name: row.project_name,
        path: row.project_path,
      }
    } else {
      scope = { kind: 'personal' }
      runtime = {
        kind: 'user',
        id: sharer.id,
        runtimeId,
        username: sharer.username,
        homePath: sharer.homePath,
      }
    }

    const actorDisplayName = row.audience_kind === 'guest'
      ? (row.guest_name ?? 'External Guest')
      : (row.target_display_name ?? input.loggedInUser?.displayName ?? 'Collaborator')
    const actorUserId = row.audience_kind === 'user' && row.target_public_id !== null
      ? publicNumber(row.target_public_id, 'user')
      : undefined

    return {
      shareId: row.share_id,
      runtimeId,
      nodeId,
      nodeName: row.node_name,
      runtimeKind: row.runtime_kind,
      sessionId: row.session_id,
      ...(row.session_title === null ? {} : { sessionTitle: row.session_title }),
      ...(row.label === null ? {} : { label: row.label }),
      mode: row.mode,
      audience: row.audience_kind,
      expiresAt,
      sharer,
      scope,
      runtime,
      actorDisplayName,
      viewer: { kind: row.viewer_kind, username: row.viewer_username, id: row.viewer_id },
      ...(actorUserId === undefined ? {} : { actorUserId }),
      ...(row.guest_session_id === null ? {} : { guestSessionId: row.guest_session_id }),
    }
  }

  async authenticateGuestCookie(guestCookie: string): Promise<AuthenticatedShareSession | null> {
    if (guestCookie === '') return null
    const row = (await this.context.pool.query<{ share_id: string }>(
      `SELECT share_id FROM harness.session_share_guests
       WHERE organization_id = $1 AND cookie_hash = $2 AND revoked_at IS NULL AND expires_at > now()`,
      [this.context.organizationId, sha256Bytes(guestCookie)],
    )).rows[0]
    if (row === undefined) return null
    return this.authenticateShare({ shareId: row.share_id, guestCookie })
  }

  async revokeGuestCookie(cookieToken: string): Promise<void> {
    if (cookieToken === '') return
    await this.context.pool.query(
      `UPDATE harness.session_share_guests
       SET revoked_at = COALESCE(revoked_at, now())
       WHERE organization_id = $1 AND cookie_hash = $2 AND revoked_at IS NULL`,
      [this.context.organizationId, sha256Bytes(cookieToken)],
    )
  }
}
