/**
 * HTTP controllers and live-lease coordinator for Managed Browser Profiles:
 * Admin API (`/admin/api/browser-profiles/*`), Account API (`/account/api/browser-profiles/*`),
 * and Runtime Internal API (`/internal/runtime/browser-profiles/*`).
 * @module
 */

import type { IncomingMessage } from 'node:http'
import { z } from 'zod'
import { browserActionSchema } from './agent-browser.ts'
import { browserFingerprintInputSchema } from './browser-profile-fingerprint.ts'
import { DEFAULT_SENSITIVE_URL_DENYLIST } from './browser-profile-policy.ts'
import { CLASH_MULTIPORT_GUIDE, probeProxyExit } from './browser-profile-proxy-check.ts'
import type { ManagedBrowserDaemon, ManagedBrowserDaemonCallbacks } from './browser-profile-daemon.ts'
import type { GatewayBrowserStreamBroker } from './browser-profile-broker.ts'
import {
  BrowserProfileError,
  browserLeaseHolderKey,
  type BrowserProfileService,
  type BrowserProfileView,
  type LeaseAcquireResult,
  type BrowserSessionCaller,
} from './browser-profiles.ts'
import type { GatewayPrincipalClaims } from './principal.ts'
import type { RuntimeCredentialSubject } from './runtime-api.ts'
import type { PostgresRuntimeContext } from './postgres/runtime-context.ts'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const uuidSchema = z.string().regex(UUID_RE, 'Expected UUID')

const engineKindSchema = z.enum(['chromium_lite', 'chromium_headed_vnc', 'camoucat_vnc', 'fingerprint_chromium_vnc'])

const createProfileBodySchema = z.object({
  nodeId: uuidSchema.optional(),
  sourceKind: z.enum(['managed', 'mounted_host_profile']).default('managed'),
  engineKind: engineKindSchema.default('chromium_lite'),
  displayName: z.string().min(1).max(80),
  siteTags: z.array(z.string().max(48)).max(20).optional(),
  notes: z.string().max(500).nullable().optional(),
  hostUserDataDir: z.string().min(1).max(1024).optional(),
  hostProfileDirectory: z.string().min(1).max(128).optional(),
  fingerprint: browserFingerprintInputSchema.optional(),
  disableDevtools: z.boolean().optional(),
  urlPolicyMode: z.enum(['denylist', 'allowlist']).optional(),
  allowedDomains: z.array(z.string().max(255)).max(128).optional(),
  deniedUrlPatterns: z.array(z.string().max(256)).max(128).optional(),
  idleReleaseSeconds: z.number().int().min(60).max(86400).optional(),
}).strict()

const updateProfileBodySchema = z.object({
  displayName: z.string().min(1).max(80).optional(),
  engineKind: engineKindSchema.optional(),
  siteTags: z.array(z.string().max(48)).max(20).optional(),
  notes: z.string().max(500).nullable().optional(),
  fingerprint: browserFingerprintInputSchema.optional(),
  disableDevtools: z.boolean().optional(),
  urlPolicyMode: z.enum(['denylist', 'allowlist']).optional(),
  allowedDomains: z.array(z.string().max(255)).max(128).optional(),
  deniedUrlPatterns: z.array(z.string().max(256)).max(128).optional(),
  idleReleaseSeconds: z.number().int().min(60).max(86400).optional(),
  status: z.enum(['active', 'disabled']).optional(),
}).strict()

const proxyCheckBodySchema = z.object({
  proxyServer: z.string().max(512).nullable().optional(),
}).strict()

const createGrantBodySchema = z.object({
  targetKind: z.enum(['user_runtime', 'project_runtime']),
  targetUserId: uuidSchema.optional(),
  targetPublicUserId: z.number().int().positive().optional(),
  targetProjectId: uuidSchema.optional(),
  targetPublicProjectId: z.number().int().positive().optional(),
  allowAgentUse: z.boolean().optional(),
  allowProjectRoMembers: z.boolean().optional(),
  expiresAt: z.iso.datetime().nullable().optional(),
}).strict()

const sessionLeaseBodySchema = z.object({
  queueId: uuidSchema.optional(),
  leaseId: uuidSchema.optional(),
  sessionId: z.string().min(1).max(512),
  controlOwner: z.enum(['human', 'agent']).optional(),
  reason: z.string().max(500).optional(),
}).strict()

const handoffBodySchema = z.object({
  leaseId: uuidSchema.optional(),
  sessionId: z.string().min(1).max(512),
  controlOwner: z.enum(['human', 'agent']),
  reason: z.string().max(500).optional(),
}).strict()

function parseJsonBody<T>(raw: string, schema: z.ZodType<T>): T {
  let obj: unknown
  try { obj = raw.trim() === '' ? {} : JSON.parse(raw) } catch {
    throw new BrowserProfileError(400, 'invalid-json', 'Request body must be valid JSON')
  }
  const parsed = schema.safeParse(obj)
  if (!parsed.success) {
    throw new BrowserProfileError(400, 'invalid-request', parsed.error.issues[0]?.message ?? 'Invalid request payload')
  }
  return parsed.data
}

/** Combined node-side controller tying BrowserProfileService, Daemon, Broker, and live lease cache together. */
export interface GatewayBrowserProfileController {
  readonly enabled: boolean
  readonly hostMountAllowedRoots: readonly string[]
  readonly service: BrowserProfileService
  readonly daemon: ManagedBrowserDaemon
  readonly broker: GatewayBrowserStreamBroker
  refreshLiveCache(profileId: string): Promise<void>
  invalidateProfile(profileId: string): Promise<void>
  recheckAccess(): Promise<void>
  sweepIdleLeases(): Promise<void>
  dispose(): Promise<void>
}

/**
 * Create a live-cache-backed controller coordinating DB state, Chrome daemon,
 * Screencast WS broker, and Filtered CDP Proxy.
 */
