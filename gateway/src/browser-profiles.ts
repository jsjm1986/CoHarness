/**
 * PostgreSQL-backed Managed Browser Profile registry, Runtime-scoped grant
 * management, exclusive lease/FIFO queue coordinator, and audit service.
 * @module
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  browserFingerprintSchema,
  generateUniqueFingerprint,
  mergeFingerprintUpdate,
  toPlaintextFingerprintView,
  type BrowserEngineKind,
  type BrowserFingerprintConfig,
  type BrowserFingerprintInput,
  type FingerprintEnforcementLevel,
  type FingerprintPlatform,
} from './browser-profile-fingerprint.ts'
import {
  findExitIpCollisions,
  type ProxyExitCheckResult,
  type ProxyExitRiskLevel,
} from './browser-profile-proxy-check.ts'
import {
  DEFAULT_SENSITIVE_URL_DENYLIST,
  validateHostProfileMountPath,
  type BrowserUrlPolicy,
} from './browser-profile-policy.ts'
import type { PostgresRuntimeContext } from './postgres/runtime-context.ts'

/** Structured service error with HTTP status and stable machine code. */
export class BrowserProfileError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'BrowserProfileError'
  }
}

export type BrowserProfileScope = 'system' | 'user' | 'temporary'
export type BrowserProfileSourceKind = 'managed' | 'mounted_host_profile'
export type BrowserProfileStatus = 'active' | 'disabled' | 'resetting'
export type BrowserGrantTargetKind = 'user_runtime' | 'project_runtime'
export type BrowserControlOwner = 'human' | 'agent'
export type BrowserLeaseHolderKind = 'session' | 'admin_maintenance'
export type BrowserAuditActorMode = 'human' | 'agent' | 'admin_maintenance' | 'system'
export type BrowserAuditEventType =
  | 'profile.created' | 'profile.updated' | 'profile.mounted' | 'profile.detached'
  | 'profile.reset' | 'profile.deleted' | 'proxy.checked' | 'grant.created' | 'grant.revoked'
  | 'lease.acquired' | 'lease.queued' | 'lease.handoff' | 'lease.released'
  | 'navigation.allowed' | 'navigation.blocked' | 'devtools.blocked' | 'cdp.blocked'

export type { BrowserEngineKind, FingerprintEnforcementLevel, ProxyExitCheckResult, ProxyExitRiskLevel }

/** Active lease snapshot for a managed browser profile. */
export interface BrowserProfileLeaseView {
  readonly id: string
  readonly profileId: string
  readonly fencing: number
  readonly holderKey: string
  readonly holderKind: BrowserLeaseHolderKind
  readonly runtimeId: string | null
  readonly rootSessionId: string | null
  readonly actorUserId: string
  readonly actorPublicUserId: number | null
  readonly actorUsername: string | null
  readonly controlOwner: BrowserControlOwner
  readonly handoffReason: string | null
  readonly state: 'held' | 'stopping' | 'released'
  readonly acquiredAt: string
  readonly heartbeatAt: string
  readonly lastActivityAt: string
}

/** Queued waiter snapshot for an occupied profile. */
export interface BrowserProfileQueueEntryView {
  readonly id: string
  readonly profileId: string
  readonly position: number
  readonly holderKey: string
  readonly runtimeId: string | null
  readonly rootSessionId: string | null
  readonly actorUserId: string
  readonly actorUsername: string | null
  readonly queuedAt: string
}

/** Complete profile view with explicit plaintext fingerprint and current occupancy state. */
export interface BrowserProfileView {
  readonly id: string
  readonly organizationId: string
  readonly nodeId: string
  readonly nodeName: string
  readonly scope: BrowserProfileScope
  readonly ownerUserId: string | null
  readonly ownerPublicUserId: number | null
  readonly ownerUsername: string | null
  readonly sourceKind: BrowserProfileSourceKind
  readonly engineKind: BrowserEngineKind
  readonly displayName: string
  readonly siteTags: readonly string[]
  readonly notes: string | null
  readonly storageSubpath: string | null
  readonly hostUserDataDir: string | null
  readonly hostProfileDirectory: string | null
  readonly fingerprint: BrowserFingerprintConfig & { readonly collisionKey: string; readonly enforcementLevel: FingerprintEnforcementLevel }
  readonly policy: BrowserUrlPolicy
  readonly idleReleaseSeconds: number
  readonly status: BrowserProfileStatus
  readonly lastVerifiedLoginAt: string | null
  readonly lastExitIp: string | null
  readonly lastExitCountry: string | null
  readonly lastExitAsn: string | null
  readonly lastExitOrg: string | null
  readonly lastExitRisk: ProxyExitRiskLevel | null
  readonly lastProxyCheckedAt: string | null
  readonly ipCollisions?: readonly { readonly profileId: string; readonly displayName: string; readonly sharedSiteTags: readonly string[] }[]
  readonly createdAt: string
  readonly updatedAt: string
  readonly activeLease: BrowserProfileLeaseView | null
  readonly queueDepth: number
  /** Present on Runtime-scoped queries: whether the caller may use Agent browser-use on this profile. */
  readonly allowAgentUse?: boolean
  /** Present on Runtime-scoped queries: caller's 1-based queue position if waiting. */
  readonly callerQueuePosition?: number | null
  /** Only the calling Session's agent wait, for attaching a viewer without creating a queue entry. */
  readonly callerAgentQueueId?: string
  /** Present on Runtime-scoped queries: whether caller's session holds the active lease. */
  readonly callerHoldsLease?: boolean
}

/** Durable grant binding one system profile to a user Runtime or project Runtime. */
export interface BrowserProfileGrantView {
  readonly id: string
  readonly profileId: string
  readonly targetKind: BrowserGrantTargetKind
  readonly targetUserId: string | null
  readonly targetPublicUserId: number | null
  readonly targetUsername: string | null
  readonly targetProjectId: string | null
  readonly targetPublicProjectId: number | null
  readonly targetProjectName: string | null
  readonly allowAgentUse: boolean
  readonly allowProjectRoMembers: boolean
  readonly expiresAt: string | null
  readonly createdAt: string
  readonly revokedAt: string | null
}

/** Durable audit row for one profile event. */
export interface BrowserProfileAuditEventView {
  readonly id: number
  readonly profileId: string
  readonly nodeId: string
  readonly actorUserId: string | null
  readonly actorUsername: string | null
  readonly runtimeId: string | null
  readonly sessionId: string | null
  readonly leaseId: string | null
  readonly actorMode: BrowserAuditActorMode
  readonly eventType: BrowserAuditEventType
  readonly targetDomain: string | null
  readonly targetPath: string | null
  readonly detail: Record<string, unknown>
  readonly createdAt: string
}

/** Caller session identity for lease acquisition, queueing, and handoff. */
export interface BrowserSessionCaller {
  readonly organizationId: string
  readonly nodeId: string
  readonly runtimeId: string
  readonly runtimeKind: 'user' | 'project'
  readonly userId: string
  readonly projectId: string | null
  readonly projectRole?: 'rw' | 'ro'
  readonly rootSessionId: string
}

/** Outcome of requesting exclusive access to a profile. */
export type LeaseAcquireResult =
  | { readonly status: 'acquired'; readonly lease: BrowserProfileLeaseView; readonly reused: boolean }
  | {
    readonly status: 'queued'
    readonly queueId: string
    /** True for an existing ticket, including a poll by its creator. */
    readonly reused: boolean
    readonly requestedControl: BrowserControlOwner
    readonly position: number
    readonly aheadCount: number
    readonly holderUsername: string | null
  }

/** Create input for a system or user browser profile. */
export interface CreateBrowserProfileInput {
  readonly nodeId: string
  readonly scope: Exclude<BrowserProfileScope, 'temporary'>
  readonly ownerUserId: string | null
  readonly createdByUserId: string
  readonly sourceKind: BrowserProfileSourceKind
  readonly engineKind?: BrowserEngineKind
  readonly displayName: string
  readonly siteTags?: readonly string[]
  readonly notes?: string | null
  readonly hostUserDataDir?: string
  readonly hostProfileDirectory?: string
  readonly fingerprint?: BrowserFingerprintInput
  readonly disableDevtools?: boolean
  readonly urlPolicyMode?: 'denylist' | 'allowlist'
  readonly allowedDomains?: readonly string[]
  readonly deniedUrlPatterns?: readonly string[]
  readonly idleReleaseSeconds?: number
}

/** Update input for an existing browser profile. */
export interface UpdateBrowserProfileInput {
  readonly displayName?: string
  readonly engineKind?: BrowserEngineKind
  readonly siteTags?: readonly string[]
  readonly notes?: string | null
  readonly fingerprint?: BrowserFingerprintInput
  readonly disableDevtools?: boolean
  readonly urlPolicyMode?: 'denylist' | 'allowlist'
  readonly allowedDomains?: readonly string[]
  readonly deniedUrlPatterns?: readonly string[]
  readonly idleReleaseSeconds?: number
  readonly status?: 'active' | 'disabled'
}

/** Options controlling host Chrome profile mount path safety and platform defaults. */
export interface BrowserProfileServiceOptions {
  readonly temporaryIdleSeconds?: number
  readonly hostMountAllowedRoots: readonly string[]
  readonly hostMountForbiddenRoots: readonly string[]
  readonly hostPlatform?: FingerprintPlatform
  readonly hostArch?: 'arm' | 'x86'
  readonly hostChromeVersion?: { readonly major: string; readonly full: string }
}

/** Compute deterministic exclusive-lease holder key for one root session or admin maintenance login. */
export function browserLeaseHolderKey(
  input: { readonly kind: 'session'; readonly organizationId: string; readonly runtimeId: string; readonly rootSessionId: string }
    | { readonly kind: 'admin_maintenance'; readonly organizationId: string; readonly adminUserId: string },
): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

function isoString(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function normalizeStringList(values: readonly string[] | undefined, maxItems = 64, maxLen = 256): string[] {
  if (values === undefined) return []
  const unique = new Set<string>()
  for (const raw of values) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (trimmed.length > maxLen) throw new BrowserProfileError(400, 'invalid-policy-entry', `List entry exceeds ${maxLen} characters`)
    unique.add(trimmed)
    if (unique.size > maxItems) throw new BrowserProfileError(400, 'too-many-entries', `List exceeds ${maxItems} entries`)
  }
  return [...unique]
}

interface ProfileRow {
  id: string
  organization_id: string
  node_id: string
  node_name: string
  scope: BrowserProfileScope
  owner_user_id: string | null
  owner_public_id: number | null
  owner_username: string | null
  source_kind: BrowserProfileSourceKind
  engine_kind: BrowserEngineKind
  display_name: string
  site_tags: string[]
  notes: string | null
  storage_subpath: string | null
  host_user_data_dir: string | null
  host_profile_directory: string | null
  fingerprint_config: unknown
  disable_devtools: boolean
  url_policy_mode: 'denylist' | 'allowlist'
  allowed_domains: string[]
  denied_url_patterns: string[]
  idle_release_seconds: number
  status: BrowserProfileStatus
  last_verified_login_at: Date | string | null
  last_exit_ip: string | null
  last_exit_country: string | null
  last_exit_asn: string | null
  last_exit_org: string | null
  last_exit_risk: ProxyExitRiskLevel | null
  last_proxy_checked_at: Date | string | null
  created_at: Date | string
  updated_at: Date | string
  lease_id: string | null
  lease_fencing: string | number | null
  lease_holder_key: string | null
  lease_holder_kind: BrowserLeaseHolderKind | null
  lease_runtime_id: string | null
  lease_root_session_id: string | null
  lease_actor_user_id: string | null
  lease_actor_public_id: number | null
  lease_actor_username: string | null
  lease_control_owner: BrowserControlOwner | null
  lease_handoff_reason: string | null
  lease_state: 'held' | 'stopping' | 'released' | null
  lease_acquired_at: Date | string | null
  lease_heartbeat_at: Date | string | null
  lease_last_activity_at: Date | string | null
  queue_depth: string | number
  allow_agent_use?: boolean | null
}

