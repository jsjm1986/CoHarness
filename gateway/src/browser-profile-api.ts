/**
 * HTTP controllers and live-lease coordinator for Managed Browser Profiles:
 * Admin API (`/admin/api/browser-profiles/*`), Account API (`/account/api/browser-profiles/*`),
 * and Runtime Internal API (`/internal/runtime/browser-profiles/*`).
 * @module
 */

import type { IncomingMessage } from 'node:http'
import { z } from 'zod'
import { browserFingerprintInputSchema } from './browser-profile-fingerprint.ts'
import { DEFAULT_SENSITIVE_URL_DENYLIST } from './browser-profile-policy.ts'
import { CLASH_MULTIPORT_GUIDE, probeProxyExit } from './browser-profile-proxy-check.ts'
import type { ManagedBrowserDaemon, ManagedBrowserDaemonCallbacks } from './browser-profile-daemon.ts'
import type { GatewayBrowserStreamBroker } from './browser-profile-broker.ts'
import {
  BrowserProfileError,
  browserLeaseHolderKey,
  type BrowserControlOwner,
  type BrowserProfileService,
  type BrowserProfileView,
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
  sessionId: z.string().min(1).max(512),
  controlOwner: z.enum(['human', 'agent']).optional(),
  reason: z.string().max(500).optional(),
}).strict()