export function createBrowserProfileController(options: {
  readonly enabled: boolean
  readonly hostMountAllowedRoots: readonly string[]
  readonly nodeId: string
  readonly service: BrowserProfileService
  readonly createDaemon: (callbacks: ManagedBrowserDaemonCallbacks) => ManagedBrowserDaemon
  readonly createBroker: (daemon: ManagedBrowserDaemon, onLeaseChanged: (profileId: string) => void) => GatewayBrowserStreamBroker
}): GatewayBrowserProfileController {
  type LiveLeaseEntry = NonNullable<ReturnType<ManagedBrowserDaemonCallbacks['getLiveLeaseContext']>>
  const liveLeaseCache = new Map<string, LiveLeaseEntry>()

  const updates = new Map<string, Promise<void>>()
  const deadlines = new Map<string, { at: number; timer: NodeJS.Timeout }>()
  let disposed = false
  const daemon = options.createDaemon({
    onAgentActivity: (id, leaseId, fencing) => {
      void options.service.touchAgentLease(id, leaseId, fencing).catch(error => console.warn('[browser-profiles] activity update failed', error))
    },
    onAudit: (ev) => {
      void options.service.recordAudit({ ...ev, nodeId: options.nodeId }).catch(() => {})
    },
    getLiveLeaseContext: (profileId) => {
      const deadline = deadlines.get(profileId)
      return disposed || (deadline && deadline.at <= Date.now()) ? undefined : liveLeaseCache.get(profileId)
    },
  })

  const retire = async (id: string, reason: string) => {
    liveLeaseCache.delete(id)
    clearTimeout(deadlines.get(id)?.timer)
    deadlines.delete(id)
    broker.disconnectProfile(id, reason)
    await daemon.stopProfile(id)
  }

  const synchronize = async (id: string) => {
    if (disposed) return
    const previous = liveLeaseCache.get(id)
    let deadline: number | null
    let profile: BrowserProfileView | null
    try {
      deadline = await options.service.reconcileAccess(id)
      profile = await options.service.getProfile(id)
    } catch (error) {
      await retire(id, 'access-unavailable')
      if (error instanceof BrowserProfileError && error.status === 404) return
      throw error
    }
    const lease = profile?.activeLease
    if (!profile || profile.status !== 'active' || !lease || disposed) {
      await retire(id, 'lease-released')
      return
    }
    if (previous && (previous.leaseId !== lease.id || previous.fencing !== lease.fencing ||
      JSON.stringify(previous.policy) !== JSON.stringify(profile.policy))) {
      // Keep the durable login, never another root session's open pages or subscriptions.
      await retire(id, 'lease-changed')
    } else if (previous?.controlOwner === 'agent' && lease.controlOwner !== 'agent') {
      liveLeaseCache.delete(id)
      daemon.revokeCdpProxyForProfile(id)
    }
    if (disposed) return
    clearTimeout(deadlines.get(id)?.timer)
    deadlines.delete(id)
    if (deadline !== null) {
      const timer = setTimeout(() => refreshInBackground(id), Math.min(2_147_483_647, Math.max(0, deadline - Date.now()))).unref()
      deadlines.set(id, { at: deadline, timer })
    }
    await broker.recheckViewers(id)
    if (disposed) return
    liveLeaseCache.set(id, {
      leaseId: lease.id, fencing: lease.fencing, holderKind: lease.holderKind,
      controlOwner: lease.controlOwner, handoffReason: lease.handoffReason, actorUserId: lease.actorUserId, runtimeId: lease.runtimeId,
      rootSessionId: lease.rootSessionId, policy: profile.policy,
    })
    if (previous?.leaseId === lease.id && previous.controlOwner !== lease.controlOwner) {
      broker.broadcastControlState(id, lease.controlOwner, lease.handoffReason)
    }
  }

  const syncProfileCache = (id: string): Promise<void> => {
    const next = (updates.get(id) ?? Promise.resolve()).then(() => synchronize(id), () => synchronize(id))
    updates.set(id, next)
    return next.finally(() => { if (updates.get(id) === next) updates.delete(id) })
  }
  const refreshInBackground = (id: string) => {
    void syncProfileCache(id).catch(error => console.warn('[browser-profiles] access refresh failed', error))
  }
  const broker = options.createBroker(daemon, refreshInBackground)
  const recheckAccess = async () => {
    await Promise.all([...liveLeaseCache.keys()].map(syncProfileCache))
  }
  return {
    enabled: options.enabled,
    hostMountAllowedRoots: options.hostMountAllowedRoots,
    service: options.service,
    daemon,
    broker,
    refreshLiveCache: syncProfileCache,
    invalidateProfile: syncProfileCache,
    recheckAccess,
    async sweepIdleLeases(): Promise<void> {
      const released = await options.service.expireIdleLeases(options.nodeId)
      await Promise.all([...new Set([...released, ...liveLeaseCache.keys()])].map(syncProfileCache))
    },
    async dispose(): Promise<void> {
      disposed = true
      for (const { timer } of deadlines.values()) clearTimeout(timer)
      deadlines.clear()
      await Promise.allSettled(updates.values())
      broker.dispose()
      await daemon.dispose()
    },
  }
}

/** Resolve internal UUID for a user public ID. */
async function resolveUserUuid(pool: PostgresRuntimeContext['pool'], organizationId: string, publicId: number): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM harness.users WHERE organization_id = $1 AND public_id = $2 AND deleted_at IS NULL`,
    [organizationId, publicId],
  )
  if (rows[0] === undefined) throw new BrowserProfileError(404, 'user-not-found', `User ${publicId} not found`)
  return rows[0].id
}

/** Resolve internal UUID for a project public ID. */
async function resolveProjectUuid(pool: PostgresRuntimeContext['pool'], organizationId: string, publicId: number): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM harness.projects WHERE organization_id = $1 AND public_id = $2`,
    [organizationId, publicId],
  )
  if (rows[0] === undefined) throw new BrowserProfileError(404, 'project-not-found', `Project ${publicId} not found`)
  return rows[0].id
}

type Acquired = Extract<LeaseAcquireResult, { status: 'acquired' }>