function mapProfileRow(row: ProfileRow): BrowserProfileView {
  const fp = browserFingerprintSchema.parse(row.fingerprint_config)
  const activeLease: BrowserProfileLeaseView | null = row.lease_id === null ? null : {
    id: row.lease_id,
    profileId: row.id,
    fencing: Number(row.lease_fencing),
    holderKey: row.lease_holder_key!,
    holderKind: row.lease_holder_kind!,
    runtimeId: row.lease_runtime_id,
    rootSessionId: row.lease_root_session_id,
    actorUserId: row.lease_actor_user_id!,
    actorPublicUserId: row.lease_actor_public_id,
    actorUsername: row.lease_actor_username,
    controlOwner: row.lease_control_owner!,
    handoffReason: row.lease_handoff_reason,
    state: row.lease_state!,
    acquiredAt: isoString(row.lease_acquired_at)!,
    heartbeatAt: isoString(row.lease_heartbeat_at)!,
    lastActivityAt: isoString(row.lease_last_activity_at)!,
  }
  return {
    id: row.id,
    organizationId: row.organization_id,
    nodeId: row.node_id,
    nodeName: row.node_name,
    scope: row.scope,
    ownerUserId: row.owner_user_id,
    ownerPublicUserId: row.owner_public_id,
    ownerUsername: row.owner_username,
    sourceKind: row.source_kind,
    engineKind: row.engine_kind ?? 'chromium_lite',
    displayName: row.display_name,
    siteTags: row.site_tags ?? [],
    notes: row.notes,
    storageSubpath: row.storage_subpath,
    hostUserDataDir: row.host_user_data_dir,
    hostProfileDirectory: row.host_profile_directory,
    fingerprint: toPlaintextFingerprintView(fp, row.engine_kind ?? 'chromium_lite'),
    policy: {
      disableDevtools: row.disable_devtools,
      urlPolicyMode: row.url_policy_mode,
      allowedDomains: row.allowed_domains ?? [],
      deniedUrlPatterns: row.denied_url_patterns ?? [],
    },
    idleReleaseSeconds: row.idle_release_seconds,
    status: row.status,
    lastVerifiedLoginAt: isoString(row.last_verified_login_at),
    lastExitIp: row.last_exit_ip ?? null,
    lastExitCountry: row.last_exit_country ?? null,
    lastExitAsn: row.last_exit_asn ?? null,
    lastExitOrg: row.last_exit_org ?? null,
    lastExitRisk: row.last_exit_risk ?? null,
    lastProxyCheckedAt: isoString(row.last_proxy_checked_at),
    createdAt: isoString(row.created_at)!,
    updatedAt: isoString(row.updated_at)!,
    activeLease,
    queueDepth: Number(row.queue_depth ?? 0),
    ...(row.allow_agent_use === undefined || row.allow_agent_use === null ? {} : { allowAgentUse: row.allow_agent_use }),
  }
}

// The caller supplies a single candidate or a queue row. Read membership, runtime placement
// and grant expiry together, including when a previously admitted waiter reaches the front.
const SESSION_ACCESS = `
  SELECT COALESCE(g.allow_agent_use, bp.scope IN ('user', 'temporary')) AS agent, g.expires_at
  FROM harness.browser_profiles bp
  JOIN harness.runtime_environments r ON r.organization_id = bp.organization_id
    AND r.id = candidate.runtime_id AND r.node_id = bp.node_id AND r.retired_at IS NULL
  JOIN harness.users u ON u.id = candidate.actor_user_id AND u.organization_id = bp.organization_id
    AND u.deleted_at IS NULL AND u.status = 'active'
  JOIN harness.memberships m ON m.organization_id = bp.organization_id AND m.user_id = u.id AND m.status = 'active'
  LEFT JOIN harness.project_members pm ON r.owner_kind = 'project' AND pm.organization_id = bp.organization_id
    AND pm.project_id = r.owner_id AND pm.user_id = u.id
  LEFT JOIN harness.browser_profile_grants g ON g.organization_id = bp.organization_id AND g.profile_id = bp.id
    AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
    AND ((r.owner_kind = 'user' AND g.target_user_id = u.id)
      OR (r.owner_kind = 'project' AND g.target_project_id = r.owner_id
        AND (pm.access_mode = 'rw' OR (pm.access_mode = 'ro' AND g.allow_project_ro_members))))
  WHERE bp.id = candidate.profile_id AND bp.deleted_at IS NULL AND bp.status = 'active'
    AND candidate.root_session_id IS NOT NULL AND (r.owner_kind <> 'user' OR r.owner_id = u.id)
    AND ((bp.scope = 'user' AND r.owner_kind = 'user' AND bp.owner_user_id = u.id)
      OR (bp.scope = 'system' AND g.id IS NOT NULL)
      OR (bp.scope = 'temporary' AND bp.temporary_holder_key = candidate.holder_key
        AND (r.owner_kind = 'user' OR pm.user_id IS NOT NULL)))
    AND NOT EXISTS (SELECT 1 FROM harness.session_shares sh WHERE sh.organization_id = bp.organization_id
      AND sh.runtime_id = r.id AND sh.session_id = candidate.root_session_id AND sh.mode = 'rw'
      AND sh.revoked_at IS NULL AND sh.expires_at > clock_timestamp())`

interface ReleaseOptions {
  readonly agentOnly?: boolean
  readonly startupFailed?: boolean
  readonly holderKey?: string
  readonly force?: boolean
  readonly expired?: boolean
  readonly expectedId?: string
  readonly expectedFencing?: number
  readonly actorUserId: string
  readonly reason: string
}

const BASE_PROFILE_SELECT = `
  SELECT
    bp.id, bp.organization_id, bp.node_id, cn.name AS node_name, bp.scope,
    bp.owner_user_id, ou.public_id AS owner_public_id, ou.username AS owner_username,
    bp.source_kind, bp.engine_kind, bp.display_name, bp.site_tags, bp.notes,
    bp.storage_subpath, bp.host_user_data_dir, bp.host_profile_directory,
    bp.fingerprint_config, bp.disable_devtools, bp.url_policy_mode,
    bp.allowed_domains, bp.denied_url_patterns, bp.idle_release_seconds,
    bp.status, bp.last_verified_login_at,
    bp.last_exit_ip, bp.last_exit_country, bp.last_exit_asn,
    bp.last_exit_org, bp.last_exit_risk, bp.last_proxy_checked_at,
    bp.created_at, bp.updated_at,
    l.id AS lease_id, l.fencing AS lease_fencing, l.holder_key AS lease_holder_key,
    l.holder_kind AS lease_holder_kind, l.runtime_id AS lease_runtime_id,
    l.root_session_id AS lease_root_session_id, l.actor_user_id AS lease_actor_user_id,
    lu.public_id AS lease_actor_public_id, lu.username AS lease_actor_username,
    l.control_owner AS lease_control_owner, l.handoff_reason AS lease_handoff_reason,
    l.state AS lease_state, l.acquired_at AS lease_acquired_at,
    l.heartbeat_at AS lease_heartbeat_at, l.last_activity_at AS lease_last_activity_at,
    (SELECT count(*) FROM harness.browser_profile_queue q WHERE q.profile_id = bp.id AND q.state = 'queued') AS queue_depth
  FROM harness.browser_profiles bp
  JOIN harness.compute_nodes cn ON cn.id = bp.node_id AND cn.organization_id = bp.organization_id
  LEFT JOIN harness.users ou ON ou.id = bp.owner_user_id
  LEFT JOIN harness.browser_profile_leases l ON l.profile_id = bp.id AND l.state IN ('held', 'stopping')
  LEFT JOIN harness.users lu ON lu.id = l.actor_user_id
`

/**
 * Durable service owning managed browser profiles, explicit persistent
 * fingerprints, Runtime grants, exclusive leases, FIFO queueing, and audit.
 */
export class BrowserProfileService {
  constructor(
    private readonly context: Pick<PostgresRuntimeContext, 'pool' | 'organizationId' | 'nodeId'>,
    private readonly options: BrowserProfileServiceOptions,
  ) {}

  /** Owning node used to identify responses to forwarded WebSocket upgrades. */
  get nodeId(): PostgresRuntimeContext['nodeId'] { return this.context.nodeId }

  private get pool(): Pool { return this.context.pool }
  private get organizationId(): string { return this.context.organizationId }

  private async withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await fn(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }

  private async lockProfile(client: PoolClient, profileId: string) {
    const { rows } = await client.query<{
      node_id: string; fencing_seq: string; status: BrowserProfileStatus; source_kind: BrowserProfileSourceKind
    }>(`SELECT node_id, fencing_seq, status, source_kind FROM harness.browser_profiles
        WHERE organization_id = $1 AND id = $2 AND node_id = $3 AND deleted_at IS NULL FOR UPDATE`,
    [this.organizationId, profileId, this.context.nodeId])
    if (!rows[0]) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found on this node')
    return rows[0]
  }

  private async access(client: PoolClient, profileId: string, runtimeId: string | null, root: string | null, actor: string) {
    const { rows } = await client.query<{ agent: boolean; expires_at: Date | null }>(
      `SELECT permission.* FROM (SELECT $1::uuid profile_id, $2::uuid runtime_id,
         $3::text root_session_id, $4::uuid actor_user_id, $5::text holder_key) candidate
       CROSS JOIN LATERAL (${SESSION_ACCESS}) permission`, [profileId, runtimeId, root, actor, runtimeId && root
        ? browserLeaseHolderKey({ kind: 'session', organizationId: this.organizationId, runtimeId, rootSessionId: root })
        : null])
    return rows[0]
  }

  private async pruneQueue(client: PoolClient, profileId: string): Promise<void> {
    await client.query(`UPDATE harness.browser_profile_queue candidate SET state = 'expired', settled_at = now()
      WHERE candidate.profile_id = $1 AND candidate.state = 'queued' AND NOT EXISTS (
        SELECT 1 FROM LATERAL (${SESSION_ACCESS}) permission
        WHERE candidate.requested_control = 'human' OR permission.agent
      )`, [profileId])
  }

  /** Recheck a held lease and any queued sessions under the same lock used for granting access. */
  async reconcileAccess(profileId: string): Promise<number | null> {
    return this.withTx(async client => {
      const profile = await this.lockProfile(client, profileId)
      if (profile.status === 'resetting') return null
      return this.reconcileTx(client, profileId)
    })
  }