const handoffBodySchema = z.object({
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

  const daemon = options.createDaemon({
    onAudit: (ev) => {
      void options.service.recordAudit({ ...ev, nodeId: options.nodeId }).catch(() => {})
    },
    getLiveLeaseContext: (profileId) => liveLeaseCache.get(profileId),
  })

  const syncProfileCache = async (profileId: string): Promise<void> => {
    const profile = await options.service.getProfile(profileId).catch(() => null)
    if (profile === null || profile.status !== 'active' || profile.activeLease === null) {
      liveLeaseCache.delete(profileId)
      daemon.revokeCdpProxyForProfile(profileId)
      broker.disconnectProfile(profileId, profile === null || profile.status !== 'active' ? 'profile-disabled' : 'lease-released')
      return
    }
    daemon.updateLivePolicy(profileId, profile.policy)
    liveLeaseCache.set(profileId, {
      leaseId: profile.activeLease.id,
      fencing: profile.activeLease.fencing,
      holderKind: profile.activeLease.holderKind,
      controlOwner: profile.activeLease.controlOwner,
      actorUserId: profile.activeLease.actorUserId,
      runtimeId: profile.activeLease.runtimeId,
      rootSessionId: profile.activeLease.rootSessionId,
      policy: profile.policy,
    })
  }

  const broker = options.createBroker(daemon, (profileId) => { void syncProfileCache(profileId) })

  return {
    enabled: options.enabled,
    hostMountAllowedRoots: options.hostMountAllowedRoots,
    service: options.service,
    daemon,
    broker,
    refreshLiveCache: syncProfileCache,
    async invalidateProfile(profileId: string): Promise<void> {
      const profile = await options.service.getProfile(profileId).catch(() => null)
      if (profile === null || profile.status !== 'active') {
        liveLeaseCache.delete(profileId)
        broker.disconnectProfile(profileId, 'profile-invalidated')
        await daemon.stopProfile(profileId)
        return
      }
      daemon.updateLivePolicy(profileId, profile.policy)
      await syncProfileCache(profileId)
    },
    async sweepIdleLeases(): Promise<void> {
      const released = await options.service.expireIdleLeases(options.nodeId).catch(() => [])
      for (const profileId of released) {
        await syncProfileCache(profileId)
        const current = await options.service.getProfile(profileId).catch(() => null)
        if (current?.activeLease === null) {
          // Gracefully flush cookies/WAL via Browser.close when nobody is queued.
          await daemon.stopProfile(profileId)
        }
      }
    },
    async dispose(): Promise<void> {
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
    const engine = controller.daemon.probeHostEngine()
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

  if (subpath === '' && method === 'GET') {
    const profile = await controller.service.getProfile(profileId)
    if (profile === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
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
    controller.broker.disconnectProfile(profileId, 'profile-deleted')
    await controller.daemon.deleteManagedProfileStorage({ id: profileId, ...deleted })
    return { status: 200, body: { deleted: true, sourceKind: deleted.sourceKind } }
  }

  if (subpath === 'reset' && method === 'POST') {
    const profile = await controller.service.getProfile(profileId)
    if (profile === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
    await controller.service.releaseLease(profileId, { force: true, actorUserId: adminUserId, reason: 'admin-reset' })
    controller.broker.disconnectProfile(profileId, 'profile-reset')
    await controller.daemon.resetProfileSessionData(profile)
    await controller.service.recordAudit({
      profileId,
      nodeId: profile.nodeId,
      actorUserId: adminUserId,
      actorMode: 'admin_maintenance',
      eventType: 'profile.reset',
      detail: { sourceKind: profile.sourceKind },
    })
    await controller.refreshLiveCache(profileId)
    return { status: 200, body: { reset: true, profile: await controller.service.getProfile(profileId) } }
  }

  if (subpath === 'proxy-check' && method === 'POST') {
    const data = parseJsonBody(body, proxyCheckBodySchema)
    const rawFp = await controller.service.getRawFingerprintForLaunch(profileId)
    if (rawFp === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
    const targetProxy = data.proxyServer !== undefined ? data.proxyServer : (rawFp.proxyServer ?? null)
    const check = await probeProxyExit(targetProxy)
    const recorded = await controller.service.recordProxyCheckResult(profileId, adminUserId, 'admin_maintenance', check)
    return { status: 200, body: { check, profile: recorded.profile, collisions: recorded.collisions } }
  }

  if (subpath === 'maintenance-session' && method === 'POST') {
    const result = await controller.service.acquireAdminMaintenanceLease(profileId, adminUserId)
    if (result.status === 'queued') {
      return { status: 409, body: { error: 'profile-in-use', ...result } }
    }
    await controller.refreshLiveCache(profileId)
    await controller.service.markVerifiedLogin(profileId)
    const profile = await controller.service.getProfile(profileId)
    const rawFp = await controller.service.getRawFingerprintForLaunch(profileId)
    if (profile === null || rawFp === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
    if (profile.engineKind !== 'chromium_lite') {
      const vncSession = await controller.daemon.ensureVncRunning(profile, rawFp)
      const vncTicket = controller.broker.reserveTicket({
        organizationId: context.organizationId,
        profileId,
        leaseId: result.lease.id,
        fencing: result.lease.fencing,
        holderKey: result.lease.holderKey,
        holderKind: 'admin_maintenance',
        actorUserId: adminUserId,
        runtimeId: null,
        rootSessionId: null,
        streamMode: 'vnc',
      })
      return {
        status: 200,
        body: {
          lease: result.lease,
          engineKind: profile.engineKind,
          streamMode: 'vnc',
          vncBackend: vncSession.backend,
          vncPassword: vncSession.vncPassword,
          streamTicket: vncTicket.ticket,
          vncWsPath: `/api/browser-profiles/vnc?ticket=${vncTicket.ticket}`,
          wsPath: `/api/browser-profiles/vnc?ticket=${vncTicket.ticket}`,
        },
      }
    }
    const ticket = controller.broker.reserveTicket({
      organizationId: context.organizationId,
      profileId,
      leaseId: result.lease.id,
      fencing: result.lease.fencing,
      holderKey: result.lease.holderKey,
      holderKind: 'admin_maintenance',
      actorUserId: adminUserId,
      runtimeId: null,
      rootSessionId: null,
      streamMode: 'screencast',
    })
    return {
      status: 200,
      body: {
        lease: result.lease,
        engineKind: profile.engineKind,
        streamMode: 'screencast',
        streamTicket: ticket.ticket,
        wsPath: `/api/browser-profiles/ws?ticket=${ticket.ticket}`,
      },
    }
  }

  if (subpath === 'maintenance-restart' && method === 'POST') {
    const profile = await controller.service.getProfile(profileId)
    const rawFp = await controller.service.getRawFingerprintForLaunch(profileId)
    if (profile === null || rawFp === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
    controller.broker.disconnectProfile(profileId, 'maintenance-restart')
    await controller.daemon.stopProfile(profileId)
    const result = await controller.service.acquireAdminMaintenanceLease(profileId, adminUserId)
    if (result.status === 'queued') {
      return { status: 409, body: { error: 'profile-in-use', ...result } }
    }
    await controller.refreshLiveCache(profileId)
    if (profile.engineKind !== 'chromium_lite') {
      const vncSession = await controller.daemon.ensureVncRunning(profile, rawFp)
      const vncTicket = controller.broker.reserveTicket({
        organizationId: context.organizationId,
        profileId,
        leaseId: result.lease.id,
        fencing: result.lease.fencing,
        holderKey: result.lease.holderKey,
        holderKind: 'admin_maintenance',
        actorUserId: adminUserId,
        runtimeId: null,
        rootSessionId: null,
        streamMode: 'vnc',
      })
      return {
        status: 200,
        body: {
          restarted: true,
          lease: result.lease,
          engineKind: profile.engineKind,
          streamMode: 'vnc',
          vncBackend: vncSession.backend,
          vncPassword: vncSession.vncPassword,
          streamTicket: vncTicket.ticket,
          vncWsPath: `/api/browser-profiles/vnc?ticket=${vncTicket.ticket}`,
          wsPath: `/api/browser-profiles/vnc?ticket=${vncTicket.ticket}`,
        },
      }
    }
    const ticket = controller.broker.reserveTicket({
      organizationId: context.organizationId,
      profileId,
      leaseId: result.lease.id,
      fencing: result.lease.fencing,
      holderKey: result.lease.holderKey,
      holderKind: 'admin_maintenance',
      actorUserId: adminUserId,
      runtimeId: null,
      rootSessionId: null,
      streamMode: 'screencast',
    })
    return {
      status: 200,
      body: {
        restarted: true,
        lease: result.lease,
        engineKind: profile.engineKind,
        streamMode: 'screencast',
        streamTicket: ticket.ticket,
        wsPath: `/api/browser-profiles/ws?ticket=${ticket.ticket}`,
      },
    }
  }

  if (subpath === 'force-release' && method === 'POST') {
    const res = await controller.service.releaseLease(profileId, { force: true, actorUserId: adminUserId, reason: 'admin-force-release' })
    await controller.refreshLiveCache(profileId)
    if (res.promotedLease === null) await controller.daemon.stopProfile(profileId)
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
    const engine = controller.daemon.probeHostEngine()
    // Strip other users' private session details when occupied (strict exclusive queuing privacy).
    const sanitized = items.map((p): BrowserProfileView => p.callerHoldsLease ? p : {
      ...p,
      activeLease: p.activeLease === null ? null : {
        ...p.activeLease,
        rootSessionId: null,
        runtimeId: null,
        handoffReason: null,
      },
    })
    return {
      status: 200,
      body: {
        items: sanitized,
        engineAvailable: engine.available,
        engines: engine.engines,
        resolvedVncBackend: engine.resolvedVncBackend,
        canCreatePersonal: runtimeKind === 'user',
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
      controller.broker.disconnectProfile(profileId, 'profile-deleted')
      await controller.daemon.deleteManagedProfileStorage({ id: profileId, ...deleted })
      return { status: 200, body: { deleted: true } }
    }
    if (action === 'reset' && method === 'POST') {
      await controller.service.releaseLease(profileId, { force: true, actorUserId: userId, reason: 'owner-reset' })
      controller.broker.disconnectProfile(profileId, 'profile-reset')
      await controller.daemon.resetProfileSessionData(profile)
      await controller.service.recordAudit({
        profileId,
        nodeId: profile.nodeId,
        actorUserId: userId,
        runtimeId,
        actorMode: 'human',
        eventType: 'profile.reset',
      })
      await controller.refreshLiveCache(profileId)
      return { status: 200, body: { reset: true, profile: await controller.service.getProfile(profileId) } }
    }
  }

  const opMatch = /^\/account\/api\/browser-profiles\/([0-9a-f-]+)\/(lease\/acquire|lease\/handoff|lease\/release|queue\/cancel|proxy-check)$/iu.exec(pathname)
  if (opMatch === null || !UUID_RE.test(opMatch[1]!) || method !== 'POST') return undefined
  const profileId = opMatch[1]!
  const op = opMatch[2]!

  if (op === 'proxy-check') {
    const authorized = await controller.service.listAuthorizedForSession(makeCaller('__sidebar__'))
    if (!authorized.some(p => p.id === profileId)) {
      throw new BrowserProfileError(403, 'profile-not-authorized', 'You do not have access to this browser profile')
    }
    const data = parseJsonBody(body, proxyCheckBodySchema)
    const rawFp = await controller.service.getRawFingerprintForLaunch(profileId)
    if (rawFp === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
    const check = await probeProxyExit(data.proxyServer !== undefined ? data.proxyServer : (rawFp.proxyServer ?? null))
    const recorded = await controller.service.recordProxyCheckResult(profileId, userId, 'human', check)
    return { status: 200, body: { check, profile: recorded.profile, collisions: recorded.collisions } }
  }

  if (op === 'lease/acquire') {
    const data = parseJsonBody(body, sessionLeaseBodySchema)
    await assertNoActiveRwShare(context.pool, context.organizationId, runtimeId, data.sessionId)
    const caller = makeCaller(data.sessionId)
    const result = await controller.service.acquireSessionLease(profileId, caller, data.controlOwner ?? 'human')
    if (result.status === 'queued') return { status: 200, body: result }
    await controller.refreshLiveCache(profileId)
    const profile = await controller.service.getProfile(profileId)
    const rawFp = await controller.service.getRawFingerprintForLaunch(profileId)
    if (profile === null || rawFp === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')
    if (profile.engineKind !== 'chromium_lite') {
      const vncSession = await controller.daemon.ensureVncRunning(profile, rawFp)
      const vncTicket = controller.broker.reserveTicket({
        organizationId: context.organizationId,
        profileId,
        leaseId: result.lease.id,
        fencing: result.lease.fencing,
        holderKey: result.lease.holderKey,
        holderKind: 'session',
        actorUserId: userId,
        runtimeId,
        rootSessionId: data.sessionId,
        streamMode: 'vnc',
      })
      return {
        status: 200,
        body: {
          status: 'acquired',
          lease: result.lease,
          reused: result.reused,
          engineKind: profile.engineKind,
          streamMode: 'vnc',
          vncBackend: vncSession.backend,
          vncPassword: vncSession.vncPassword,
          streamTicket: vncTicket.ticket,
          vncWsPath: `/api/browser-profiles/vnc?ticket=${vncTicket.ticket}`,
          wsPath: `/api/browser-profiles/vnc?ticket=${vncTicket.ticket}`,
        },
      }
    }
    const ticket = controller.broker.reserveTicket({
      organizationId: context.organizationId,
      profileId,
      leaseId: result.lease.id,
      fencing: result.lease.fencing,
      holderKey: result.lease.holderKey,
      holderKind: 'session',
      actorUserId: userId,
      runtimeId,
      rootSessionId: data.sessionId,
      streamMode: 'screencast',
    })
    return {
      status: 200,
      body: {
        status: 'acquired',
        lease: result.lease,
        reused: result.reused,
        engineKind: profile.engineKind,
        streamMode: 'screencast',
        streamTicket: ticket.ticket,
        wsPath: `/api/browser-profiles/ws?ticket=${ticket.ticket}`,
      },
    }
  }

  if (op === 'lease/handoff') {
    const data = parseJsonBody(body, handoffBodySchema)
    await assertNoActiveRwShare(context.pool, context.organizationId, runtimeId, data.sessionId)
    const holderKey = browserLeaseHolderKey({ kind: 'session', organizationId: context.organizationId, runtimeId, rootSessionId: data.sessionId })
    const lease = await controller.service.handoffLease(profileId, holderKey, userId, data.controlOwner, data.reason)
    controller.broker.broadcastControlState(profileId, lease.controlOwner, lease.handoffReason)
    await controller.refreshLiveCache(profileId)
    return { status: 200, body: { lease } }
  }

  if (op === 'lease/release') {
    const data = parseJsonBody(body, sessionLeaseBodySchema)
    const holderKey = browserLeaseHolderKey({ kind: 'session', organizationId: context.organizationId, runtimeId, rootSessionId: data.sessionId })
    const res = await controller.service.releaseLease(profileId, { holderKey, actorUserId: userId, reason: data.reason ?? 'user-release' })
    await controller.refreshLiveCache(profileId)
    if (res.promotedLease === null) await controller.daemon.stopProfile(profileId)
    return { status: 200, body: res }
  }

  if (op === 'queue/cancel') {
    const data = parseJsonBody(body, sessionLeaseBodySchema)
    const holderKey = browserLeaseHolderKey({ kind: 'session', organizationId: context.organizationId, runtimeId, rootSessionId: data.sessionId })
    const cancelled = await controller.service.cancelQueue(profileId, holderKey)
    return { status: 200, body: { cancelled } }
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
    readonly url: URL
    readonly body: string
    readonly subject: RuntimeCredentialSubject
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
  const projectRole: 'rw' | 'ro' = claims?.scope.kind === 'project' ? claims.scope.mode : 'rw'

  const assertSessionShareFree = (sessionId: string): Promise<void> =>
    assertNoActiveRwShare(context.pool, subject.organizationId, subject.target.runtimeId!, sessionId)

  const resolveActorUserId = async (sessionId: string): Promise<string> => {
    if (claims !== undefined) {
      return resolveUserUuid(context.pool, subject.organizationId, claims.user.id)
    }
    if (runtimeKind === 'user') {
      if (subject.userInternalId) return subject.userInternalId
      return resolveUserUuid(context.pool, subject.organizationId, subject.target.id)
    }
    if (projectId === null) {
      throw new BrowserProfileError(403, 'project-context-required', 'Project runtime context is missing projectInternalId')
    }
    if (sessionId && sessionId !== '__runtime__') {
      const sessRes = await context.pool.query<{ creator_user_id: string | null }>(
        `SELECT creator_user_id FROM harness.conversation_sessions
         WHERE organization_id = $1 AND runtime_id = $2 AND session_id = $3 LIMIT 1`,
        [subject.organizationId, subject.target.runtimeId, sessionId],
      )
      if (sessRes.rows[0]?.creator_user_id) return sessRes.rows[0].creator_user_id
    }
    const memberRes = await context.pool.query<{ user_id: string }>(
      `SELECT m.user_id FROM harness.project_members m
       JOIN harness.users u ON u.id = m.user_id AND u.deleted_at IS NULL AND u.status = 'active'
       WHERE m.organization_id = $1 AND m.project_id = $2 AND m.mode = 'rw'
       ORDER BY m.created_at ASC LIMIT 1`,
      [subject.organizationId, projectId],
    )
    if (memberRes.rows[0]?.user_id) return memberRes.rows[0].user_id
    throw new BrowserProfileError(403, 'actor-not-resolved', 'Unable to resolve an authorized user for this project runtime')
  }

  const makeCaller = (sessionId: string, userId: string): BrowserSessionCaller => ({
    organizationId: subject.organizationId,
    nodeId: context.nodeId,
    runtimeId: subject.target.runtimeId!,
    runtimeKind,
    userId,
    projectId,
    projectRole,
    rootSessionId: sessionId,
  })

  if (url.pathname === prefix && req.method === 'GET') {
    const sessionId = url.searchParams.get('sessionId')?.trim() || '__runtime__'
    await assertSessionShareFree(sessionId)
    const userId = await resolveActorUserId(sessionId)
    const items = await controller.service.listAuthorizedForSession(makeCaller(sessionId, userId))
    return {
      items: items.map(p => ({
        id: p.id,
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

  const opMatch = /^\/internal\/runtime\/browser-profiles\/([0-9a-f-]+)\/(lease\/acquire|lease\/handoff|lease\/release|queue\/cancel)$/iu.exec(url.pathname)
  if (opMatch === null || !UUID_RE.test(opMatch[1]!) || req.method !== 'POST') return undefined
  const profileId = opMatch[1]!
  const op = opMatch[2]!

  if (op === 'lease/acquire') {
    const data = parseJsonBody(body, sessionLeaseBodySchema)
    await assertSessionShareFree(data.sessionId)
    const userId = await resolveActorUserId(data.sessionId)
    const caller = makeCaller(data.sessionId, userId)
    const result = await controller.service.acquireSessionLease(profileId, caller, 'agent')
    if (result.status === 'queued') return result

    // If same session previously held human control, transition control to agent cleanly for this tool execution.
    let lease = result.lease
    if (lease.controlOwner !== 'agent') {
      lease = await controller.service.handoffLease(profileId, lease.holderKey, userId, 'agent', data.reason ?? 'agent-browser-use')
      controller.broker.broadcastControlState(profileId, lease.controlOwner, lease.handoffReason)
    }
    await controller.refreshLiveCache(profileId)
    const profile = await controller.service.getProfile(profileId)
    const rawFp = await controller.service.getRawFingerprintForLaunch(profileId)
    if (profile === null || rawFp === null) throw new BrowserProfileError(404, 'profile-not-found', 'Browser profile not found')

    if (profile.engineKind !== 'chromium_lite') {
      const vncSession = await controller.daemon.ensureVncRunning(profile, rawFp)
      return {
        status: 'acquired',
        lease,
        reused: result.reused,
        engineKind: profile.engineKind,
        agentMode: 'vnc_headed',
        vncBackend: vncSession.backend,
        cdpHttpEndpoint: null,
        cdpWsEndpoint: null,
      }
    }

    const cdp = await controller.daemon.issueFilteredCdpEndpoint(profile, rawFp, {
      leaseId: lease.id,
      fencing: lease.fencing,
      actorUserId: userId,
      runtimeId: caller.runtimeId,
      rootSessionId: caller.rootSessionId,
    })
    return {
      status: 'acquired',
      lease,
      reused: result.reused,
      engineKind: profile.engineKind,
      agentMode: 'cdp',
      cdpHttpEndpoint: cdp.httpEndpoint,
      cdpWsEndpoint: cdp.wsEndpoint,
    }
  }

  if (op === 'lease/handoff') {
    const data = parseJsonBody(body, handoffBodySchema)
    await assertSessionShareFree(data.sessionId)
    const userId = await resolveActorUserId(data.sessionId)
    const holderKey = browserLeaseHolderKey({
      kind: 'session',
      organizationId: subject.organizationId,
      runtimeId: subject.target.runtimeId,
      rootSessionId: data.sessionId,
    })
    const lease = await controller.service.handoffLease(profileId, holderKey, userId, data.controlOwner as BrowserControlOwner, data.reason)
    controller.broker.broadcastControlState(profileId, lease.controlOwner, lease.handoffReason)
    await controller.refreshLiveCache(profileId)
    return { lease }
  }

  if (op === 'lease/release') {
    const data = parseJsonBody(body, sessionLeaseBodySchema)
    const userId = await resolveActorUserId(data.sessionId)
    const holderKey = browserLeaseHolderKey({
      kind: 'session',
      organizationId: subject.organizationId,
      runtimeId: subject.target.runtimeId,
      rootSessionId: data.sessionId,
    })
    const res = await controller.service.releaseLease(profileId, { holderKey, actorUserId: userId, reason: data.reason ?? 'agent-release' })
    await controller.refreshLiveCache(profileId)
    if (res.promotedLease === null) await controller.daemon.stopProfile(profileId)
    return res
  }

  if (op === 'queue/cancel') {
    const data = parseJsonBody(body, sessionLeaseBodySchema)
    const holderKey = browserLeaseHolderKey({
      kind: 'session',
      organizationId: subject.organizationId,
      runtimeId: subject.target.runtimeId,
      rootSessionId: data.sessionId,
    })
    return { cancelled: await controller.service.cancelQueue(profileId, holderKey) }
  }

  return undefined
}