async function prepareLease<T>(controller: GatewayBrowserProfileController, result: Acquired,
  run: (profile: BrowserProfileView, fp: NonNullable<Awaited<ReturnType<BrowserProfileService['getRawFingerprintForLaunch']>>>) => Promise<T>,
): Promise<T> {
  const { profileId, id, fencing, holderKey, actorUserId } = result.lease
  try {
    await controller.refreshLiveCache(profileId)
    const profile = await controller.service.getProfile(profileId)
    const fp = await controller.service.getRawFingerprintForLaunch(profileId)
    if (!profile || !fp || profile.activeLease?.id !== id || profile.activeLease.fencing !== fencing ||
      !controller.daemon.ownsLease({ profileId, leaseId: id, fencing })) {
      throw new BrowserProfileError(409, 'lease-changed', 'Browser lease changed before startup')
    }
    const value = await run(profile, fp)
    if (!controller.daemon.ownsLease({ profileId, leaseId: id, fencing })) {
      throw new BrowserProfileError(409, 'lease-changed', 'Browser lease changed during startup')
    }
    return value
  } catch (error) {
    // A promoted waiter reuses the lease row even when this is its first launch.
    const emptySession = result.lease.holderKind === 'session' && !controller.daemon.hasBrowser(profileId)
    if (!result.reused || emptySession) {
      await controller.service.releaseLease(profileId, { actorUserId, holderKey, expectedId: id, expectedFencing: fencing, startupFailed: true, reason: 'startup-failed' })
      await controller.refreshLiveCache(profileId)
    }
    throw error
  }
}

async function startViewer(controller: GatewayBrowserProfileController, result: Acquired, actorUserId: string, restart = false) {
  const { lease } = result
  return prepareLease(controller, result, async (profile, fp) => {
    if (restart) {
      controller.broker.disconnectProfile(profile.id, 'maintenance-restart')
      await controller.daemon.stopProfile(profile.id)
    }
    const vnc = profile.engineKind === 'chromium_lite' ? undefined : await controller.daemon.ensureVncRunning(profile, fp)
    if (!vnc) await controller.daemon.ensureRunning(profile, fp)
    const streamMode = vnc ? 'vnc' : 'screencast'
    const { ticket } = controller.broker.reserveTicket({
      organizationId: profile.organizationId, profileId: profile.id, leaseId: lease.id, fencing: lease.fencing,
      holderKey: lease.holderKey, holderKind: lease.holderKind, actorUserId, runtimeId: lease.runtimeId,
      rootSessionId: lease.rootSessionId, streamMode, releaseOnFailure: !result.reused,
    })
    const params = new URLSearchParams({ ticket })
    if (lease.runtimeId) params.set('dshRuntime', lease.runtimeId)
    else params.set('dshNode', profile.nodeId)
    const wsPath = '/api/browser-profiles/' + (vnc ? 'vnc' : 'ws') + '?' + params
    return {
      status: 200,
      body: {
        status: 'acquired', reused: result.reused, lease, engineKind: profile.engineKind,
        streamMode, streamTicket: ticket, wsPath,
        ...(restart ? { restarted: true } : {}),
        ...(vnc ? { vncBackend: vnc.backend, vncPassword: vnc.vncPassword, vncWsPath: wsPath } : {}),
      },
    }
  })
}

async function resetManaged(controller: GatewayBrowserProfileController, profile: BrowserProfileView,
  actor: string, mode: 'admin_maintenance' | 'human') {
  await controller.service.resetSession(profile.id, actor, mode, async () => {
    await controller.invalidateProfile(profile.id)
    await controller.daemon.resetProfileSessionData(profile)
  })
  await controller.refreshLiveCache(profile.id)
  return { status: 200, body: { reset: true, profile: await controller.service.getProfile(profile.id) } }
}