  private async reconcileTx(client: PoolClient, profileId: string): Promise<number | null> {
    await this.pruneQueue(client, profileId)
    const active = await client.query<{ id: string; actor_user_id: string; runtime_id: string; root_session_id: string; control_owner: BrowserControlOwner }>(
      `SELECT id, actor_user_id, runtime_id, root_session_id, control_owner FROM harness.browser_profile_leases
       WHERE profile_id = $1 AND state = 'held' AND holder_kind = 'session'`, [profileId])
    const row = active.rows[0]
    if (!row) return null
    const permission = await this.access(client, profileId, row.runtime_id, row.root_session_id, row.actor_user_id)
    if (permission && (row.control_owner !== 'agent' || permission.agent)) {
      return permission.expires_at?.getTime() ?? null
    }
    const { promotedLease } = await this.releaseTx(client, profileId, {
      force: true, expectedId: row.id, actorUserId: row.actor_user_id, reason: 'access-revoked',
    })
    if (!promotedLease) return null
    const next = await this.access(client, profileId, promotedLease.runtimeId, promotedLease.rootSessionId, promotedLease.actorUserId)
    return next ? next.expires_at?.getTime() ?? null : Date.now()
  }

  /** List active and disabled profiles on this node, optionally filtered by scope. */
  async listAdminProfiles(filter?: { readonly nodeId?: string; readonly scope?: BrowserProfileScope }): Promise<BrowserProfileView[]> {
    if (filter?.nodeId && filter.nodeId !== this.context.nodeId) throw new BrowserProfileError(409, 'wrong-node', 'Select this node to manage its browser profiles')
    const params: unknown[] = [this.organizationId, this.context.nodeId]
    const clauses = ['bp.organization_id = $1', 'bp.deleted_at IS NULL', 'bp.node_id = $2', 'bp.temporary_holder_key IS NULL']
    if (filter?.scope !== undefined) {
      params.push(filter.scope)
      clauses.push(`bp.scope = $${params.length}`)
    }
    const { rows } = await this.pool.query<ProfileRow>(
      `${BASE_PROFILE_SELECT} WHERE ${clauses.join(' AND ')} ORDER BY bp.scope ASC, bp.created_at DESC`,
      params,
    )
    const profiles = rows.map(mapProfileRow)
    return profiles.map(p => ({
      ...p,
      ipCollisions: findExitIpCollisions(p, profiles.filter(peer => peer.nodeId === p.nodeId)),
    }))
  }

  /** Read one profile by ID within the organization, or null if deleted/missing. */
  async getProfile(profileId: string): Promise<BrowserProfileView | null> {
    const { rows } = await this.pool.query<ProfileRow>(
      `${BASE_PROFILE_SELECT} WHERE bp.organization_id = $1 AND bp.id = $2 AND bp.node_id = $3 AND bp.deleted_at IS NULL`,
      [this.organizationId, profileId, this.context.nodeId],
    )
    if (rows[0] === undefined) return null
    const profile = mapProfileRow(rows[0])
    const collisions = await this.loadSameNodeIpCollisions(profile)
    return { ...profile, ipCollisions: collisions }
  }

  private async loadSameNodeIpCollisions(
    profile: Pick<BrowserProfileView, 'id' | 'nodeId' | 'lastExitIp' | 'siteTags'>,
  ): Promise<readonly { readonly profileId: string; readonly displayName: string; readonly sharedSiteTags: readonly string[] }[]> {
    if (!profile.lastExitIp) return []
    const peers = await this.pool.query<{ id: string; display_name: string; last_exit_ip: string | null; site_tags: string[] }>(
      `SELECT id, display_name, last_exit_ip, site_tags
       FROM harness.browser_profiles
       WHERE organization_id = $1 AND node_id = $2 AND deleted_at IS NULL AND last_exit_ip = $3`,
      [this.organizationId, profile.nodeId, profile.lastExitIp],
    )
    return findExitIpCollisions(
      profile,
      peers.rows.map(r => ({ id: r.id, displayName: r.display_name, lastExitIp: r.last_exit_ip, siteTags: r.site_tags ?? [] })),
    )
  }

  /** Read the raw stored fingerprint (including unmasked proxy credentials for Chrome launch only). */
  async getRawFingerprintForLaunch(profileId: string): Promise<BrowserFingerprintConfig | null> {
    const { rows } = await this.pool.query<{ fingerprint_config: unknown }>(
      `SELECT fingerprint_config FROM harness.browser_profiles WHERE organization_id = $1 AND id = $2 AND node_id = $3 AND deleted_at IS NULL`,
      [this.organizationId, profileId, this.context.nodeId],
    )
    return rows[0] === undefined ? null : browserFingerprintSchema.parse(rows[0].fingerprint_config)
  }

  /**
   * Create a system or user managed browser profile with an automatically
   * assigned, non-colliding plaintext fingerprint persisted in PostgreSQL.
   */
  async createProfile(input: CreateBrowserProfileInput): Promise<BrowserProfileView> {
    if (input.nodeId !== this.context.nodeId) throw new BrowserProfileError(409, 'wrong-node', 'Create the browser profile on its owning node')
    const displayName = input.displayName.trim()
    if (displayName.length < 1 || displayName.length > 80) {
      throw new BrowserProfileError(400, 'invalid-display-name', 'Profile displayName must be 1-80 characters')
    }
    if (input.scope === 'user' && (input.ownerUserId === null || input.sourceKind !== 'managed')) {
      throw new BrowserProfileError(400, 'invalid-user-profile', 'Personal browser profiles must be managed and owned by a user')
    }
    if (input.scope === 'system' && input.ownerUserId !== null) {
      throw new BrowserProfileError(400, 'invalid-system-profile', 'System browser profiles cannot have a personal ownerUserId')
    }

    const id = randomUUID()
    let storageSubpath: string | null = null
    let hostUserDataDir: string | null = null
    let hostProfileDirectory: string | null = null

    if (input.sourceKind === 'managed') {
      storageSubpath = input.scope === 'system' ? `system/${id}` : `user/${input.ownerUserId}/${id}`
    } else {
      if (!input.hostUserDataDir) {
        throw new BrowserProfileError(400, 'missing-host-dir', 'Mounted host Chrome profile requires hostUserDataDir')
      }
      try {
        const validated = validateHostProfileMountPath(
          input.hostUserDataDir,
          input.hostProfileDirectory,
          this.options.hostMountAllowedRoots,
          this.options.hostMountForbiddenRoots,
        )
        hostUserDataDir = validated.userDataDir
        hostProfileDirectory = validated.profileDirectory
      } catch (error) {
        throw new BrowserProfileError(400, 'invalid-host-mount-path', error instanceof Error ? error.message : String(error))
      }
    }

    const siteTags = normalizeStringList(input.siteTags, 20, 48)
    const allowedDomains = normalizeStringList(input.allowedDomains, 128, 255)
    const deniedUrlPatterns = input.deniedUrlPatterns === undefined
      ? (input.scope === 'system' ? [...DEFAULT_SENSITIVE_URL_DENYLIST] : [])
      : normalizeStringList(input.deniedUrlPatterns, 128, 256)
    const urlPolicyMode = input.urlPolicyMode ?? 'denylist'
    const disableDevtools = input.disableDevtools ?? true
    const idleReleaseSeconds = input.idleReleaseSeconds ?? 1800
    if (!Number.isInteger(idleReleaseSeconds) || idleReleaseSeconds < 60 || idleReleaseSeconds > 86400) {
      throw new BrowserProfileError(400, 'invalid-idle-release', 'idleReleaseSeconds must be between 60 and 86400')
    }

    const engineKind: BrowserEngineKind = input.engineKind ?? 'chromium_lite'
    if (input.sourceKind === 'mounted_host_profile' && engineKind === 'camoucat_vnc') {
      throw new BrowserProfileError(400, 'incompatible-engine-source', 'Mounted Chrome directories cannot run under the Firefox-based Camoucat engine; use a managed profile or a Chromium engine')
    }
    const createdId = await this.withTx(async (client) => {
      // Load existing fingerprints on this node so the new profile gets a distinct, non-colliding fingerprint.
      const existingRows = await client.query<{ fingerprint_config: unknown }>(
        `SELECT fingerprint_config FROM harness.browser_profiles WHERE organization_id = $1 AND node_id = $2 AND deleted_at IS NULL AND temporary_holder_key IS NULL`,
        [this.organizationId, input.nodeId],
      )
      const existing = existingRows.rows.map(r => browserFingerprintSchema.parse(r.fingerprint_config))
      const fingerprint = generateUniqueFingerprint({
        ...(this.options.hostPlatform === undefined ? {} : { hostPlatform: this.options.hostPlatform }),
        ...(this.options.hostArch === undefined ? {} : { hostArch: this.options.hostArch }),
        ...(this.options.hostChromeVersion === undefined ? {} : { hostChromeVersion: this.options.hostChromeVersion }),
        existing,
        ...(input.fingerprint === undefined ? {} : { overrides: input.fingerprint }),
      })

      await client.query(`
        INSERT INTO harness.browser_profiles (
          id, organization_id, node_id, scope, owner_user_id, source_kind, engine_kind,
          display_name, site_tags, notes, storage_subpath, host_user_data_dir, host_profile_directory,
          fingerprint_config, disable_devtools, url_policy_mode, allowed_domains, denied_url_patterns,
          idle_release_seconds, created_by_user_id
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
      [
        id, this.organizationId, input.nodeId, input.scope, input.ownerUserId, input.sourceKind, engineKind,
        displayName, siteTags, input.notes?.trim() || null, storageSubpath, hostUserDataDir, hostProfileDirectory,
        JSON.stringify(fingerprint), disableDevtools, urlPolicyMode, allowedDomains, deniedUrlPatterns,
        idleReleaseSeconds, input.createdByUserId,
      ])

      await this.insertAuditTx(client, {
        profileId: id,
        nodeId: input.nodeId,
        actorUserId: input.createdByUserId,
        actorMode: input.scope === 'system' ? 'admin_maintenance' : 'human',
        eventType: input.sourceKind === 'mounted_host_profile' ? 'profile.mounted' : 'profile.created',
        detail: {
          scope: input.scope,
          sourceKind: input.sourceKind,
          engineKind,
          displayName,
          fingerprint: toPlaintextFingerprintView(fingerprint, engineKind),
        },
      })
      return id
    })

    const created = await this.getProfile(createdId)
    if (created === null) throw new BrowserProfileError(500, 'profile-create-failed', 'Created profile could not be reloaded')
    return created
  }

  /** Update profile metadata, security policy, status, or explicit plaintext fingerprint. */
  async updateProfile(profileId: string, actorUserId: string, actorMode: BrowserAuditActorMode, patch: UpdateBrowserProfileInput): Promise<BrowserProfileView> {
    await this.withTx(async (client) => {
      const { rows } = await client.query<{
        node_id: string; source_kind: BrowserProfileSourceKind; engine_kind: BrowserEngineKind
        display_name: string; site_tags: string[]; notes: string | null
        fingerprint_config: unknown; disable_devtools: boolean; url_policy_mode: 'denylist' | 'allowlist'
        allowed_domains: string[]; denied_url_patterns: string[]; idle_release_seconds: number; status: BrowserProfileStatus
      }>(
        `SELECT node_id, source_kind, engine_kind, display_name, site_tags, notes, fingerprint_config, disable_devtools,
                url_policy_mode, allowed_domains, denied_url_patterns, idle_release_seconds, status
         FROM harness.browser_profiles
         WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [this.organizationId, profileId],
      )
      const current = rows[0]
      if (current === undefined) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')

      if (current.node_id !== this.context.nodeId || current.status === 'resetting') throw new BrowserProfileError(409, 'profile-unavailable', 'Profile is unavailable for editing')
      const nextName = patch.displayName === undefined ? current.display_name : patch.displayName.trim()
      if (nextName.length < 1 || nextName.length > 80) {
        throw new BrowserProfileError(400, 'invalid-display-name', 'Profile displayName must be 1-80 characters')
      }
      const nextEngine = patch.engineKind ?? current.engine_kind
      if (current.source_kind === 'mounted_host_profile' && nextEngine === 'camoucat_vnc') {
        throw new BrowserProfileError(400, 'incompatible-engine-source', 'Mounted Chrome directories cannot run under Camoucat')
      }
      if (nextEngine !== current.engine_kind) {
        const active = await client.query(`SELECT 1 FROM harness.browser_profile_leases WHERE profile_id = $1 AND state = 'held'`, [profileId])
        if (active.rowCount) throw new BrowserProfileError(409, 'profile-in-use', 'Release this browser before switching engines')
      }
      const currentFp = browserFingerprintSchema.parse(current.fingerprint_config)
      const nextFp = patch.fingerprint === undefined ? currentFp : mergeFingerprintUpdate(currentFp, patch.fingerprint)
      const nextIdle = patch.idleReleaseSeconds ?? current.idle_release_seconds
      if (!Number.isInteger(nextIdle) || nextIdle < 60 || nextIdle > 86400) {
        throw new BrowserProfileError(400, 'invalid-idle-release', 'idleReleaseSeconds must be between 60 and 86400')
      }

      await client.query(`
        UPDATE harness.browser_profiles SET
          display_name = $3,
          engine_kind = $4,
          site_tags = $5,
          notes = $6,
          fingerprint_config = $7,
          disable_devtools = $8,
          url_policy_mode = $9,
          allowed_domains = $10,
          denied_url_patterns = $11,
          idle_release_seconds = $12,
          status = $13,
          updated_at = now()
        WHERE organization_id = $1 AND id = $2`,
      [
        this.organizationId, profileId, nextName, nextEngine,
        patch.siteTags === undefined ? current.site_tags : normalizeStringList(patch.siteTags, 20, 48),
        patch.notes === undefined ? current.notes : (patch.notes?.trim() || null),
        JSON.stringify(nextFp),
        patch.disableDevtools ?? current.disable_devtools,
        patch.urlPolicyMode ?? current.url_policy_mode,
        patch.allowedDomains === undefined ? current.allowed_domains : normalizeStringList(patch.allowedDomains, 128, 255),
        patch.deniedUrlPatterns === undefined ? current.denied_url_patterns : normalizeStringList(patch.deniedUrlPatterns, 128, 256),
        nextIdle,
        patch.status ?? current.status,
      ])

      if (patch.status === 'disabled') {
        await this.releaseTx(client, profileId, { actorUserId, force: true, reason: 'profile-disabled' })
        await this.pruneQueue(client, profileId)
      }
      await this.insertAuditTx(client, {
        profileId,
        nodeId: current.node_id,
        actorUserId,
        actorMode,
        eventType: 'profile.updated',
        detail: {
          engineKind: nextEngine,
          fingerprintChanged: patch.fingerprint !== undefined,
          status: patch.status ?? current.status,
        },
      })
    })
    const updated = await this.getProfile(profileId)
    if (updated === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
    return updated
  }

  /** Soft-delete a managed profile or detach a mounted host profile, releasing any active lease. */
  async deleteProfile(profileId: string, actorUserId: string, actorMode: BrowserAuditActorMode): Promise<{ sourceKind: BrowserProfileSourceKind; storageSubpath: string | null }> {
    return this.withTx(async (client) => {
      const current = await this.lockProfile(client, profileId)
      if (current.status === 'resetting') throw new BrowserProfileError(409, 'profile-resetting', 'Reset is in progress')
      const { rows } = await client.query<{ node_id: string; source_kind: BrowserProfileSourceKind; storage_subpath: string | null }>(
        `SELECT node_id, source_kind, storage_subpath FROM harness.browser_profiles
         WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [this.organizationId, profileId],
      )
      const row = rows[0]
      if (row === undefined) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')

      await client.query(
        `UPDATE harness.browser_profile_leases SET state = 'released', released_at = now(), release_reason = 'profile-deleted'
         WHERE profile_id = $1 AND state IN ('held', 'stopping')`,
        [profileId],
      )
      await client.query(
        `UPDATE harness.browser_profile_queue SET state = 'cancelled', settled_at = now()
         WHERE profile_id = $1 AND state = 'queued'`,
        [profileId],
      )
      await client.query(
        `UPDATE harness.browser_profiles SET deleted_at = now(), status = 'disabled', updated_at = now()
         WHERE organization_id = $1 AND id = $2`,
        [this.organizationId, profileId],
      )
      await this.insertAuditTx(client, {
        profileId,
        nodeId: row.node_id,
        actorUserId,
        actorMode,
        eventType: row.source_kind === 'mounted_host_profile' ? 'profile.detached' : 'profile.deleted',
        detail: { sourceKind: row.source_kind },
      })
      return { sourceKind: row.source_kind, storageSubpath: row.storage_subpath }
    })
  }

  /** List grants for one system profile. */
  async listGrants(profileId: string): Promise<BrowserProfileGrantView[]> {
    const { rows } = await this.pool.query<{
      id: string; profile_id: string; target_kind: BrowserGrantTargetKind
      target_user_id: string | null; target_public_user_id: number | null; target_username: string | null
      target_project_id: string | null; target_public_project_id: number | null; target_project_name: string | null
      allow_agent_use: boolean; allow_project_ro_members: boolean
      expires_at: Date | string | null; created_at: Date | string; revoked_at: Date | string | null
    }>(`
      SELECT g.id, g.profile_id, g.target_kind,
             g.target_user_id, u.public_id AS target_public_user_id, u.username AS target_username,
             g.target_project_id, p.public_id AS target_public_project_id, p.name AS target_project_name,
             g.allow_agent_use, g.allow_project_ro_members, g.expires_at, g.created_at, g.revoked_at
      FROM harness.browser_profile_grants g
      LEFT JOIN harness.users u ON u.id = g.target_user_id
      LEFT JOIN harness.projects p ON p.id = g.target_project_id
      WHERE g.organization_id = $1 AND g.profile_id = $2 AND g.revoked_at IS NULL
      ORDER BY g.created_at DESC`,
    [this.organizationId, profileId])
    return rows.map(r => ({
      id: r.id,
      profileId: r.profile_id,
      targetKind: r.target_kind,
      targetUserId: r.target_user_id,
      targetPublicUserId: r.target_public_user_id,
      targetUsername: r.target_username,
      targetProjectId: r.target_project_id,
      targetPublicProjectId: r.target_public_project_id,
      targetProjectName: r.target_project_name,
      allowAgentUse: r.allow_agent_use,
      allowProjectRoMembers: r.allow_project_ro_members,
      expiresAt: isoString(r.expires_at),
      createdAt: isoString(r.created_at)!,
      revokedAt: isoString(r.revoked_at),
    }))
  }

  /** Grant a system profile to a user Runtime or collaborative project Runtime. */
  async createGrant(input: {
    readonly profileId: string
    readonly targetKind: BrowserGrantTargetKind
    readonly targetUserId?: string
    readonly targetProjectId?: string
    readonly allowAgentUse?: boolean
    readonly allowProjectRoMembers?: boolean
    readonly expiresAt?: string | null
    readonly grantedByUserId: string
  }): Promise<BrowserProfileGrantView> {
    const grantId = await this.withTx(async (client) => {
      const current = await this.lockProfile(client, input.profileId)
      const prof = await client.query<{ scope: BrowserProfileScope; node_id: string }>(
        `SELECT scope, node_id FROM harness.browser_profiles WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [this.organizationId, input.profileId],
      )
      if (prof.rows[0] === undefined) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
      if (prof.rows[0].scope !== 'system') {
        throw new BrowserProfileError(400, 'personal-profile-not-grantable', 'Only system browser profiles can be granted to other Runtimes')
      }
      const id = randomUUID()
      const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null
      if (expiresAt !== null && (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())) {
        throw new BrowserProfileError(400, 'invalid-expiry', 'expiresAt must be a future ISO timestamp')
      }

      // Upsert-style: revoke any prior active grant for the same target before creating fresh grant.
      if (input.targetKind === 'user_runtime') {
        if (!input.targetUserId) throw new BrowserProfileError(400, 'missing-target-user', 'targetUserId is required')
        await client.query(
          `UPDATE harness.browser_profile_grants SET revoked_at = now(), revoked_by_user_id = $4
           WHERE organization_id = $1 AND profile_id = $2 AND target_user_id = $3 AND revoked_at IS NULL`,
          [this.organizationId, input.profileId, input.targetUserId, input.grantedByUserId],
        )
      } else {
        if (!input.targetProjectId) throw new BrowserProfileError(400, 'missing-target-project', 'targetProjectId is required')
        await client.query(
          `UPDATE harness.browser_profile_grants SET revoked_at = now(), revoked_by_user_id = $4
           WHERE organization_id = $1 AND profile_id = $2 AND target_project_id = $3 AND revoked_at IS NULL`,
          [this.organizationId, input.profileId, input.targetProjectId, input.grantedByUserId],
        )
      }

      await client.query(`
        INSERT INTO harness.browser_profile_grants (
          id, organization_id, profile_id, target_kind, target_user_id, target_project_id,
          allow_agent_use, allow_project_ro_members, expires_at, granted_by_user_id
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id, this.organizationId, input.profileId, input.targetKind,
        input.targetKind === 'user_runtime' ? input.targetUserId! : null,
        input.targetKind === 'project_runtime' ? input.targetProjectId! : null,
        input.allowAgentUse ?? true,
        input.allowProjectRoMembers ?? false,
        expiresAt,
        input.grantedByUserId,
      ])

      await this.insertAuditTx(client, {
        profileId: input.profileId,
        nodeId: prof.rows[0].node_id,
        actorUserId: input.grantedByUserId,
        actorMode: 'admin_maintenance',
        eventType: 'grant.created',
        detail: {
          grantId: id,
          targetKind: input.targetKind,
          targetUserId: input.targetUserId ?? null,
          targetProjectId: input.targetProjectId ?? null,
          allowAgentUse: input.allowAgentUse ?? true,
          expiresAt: expiresAt?.toISOString() ?? null,
        },
      })
      if (current.status !== 'resetting') await this.reconcileTx(client, input.profileId)
      return id
    })
    const all = await this.listGrants(input.profileId)
    const found = all.find(g => g.id === grantId)
    if (!found) throw new BrowserProfileError(500, 'grant-create-failed', 'Created grant could not be reloaded')
    return found
  }

  /** Revoke an active grant and immediately release any lease held via that revoked target. */
  async revokeGrant(profileId: string, grantId: string, revokedByUserId: string): Promise<void> {
    await this.withTx(async (client) => {
      const current = await this.lockProfile(client, profileId)
      const { rows } = await client.query<{
        node_id: string; target_kind: BrowserGrantTargetKind; target_user_id: string | null; target_project_id: string | null
      }>(`
        UPDATE harness.browser_profile_grants g
        SET revoked_at = now(), revoked_by_user_id = $4
        FROM harness.browser_profiles bp
        WHERE g.id = $3 AND g.profile_id = $2 AND g.organization_id = $1 AND g.revoked_at IS NULL
          AND bp.id = g.profile_id
        RETURNING bp.node_id, g.target_kind, g.target_user_id, g.target_project_id`,
      [this.organizationId, profileId, grantId, revokedByUserId])
      const row = rows[0]
      if (row === undefined) throw new BrowserProfileError(404, 'grant-not-found', 'Active grant not found')

      if (current.status !== 'resetting') await this.reconcileTx(client, profileId)
      await this.insertAuditTx(client, {
        profileId,
        nodeId: row.node_id,
        actorUserId: revokedByUserId,
        actorMode: 'admin_maintenance',
        eventType: 'grant.revoked',
        detail: { grantId, targetKind: row.target_kind, targetUserId: row.target_user_id, targetProjectId: row.target_project_id },
      })
    })
  }

  /**
   * Resolve a selected identity or a temporary browser for one Runtime and root session.
   * An omitted target must never switch a signed-in task into a different browser.
   * @param target - saved UUID, explicit temporary selection or an omitted target (default).
   * @param caller - authenticated session issuing the request.
   * @param create - whether to provision the browser if this is its first use.
   * @returns the internal ID used by the same leases and viewer tickets as saved profiles.
   */
  async resolveProfileId(target: string, caller: BrowserSessionCaller, create = false): Promise<string> {
    if (target !== 'temporary' && target !== 'default') return target
    const key = browserLeaseHolderKey({ kind: 'session', organizationId: this.organizationId,
      runtimeId: caller.runtimeId, rootSessionId: caller.rootSessionId })
    const args = [this.organizationId, this.context.nodeId, key]
    const { rows } = await this.pool.query<{ id: string; saved: boolean }>(
      `SELECT bp.id, bp.scope <> 'temporary' AS saved FROM harness.browser_profiles bp
       WHERE bp.organization_id=$1 AND bp.node_id=$2 AND (bp.temporary_holder_key=$3
         OR ($4 AND bp.scope <> 'temporary' AND (
           EXISTS (SELECT 1 FROM harness.browser_profile_leases l WHERE l.profile_id=bp.id AND l.state='held' AND l.holder_key=$3)
           OR EXISTS (SELECT 1 FROM harness.browser_profile_queue q WHERE q.profile_id=bp.id AND q.state='queued' AND q.holder_key=$3))))`,
      [...args, target === 'default'])
    if (rows.some(row => row.saved)) {
      throw new BrowserProfileError(409, 'browser-target-required',
        'No action taken. A saved browser is in use or queued. Repeat with its profileId from browser_profile_list or specify "temporary" for a separate browser without a login.')
    }
    if (rows[0]) return rows[0].id
    if (!create) throw new BrowserProfileError(409, 'browser-not-open', 'Open a public URL in the temporary browser first.')
    const fingerprint = generateUniqueFingerprint({
      ...(this.options.hostPlatform === undefined ? {} : { hostPlatform: this.options.hostPlatform }),
      ...(this.options.hostArch === undefined ? {} : { hostArch: this.options.hostArch }),
      ...(this.options.hostChromeVersion === undefined ? {} : { hostChromeVersion: this.options.hostChromeVersion }),
      existing: [],
    })
    return this.withTx(async client => {
      const result = await client.query<{ id: string }>(
        `INSERT INTO harness.browser_profiles
          (organization_id,node_id,temporary_holder_key,scope,source_kind,display_name,storage_subpath,
           fingerprint_config,denied_url_patterns,idle_release_seconds)
         VALUES ($1,$2,$3,'temporary','managed','Temporary browser','temporary/' || $3,$4,$5,$6)
         ON CONFLICT (organization_id,node_id,temporary_holder_key) WHERE temporary_holder_key IS NOT NULL
         DO UPDATE SET temporary_holder_key = EXCLUDED.temporary_holder_key RETURNING id`,
        [...args, JSON.stringify(fingerprint), DEFAULT_SENSITIVE_URL_DENYLIST, this.options.temporaryIdleSeconds ?? 300])
      const id = result.rows[0]!.id
      if (!(await this.access(client, id, caller.runtimeId, caller.rootSessionId, caller.userId))) {
        throw new BrowserProfileError(403, 'browser-profile-forbidden', 'This session cannot use a temporary browser')
      }
      return id
    })
  }

  /**
   * List all profiles available to one authenticated Runtime session on the
   * same node (caller's personal profiles + Runtime-granted system profiles),
   * annotated with caller lease ownership and FIFO queue position.
   */
  async listAuthorizedForSession(caller: BrowserSessionCaller): Promise<BrowserProfileView[]> {
    const holderKey = browserLeaseHolderKey({
      kind: 'session',
      organizationId: caller.organizationId,
      runtimeId: caller.runtimeId,
      rootSessionId: caller.rootSessionId,
    })

    const { rows } = await this.pool.query<ProfileRow>(`
      SELECT base.*, auth.allow_agent_use
      FROM (${BASE_PROFILE_SELECT}) base
      JOIN (
        SELECT bp.id AS profile_id, true AS allow_agent_use
        FROM harness.browser_profiles bp
        WHERE bp.organization_id = $1 AND bp.node_id = $2 AND bp.deleted_at IS NULL
          AND bp.status = 'active' AND bp.scope = 'user' AND bp.owner_user_id = $3 AND $4 = 'user'
        UNION ALL
        SELECT bp.id AS profile_id, true AS allow_agent_use
        FROM harness.browser_profiles bp
        WHERE bp.organization_id = $1 AND bp.node_id = $2 AND bp.temporary_holder_key = $7
          AND bp.status = 'active' AND bp.deleted_at IS NULL
        UNION ALL
        SELECT bp.id AS profile_id, g.allow_agent_use
        FROM harness.browser_profiles bp
        JOIN harness.browser_profile_grants g ON g.profile_id = bp.id AND g.organization_id = bp.organization_id
        WHERE bp.organization_id = $1 AND bp.node_id = $2 AND bp.deleted_at IS NULL
          AND bp.status = 'active' AND bp.scope = 'system'
          AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())
          AND (
            ($4 = 'user' AND g.target_kind = 'user_runtime' AND g.target_user_id = $3)
            OR ($4 = 'project' AND g.target_kind = 'project_runtime' AND g.target_project_id = $5
                AND ($6 = 'rw' OR g.allow_project_ro_members = true))
          )
      ) auth ON auth.profile_id = base.id
      ORDER BY base.scope ASC, base.display_name ASC`,
    [
      caller.organizationId, caller.nodeId, caller.userId,
      caller.runtimeKind, caller.projectId, caller.projectRole ?? 'ro', holderKey,
    ])

    const queueRows = await this.pool.query<{ profile_id: string; rank: string; agent_wait: string | null }>(
      `SELECT profile_id, rank, agent_wait FROM (
         SELECT profile_id, holder_key, CASE WHEN requested_control = 'agent' THEN id END AS agent_wait,
           row_number() OVER (PARTITION BY profile_id ORDER BY position ASC) AS rank
         FROM harness.browser_profile_queue
         WHERE organization_id = $1 AND state = 'queued'
       ) ranked WHERE holder_key = $2`,
      [caller.organizationId, holderKey],
    )
    const queueByProfile = new Map(queueRows.rows.map(r => [r.profile_id, r]))

    return rows.map(row => {
      const view = mapProfileRow(row)
      const wait = queueByProfile.get(view.id)
      return {
        ...view,
        callerHoldsLease: view.activeLease?.holderKey === holderKey,
        callerQueuePosition: wait ? Number(wait.rank) : null,
        ...(wait?.agent_wait ? { callerAgentQueueId: wait.agent_wait } : {}),
      }
    })
  }

  /** Verify caller authorization for a specific profile on the same node, returning `{ profile, allowAgentUse }`. */
  async authorizeProfileForSession(profileId: string, caller: BrowserSessionCaller): Promise<{ profile: BrowserProfileView; allowAgentUse: boolean }> {
    const authorized = await this.listAuthorizedForSession(caller)
    const match = authorized.find(p => p.id === profileId)
    if (match === undefined) {
      throw new BrowserProfileError(403, 'browser-profile-forbidden', 'This Runtime is not authorized to use the requested browser profile on this node')
    }
    return { profile: match, allowAgentUse: match.allowAgentUse === true }
  }

  /**
   * Acquire an exclusive lease for a session (or enqueue strictly in FIFO order
   * if held by another session). Same-root-session human + Agent share one lease.
   */
  async acquireSessionLease(
    profileId: string,
    caller: BrowserSessionCaller,
    requestedControl: BrowserControlOwner = 'human',
    expected?: { queueId?: string; leaseId?: string },
  ): Promise<LeaseAcquireResult> {
    const resolved = await this.resolveProfileId(profileId, caller, true)
    if (resolved === profileId) {
      const { profile, allowAgentUse } = await this.authorizeProfileForSession(profileId, caller)
      if (requestedControl === 'agent' && !allowAgentUse) {
        throw new BrowserProfileError(403, 'browser-profile-agent-forbidden', 'Agent use is not enabled for this browser profile grant')
      }
      if (profile.engineKind !== 'chromium_lite') requestedControl = 'human'
    }
    const holderKey = browserLeaseHolderKey({
      kind: 'session',
      organizationId: caller.organizationId,
      runtimeId: caller.runtimeId,
      rootSessionId: caller.rootSessionId,
    })
    return this.acquireLeaseInternal(resolved, {
      holderKey,
      holderKind: 'session',
      runtimeId: caller.runtimeId,
      rootSessionId: caller.rootSessionId,
      actorUserId: caller.userId,
      requestedControl,
    }, expected)
  }

  /**
   * Check grants and ownership without changing control.
   * @param profileId - authorized identity.
   * @param caller - requesting conversation.
   * @param includePaused - also report an explicit human takeover so the caller can wait without executing.
   * @returns current lease for this conversation.
   */
  async requireAgentLease(profileId: string, caller: BrowserSessionCaller, includePaused = false): Promise<BrowserProfileLeaseView> {
    return this.withTx(async client => {
      await this.lockProfile(client, profileId)
      const permission = await this.access(client, profileId, caller.runtimeId, caller.rootSessionId, caller.userId)
      if (!permission?.agent) throw new BrowserProfileError(403, 'browser-profile-forbidden', 'Browser automation is not authorized')
      const holder = browserLeaseHolderKey({ kind: 'session', organizationId: this.organizationId,
        runtimeId: caller.runtimeId, rootSessionId: caller.rootSessionId })
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM harness.browser_profile_leases WHERE profile_id = $1 AND holder_key = $2
         AND state = 'held' AND (control_owner = 'agent' OR ($3 AND awaiting_return))`, [profileId, holder, includePaused])
      if (!rows[0]) throw new BrowserProfileError(409, 'agent-control-required', 'No active agent lease. Check browser_profile_list and wait for the user if they took over.')
      return this.loadLeaseTx(client, rows[0].id)
    })
  }