/** Handle `/admin/api/browser-profiles*` requests. Returns `{ status, body }` or `undefined` if unmatched. */
export async function handleAdminBrowserProfiles(
  controller: GatewayBrowserProfileController,
  context: Pick<PostgresRuntimeContext, 'pool' | 'organizationId' | 'nodeId'>,
  request: {
    readonly method: string
    readonly pathname: string
    readonly searchParams: URLSearchParams
    readonly body: string
    readonly adminPublicUserId: number
  },
): Promise<{ readonly status: number; readonly body: unknown } | undefined> {
  const { method, pathname, searchParams, body, adminPublicUserId } = request
  if (pathname !== '/admin/api/browser-profiles' && !pathname.startsWith('/admin/api/browser-profiles/')) return undefined

  if (pathname === '/admin/api/browser-profiles/engine' && method === 'GET') {
    const engine = await controller.daemon.probeHostEngine()
    return {
      status: 200,
      body: {
        enabled: controller.enabled,
        nodeId: context.nodeId,
        engine,
        hostMountAllowedRoots: controller.hostMountAllowedRoots,
        defaultDeniedUrlPatterns: DEFAULT_SENSITIVE_URL_DENYLIST,
        clashMultiportGuide: CLASH_MULTIPORT_GUIDE,
      },
    }
  }

  if (!controller.enabled && method !== 'GET') throw new BrowserProfileError(503, 'browser-profiles-disabled', 'Managed browser profiles are disabled on this node')

  if (pathname === '/admin/api/browser-profiles/proxy-check' && method === 'POST') {
    const data = parseJsonBody(body, proxyCheckBodySchema)
    const check = await probeProxyExit(data.proxyServer ?? null)
    return { status: 200, body: { check } }
  }

  const adminUserId = await resolveUserUuid(context.pool, context.organizationId, adminPublicUserId)

  if (pathname === '/admin/api/browser-profiles' && method === 'GET') {
    const nodeId = searchParams.get('nodeId') ?? undefined
    const scopeParam = searchParams.get('scope')
    const scope = scopeParam === 'system' || scopeParam === 'user' ? scopeParam : undefined
    const items = await controller.service.listAdminProfiles({
      ...(nodeId && UUID_RE.test(nodeId) ? { nodeId } : {}),
      ...(scope ? { scope } : {}),
    })
    return { status: 200, body: { items, nodeId: context.nodeId } }
  }

  if (pathname === '/admin/api/browser-profiles' && method === 'POST') {
    const data = parseJsonBody(body, createProfileBodySchema)
    const created = await controller.service.createProfile({
      nodeId: data.nodeId ?? context.nodeId,
      scope: 'system',
      ownerUserId: null,
      createdByUserId: adminUserId,
      sourceKind: data.sourceKind,
      engineKind: data.engineKind,
      displayName: data.displayName,
      ...(data.siteTags !== undefined ? { siteTags: data.siteTags } : {}),
      ...(data.notes !== undefined ? { notes: data.notes } : {}),
      ...(data.hostUserDataDir !== undefined ? { hostUserDataDir: data.hostUserDataDir } : {}),
      ...(data.hostProfileDirectory !== undefined ? { hostProfileDirectory: data.hostProfileDirectory } : {}),
      ...(data.fingerprint !== undefined ? { fingerprint: data.fingerprint } : {}),
      ...(data.disableDevtools !== undefined ? { disableDevtools: data.disableDevtools } : {}),
      ...(data.urlPolicyMode !== undefined ? { urlPolicyMode: data.urlPolicyMode } : {}),
      ...(data.allowedDomains !== undefined ? { allowedDomains: data.allowedDomains } : {}),
      ...(data.deniedUrlPatterns !== undefined ? { deniedUrlPatterns: data.deniedUrlPatterns } : {}),
      ...(data.idleReleaseSeconds !== undefined ? { idleReleaseSeconds: data.idleReleaseSeconds } : {}),
    })
    return { status: 201, body: { profile: created } }
  }

  const idMatch = /^\/admin\/api\/browser-profiles\/([0-9a-f-]+)(?:\/(.+))?$/iu.exec(pathname)
  if (idMatch === null || !UUID_RE.test(idMatch[1]!)) return undefined
  const profileId = idMatch[1]!
  const subpath = idMatch[2] ?? ''
  const localProfile = await controller.service.getProfile(profileId)
  if (!localProfile || localProfile.nodeId !== context.nodeId || localProfile.scope === 'temporary') throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found on this node')

  if (subpath === '' && method === 'GET') {
    const profile = localProfile
    const [grants, queue, audit] = await Promise.all([
      controller.service.listGrants(profileId),
      controller.service.listQueue(profileId),
      controller.service.listAuditEvents(profileId, { limit: 100 }),
    ])
    return { status: 200, body: { profile, grants, queue, audit } }
  }

  if (subpath === '' && method === 'PATCH') {
    const patch = parseJsonBody(body, updateProfileBodySchema)
    const updated = await controller.service.updateProfile(profileId, adminUserId, 'admin_maintenance', patch)
    await controller.invalidateProfile(profileId)
    return { status: 200, body: { profile: updated } }
  }

  if (subpath === '' && method === 'DELETE') {
    const deleted = await controller.service.deleteProfile(profileId, adminUserId, 'admin_maintenance')
    await controller.invalidateProfile(profileId)
    await controller.daemon.deleteManagedProfileStorage({ id: profileId, ...deleted })
    return { status: 200, body: { deleted: true, sourceKind: deleted.sourceKind } }
  }

  if (subpath === 'reset' && method === 'POST') return resetManaged(controller, localProfile, adminUserId, 'admin_maintenance')

  if (subpath === 'proxy-check' && method === 'POST') {
    const data = parseJsonBody(body, proxyCheckBodySchema)
    const rawFp = await controller.service.getRawFingerprintForLaunch(profileId)
    if (rawFp === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
    const targetProxy = data.proxyServer !== undefined ? data.proxyServer : (rawFp.proxyServer ?? null)
    const check = await probeProxyExit(targetProxy)
    const recorded = await controller.service.recordProxyCheckResult(profileId, adminUserId, 'admin_maintenance', check)
    return { status: 200, body: { check, profile: recorded.profile, collisions: recorded.collisions } }
  }

  if (subpath === 'maintenance-confirm' && method === 'POST') {
    const { leaseId } = parseJsonBody(body, z.object({ leaseId: uuidSchema }).strict())
    await controller.service.markVerifiedLogin(profileId, adminUserId, leaseId)
    await controller.refreshLiveCache(profileId)
    return { status: 200, body: { verified: true } }
  }

  if ((subpath === 'maintenance-session' || subpath === 'maintenance-restart') && method === 'POST') {
    const restart = subpath === 'maintenance-restart'
    if (restart && (localProfile.activeLease?.holderKind !== 'admin_maintenance' ||
      localProfile.activeLease.actorUserId !== adminUserId)) {
      throw new BrowserProfileError(409, 'maintenance-required', 'Restart requires your active maintenance session')
    }
    const result = await controller.service.acquireAdminMaintenanceLease(profileId, adminUserId)
    if (result.status === 'queued') throw new BrowserProfileError(409, 'profile-in-use', 'Browser is occupied')
    return startViewer(controller, result, adminUserId, restart)
  }

  if (subpath === 'force-release' && method === 'POST') {
    const res = await controller.service.releaseLease(profileId, { force: true, actorUserId: adminUserId, reason: 'admin-force-release' })
    await controller.refreshLiveCache(profileId)
    return { status: 200, body: res }
  }

  if (subpath === 'grants' && method === 'GET') {
    return { status: 200, body: { items: await controller.service.listGrants(profileId) } }
  }

  if (subpath === 'grants' && method === 'POST') {
    const data = parseJsonBody(body, createGrantBodySchema)
    let targetUserId = data.targetUserId
    let targetProjectId = data.targetProjectId
    if (data.targetKind === 'user_runtime' && targetUserId === undefined && data.targetPublicUserId !== undefined) {
      targetUserId = await resolveUserUuid(context.pool, context.organizationId, data.targetPublicUserId)
    }
    if (data.targetKind === 'project_runtime' && targetProjectId === undefined && data.targetPublicProjectId !== undefined) {
      targetProjectId = await resolveProjectUuid(context.pool, context.organizationId, data.targetPublicProjectId)
    }
    const grant = await controller.service.createGrant({
      profileId,
      targetKind: data.targetKind,
      ...(targetUserId ? { targetUserId } : {}),
      ...(targetProjectId ? { targetProjectId } : {}),
      ...(data.allowAgentUse !== undefined ? { allowAgentUse: data.allowAgentUse } : {}),
      ...(data.allowProjectRoMembers !== undefined ? { allowProjectRoMembers: data.allowProjectRoMembers } : {}),
      ...(data.expiresAt !== undefined ? { expiresAt: data.expiresAt } : {}),
      grantedByUserId: adminUserId,
    })
    await controller.invalidateProfile(profileId)
    return { status: 201, body: { grant } }
  }

  const grantMatch = /^grants\/([0-9a-f-]+)$/iu.exec(subpath)
  if (grantMatch !== null && UUID_RE.test(grantMatch[1]!) && method === 'DELETE') {
    await controller.service.revokeGrant(profileId, grantMatch[1]!, adminUserId)
    await controller.invalidateProfile(profileId)
    return { status: 200, body: { revoked: true } }
  }

  if (subpath === 'audit' && method === 'GET') {
    const limit = Number(searchParams.get('limit') ?? '100')
    return { status: 200, body: { items: await controller.service.listAuditEvents(profileId, { limit: Number.isFinite(limit) ? limit : 100 }) } }
  }

  return undefined
}

async function assertNoActiveRwShare(
  pool: PostgresRuntimeContext['pool'],
  organizationId: string,
  runtimeId: string,
  sessionId: string,
): Promise<void> {
  if (!sessionId || sessionId === '__runtime__' || sessionId === '__sidebar__') return
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM harness.session_shares
     WHERE organization_id = $1 AND runtime_id = $2 AND session_id = $3
       AND mode = 'rw' AND revoked_at IS NULL AND expires_at > now()
     LIMIT 1`,
    [organizationId, runtimeId, sessionId],
  )
  if (rows[0] !== undefined) {
    throw new BrowserProfileError(
      403,
      'browser-profile-share-forbidden',
      'Conversations with an active interactive external share cannot access managed browser profiles',
    )
  }
}

/** Handle `/account/api/browser-profiles*` requests from the authenticated right-sidebar browser UI. */
export async function handleAccountBrowserProfiles(
  controller: GatewayBrowserProfileController,
  context: Pick<PostgresRuntimeContext, 'pool' | 'organizationId' | 'nodeId'>,
  request: {
    readonly method: string
    readonly pathname: string
    readonly searchParams: URLSearchParams
    readonly body: string
    readonly userPublicId: number
    readonly runtimeId: string
    readonly runtimeKind: 'user' | 'project'
    readonly projectPublicId?: number
    readonly projectRole?: 'rw' | 'ro'
  },
): Promise<{ readonly status: number; readonly body: unknown } | undefined> {
  const { method, pathname, searchParams, body, userPublicId, runtimeId, runtimeKind, projectPublicId, projectRole } = request
  if (pathname !== '/account/api/browser-profiles' && !pathname.startsWith('/account/api/browser-profiles/')) return undefined
  if (!controller.enabled) throw new BrowserProfileError(503, 'browser-profiles-disabled', 'Managed browser profiles are disabled on this node')

  const userId = await resolveUserUuid(context.pool, context.organizationId, userPublicId)
  const projectId = runtimeKind === 'project' && projectPublicId !== undefined
    ? await resolveProjectUuid(context.pool, context.organizationId, projectPublicId)
    : null

  const makeCaller = (sessionId: string): BrowserSessionCaller => ({
    organizationId: context.organizationId,
    nodeId: context.nodeId,
    runtimeId,
    runtimeKind,
    userId,
    projectId,
    ...(projectRole ? { projectRole } : {}),
    rootSessionId: sessionId,
  })

  if (pathname === '/account/api/browser-profiles' && method === 'GET') {
    const sessionId = searchParams.get('sessionId')?.trim() || '__sidebar__'
    const items = await controller.service.listAuthorizedForSession(makeCaller(sessionId))
    const engine = await controller.daemon.probeHostEngine()
    // Strip other users' private session details when occupied (strict exclusive queuing privacy).
    const sanitized = items.map((p): BrowserProfileView => ({
      ...p,
      id: p.scope === 'temporary' ? 'temporary' : p.id,
      storageSubpath: null,
      hostUserDataDir: null,
      hostProfileDirectory: null,
      ipCollisions: [],
      activeLease: p.callerHoldsLease || p.activeLease === null ? p.activeLease : {
        ...p.activeLease,
        rootSessionId: null,
        runtimeId: null,
        handoffReason: null,
      },
    }))
    return {
      status: 200,
      body: {
        items: sanitized,
        engineAvailable: engine.available,
        engines: engine.engines,
        resolvedVncBackend: engine.resolvedVncBackend,
        canCreatePersonal: runtimeKind === 'user',
        temporaryAvailable: true,
      },
    }
  }

  if (pathname === '/account/api/browser-profiles/proxy-check' && method === 'POST') {
    const data = parseJsonBody(body, proxyCheckBodySchema)
    const check = await probeProxyExit(data.proxyServer ?? null)
    return { status: 200, body: { check } }
  }

  if (pathname === '/account/api/browser-profiles/personal' && method === 'POST') {
    if (runtimeKind !== 'user') {
      throw new BrowserProfileError(403, 'personal-profile-requires-user-runtime', 'Personal browser profiles can only be created in your personal environment')
    }
    const data = parseJsonBody(body, createProfileBodySchema)
    const created = await controller.service.createProfile({
      nodeId: context.nodeId,
      scope: 'user',
      ownerUserId: userId,
      createdByUserId: userId,
      sourceKind: 'managed',
      engineKind: data.engineKind,
      displayName: data.displayName,
      ...(data.siteTags !== undefined ? { siteTags: data.siteTags } : {}),
      ...(data.notes !== undefined ? { notes: data.notes } : {}),
      ...(data.fingerprint !== undefined ? { fingerprint: data.fingerprint } : {}),
      ...(data.disableDevtools !== undefined ? { disableDevtools: data.disableDevtools } : {}),
      ...(data.idleReleaseSeconds !== undefined ? { idleReleaseSeconds: data.idleReleaseSeconds } : {}),
    })
    return { status: 201, body: { profile: created } }
  }

  const personalMatch = /^\/account\/api\/browser-profiles\/personal\/([0-9a-f-]+)(?:\/(reset))?$/iu.exec(pathname)
  if (personalMatch !== null && UUID_RE.test(personalMatch[1]!)) {
    const profileId = personalMatch[1]!
    const action = personalMatch[2]
    const profile = await controller.service.getProfile(profileId)
    if (profile === null || profile.scope !== 'user' || profile.ownerUserId !== userId) {
      throw new BrowserProfileError(404, 'profile-not-found', 'Personal browser profile not found')
    }
    if (!action && method === 'PATCH') {
      const patch = parseJsonBody(body, updateProfileBodySchema)
      const updated = await controller.service.updateProfile(profileId, userId, 'human', patch)
      await controller.invalidateProfile(profileId)
      return { status: 200, body: { profile: updated } }
    }
    if (!action && method === 'DELETE') {
      const deleted = await controller.service.deleteProfile(profileId, userId, 'human')
      await controller.invalidateProfile(profileId)
      await controller.daemon.deleteManagedProfileStorage({ id: profileId, ...deleted })
      return { status: 200, body: { deleted: true } }
    }
    if (action === 'reset' && method === 'POST') return resetManaged(controller, profile, userId, 'human')
  }

  const opMatch = /^\/account\/api\/browser-profiles\/(temporary|[0-9a-f-]+)\/(lease\/acquire|lease\/handoff|lease\/release|queue\/cancel|proxy-check)$/iu.exec(pathname)
  if (opMatch === null || (opMatch[1] !== 'temporary' && !UUID_RE.test(opMatch[1]!)) || method !== 'POST') return undefined
  const target = opMatch[1]!
  const op = opMatch[2]!

  if (op === 'proxy-check') {
    const profileId = target
    const authorized = await controller.service.listAuthorizedForSession(makeCaller('__sidebar__'))
    if (!authorized.some(p => p.id === profileId)) {
      throw new BrowserProfileError(403, 'profile-not-authorized', 'You do not have access to this browser profile')
    }
    const data = parseJsonBody(body, proxyCheckBodySchema)
    const rawFp = await controller.service.getRawFingerprintForLaunch(profileId)
    if (rawFp === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
    const check = await probeProxyExit(data.proxyServer !== undefined ? data.proxyServer : (rawFp.proxyServer ?? null))
    await controller.service.recordProxyCheckResult(profileId, userId, 'human', check)
    return { status: 200, body: { check } }
  }

  if (op === 'lease/acquire') {
    const data = parseJsonBody(body, sessionLeaseBodySchema)
    await assertNoActiveRwShare(context.pool, context.organizationId, runtimeId, data.sessionId)
    const caller = makeCaller(data.sessionId)
    const result = await controller.service.acquireSessionLease(target, caller, data.controlOwner ?? 'human', data)
    if (result.status === 'queued') return { status: 200, body: result }
    return startViewer(controller, result, userId)
  }

  if (op === 'lease/handoff') {
    const data = parseJsonBody(body, handoffBodySchema.required({ leaseId: true }))
    await assertNoActiveRwShare(context.pool, context.organizationId, runtimeId, data.sessionId)
    const profileId = await controller.service.resolveProfileId(target, makeCaller(data.sessionId))
    const holderKey = browserLeaseHolderKey({ kind: 'session', organizationId: context.organizationId, runtimeId, rootSessionId: data.sessionId })
    const lease = await controller.service.handoffLease(profileId, holderKey, userId, data.controlOwner, data.reason, data.leaseId)
    await controller.refreshLiveCache(profileId)
    // Viewer authorization can outlast the profile read that populated the cache.
    const current = await controller.service.isCurrentHandoff(lease)
    if (!current || !controller.daemon.ownsLease({ profileId, leaseId: lease.id, fencing: lease.fencing }, data.controlOwner)) {
      // A failed refresh retires the viewer. The database has already established the conflict.
      let recovery: ErrorOptions | undefined
      if (!current) {
        try { await controller.refreshLiveCache(profileId) }
        catch (cause) {
          console.warn('[browser-profiles] viewer refresh failed after handoff conflict')
          recovery = { cause }
        }
      }
      throw new BrowserProfileError(409, 'lease-changed', 'Browser control changed. Check who has control before trying again.', recovery)
    }
    return { status: 200, body: { lease } }
  }

  if (op === 'lease/release') {
    const data = parseJsonBody(body, sessionLeaseBodySchema)
    const profileId = await controller.service.resolveProfileId(target, makeCaller(data.sessionId))
    const holderKey = browserLeaseHolderKey({ kind: 'session', organizationId: context.organizationId, runtimeId, rootSessionId: data.sessionId })
    const res = await controller.service.releaseLease(profileId, { holderKey, actorUserId: userId, expectedId: data.leaseId, reason: data.reason ?? 'user-release' })
    await controller.refreshLiveCache(profileId)
    return { status: 200, body: { releasedLeaseId: res.releasedLeaseId } }
  }

  if (op === 'queue/cancel') {
    const data = parseJsonBody(body, sessionLeaseBodySchema)
    const profileId = await controller.service.resolveProfileId(target, makeCaller(data.sessionId))
    const holderKey = browserLeaseHolderKey({ kind: 'session', organizationId: context.organizationId, runtimeId, rootSessionId: data.sessionId })
    const cancelled = await controller.service.cancelQueue(profileId, holderKey, data.queueId)
    const promotedLeaseId = !cancelled && data.queueId !== undefined
      ? await controller.service.promotedLeaseId(profileId, holderKey, data.queueId) : undefined
    return { status: 200, body: promotedLeaseId === undefined
      ? { cancelled, promoted: false } : { cancelled, promoted: true, promotedLeaseId } }
  }

  return undefined
}

/**
 * Handle `/internal/runtime/browser-profiles/*` requests from authenticated
 * Host Runtimes (Agent `tool-browser-profile`). Strictly rejects `claims.share`
 * and conversations currently carrying an active external `rw` session share.
 */
export async function handleRuntimeBrowserProfiles(
  controller: GatewayBrowserProfileController,
  request: {
    readonly req: Pick<IncomingMessage, 'method'>
    readonly signal?: AbortSignal
    readonly url: URL
    readonly body: string
    readonly subject: RuntimeCredentialSubject
    readonly authorizeExecution?: (sessionId: string) => Promise<import('./execution-identity.ts').ExecutionIdentityState>
    readonly claims?: GatewayPrincipalClaims
    readonly context: Pick<PostgresRuntimeContext, 'pool' | 'nodeId'>
  },
): Promise<unknown> {
  const { req, url, body, subject, claims, context } = request
  const prefix = '/internal/runtime/browser-profiles'
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return undefined

  // Hard security invariant: external session-share principals can NEVER access managed browser profiles.
  if (claims?.share !== undefined) {
    throw new BrowserProfileError(403, 'browser-profile-share-forbidden', 'External shared sessions are forbidden from accessing managed browser profiles')
  }
  if (!controller.enabled) {
    throw new BrowserProfileError(503, 'browser-profiles-disabled', 'Managed browser profiles are disabled on this node')
  }
  if (subject.target.runtimeId === undefined) {
    throw new BrowserProfileError(403, 'runtime-id-required', 'Authenticated runtimeId is required')
  }

  const runtimeKind = subject.target.kind === 'project' ? 'project' : 'user'
  const projectId = runtimeKind === 'project' ? (subject.projectInternalId ?? null) : null
  const assertSessionShareFree = (sessionId: string): Promise<void> =>
    assertNoActiveRwShare(context.pool, subject.organizationId, subject.target.runtimeId!, sessionId)

  const resolveCaller = async (sessionId: string): Promise<BrowserSessionCaller> => {
    const base = {
      organizationId: subject.organizationId, nodeId: context.nodeId, runtimeId: subject.target.runtimeId!,
      runtimeKind, projectId, rootSessionId: sessionId,
    } as const
    if (runtimeKind === 'user') {
      const userId = subject.userInternalId ?? await resolveUserUuid(context.pool, subject.organizationId, subject.target.id)
      return { ...base, userId }
    }
    if (!projectId) throw new BrowserProfileError(403, 'project-context-required', 'Missing project context')
    const execution = !claims && sessionId !== '__runtime__' ? await request.authorizeExecution?.(sessionId) : undefined
    const actor = claims?.user.id ?? execution?.primaryActorUserId
    if (!actor || execution?.unverifiedHistory || (execution && !execution.actors.some(a => a.userId === actor))) {
      throw new BrowserProfileError(403, 'actor-not-resolved', 'A verified project session actor is required')
    }
    const actors = execution ? execution.actors.map(a => a.userId) : [actor]
    const { rows } = await context.pool.query<{ id: string; public_id: string; access_mode: 'ro' | 'rw' }>(
      `SELECT u.id, u.public_id, m.access_mode FROM harness.project_members m
       JOIN harness.users u ON u.id = m.user_id AND u.organization_id = m.organization_id
       WHERE m.organization_id = $1 AND m.project_id = $2 AND u.public_id = ANY($3::bigint[])
         AND u.deleted_at IS NULL AND u.status = 'active'`, [subject.organizationId, projectId, actors])
    const primary = rows.find(row => Number(row.public_id) === actor)
    if (!primary || rows.length !== new Set(actors).size) throw new BrowserProfileError(403, 'membership-required', 'Project membership is no longer active')
    const readOnly = rows.some(row => row.access_mode === 'ro') || (claims?.scope.kind === 'project' && claims.scope.mode === 'ro')
    return { ...base, userId: primary.id, projectRole: readOnly ? 'ro' : 'rw' }
  }

  if (url.pathname === prefix && req.method === 'GET') {
    const sessionId = url.searchParams.get('sessionId')?.trim() || '__runtime__'
    await assertSessionShareFree(sessionId)
    const items = await controller.service.listAuthorizedForSession(await resolveCaller(sessionId))
    return {
      items: items.filter(p => p.scope !== 'temporary' || p.callerHoldsLease).map(p => ({
        id: p.scope === 'temporary' ? 'temporary' : p.id,
        displayName: p.displayName,
        scope: p.scope,
        engineKind: p.engineKind,
        siteTags: p.siteTags,
        notes: p.notes,
        allowAgentUse: p.allowAgentUse === true,
        callerHoldsLease: p.callerHoldsLease === true,
        callerQueuePosition: p.callerQueuePosition ?? null,
        occupied: p.activeLease !== null && !p.callerHoldsLease,
        controlOwner: p.callerHoldsLease ? p.activeLease?.controlOwner ?? null : null,
        lastExitRisk: p.lastExitRisk,
        fingerprintSummary: {
          platform: p.fingerprint.platform,
          locale: p.fingerprint.locale,
          timezoneId: p.fingerprint.timezoneId,
          viewport: p.fingerprint.viewport,
          collisionKey: p.fingerprint.collisionKey,
          enforcementLevel: p.fingerprint.enforcementLevel,
        },
      })),
    }
  }

  const opMatch = /^\/internal\/runtime\/browser-profiles\/(temporary|default|[0-9a-f-]+)\/(action|lease\/status|lease\/acquire|lease\/handoff|lease\/release|queue\/cancel)$/iu.exec(url.pathname)
  if (opMatch === null || (opMatch[1] !== 'temporary' && opMatch[1] !== 'default' && !UUID_RE.test(opMatch[1]!)) || req.method !== 'POST') return undefined
  const target = opMatch[1]!
  const op = opMatch[2]!

  if (op === 'lease/status') {
    const data = parseJsonBody(body, z.strictObject({ sessionId: sessionLeaseBodySchema.shape.sessionId, leaseId: uuidSchema }))
    await assertSessionShareFree(data.sessionId)
    const caller = await resolveCaller(data.sessionId)
    const profileId = await controller.service.resolveProfileId(target, caller)
    const lease = await controller.service.requireAgentLease(profileId, caller, true)
    if (lease.id !== data.leaseId) throw new BrowserProfileError(409, 'lease-changed', 'The browser was released while waiting.')
    return { lease }
  }

  if (op === 'action') {
    const data = parseJsonBody(body, z.strictObject({
      sessionId: sessionLeaseBodySchema.shape.sessionId, operation: browserActionSchema,
      scope: z.enum(['browser', 'page']).optional(),
      view: z.strictObject({ leaseId: uuidSchema, targetId: z.string().regex(/^[0-9a-f]{32}$/iu) }).optional(),
    }))
    await assertSessionShareFree(data.sessionId)
    const caller = await resolveCaller(data.sessionId)
    // Receipts sent before scope selection always referred to one tab.
    const scope = data.scope ?? (data.view ? 'page' : 'browser')
    if (scope === 'page' && !data.view && !(target === 'temporary' && data.operation.action === 'open')) {
      throw new BrowserProfileError(409, 'tab-changed', 'Open the selected page before interacting.')
    }
    const direct = !data.view && (target === 'temporary' || target === 'default') && ['open', 'new_tab', 'new_window'].includes(data.operation.action)
      ? await controller.service.acquireSessionLease(target, caller, 'agent')
      : undefined
    if (direct?.status === 'queued') throw new BrowserProfileError(409, 'browser-busy', 'Temporary browser is busy')
    const profileId = direct?.lease.profileId ?? await controller.service.resolveProfileId(target, caller)
    const lease = direct?.lease ?? await controller.service.requireAgentLease(profileId, caller, true)
    if (data.view && data.view.leaseId !== lease.id) {
      throw new BrowserProfileError(409, 'lease-changed', 'The browser was released. Select the page again.')
    }
    if (lease.controlOwner === 'human') return { pausedLeaseId: lease.id }
    // An unattended waiter can be promoted without opening the sidebar or running acquire again.
    if (direct || !controller.daemon.hasBrowser(profileId)) {
      await prepareLease(controller, direct ?? { status: 'acquired', reused: true, lease }, (profile, fp) =>
        controller.daemon.ensureRunning(profile, fp))
    }
    const result = await controller.daemon.runBrowserAction({
      profileId, leaseId: lease.id, fencing: lease.fencing, actorUserId: caller.userId,
      runtimeId: caller.runtimeId, rootSessionId: caller.rootSessionId,
    }, data.operation, request.signal ?? AbortSignal.timeout(25000), scope, data.view?.targetId)
    return { page: result.page, view: { leaseId: lease.id, targetId: result.targetId } }
  }

  if (op === 'lease/acquire') {
    const data = parseJsonBody(body, sessionLeaseBodySchema)
    await assertSessionShareFree(data.sessionId)
    const caller = await resolveCaller(data.sessionId)
    const result = await controller.service.acquireSessionLease(target, caller, 'agent', data)
    if (result.status === 'queued') return result
    const { profileId } = result.lease

    return prepareLease(controller, result, async (profile, rawFp) => {
      const lease = result.lease
      if (profile.engineKind !== 'chromium_lite') {
        const vncSession = await controller.daemon.ensureVncRunning(profile, rawFp)
        return {
          status: 'acquired',
          lease,
          reused: result.reused,
          engineKind: profile.engineKind,
          agentMode: 'vnc_headed',
          vncBackend: vncSession.backend,
        }
      }

      await controller.daemon.ensureRunning(profile, rawFp)
      if (!controller.daemon.ownsLease({ profileId, leaseId: lease.id, fencing: lease.fencing }, 'agent')) {
        throw new BrowserProfileError(409, 'lease-changed', 'Wait for the user to return control.')
      }
      return { status: 'acquired', lease, reused: result.reused, engineKind: profile.engineKind, agentMode: 'cdp' }
    })
  }

  if (op === 'lease/handoff') {
    const data = parseJsonBody(body, handoffBodySchema)
    if (data.controlOwner !== 'human') {
      throw new BrowserProfileError(403, 'human-return-required', 'Only a user can return control from the browser sidebar.')
    }
    await assertSessionShareFree(data.sessionId)
    const caller = await resolveCaller(data.sessionId)
    const { userId } = caller
    const profileId = await controller.service.resolveProfileId(target, caller)
    const holderKey = browserLeaseHolderKey({
      kind: 'session',
      organizationId: subject.organizationId,
      runtimeId: subject.target.runtimeId,
      rootSessionId: data.sessionId,
    })
    const lease = await controller.service.handoffLease(profileId, holderKey, userId, data.controlOwner, data.reason, data.leaseId)
    await controller.refreshLiveCache(profileId)
    return { lease }
  }

  if (op === 'lease/release') {
    const data = parseJsonBody(body, sessionLeaseBodySchema)
    const caller = await resolveCaller(data.sessionId)
    const { userId } = caller
    const profileId = await controller.service.resolveProfileId(target, caller)
    const holderKey = browserLeaseHolderKey({
      kind: 'session',
      organizationId: subject.organizationId,
      runtimeId: subject.target.runtimeId,
      rootSessionId: data.sessionId,
    })
    const res = await controller.service.releaseLease(profileId, { holderKey, actorUserId: userId, agentOnly: true, expectedId: data.leaseId, reason: data.reason ?? 'agent-release' })
    await controller.refreshLiveCache(profileId)
    return { releasedLeaseId: res.releasedLeaseId, promotedNext: res.promotedLease !== null }
  }

  if (op === 'queue/cancel') {
    const data = parseJsonBody(body, sessionLeaseBodySchema)
    const caller = await resolveCaller(data.sessionId)
    if (target === 'temporary' || target === 'default') return { cancelled: false }
    const profileId = target
    const holderKey = browserLeaseHolderKey({
      kind: 'session',
      organizationId: subject.organizationId,
      runtimeId: subject.target.runtimeId,
      rootSessionId: data.sessionId,
    })
    const cancelled = await controller.service.cancelQueue(profileId, holderKey, data.queueId)
    if (!cancelled && data.queueId) {
      const expectedId = await controller.service.promotedLeaseId(profileId, holderKey, data.queueId)
      if (expectedId) {
        await controller.service.releaseLease(profileId, {
          holderKey, expectedId, actorUserId: caller.userId, agentOnly: true, reason: 'wait-interrupted',
        })
        await controller.refreshLiveCache(profileId)
      }
    }
    return { cancelled }
  }

  return undefined
}