  /** Acquire an exclusive administrator login-maintenance lease (forces out idle or blocks if busy). */
  async acquireAdminMaintenanceLease(profileId: string, adminUserId: string): Promise<LeaseAcquireResult> {
    const profile = await this.getProfile(profileId)
    if (profile === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
    if (profile.scope !== 'system') throw new BrowserProfileError(403, 'personal-profile-private', 'Administrators cannot open maintenance login on personal user profiles')
    const holderKey = browserLeaseHolderKey({ kind: 'admin_maintenance', organizationId: this.organizationId, adminUserId })
    return this.acquireLeaseInternal(profileId, {
      holderKey,
      holderKind: 'admin_maintenance',
      runtimeId: null,
      rootSessionId: null,
      actorUserId: adminUserId,
      requestedControl: 'human',
    })
  }

  private async acquireLeaseInternal(
    profileId: string,
    holder: {
      readonly holderKey: string
      readonly holderKind: BrowserLeaseHolderKind
      readonly runtimeId: string | null
      readonly rootSessionId: string | null
      readonly actorUserId: string
      readonly requestedControl: BrowserControlOwner
    },
    expected?: { queueId?: string; leaseId?: string },
  ): Promise<LeaseAcquireResult> {
    return this.withTx(async (client) => {
      const profRes = await client.query<{ id: string; node_id: string; status: BrowserProfileStatus; fencing_seq: string; queue_seq: string }>(
        `SELECT id, node_id, status, fencing_seq, queue_seq FROM harness.browser_profiles
         WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [this.organizationId, profileId],
      )
      const prof = profRes.rows[0]
      if (prof === undefined) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
      if (prof.status !== 'active') throw new BrowserProfileError(409, 'profile-unavailable', `Browser profile is ${prof.status}`)

      if (prof.node_id !== this.context.nodeId) throw new BrowserProfileError(409, 'wrong-node', 'Browser profile belongs to another node')
      if (holder.holderKind === 'session') {
        const permission = await this.access(client, profileId, holder.runtimeId, holder.rootSessionId, holder.actorUserId)
        if (!permission || (holder.requestedControl === 'agent' && !permission.agent)) {
          throw new BrowserProfileError(403, 'browser-profile-forbidden', 'Browser access is no longer authorized')
        }
      }
      await this.reconcileTx(client, profileId)
      const activeRes = await client.query<{ id: string; holder_key: string; fencing: string; username: string | null }>(
        `SELECT l.id, l.holder_key, l.fencing, u.username
         FROM harness.browser_profile_leases l
         LEFT JOIN harness.users u ON u.id = l.actor_user_id
         WHERE l.profile_id = $1 AND l.state IN ('held', 'stopping')`,
        [profileId],
      )
      const active = activeRes.rows[0]
      // A retry can only observe its original ticket or the lease promoted from it.
      if (expected?.leaseId && (active?.id !== expected.leaseId || active.holder_key !== holder.holderKey)) {
        throw new BrowserProfileError(409, 'lease-changed', 'The selected browser was released.')
      }
      const ended = () => new BrowserProfileError(409, 'wait-ended', 'The original wait was cancelled or expired. Do not join the queue again.')
      if (expected?.queueId && (!active || (active.holder_key === holder.holderKey && !(await client.query(
        `SELECT 1 FROM harness.browser_profile_queue WHERE id=$1 AND profile_id=$2 AND holder_key=$3 AND state='promoted' AND lease_id=$4`,
        [expected.queueId, profileId, holder.holderKey, active.id])).rowCount))) throw ended()
      if (active !== undefined) {
        if (active.holder_key === holder.holderKey) {
          const lease = await this.loadLeaseTx(client, active.id)
          if (holder.requestedControl === 'agent' && lease.controlOwner === 'human') {
            throw new BrowserProfileError(409, 'human-control-required', 'User in control. Wait for the user to return control in the browser sidebar.')
          }
          await client.query(
            `UPDATE harness.browser_profile_leases SET heartbeat_at = now(), last_activity_at = now() WHERE id = $1`,
            [active.id],
          )
          return { status: 'acquired', lease, reused: true }
        }
        // Strictly exclusive: enqueue waiter in FIFO order (or return existing queue slot).
        if (holder.holderKind === 'admin_maintenance') {
          throw new BrowserProfileError(409, 'profile-in-use', 'Release the current lease before opening maintenance')
        }
        const existingQueue = await client.query<{ id: string; position: string; requested_control: BrowserControlOwner }>(
          `SELECT id, position, requested_control FROM harness.browser_profile_queue
           WHERE profile_id = $1 AND holder_key = $2 AND state = 'queued'`,
          [profileId, holder.holderKey],
        )
        if (expected?.queueId && existingQueue.rows[0]?.id !== expected.queueId) throw ended()
        let queueId: string
        let position: number
        if (existingQueue.rows[0] !== undefined) {
          queueId = existingQueue.rows[0].id
          position = Number(existingQueue.rows[0].position)
        } else {
          const nextPos = Number(prof.queue_seq) + 1
          queueId = randomUUID()
          position = nextPos
          await client.query(`UPDATE harness.browser_profiles SET queue_seq = $2 WHERE id = $1`, [profileId, nextPos])
          await client.query(
            `INSERT INTO harness.browser_profile_queue (id, organization_id, profile_id, position, holder_key, runtime_id, root_session_id, actor_user_id, requested_control)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [queueId, this.organizationId, profileId, nextPos, holder.holderKey, holder.runtimeId, holder.rootSessionId, holder.actorUserId, holder.requestedControl],
          )
          await this.insertAuditTx(client, {
            profileId,
            nodeId: prof.node_id,
            actorUserId: holder.actorUserId,
            runtimeId: holder.runtimeId,
            sessionId: holder.rootSessionId,
            actorMode: holder.requestedControl,
            eventType: 'lease.queued',
            detail: { queueId, position: nextPos },
          })
        }
        const ahead = await client.query<{ count: string }>(
          `SELECT count(*) AS count FROM harness.browser_profile_queue
           WHERE profile_id = $1 AND state = 'queued' AND position < $2`,
          [profileId, position],
        )
        const aheadCount = Number(ahead.rows[0]?.count ?? 0)
        return {
          status: 'queued',
          queueId,
          reused: existingQueue.rows[0] !== undefined,
          requestedControl: existingQueue.rows[0]?.requested_control ?? holder.requestedControl,
          position: aheadCount + 1,
          aheadCount,
          holderUsername: active.username,
        }
      }

      const nextFencing = Number(prof.fencing_seq) + 1
      const leaseId = randomUUID()
      await client.query(`UPDATE harness.browser_profiles SET fencing_seq = $2 WHERE id = $1`, [profileId, nextFencing])
      await client.query(
        `INSERT INTO harness.browser_profile_leases (
           id, organization_id, profile_id, fencing, holder_key, holder_kind,
           runtime_id, root_session_id, actor_user_id, control_owner, state
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'held')`,
        [
          leaseId, this.organizationId, profileId, nextFencing, holder.holderKey, holder.holderKind,
          holder.runtimeId, holder.rootSessionId, holder.actorUserId, holder.requestedControl,
        ],
      )
      await this.insertAuditTx(client, {
        profileId,
        nodeId: prof.node_id,
        actorUserId: holder.actorUserId,
        runtimeId: holder.runtimeId,
        sessionId: holder.rootSessionId,
        leaseId,
        actorMode: holder.holderKind === 'admin_maintenance' ? 'admin_maintenance' : holder.requestedControl,
        eventType: 'lease.acquired',
        detail: { fencing: nextFencing, controlOwner: holder.requestedControl },
      })
      const lease = await this.loadLeaseTx(client, leaseId)
      return { status: 'acquired', lease, reused: false }
    })
  }

  /** Switch human ↔ agent control ownership within the active exclusive lease. */
  async handoffLease(
    profileId: string,
    holderKey: string,
    actorUserId: string,
    nextOwner: BrowserControlOwner,
    reason?: string,
    expectedId?: string,
  ): Promise<BrowserProfileLeaseView> {
    return this.withTx(async (client) => {
      await this.lockProfile(client, profileId)
      const { rows } = await client.query<{ id: string; node_id: string; engine_kind: BrowserEngineKind; control_owner: BrowserControlOwner; runtime_id: string | null; root_session_id: string | null }>(
        `SELECT l.id, bp.node_id, bp.engine_kind, l.control_owner, l.runtime_id, l.root_session_id
         FROM harness.browser_profile_leases l
         JOIN harness.browser_profiles bp ON bp.id = l.profile_id
         WHERE l.organization_id = $1 AND l.profile_id = $2 AND l.holder_key = $3 AND l.state = 'held' FOR UPDATE`,
        [this.organizationId, profileId, holderKey],
      )
      const row = rows[0]
      if (row === undefined || (expectedId !== undefined && expectedId !== row.id)) throw new BrowserProfileError(409, 'lease-not-held', 'Caller does not hold the active lease for this profile')

      const permission = await this.access(client, profileId, row.runtime_id, row.root_session_id, actorUserId)
      if (!permission || (nextOwner === 'agent' && !permission.agent)) {
        throw new BrowserProfileError(403, 'browser-handoff-forbidden', 'This grant does not allow the requested handoff')
      }
      if (nextOwner === 'agent' && row.engine_kind !== 'chromium_lite') {
        throw new BrowserProfileError(409, 'human-control-required', 'This desktop supports human control only')
      }
      if (row.control_owner === nextOwner) return this.loadLeaseTx(client, row.id)
      await client.query(
        `UPDATE harness.browser_profile_leases
         SET control_owner = $2, awaiting_return = ($2 = 'human'), handoff_reason = $3, heartbeat_at = now(), last_activity_at = now()
         WHERE id = $1`,
        [row.id, nextOwner, reason?.trim() || null],
      )
      await this.insertAuditTx(client, {
        profileId,
        nodeId: row.node_id,
        actorUserId,
        runtimeId: row.runtime_id,
        sessionId: row.root_session_id,
        leaseId: row.id,
        actorMode: nextOwner,
        eventType: 'lease.handoff',
        detail: { from: row.control_owner, to: nextOwner, reason: reason?.trim() || null },
      })
      return this.loadLeaseTx(client, row.id)
    })
  }

  /**
   * Confirm an account handoff after rechecking connected viewers.
   * @param lease - Committed handoff for the requesting session on this node.
   * @returns Whether this generation is still held by the session under the requested controller at this read.
   */
  async isCurrentHandoff(lease: BrowserProfileLeaseView): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `SELECT 1 FROM harness.browser_profile_leases l
       JOIN harness.browser_profiles bp ON bp.organization_id = l.organization_id AND bp.id = l.profile_id
       WHERE l.organization_id = $1 AND bp.node_id = $2 AND bp.status = 'active' AND bp.deleted_at IS NULL
         AND l.profile_id = $3 AND l.id = $4 AND l.fencing = $5 AND l.holder_key = $6
         AND l.holder_kind = 'session' AND l.state = 'held' AND l.control_owner = $7`,
      [this.organizationId, this.nodeId, lease.profileId, lease.id, lease.fencing, lease.holderKey, lease.controlOwner],
    )
    return rowCount === 1
  }

  /** Agent input counts as activity only on the current Agent-controlled generation. */
  async touchAgentLease(profileId: string, leaseId: string, fencing: number): Promise<void> {
    await this.pool.query(`UPDATE harness.browser_profile_leases SET last_activity_at = now(), heartbeat_at = now()
      WHERE organization_id = $1 AND profile_id = $2 AND id = $3 AND fencing = $4 AND state = 'held' AND control_owner = 'agent'`,
    [this.organizationId, profileId, leaseId, fencing])
  }

  /** Refresh only the matching lease. Input events do not need to lock or scan the queue. */
  async heartbeatLease(profileId: string, holderKey: string, recordActivity = true,
    viewer?: { leaseId: string; fencing: number; actorUserId: string },
  ): Promise<Pick<BrowserProfileLeaseView, 'id' | 'fencing' | 'controlOwner'> | null> {
    const { rows } = await this.pool.query<{ id: string; fencing: string; control_owner: BrowserControlOwner }>(
      `UPDATE harness.browser_profile_leases l
       SET heartbeat_at = now(), last_activity_at = CASE WHEN $4 AND control_owner = 'human' THEN now() ELSE last_activity_at END
       WHERE l.organization_id = $1 AND l.profile_id = $2 AND l.holder_key = $3 AND l.state = 'held'
         AND ($5::uuid IS NULL OR (l.id = $5 AND l.fencing = $6))
         AND (l.holder_kind = 'admin_maintenance' OR EXISTS (
           SELECT 1 FROM (SELECT l.profile_id, l.runtime_id, l.root_session_id, l.holder_key, COALESCE($7::uuid, l.actor_user_id) actor_user_id) candidate
           CROSS JOIN LATERAL (${SESSION_ACCESS}) permission
           WHERE l.control_owner = 'human' OR permission.agent
         ))
       RETURNING id, fencing, control_owner`,
      [this.organizationId, profileId, holderKey, recordActivity, viewer?.leaseId ?? null, viewer?.fencing ?? null, viewer?.actorUserId ?? null],
    )
    const row = rows[0]
    return row ? { id: row.id, fencing: Number(row.fencing), controlOwner: row.control_owner } : null
  }

  /** Return only the active lease originally promoted from the specified wait. */
  async promotedLeaseId(profileId: string, holderKey: string, queueId: string): Promise<string | undefined> {
    const { rows } = await this.pool.query<{ id: string }>(
      `SELECT l.id FROM harness.browser_profile_queue q JOIN harness.browser_profile_leases l ON l.id = q.lease_id
       WHERE q.organization_id = $1 AND q.profile_id = $2 AND q.holder_key = $3 AND q.id = $4
         AND q.state = 'promoted' AND l.state = 'held'`, [this.organizationId, profileId, holderKey, queueId])
    return rows[0]?.id
  }

  /** Cancel a caller's queued entry. */
  async cancelQueue(profileId: string, holderKey: string, queueId?: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE harness.browser_profile_queue SET state = 'cancelled', settled_at = now()
       WHERE organization_id = $1 AND profile_id = $2 AND holder_key = $3 AND state = 'queued' AND ($4::uuid IS NULL OR id = $4)`,
      [this.organizationId, profileId, holderKey, queueId ?? null],
    )
    return (res.rowCount ?? 0) > 0
  }

  /**
   * Release the active lease (if held by `holderKey` or forced by admin) and
   * automatically promote the next FIFO queued waiter if present.
   */
  async releaseLease(
    profileId: string,
    options: ReleaseOptions,
  ): Promise<{ readonly releasedLeaseId: string | null; readonly promotedLease: BrowserProfileLeaseView | null }> {
    return this.withTx(client => this.releaseTx(client, profileId, options))
  }

  private async releaseTx(client: PoolClient, profileId: string, options: ReleaseOptions) {
    const prof = await this.lockProfile(client, profileId)
    const activeRes = await client.query<{ id: string; holder_key: string; runtime_id: string | null; root_session_id: string | null; control_owner: BrowserControlOwner; awaiting_return: boolean }>(
      `SELECT id, holder_key, runtime_id, root_session_id, control_owner, awaiting_return FROM harness.browser_profile_leases
       WHERE organization_id = $1 AND profile_id = $2 AND state IN ('held', 'stopping')`,
      [this.organizationId, profileId],
    )
    const active = activeRes.rows[0]
    if (options.expectedId && (active?.id !== options.expectedId ||
      (options.expectedFencing !== undefined && Number(prof.fencing_seq) !== options.expectedFencing))) {
      return { releasedLeaseId: null, promotedLease: null }
    }
    if (active === undefined) return { releasedLeaseId: null, promotedLease: null }
    if (!options.force && active.holder_key !== options.holderKey) {
      throw new BrowserProfileError(403, 'lease-not-owned', 'Cannot release a lease owned by another session')
    }

    if (options.startupFailed && active.awaiting_return) return { releasedLeaseId: null, promotedLease: null }
    if (options.agentOnly && active.control_owner !== 'agent') {
      throw new BrowserProfileError(409, 'human-control-required', 'Only the user can release a browser under human control')
    }
    const isExpired = options.expired === true
    if (isExpired) {
      const idle = await client.query(`SELECT l.id FROM harness.browser_profile_leases l
        JOIN harness.browser_profiles bp ON bp.id = l.profile_id WHERE l.id = $1 AND l.state = 'held' AND NOT l.awaiting_return
        AND l.last_activity_at < clock_timestamp() - make_interval(secs => bp.idle_release_seconds) FOR UPDATE OF l`, [active.id])
      if (!idle.rowCount) return { releasedLeaseId: null, promotedLease: null }
    }
    await client.query(
      `UPDATE harness.browser_profile_leases SET state = 'released', released_at = now(), release_reason = $2 WHERE id = $1`,
      [active.id, options.reason.slice(0, 128)],
    )
    await this.insertAuditTx(client, {
      profileId,
      nodeId: prof.node_id,
      actorUserId: options.actorUserId,
      runtimeId: active.runtime_id,
      sessionId: active.root_session_id,
      leaseId: active.id,
      actorMode: isExpired ? 'system' : options.force ? 'admin_maintenance' : options.agentOnly ? 'agent' : 'human',
      eventType: 'lease.released',
      detail: { reason: options.reason, forced: options.force === true, expired: isExpired },
    })

    if (prof.status !== 'active') return { releasedLeaseId: active.id, promotedLease: null }
    const promotedLease = await this.promoteTx(client, profileId, prof)
    return { releasedLeaseId: active.id, promotedLease }
  }

  private async promoteTx(client: PoolClient, profileId: string, prof: { node_id: string; fencing_seq: string }) {
    await this.pruneQueue(client, profileId)
    const nextRes = await client.query<{
      id: string; holder_key: string; runtime_id: string | null; root_session_id: string | null; actor_user_id: string; requested_control: BrowserControlOwner
    }>(
      `SELECT id, holder_key, runtime_id, root_session_id, actor_user_id, requested_control
       FROM harness.browser_profile_queue
       WHERE profile_id = $1 AND state = 'queued'
       ORDER BY position ASC LIMIT 1 FOR UPDATE`,
      [profileId],
    )
    const next = nextRes.rows[0]
    if (next === undefined) return null

    const nextFencing = Number(prof.fencing_seq) + 1
    const promotedId = randomUUID()
    await client.query(`UPDATE harness.browser_profiles SET fencing_seq = $2 WHERE id = $1`, [profileId, nextFencing])
    await client.query(
      `INSERT INTO harness.browser_profile_leases (
         id, organization_id, profile_id, fencing, holder_key, holder_kind,
         runtime_id, root_session_id, actor_user_id, control_owner, state
       ) VALUES ($1,$2,$3,$4,$5,'session',$6,$7,$8,$9,'held')`,
      [promotedId, this.organizationId, profileId, nextFencing, next.holder_key, next.runtime_id, next.root_session_id, next.actor_user_id, next.requested_control],
    )
    await client.query(
      `UPDATE harness.browser_profile_queue SET state = 'promoted', settled_at = now(), lease_id = $2 WHERE id = $1`,
      [next.id, promotedId],
    )
    await this.insertAuditTx(client, {
      profileId,
      nodeId: prof.node_id,
      actorUserId: next.actor_user_id,
      runtimeId: next.runtime_id,
      sessionId: next.root_session_id,
      leaseId: promotedId,
      actorMode: 'system',
      eventType: 'lease.acquired',
      detail: { fencing: nextFencing, promotedFromQueueId: next.id },
    })
    return this.loadLeaseTx(client, promotedId)
  }

  /** Sweep idle leases past each profile's `idle_release_seconds` on this node. */
  async expireIdleLeases(nodeId: string): Promise<string[]> {
    const { rows } = await this.pool.query<{ profile_id: string; actor_user_id: string; id: string; fencing: string }>(
      `SELECT l.profile_id, l.actor_user_id, l.id, l.fencing
       FROM harness.browser_profile_leases l
       JOIN harness.browser_profiles bp ON bp.id = l.profile_id
       WHERE l.organization_id = $1 AND bp.node_id = $2 AND l.state = 'held' AND NOT l.awaiting_return
         AND l.last_activity_at < now() - make_interval(secs => bp.idle_release_seconds)`,
      [this.organizationId, nodeId],
    )
    const releasedProfiles: string[] = []
    for (const row of rows) {
      const result = await this.releaseLease(row.profile_id, {
        force: true, expired: true, actorUserId: row.actor_user_id, reason: 'idle-timeout',
        expectedId: row.id, expectedFencing: Number(row.fencing),
      })
      if (result.releasedLeaseId !== null) releasedProfiles.push(row.profile_id)
    }
    return releasedProfiles
  }

  /** Record a profile audit event outside an existing transaction (e.g. navigation or blocked CDP call). */
  async recordAudit(entry: {
    readonly profileId: string
    readonly nodeId: string
    readonly actorUserId?: string | null
    readonly runtimeId?: string | null
    readonly sessionId?: string | null
    readonly leaseId?: string | null
    readonly actorMode: BrowserAuditActorMode
    readonly eventType: BrowserAuditEventType
    readonly targetDomain?: string | null
    readonly targetPath?: string | null
    readonly detail?: Record<string, unknown>
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO harness.browser_profile_audit_events (
         organization_id, profile_id, node_id, actor_user_id, runtime_id, session_id,
         lease_id, actor_mode, event_type, target_domain, target_path, detail
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        this.organizationId, entry.profileId, entry.nodeId,
        entry.actorUserId ?? null, entry.runtimeId ?? null, entry.sessionId ?? null,
        entry.leaseId ?? null, entry.actorMode, entry.eventType,
        entry.targetDomain ?? null, entry.targetPath ?? null, JSON.stringify(entry.detail ?? {}),
      ],
    )
  }

  /** The current administrator confirms login and releases the exact maintenance lease atomically. */
  async markVerifiedLogin(profileId: string, actorUserId: string, leaseId: string): Promise<void> {
    await this.withTx(async client => {
      await this.lockProfile(client, profileId)
      const result = await client.query(
      `UPDATE harness.browser_profiles bp SET last_verified_login_at = now(), updated_at = now()
       FROM harness.browser_profile_leases l WHERE bp.organization_id = $1 AND bp.id = $2 AND bp.node_id = $3
       AND l.profile_id = bp.id AND l.actor_user_id = $4 AND l.id = $5 AND l.holder_kind = 'admin_maintenance'
       AND l.state = 'held' AND bp.status = 'active' AND bp.deleted_at IS NULL`,
      [this.organizationId, profileId, this.context.nodeId, actorUserId, leaseId])
      if (!result.rowCount) throw new BrowserProfileError(409, 'maintenance-required', 'Open a maintenance session before confirming login')
      await this.releaseTx(client, profileId, { actorUserId, force: true, expectedId: leaseId, reason: 'maintenance-confirmed' })
    })
  }

  private readonly resetting = new Set<string>()

  /** Block admission through cleanup. A failed reset stays fenced until the operator retries. */
  async resetSession(profileId: string, actorUserId: string, actorMode: 'admin_maintenance' | 'human', clean: () => Promise<void>): Promise<void> {
    if (this.resetting.has(profileId)) throw new BrowserProfileError(409, 'profile-resetting', 'Reset is in progress')
    this.resetting.add(profileId)
    try {
      const prior = await this.withTx(async client => {
        const profile = await this.lockProfile(client, profileId)
        if (profile.source_kind !== 'managed') throw new BrowserProfileError(409, 'mounted-profile-reset-forbidden', 'Detach the mounted profile instead')
        await client.query(`UPDATE harness.browser_profiles SET status = 'resetting', last_verified_login_at = NULL,
          updated_at = now() WHERE id = $1`, [profileId])
        await this.releaseTx(client, profileId, { actorUserId, force: true, reason: 'profile-reset' })
        return profile.status
      })
      await clean()
      await this.withTx(async client => {
        const profile = await this.lockProfile(client, profileId)
        if (profile.status !== 'resetting') throw new BrowserProfileError(409, 'reset-interrupted', 'Profile changed during reset')
        const status = prior === 'active' ? 'active' : 'disabled'
        await client.query('UPDATE harness.browser_profiles SET status = $2, updated_at = now() WHERE id = $1', [profileId, status])
        if (status === 'active') await this.promoteTx(client, profileId, profile)
        else await this.pruneQueue(client, profileId)
        await this.insertAuditTx(client, { profileId, nodeId: profile.node_id, actorUserId, actorMode, eventType: 'profile.reset', detail: {} })
      })
    } finally {
      this.resetting.delete(profileId)
    }
  }

  /** Verify the actual viewer, including collaborators who did not create this lease. */
  async authorizeViewer(ticket: { profileId: string; actorUserId: string; leaseId: string; fencing: number; holderKind: BrowserLeaseHolderKind }, publicId: number): Promise<boolean> {
    return this.withTx(async client => {
      await this.lockProfile(client, ticket.profileId)
      const { rows } = await client.query<{ runtime_id: string | null; root_session_id: string | null }>(
        `SELECT l.runtime_id, l.root_session_id FROM harness.browser_profile_leases l
         JOIN harness.users u ON u.id = $5 AND u.organization_id = l.organization_id AND u.public_id = $6
           AND u.status = 'active' AND u.deleted_at IS NULL
         JOIN harness.memberships m ON m.organization_id = l.organization_id AND m.user_id = u.id AND m.status = 'active'
         WHERE l.profile_id = $1 AND l.id = $2 AND l.fencing = $3 AND l.holder_kind = $4 AND l.state = 'held'
           AND (l.holder_kind = 'session' OR (l.actor_user_id = u.id AND m.role = 'admin'))`,
        [ticket.profileId, ticket.leaseId, ticket.fencing, ticket.holderKind, ticket.actorUserId, publicId])
      const row = rows[0]
      return !!row && (ticket.holderKind === 'admin_maintenance' ||
        !!(await this.access(client, ticket.profileId, row.runtime_id, row.root_session_id, ticket.actorUserId)))
    })
  }

  /** Persist the observed exit metadata without proxy authentication data. */
  async recordProxyCheckResult(
    profileId: string,
    actorUserId: string,
    actorMode: BrowserAuditActorMode,
    result: ProxyExitCheckResult,
  ): Promise<{
    readonly profile: BrowserProfileView
    readonly collisions: readonly { readonly profileId: string; readonly displayName: string; readonly sharedSiteTags: readonly string[] }[]
  }> {
    const profile = await this.getProfile(profileId)
    if (profile === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
    await this.pool.query(
      `UPDATE harness.browser_profiles
       SET last_exit_ip = $3,
           last_exit_country = $4,
           last_exit_asn = $5,
           last_exit_org = $6,
           last_exit_risk = $7,
           last_proxy_checked_at = $8,
           updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [
        this.organizationId,
        profileId,
        result.exitIp,
        result.countryCode,
        result.asn,
        result.org,
        result.risk,
        result.checkedAt,
      ],
    )
    await this.recordAudit({
      profileId,
      nodeId: profile.nodeId,
      actorUserId,
      actorMode,
      eventType: 'proxy.checked',
      detail: {
        exitIp: result.exitIp,
        countryCode: result.countryCode,
        asn: result.asn,
        org: result.org,
        risk: result.risk,
        riskSignals: result.riskSignals,
      },
    })
    const updated = (await this.getProfile(profileId))!
    return { profile: updated, collisions: updated.ipCollisions ?? [] }
  }

  /** List paginated audit events for one profile. */
  async listAuditEvents(profileId: string, options?: { readonly limit?: number; readonly eventType?: BrowserAuditEventType }): Promise<BrowserProfileAuditEventView[]> {
    const limit = Math.min(Math.max(options?.limit ?? 100, 1), 500)
    const params: unknown[] = [this.organizationId, profileId]
    const clauses = ['a.organization_id = $1', 'a.profile_id = $2']
    if (options?.eventType !== undefined) {
      params.push(options.eventType)
      clauses.push(`a.event_type = $${params.length}`)
    }
    params.push(limit)
    const { rows } = await this.pool.query<{
      id: string | number; profile_id: string; node_id: string
      actor_user_id: string | null; actor_username: string | null
      runtime_id: string | null; session_id: string | null; lease_id: string | null
      actor_mode: BrowserAuditActorMode; event_type: BrowserAuditEventType
      target_domain: string | null; target_path: string | null; detail: Record<string, unknown>
      created_at: Date | string
    }>(`
      SELECT a.id, a.profile_id, a.node_id, a.actor_user_id, u.username AS actor_username,
             a.runtime_id, a.session_id, a.lease_id, a.actor_mode, a.event_type,
             a.target_domain, a.target_path, a.detail, a.created_at
      FROM harness.browser_profile_audit_events a
      LEFT JOIN harness.users u ON u.id = a.actor_user_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT $${params.length}`,
    params)
    return rows.map(r => ({
      id: Number(r.id),
      profileId: r.profile_id,
      nodeId: r.node_id,
      actorUserId: r.actor_user_id,
      actorUsername: r.actor_username,
      runtimeId: r.runtime_id,
      sessionId: r.session_id,
      leaseId: r.lease_id,
      actorMode: r.actor_mode,
      eventType: r.event_type,
      targetDomain: r.target_domain,
      targetPath: r.target_path,
      detail: r.detail ?? {},
      createdAt: isoString(r.created_at)!,
    }))
  }

  /** List active FIFO queue entries for one profile (for Admin inspection). */
  async listQueue(profileId: string): Promise<BrowserProfileQueueEntryView[]> {
    const { rows } = await this.pool.query<{
      id: string; profile_id: string; position: string | number; holder_key: string
      runtime_id: string | null; root_session_id: string | null
      actor_user_id: string; actor_username: string | null; queued_at: Date | string
    }>(`
      SELECT q.id, q.profile_id, q.position, q.holder_key, q.runtime_id, q.root_session_id,
             q.actor_user_id, u.username AS actor_username, q.queued_at
      FROM harness.browser_profile_queue q
      LEFT JOIN harness.users u ON u.id = q.actor_user_id
      WHERE q.organization_id = $1 AND q.profile_id = $2 AND q.state = 'queued'
      ORDER BY q.position ASC`,
    [this.organizationId, profileId])
    return rows.map(r => ({
      id: r.id,
      profileId: r.profile_id,
      position: Number(r.position),
      holderKey: r.holder_key,
      runtimeId: r.runtime_id,
      rootSessionId: r.root_session_id,
      actorUserId: r.actor_user_id,
      actorUsername: r.actor_username,
      queuedAt: isoString(r.queued_at)!,
    }))
  }

  private async loadLeaseTx(client: PoolClient, leaseId: string): Promise<BrowserProfileLeaseView> {
    const { rows } = await client.query<{
      id: string; profile_id: string; fencing: string | number; holder_key: string; holder_kind: BrowserLeaseHolderKind
      runtime_id: string | null; root_session_id: string | null; actor_user_id: string
      actor_public_id: number | null; actor_username: string | null; control_owner: BrowserControlOwner
      handoff_reason: string | null; state: 'held' | 'stopping' | 'released'
      acquired_at: Date | string; heartbeat_at: Date | string; last_activity_at: Date | string
    }>(`
      SELECT l.id, l.profile_id, l.fencing, l.holder_key, l.holder_kind, l.runtime_id, l.root_session_id,
             l.actor_user_id, u.public_id AS actor_public_id, u.username AS actor_username,
             l.control_owner, l.handoff_reason, l.state, l.acquired_at, l.heartbeat_at, l.last_activity_at
      FROM harness.browser_profile_leases l
      LEFT JOIN harness.users u ON u.id = l.actor_user_id
      WHERE l.id = $1`,
    [leaseId])
    const r = rows[0]!
    return {
      id: r.id,
      profileId: r.profile_id,
      fencing: Number(r.fencing),
      holderKey: r.holder_key,
      holderKind: r.holder_kind,
      runtimeId: r.runtime_id,
      rootSessionId: r.root_session_id,
      actorUserId: r.actor_user_id,
      actorPublicUserId: r.actor_public_id,
      actorUsername: r.actor_username,
      controlOwner: r.control_owner,
      handoffReason: r.handoff_reason,
      state: r.state,
      acquiredAt: isoString(r.acquired_at)!,
      heartbeatAt: isoString(r.heartbeat_at)!,
      lastActivityAt: isoString(r.last_activity_at)!,
    }
  }

  private async insertAuditTx(client: PoolClient, entry: {
    readonly profileId: string
    readonly nodeId: string
    readonly actorUserId?: string | null
    readonly runtimeId?: string | null
    readonly sessionId?: string | null
    readonly leaseId?: string | null
    readonly actorMode: BrowserAuditActorMode
    readonly eventType: BrowserAuditEventType
    readonly targetDomain?: string | null
    readonly targetPath?: string | null
    readonly detail?: Record<string, unknown>
  }): Promise<void> {
    await client.query(
      `INSERT INTO harness.browser_profile_audit_events (
         organization_id, profile_id, node_id, actor_user_id, runtime_id, session_id,
         lease_id, actor_mode, event_type, target_domain, target_path, detail
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        this.organizationId, entry.profileId, entry.nodeId,
        entry.actorUserId ?? null, entry.runtimeId ?? null, entry.sessionId ?? null,
        entry.leaseId ?? null, entry.actorMode, entry.eventType,
        entry.targetDomain ?? null, entry.targetPath ?? null, JSON.stringify(entry.detail ?? {}),
      ],
    )
  }
}
