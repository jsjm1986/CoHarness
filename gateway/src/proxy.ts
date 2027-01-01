import { operationPhase, timeOperation } from './operation-timing.ts'
import { ServerResponse, type IncomingMessage } from 'node:http'
import { dirname } from 'node:path'
import { isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import * as httpProxy from 'http-proxy-3'
import { writeRuntimeGrantsFile } from './apply-grants.ts'
import {
  ensureModelGovernanceForProject,
  ensureModelGovernanceForUser,
  writeModelGovernanceFile,
  writeProjectModelGovernanceFile,
} from './apply-model-governance.ts'
import type { UserRow, StreamSessionQualification } from './auth.ts'
import type { GatewayConfig } from './config.ts'
import type { EffectiveGrant } from './projects.ts'
import { gateCopy, gateLanguage, stoppedPage, TOP_LEVEL_FRAME_POLICY, waitingPage, type GatePageLanguage } from './html.ts'
import { RuntimeLeaseUnavailableError, RuntimeStartBlockedError, runtimeTargetOf, type ProjectRuntime, type RuntimeTarget, type RuntimePreparationId } from './instances.ts'
import { PRINCIPAL_HEADER, type GatewayPrincipalClaims, type GatewayPrincipalSigner, type GatewayShareGrantClaims, type PrincipalScope } from './principal.ts'
import { SHARE_COOKIE } from './session-shares.ts'
import { isExplicitSessionRequest, isPreparedSessionRequest, isReadyRuntimeRead, isRuntimeAssetRequest, runtimeRequestPath } from './runtime-request-path.ts'
import { runtimeDirectoryGrants } from './runtime-directory-grants.ts'
import { StreamPrincipalLeases } from './stream-principal-leases.ts'
import { NODE_SERVICE_TARGET_HEADER } from './node-service-stream.ts'
import type { ReadySessionOutcome } from './performance-observer.ts'
import { ComputerAccessError } from './computer-access.ts'
import { BOOTSTRAP_PRELOAD_HEADER, sendDeferredRuntimeBootstrap } from './deferred-runtime-bootstrap.ts'
import { httpConnectionFields, scrubUpstreamBrowserState } from './http-connection-fields.ts'
import { gatewayClientAddress } from './login-source.ts'
import { RuntimeAssetUnavailableError, type PostgresRuntimeAssetAdmission } from './runtime-asset-admission.ts'
import { parseCookies, SESSION_COOKIE, type GatewayAccessInvalidation, type GatewayDeps, type GatewayHandlers, type GatewayRequestContext, type ReadyEventHandler, type ReadySessionHandler, type ProxyHandler, type UpgradeHandler } from './server.ts'

function wantsHtml(req: IncomingMessage): boolean {
  return (req.headers.accept ?? '').includes('text/html')
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (normalized === 'localhost' || normalized === '::1') return true
  return isIP(normalized) === 4 && normalized.split('.', 1)[0] === '127'
}

/** Keep an upstream runtime redirect on the public Gateway origin. */
function publicLocation(value: string): string {
  let target: URL
  try {
    target = new URL(value, 'http://gateway.internal')
  } catch {
    return value
  }
  if (!isLoopbackHostname(target.hostname)) return value
  return `${target.pathname}${target.search}${target.hash}` || '/'
}

/**
 * Directory grants projected into a project runtime's policy file. A standard
 * project only gets its own workspace at rw; the steward space additionally
 * reads the deployment tree — the releases collection under managed layouts,
 * the repository root otherwise — plus operator-declared roots such as a log
 * directory, because the channel exists to inspect what it maintains.
 * @param cfg - resolved gateway configuration.
 * @param project - the runtime's project owner facts.
 * @returns the grant rows written to `directory-grants.json`.
 */
export function projectRuntimeGrants(cfg: GatewayConfig, project: ProjectRuntime): EffectiveGrant[] {
  const grants: EffectiveGrant[] = [{ path: project.path, mode: 'rw', label: project.name }]
  if (project.steward === true) {
    const deploymentRoot = cfg.releaseRoot === undefined ? cfg.dshRepoRoot : dirname(cfg.releaseRoot)
    grants.push({ path: deploymentRoot, mode: 'ro', label: deploymentRoot })
    for (const path of cfg.steward.readRoots) grants.push({ path, mode: 'ro', label: path })
  }
  return grants
}

/** Keep high-volume resumable data-plane requests out of one-row-per-request audit logs. */
function isDocumentUploadDataPath(method: string | undefined, pathname: string): boolean {
  return /^\/api\/documents\/uploads\/[^/]+\/chunks\/[0-9]+$/u.test(pathname)
    || (method === 'GET' && /^\/api\/documents\/uploads\/[^/]+$/u.test(pathname))
    || /^\/api\/documents\/transfer\/uploads\/[^/]+\/chunks\/[0-9]+$/u.test(pathname)
    || (method === 'GET' && /^\/api\/documents\/transfer\/uploads\/[^/]+$/u.test(pathname))
}

/** Identify proxied document byte-transfer requests cancelled when catalog ownership or state changes. */
function isDocumentContentTransferPath(pathname: string): boolean {
  return pathname === '/api/documents/content'
    || pathname === '/api/documents/uploads'
    || pathname.startsWith('/api/documents/uploads/')
    || pathname.startsWith('/api/documents/transfer/')
}

/** Remove browser and proxy credentials before a request enters a runtime. */
function scrubRuntimeHeaders(req: IncomingMessage): void {
  for (const name of [
    'authorization',
    'cookie',
    'proxy-authorization',
    'proxy-authenticate',
    'set-cookie',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-real-ip',
  ]) delete req.headers[name]
}

/** Response media types whose streams may legitimately idle past the upstream timeout. */
const STREAMING_MEDIA_TYPES = new Set(['text/event-stream', 'application/x-ndjson'])

const SHARE_ALLOWED_GET_EXACT = new Set([
  '/',
  '/favicon.ico',
  '/favicon.svg',
  '/api/events.mux',
  '/api/events.host',
  '/api/workspaceFiles.download',
  '/api/file',
  '/api/session.export',
])

const SHARE_ALLOWED_POST_READ = new Set([
  '/api/host.describe',
  '/api/session.list',
  '/api/session.history',
  '/api/prepare/v1/session.history',
  '/api/session.historyIndex',
  '/api/session.attachment',
  '/api/session.models',
  '/api/session.promptStatus',
  '/api/admit/v1/session.status',
  '/api/session.activate',
  '/api/subagent.history',
  '/api/workspace.list',
  '/api/workspaceFiles.list',
  '/api/workspaceFiles.stat',
  '/api/workspaceFiles.read',
  '/api/workspaceFiles.readBytes',
  '/api/workspaceFiles.renderOffice',
  '/api/workspaceChanges.summary',
  '/api/workspaceChanges.diff',
  '/api/jobs.output',
  '/api/llm.providers',
  '/api/llm.models',
  '/api/skill.list',
  '/api/skill.get',
  '/api/subagents/list',
  '/api/subagents/listChildren',
  '/api/subagents/history',
  '/api/commands/list',
  '/api/permissionPresets/catalog',
  '/api/plan/get',
  '/api/plan/read',
  '/api/deliverables/list',
  '/api/deliverables/read',
  '/api/deliverables/diff',
  '/api/todo/list',
  '/api/todo/get',
])

const SHARE_ALLOWED_POST_WRITE = new Set([
  '/api/session.prompt',
  '/api/admit/v1/session.prompt',
  '/api/session.cancel',
  '/api/session.updateQueue',
  '/api/respond',
  '/api/jobs.kill',
  '/api/workspaceFiles.upload',
  '/api/commands/execute',
  '/api/subagents/prompt',
  '/api/subagents/interruptByParent',
])

/**
 * Fail-closed Runtime HTTP/WS path allowlist for external time-bounded session shares.
 * Denies every other endpoint (other sessions, settings, plugins, terminal, VNC, documents, etc.)
 * before traffic ever enters the Runtime process.
 * @param method - HTTP request method.
 * @param pathname - parsed request pathname.
 * @param mode - effective share permission tier ('ro' or 'rw').
 * @returns whether this Runtime route is permitted under the share grant.
 */
export function isShareAllowedRuntimeRequest(method: string | undefined, pathname: string, mode: 'ro' | 'rw'): boolean {
  const upper = (method ?? 'GET').toUpperCase()
  if (upper === 'GET' || upper === 'HEAD') {
    if (SHARE_ALLOWED_GET_EXACT.has(pathname)) return true
    if (pathname.startsWith('/assets/') || pathname.startsWith('/plugins/') || pathname === '/combo' || pathname.startsWith('/combo/')) return true
    return false
  }
  if (upper === 'POST') {
    if (SHARE_ALLOWED_POST_READ.has(pathname)) return true
    if (mode === 'rw' && SHARE_ALLOWED_POST_WRITE.has(pathname)) return true
    return false
  }
  return false
}

/**
 * Own Runtime HTTP and upgraded connections and their authority revocation.
 * @param deps - Gateway lifecycle and authorization providers.
 * @param principalSigner - signer for the receiving Runtime's request identity.
 * @param sessionAdmission - optional fresh authority for Session operations and event connections on a supervised Runtime.
 * @param localStopGate - process shutdown check required for preparing a personal draft before execution registration.
 * @returns the Runtime dispatchers and their lifecycle controls.
 */
export function createProxyHandlers(
  deps: GatewayDeps,
  principalSigner?: GatewayPrincipalSigner,
  sessionAdmission?: Pick<PostgresRuntimeAssetAdmission, 'admitSession'>,
  localStopGate?: GatewayHandlers['runtimePersonalExecutionStopGate'],
): { proxy: ProxyHandler; readySession: ReadySessionHandler; readyEvent: ReadyEventHandler; upgrade: UpgradeHandler; invalidateAccess: GatewayAccessInvalidation; streamPrincipals?: StreamPrincipalLeases; close(): void } {
  const { cfg, instances, audit, projects } = deps
  const clientIp = gatewayClientAddress(cfg.trustedProxies)
  const server = httpProxy.createProxyServer({
    xfwd: true,
    // Bounds upstream connect and time to first byte only: STREAMING_MEDIA_TYPES
    // disarm it once headers arrive. The http-proxy `timeout` option is not set;
    // it would put the same idle bound on the client-facing socket, where it
    // persists on keep-alive connections and kills any stream that pauses.
    proxyTimeout: cfg.upstreamTimeoutMs,
  })
  const deferredBootstrap = new WeakSet<ServerResponse>()
  // http-proxy-3 emits a server-level 'error' for failures outside the
  // per-request callback — notably any 'error' on the client socket of an
  // upgraded WebSocket — and rethrows it when the application adds no
  // listener, taking the whole gateway down. Absorb it here: the per-request
  // callback already answers what it can; this listener owns the rest.
  server.on('error', (error: unknown, req: IncomingMessage | undefined, resOrSocket: ServerResponse | Duplex | undefined) => {
    const code = (error as { code?: unknown })?.code
    console.error(`[gateway] proxy upstream error${typeof code === 'string' ? ` (${code})` : ''}: ${req?.method ?? ''} ${req?.url ?? ''}`)
    if (resOrSocket === undefined || resOrSocket === null) return
    if (resOrSocket instanceof ServerResponse) {
      if (!resOrSocket.destroyed && !resOrSocket.headersSent) {
        resOrSocket.writeHead(502, { 'content-type': 'application/json' })
        resOrSocket.end(JSON.stringify({ error: { code: 'INSTANCE_UNREACHABLE', message: 'The runtime is unavailable. Retry shortly.' } }))
      } else if (!resOrSocket.destroyed && !resOrSocket.writableEnded) resOrSocket.destroy()
      return
    }
    resOrSocket.destroy()
  })
  const active = new Set<{ userId: number; projectId?: number; shareId?: string; documentContent?: boolean; cancel(): void }>()
  const qualifyShare = async (
    context: GatewayRequestContext,
    credential: { guestCookie?: string; loginToken?: string },
  ): Promise<(StreamSessionQualification & { scope: PrincipalScope; share: GatewayShareGrantClaims }) | null> => {
    const share = context.share
    if (share === undefined || deps.sessionShares === undefined) return null
    let loggedInUser: UserRow | undefined
    let loginExpiresAt = Number.MAX_SAFE_INTEGER
    if (share.audience === 'user') {
      if (credential.loginToken === undefined || credential.loginToken === '') return null
      const userQualification = await deps.auth.qualifyForStream(credential.loginToken)
      if (userQualification === null || userQualification.user.mustChangePassword || userQualification.expiresAt <= Date.now()) return null
      loggedInUser = userQualification.user
      loginExpiresAt = userQualification.expiresAt
    }
    const authenticated = await deps.sessionShares.authenticateShare({
      shareId: share.shareId,
      ...(credential.guestCookie === undefined ? {} : { guestCookie: credential.guestCookie }),
      ...(loggedInUser === undefined ? {} : { loggedInUser }),
    })
    if (authenticated === null || authenticated.sharer.id !== context.user.id || authenticated.sessionId !== share.sessionId
      || authenticated.mode !== share.mode || authenticated.expiresAt <= Date.now()) return null
    return {
      user: authenticated.sharer,
      scope: authenticated.scope,
      expiresAt: Math.min(authenticated.expiresAt, loginExpiresAt),
      share: {
        shareId: authenticated.shareId,
        sessionId: authenticated.sessionId,
        mode: authenticated.mode,
        expiresAt: authenticated.expiresAt,
        audience: authenticated.audience,
        actorDisplayName: authenticated.actorDisplayName,
        ...(authenticated.actorUserId === undefined ? {} : { actorUserId: authenticated.actorUserId }),
      },
    }
  }
  const qualifyStream = async (token: string, context: GatewayRequestContext, renewal = false): Promise<(StreamSessionQualification & { scope: PrincipalScope; share?: GatewayShareGrantClaims }) | null> => {
    if (context.share !== undefined) {
      return qualifyShare(context, context.share.audience === 'guest'
        ? { guestCookie: token }
        : { loginToken: token })
    }
    const authority = renewal ? deps.streamPrincipalAuthority : undefined
    const current = authority !== undefined
      ? await authority.qualifyForStream(token)
      : deps.qualifyStreamOnComputer !== undefined
        ? await deps.qualifyStreamOnComputer(token)
        : await deps.auth.qualifyForStream(token)
    if (current === null || current.user.id !== context.user.id || current.user.mustChangePassword
      || current.user.homePath !== context.user.homePath) return null
    if (context.scope.kind === 'personal') return { ...current, scope: { kind: 'personal' } }
    const project = await (authority ?? deps.collaboration)?.projectForUser(context.scope.projectId, current.user.id)
    if (project === undefined || project === null || 'username' in context.runtime || project.path !== context.runtime.path) return null
    return { ...current, scope: {
      kind: 'project', projectId: project.projectId, projectName: project.name, mode: project.mode,
      canManage: current.user.role === 'admin' || project.administrator || project.canManage,
      ...(project.kind === 'steward' ? { steward: true } : {}),
      ...(project.uiThemePolicy === undefined ? {} : { uiThemePolicy: project.uiThemePolicy }),
    } }
  }
  const streamPrincipals = principalSigner === undefined || !cfg.streamPrincipalRenewal.enabled ? undefined : new StreamPrincipalLeases({
    signer: principalSigner,
    maxBatchSize: cfg.streamPrincipalRenewal.maxBatchSize,
    synchronize: async () => {
      if (deps.accessMonitor === undefined) throw new Error('event connection access monitor is unavailable')
      await deps.accessMonitor.synchronize()
      if (!deps.accessMonitor.available) throw new Error('event connection access monitor is unavailable')
    },
    qualify: (token, context) => qualifyStream(token, context, true),
  })
  server.on('proxyReqWs', upstream => {
    upstream.prependOnceListener('response', (response: IncomingMessage) => scrubUpstreamBrowserState(response.headers))
    upstream.prependOnceListener('upgrade', (response: IncomingMessage) => {
      scrubUpstreamBrowserState(response.headers)
      if (deps.nodeServiceIdentity !== undefined) response.headers[NODE_SERVICE_TARGET_HEADER] = deps.nodeServiceIdentity.nodeId
    })
  })
  const invalidateAccess: GatewayAccessInvalidation = (subject) => {
    if (subject.nodeId !== undefined && deps.nodeServiceIdentity !== undefined && subject.nodeId !== deps.nodeServiceIdentity.nodeId) return
    if (subject.browserProfileId !== undefined) return
    for (const operation of [...active]) {
      if (subject.shareId !== undefined) {
        if (operation.shareId === subject.shareId) operation.cancel()
        continue
      }
      if (subject.sharePolicy === true) {
        if (operation.shareId !== undefined) operation.cancel()
        continue
      }
      if (subject.documentCatalog === true && operation.documentContent !== true) continue
      if (subject.userId !== undefined && subject.userId !== operation.userId) continue
      if (subject.projectId !== undefined && subject.projectId !== operation.projectId) continue
      operation.cancel()
    }
  }
  const unsubscribeAccess = deps.accessMonitor?.subscribe(async (subject) => {
    if (subject.nodeId !== undefined && deps.nodeServiceIdentity !== undefined && subject.nodeId !== deps.nodeServiceIdentity.nodeId) return
    invalidateAccess(subject)
    if (subject.restartRuntime !== true) return
    const stopOwned = async (target: RuntimeTarget): Promise<void> => {
      if (instances.stopForAccessChange !== undefined) return instances.stopForAccessChange(target)
      if (instances.targetsForOwner !== undefined) {
        for (const runtime of await instances.targetsForOwner(target)) await instances.stop(runtime, 'access-change')
        return
      }
      if (instances.owns !== undefined && !await instances.owns(target)) return
      await instances.stop(target, 'access-change')
    }
    if (subject.userId !== undefined) await stopOwned({ kind: 'user', id: subject.userId })
    if (subject.projectId !== undefined) await stopOwned({ kind: 'project', id: subject.projectId })
  })

  async function revalidate(token: string | undefined, context: GatewayRequestContext, guestCookie?: string): Promise<boolean> {
    if (context.share !== undefined) {
      const qualified = await qualifyShare(context, {
        ...(guestCookie === undefined ? {} : { guestCookie }),
        ...(token === undefined ? {} : { loginToken: token }),
      })
      if (qualified === null) return false
      context.user = qualified.user
      context.scope = qualified.scope
      context.share = qualified.share
      await deps.accessMonitor?.synchronize()
      return qualified.expiresAt > Date.now()
    }
    if (token === undefined) return false
    const user = deps.revalidateOnComputer ? await deps.revalidateOnComputer(token) : await deps.auth.validate(token)
    if (user === null || user.id !== context.user.id || user.mustChangePassword) return false
    if (deps.revalidateOnComputer === undefined && deps.computerAccess !== undefined) {
      try { await deps.computerAccess.authorize(user.id) }
      catch (error) { if (error instanceof ComputerAccessError) return false; throw error }
    }
    if (context.scope.kind === 'project') {
      const project = await deps.collaboration?.projectForUser(context.scope.projectId, user.id)
      if (project === undefined || project === null || 'username' in context.runtime || project.path !== context.runtime.path) return false
      context.scope = {
        ...context.scope, mode: project.mode,
        canManage: project.canManage,
      }
    } else if (user.homePath !== context.user.homePath || user.role !== context.user.role) {
      return false
    }
    context.user = user
    // Include changes committed while the account/project reads were in flight.
    await deps.accessMonitor?.synchronize()
    return true
  }
  server.on('proxyRes', (proxyResponse, req, res) => {
    for (const name of httpConnectionFields(proxyResponse.headers.connection)) delete proxyResponse.headers[name]
    scrubUpstreamBrowserState(proxyResponse.headers)
    const applicationCookies = proxyResponse.headers['set-cookie']
    const gatewayCookies = res.getHeader('set-cookie')
    if (applicationCookies !== undefined && gatewayCookies !== undefined) {
      proxyResponse.headers['set-cookie'] = [...applicationCookies,
        ...(Array.isArray(gatewayCookies) ? gatewayCookies : [String(gatewayCookies)])]
    }
    // Runtime plugins cannot replace the Gateway's response identity or timing ID.
    delete proxyResponse.headers['x-dsh-runtime-id']
    delete proxyResponse.headers['x-dsh-operation-id']
    const location = proxyResponse.headers.location
    if (typeof location === 'string') {
      const rewritten = publicLocation(location)
      if (rewritten !== location) proxyResponse.headers.location = rewritten
    }
    const mediaType = proxyResponse.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
    if (mediaType !== undefined && STREAMING_MEDIA_TYPES.has(mediaType)) {
      proxyResponse.socket.setTimeout(0)
    }
    // http-proxy-3 pipes proxyRes without an error listener, so an upstream
    // reset mid-body (e.g. the runtime dying, or our own proxyReq.destroy on
    // client disconnect) would escape as an uncaught stream error.
    proxyResponse.once('error', (error) => {
      const code = (error as { code?: unknown })?.code
      console.error(`[gateway] proxy response stream error${typeof code === 'string' ? ` (${code})` : ''}: ${req.method} ${req.url}`)
      if (!res.destroyed && !res.writableEnded) res.destroy()
    })
    if (deferredBootstrap.delete(res)) {
      void sendDeferredRuntimeBootstrap(proxyResponse, res).catch((error: unknown) => {
        if (!res.destroyed && !res.writableEnded) res.destroy(error instanceof Error ? error : undefined)
      })
    }
  })

  // Grants handoff is intrinsic to starting an instance: the manager calls this
  // just before every spawn, so the child always reads the current grants.
  instances.beforeStart = async (runtime, purpose, bindNodeProjection): Promise<void> => {
    const { governance, pluginState } = deps
    const { dshHome, user, project } = runtime
    const retained = runtime.retainedData ? { existingHome: true as const } : undefined
    const grantProjection = { ...retained, systemd: cfg.launcher === 'systemd' }
    const prepareGrants = async (): Promise<void> => {
      if (user !== undefined) {
        writeRuntimeGrantsFile(dshHome, await runtimeDirectoryGrants(user, projects), cfg.usersRoot, grantProjection)
      } else {
        if (project === undefined) throw new Error(`runtime ${runtime.runtimeKey} has no owner facts`)
        writeRuntimeGrantsFile(dshHome, projectRuntimeGrants(cfg, project), cfg.projectRuntimesRoot, grantProjection)
      }
    }
    const prepareGovernance = async (): Promise<void> => {
      if (governance === undefined) return
      if (user !== undefined) await writeModelGovernanceFile(cfg, governance, { ...user, dshHome }, retained)
      else {
        if (project === undefined) throw new Error(`runtime ${runtime.runtimeKey} has no owner facts`)
        await writeProjectModelGovernanceFile(cfg, governance, project, dshHome, retained)
      }
    }
    // Launch ownership covers pending policy writes even when another preparation branch fails.
    const [grants, modelPolicy, projection] = await Promise.allSettled([
      prepareGrants(),
      prepareGovernance(),
      pluginState?.projection(runtime.target),
    ])
    if (grants.status === 'rejected') throw grants.reason
    if (modelPolicy.status === 'rejected') throw modelPolicy.reason
    if (projection.status === 'rejected') throw projection.reason
    const pending = projection.value
    if (pluginState === undefined || pending === undefined || pending === null || pending === 'current') return
    if (bindNodeProjection) await bindNodeProjection(pending)
    await pluginState.project(dshHome, pending.state)
    if (purpose === 'launch') await pluginState.markApplied(runtime.target, pending.revision, runtime.generation)
  }
  instances.beforeUse = async (runtime): Promise<void> => {
    if (deps.governance === undefined) return
    if ('username' in runtime) {
      // Personal policy is re-read by InstanceManager; only a verified recovery
      // binding supplies its dshHome override, never the incoming request.
      await ensureModelGovernanceForUser(cfg, deps.governance, runtime,runtime.dshHome===undefined?undefined:{existingHome:true})
      return
    }
    const storage = await instances.storageOf?.(runtimeTargetOf(runtime))
    await ensureModelGovernanceForProject(cfg, deps.governance,
      storage === undefined ? runtime : { ...runtime, runtimeId: storage.runtimeId }, storage?.dshHome,
      storage?.retainedData?{existingHome:true}:undefined)
  }

  const targetFor = (context: GatewayRequestContext): RuntimeTarget => runtimeTargetOf(context.runtime)

  function refuseStopped(req: IncomingMessage, res: ServerResponse, context: GatewayRequestContext, lang: GatePageLanguage): void {
    res.setHeader('cache-control', 'no-store')
    if (wantsHtml(req)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': TOP_LEVEL_FRAME_POLICY })
      const handoff = deps.projectDecisions !== undefined && context.scope.kind === 'project' && !context.scope.steward && context.environment !== undefined
        ? { projectId: context.scope.projectId, runtimeId: context.environment.id, nodeId: context.environment.nodeId, principalId: context.user.id } : undefined
      res.end(stoppedPage(targetFor(context), lang, handoff))
    } else {
      res.writeHead(409, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'INSTANCE_STOPPED', message: `${gateCopy(lang)('stoppedHeading')} ${gateCopy(lang)('stoppedBody')}` } }))
    }
  }

  async function ensureReady(
    req: IncomingMessage,
    res: ServerResponse | null,
    context: GatewayRequestContext,
    lang: GatePageLanguage,
  ): Promise<{ port: number; generation: number; target: RuntimeTarget } | null> {
    const target = targetFor(context)
    const selection = new URL(req.url ?? '/', 'http://gateway')
    if (isExplicitSessionRequest(req.method, selection.pathname)) {
      const expectedScope = context.scope.kind === 'personal' ? 'personal' : `project:${context.scope.projectId}`
      const nodes = selection.searchParams.getAll('dshNode')
      if (context.environment === undefined || selection.searchParams.getAll('dshRuntime').length !== 1
        || selection.searchParams.get('dshRuntime') !== context.environment.id || selection.searchParams.getAll('dshTarget').length !== 1
        || selection.searchParams.get('dshTarget') !== expectedScope
        || nodes.length > 1 || nodes.length === 1 && nodes[0] !== context.environment.nodeId) {
        if (res !== null) res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"invalid-prepare-target"}')
        return null
      }
      res?.setHeader('x-dsh-runtime-id', context.environment.id)
      if (selection.pathname === '/api/prepare/v1/session.history' && selection.searchParams.has('dshRestore')) {
        if (selection.searchParams.getAll('dshRestore').length !== 1 || selection.searchParams.get('dshRestore') !== '1') {
          res?.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end('{"error":"invalid-restore-request"}')
          return null
        }
        const ready = await instances.liveEndpoint(target)
        if (ready !== null) return { ...ready, target }
        res?.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({
          error: { code: 'INSTANCE_UNAVAILABLE', message: 'Restoring history requires a ready Runtime.' },
        }))
        return null
      }
      if (selection.pathname.startsWith('/api/prepare/v1/')) {
        const continuation = req.headers['x-dsh-prepare-continuation']
        delete req.headers['x-dsh-prepare-continuation']
        if (continuation !== undefined && (typeof continuation !== 'string'
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(continuation))) {
          res?.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end('{"error":"invalid-prepare-continuation"}')
          return null
        }
        const waitAbort = new AbortController()
        const onDisconnect = (): void => { if (res === null || !res.writableFinished) waitAbort.abort() }
        req.once('aborted', onDisconnect)
        res?.once('close', onDisconnect)
        if (req.aborted || res?.destroyed === true) waitAbort.abort()
        let prepared: Awaited<ReturnType<typeof instances.prepareSessionRuntime>>
        try {
          prepared = await instances.prepareSessionRuntime(
            context.runtime,
            continuation as RuntimePreparationId | undefined,
            cfg.runtimePrepareWaitMs,
            waitAbort.signal,
          )
        } finally {
          req.removeListener('aborted', onDisconnect)
          res?.removeListener('close', onDisconnect)
        }
        if (res?.destroyed === true) return null
        if (prepared.kind === 'ready') return { ...prepared.endpoint, target }
        res?.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': '1' }).end(JSON.stringify({
          error: { code: 'INSTANCE_STARTING', message: 'The runtime is starting. Retry shortly.' },
          preparation: { id: prepared.id, waitMs: Math.min(2_147_483_647, cfg.runtimeCapacity.maxQueueWaitMs + cfg.readinessTimeoutMs) },
        }))
        return null
      }
      delete req.headers['x-dsh-prepare-continuation']
      const endpoint = await instances.liveEndpoint(target) ?? await instances.ensureRunning(context.runtime, 'explicit')
      return { ...endpoint, target }
    }
    // Trust the live handle, not the `ready` row: an external kill or crash
    // leaves the row stale, and proxying that port yields instance-unreachable.
    const endpoint = await instances.liveEndpoint(target)
    if (endpoint === null) {
      if (await instances.stopReasonOf(target) === 'manual') {
        if (res !== null) refuseStopped(req, res, context, lang)
        return null
      }
      if (isRuntimeAssetRequest(req.method, selection.pathname)) {
        res?.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({
          error: { code: 'INSTANCE_UNAVAILABLE', message: 'The runtime is unavailable. Open its workbench before retrying.' },
        }))
        return null
      }
      const gate = await deps.maintenanceGate?.()
      if (gate !== undefined && gate !== 'open') {
        if (res !== null) { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: gate })) }
        return null
      }
      const request = instances.startRequest(context.runtime)
      const pending = request.completion
      if (selection.pathname === '/' && selection.searchParams.get('dshBootstrap') === '1' && !wantsHtml(req)) {
        return { ...await pending, target }
      }
      if (res !== null) {
        await request.admission
        const retryHeaders = { 'cache-control': 'no-store', 'retry-after': '2' }
        if (wantsHtml(req)) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': TOP_LEVEL_FRAME_POLICY, ...retryHeaders })
          res.end(waitingPage(lang))
        } else {
          res.writeHead(503, { 'content-type': 'application/json', ...retryHeaders })
          res.end(JSON.stringify({
            error: { code: 'INSTANCE_STARTING', message: 'The runtime is starting. Retry shortly.' },
          }))
        }
        pending.catch(error => { console.error(`[gateway] instance start failed for ${target.kind} ${String(target.id)}:`, error) })
        return null
      }
      const running = await pending
      return { ...running, target }
    }
    return endpoint
  }

  function targetOptions(port: number, principal?: string): httpProxy.ServerOptions {
    const authority = `127.0.0.1:${port}`
    return {
      target: `http://${authority}`,
      headers: {
        host: authority,
        origin: `http://${authority}`,
        ...(principal === undefined ? {} : { [PRINCIPAL_HEADER]: principal }),
      },
    }
  }

  const synchronizeAccess = async (forwardedRevision?: bigint): Promise<void> => {
    const monitor = deps.accessMonitor
    if (monitor === undefined) return
    if (forwardedRevision !== undefined && monitor.ensureAtLeast !== undefined) {
      if (await monitor.ensureAtLeast(forwardedRevision)) return
    }
    await monitor.synchronize()
  }

  const proxyRequest: ProxyHandler = async (req, res, context) => {
    const originalUrl = req.url
    const cookies = parseCookies(req.headers.cookie)
    const token = context.shareCredential?.loginToken ?? cookies.get(SESSION_COOKIE)
    const guestCookie = context.shareCredential?.guestCookie ?? cookies.get(SHARE_COOKIE)
    const pathname = new URL(req.url ?? '/', 'http://gateway').pathname
    if (context.share !== undefined) {
      if (!isShareAllowedRuntimeRequest(req.method, pathname, context.share.mode)) {
        req.resume()
        res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: 'share-action-forbidden' }))
        return
      }
      if (context.share.expiresAt <= Date.now()) {
        req.resume()
        res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: 'share-expired' }))
        return
      }
    }
    const lang = gateLanguage(req.headers.cookie)
    const ip = clientIp(req)
    delete req.headers[PRINCIPAL_HEADER]
    scrubRuntimeHeaders(req)
    await synchronizeAccess(context.forwardedAccessRevision)
    if (res.destroyed) return
    let ready = await timeOperation('prepare',()=>ensureReady(req, res, context, lang))
    delete req.headers['x-dsh-prepare-continuation']
    if (ready === null) return
    let operationLease = false
    try {
      if (instances.operationRef !== undefined) {
        // operationRef also updates the activity timestamp while holding the
        // lease, so a separate touch would serialize a redundant DB write.
        await instances.operationRef(ready.target, 1, ready.generation)
        operationLease = true
      } else {
        await instances.touch(ready.target)
      }
    } catch (error) {
      if (!(error instanceof RuntimeLeaseUnavailableError)) throw error
      if (new URL(req.url ?? '/', 'http://gateway').pathname.startsWith('/api/prepare/v1/')) {
        res.writeHead(409, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: { code: error.code, message: 'The prepared Runtime is no longer ready. Retry explicitly.' } }))
        return
      }
      if (isRuntimeAssetRequest(req.method, new URL(req.url ?? '/', 'http://gateway').pathname)) {
        res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: { code: error.code, message: 'The runtime connection is unavailable. Reopen its workbench to retry.' } }))
        return
      }
      // The idle reaper may have won the serialized admission race after the
      // liveness check. Start a fresh generation and retry once; forwarding an
      // old port would turn a recoverable race into a misleading 502.
      try {
        const restarted = await instances.ensureRunning(context.runtime)
        ready = { ...restarted, target: ready.target }
        if (instances.operationRef !== undefined) {
          await instances.operationRef(ready.target, 1, ready.generation)
          operationLease = true
        } else {
          await instances.touch(ready.target)
        }
      } catch (error) {
        if (error instanceof RuntimeStartBlockedError) {
          if (error.code === 'INSTANCE_STOPPED') refuseStopped(req, res, context, lang)
          else { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: error.reason })) }
          return
        }
        const retryHeaders = { 'cache-control': 'no-store', 'retry-after': '2' }
        if (wantsHtml(req)) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': TOP_LEVEL_FRAME_POLICY, ...retryHeaders })
          res.end(waitingPage(lang))
        } else {
          res.writeHead(503, { 'content-type': 'application/json', ...retryHeaders })
          res.end(JSON.stringify({
            error: { code: 'INSTANCE_STARTING', message: 'The runtime is restarting. Retry shortly.' },
          }))
        }
        return
      }
    }
    try {
      if (!await timeOperation('admit',()=>revalidate(token, context, guestCookie))) {
        if (!res.destroyed) {
          res.writeHead(403, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: context.share !== undefined ? 'share-expired' : 'access-revoked' }))
        }
        return
      }
      if (res.destroyed) return
      const shareDeadline = context.share?.expiresAt
      let shareExpiryTimer: NodeJS.Timeout | undefined
      if (shareDeadline !== undefined) {
        shareExpiryTimer = setTimeout(() => { if (!res.writableFinished) res.destroy() }, Math.min(2_147_483_647, Math.max(0, shareDeadline - Date.now())))
        shareExpiryTimer.unref()
      }
      try {
        await forwardRuntime(req, res, context, ready, ip, shareDeadline)
      } finally {
        if (shareExpiryTimer !== undefined) clearTimeout(shareExpiryTimer)
      }
    } finally {
      req.url = originalUrl
      if (operationLease) {
        await Promise.resolve(instances.operationRef?.(ready.target, -1, ready.generation)).catch((error: unknown) => {
          // The response has already settled; retain the lease for the
          // manager's next stop/retry cycle and keep a transient DB failure
          // from replacing a successful user response with an unhandled error.
          console.error('[gateway] HTTP operation lease release failed:', error)
        })
      }
    }
  }

  async function forwardRuntime(req: IncomingMessage, res: ServerResponse,
    context: Pick<GatewayRequestContext, 'user' | 'scope' | 'environment' | 'share'>,
    ready: { port: number; generation: number; target: RuntimeTarget }, ip: string, deadline?: number,
    personalDraft?: GatewayPrincipalClaims['personalDraft']): Promise<void> {
    const now = Date.now()
    if (deadline !== undefined && deadline <= now) throw new RuntimeAssetUnavailableError(409, 'RUNTIME_LEASE_UNAVAILABLE')
    const principal = principalSigner?.issue({
      now,
      user: context.user,
      scope: context.scope,
      runtime: { ...ready.target, generation: ready.generation },
      ...(personalDraft === undefined ? {} : { personalDraft }),
      ...(context.share === undefined ? {} : { share: context.share }),
    }, deadline)
    const url = new URL(req.url ?? '/', 'http://x')
    const { pathname } = url
    const structuredBootstrap = req.method === 'GET' && pathname === '/' && req.headers.accept === 'application/json'
      && url.searchParams.getAll('dshBootstrap').length === 1 && url.searchParams.get('dshBootstrap') === '1'
    const stripBootstrapPreloads = structuredBootstrap && req.headers[BOOTSTRAP_PRELOAD_HEADER] !== '1'
    if (pathname.startsWith('/api/') && !isDocumentUploadDataPath(req.method, pathname)) {
      res.once('finish', () => {
        // Successful RPC traffic is transport noise; only failures are audit-worthy.
        if (res.statusCode < 400) return
        void Promise.resolve(audit.write({
          userId: context.user.id,
          action: 'api',
          methodPath: `${req.method} ${pathname}`,
          status: res.statusCode,
          ip,
          ...(context.environment === undefined ? {} : { detail: JSON.stringify({
            runtimeId: context.environment.id, nodeId: context.environment.nodeId, generation: ready.generation,
          }) }),
        })).catch(error => { console.error('[gateway] API audit write failed:', error) })
      })
    }
    req.url = runtimeRequestPath(req.url ?? '/', req.method)
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        res.removeListener('finish', finish)
        res.removeListener('close', finish)
        resolve()
      }
      // A client can disconnect between admission and listener setup. Also
      // release on `finish`: keep-alive sockets may stay open long after the
      // response has delivered its final byte.
      if (res.destroyed || res.writableFinished) {
        finish()
        return
      }
      res.once('finish', finish)
      res.once('close', finish)
      // Attribute client disconnects: the public tunnel logs a generic
      // "context canceled" without the path, so a close before the response
      // completes gets its own line naming the canceled request.
      res.once('close', () => {
        if (!res.writableFinished) {
          console.error(`[gateway] client disconnected mid-response: ${req.method} ${pathname} -> ${ready.target.kind} ${String(ready.target.id)}`)
        }
      })
      try {
        const options = targetOptions(ready.port, principal)
        if (stripBootstrapPreloads) deferredBootstrap.add(res)
        const upstream = stripBootstrapPreloads
          ? { ...options, selfHandleResponse: true, headers: { ...options.headers, 'accept-encoding': 'identity' } }
          : options
        server.web(req, res, upstream, () => {
          if (!res.destroyed && !res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
              error: { code: 'INSTANCE_UNREACHABLE', message: 'The runtime is unavailable. Retry shortly.' },
            }))
          } else if (!res.writableEnded && !res.destroyed) {
            res.destroy()
          }
          if (res.destroyed) finish()
        })
      } catch {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(502, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            error: { code: 'INSTANCE_UNREACHABLE', message: 'The runtime is unavailable. Retry shortly.' },
          }))
        }
        if (res.destroyed) finish()
        else if (!res.writableEnded) res.destroy()
      }
    })
  }

  const readySession: ReadySessionHandler = async (req, res, { actor, sessionToken, forwarded, observe, ...selection }) => {
    const monitor = deps.accessMonitor
    const route = forwarded === undefined ? 'ordinary' : 'forwarded'
    if (sessionAdmission === undefined || principalSigner === undefined || instances.retainReadySession === undefined
      || monitor?.synchronizeTo === undefined || !monitor.available) {
      observe?.(route, 'fallbackUnavailable')
      return false
    }
    const target = selection.target === 'personal'
      ? { kind: 'user' as const, id: actor.id, runtimeId: selection.runtimeId }
      : { kind: 'project' as const, id: Number(selection.target.slice('project:'.length)), runtimeId: selection.runtimeId }
    const originalUrl = req.url
    const url = new URL(originalUrl ?? '/', 'http://gateway')
    const runtimeRead = isReadyRuntimeRead(req.method, url)
    const preparePersonalDraft = target.kind === 'user' && req.method === 'POST' && url.pathname === '/api/prepare/v1/session.create'
    const releaseDraftWriter = preparePersonalDraft && localStopGate !== undefined ? deps.writerSpan?.() : undefined
    const cancel = (): void => { if (!res.writableFinished) res.destroy() }
    const operation = { userId: actor.id, ...(target.kind === 'project' ? { projectId: target.id } : {}), cancel }
    active.add(operation)
    let release: (() => Promise<void>) | undefined
    let expiry: NodeJS.Timeout | undefined
    let observed = false
    const report = (outcome: ReadySessionOutcome): void => {
      if (!observed && observe !== undefined) {
        observed = true
        observe(route, outcome)
      }
    }
    try {
      const issuer = forwarded === undefined ? undefined : { nodeId: forwarded.claims.issuerNode, publicKey: forwarded.issuerPublicKey }
      const projectRead = req.method === 'POST' && (runtimeRead
        || url.pathname === '/api/prepare/v1/session.history' && !url.searchParams.has('dshRestore'))
      const recordStartActivity = target.kind === 'project' ? !projectRead
        : !runtimeRead && !isPreparedSessionRequest(req.method, url.pathname)
      const retained = await timeOperation('admit', () => instances.retainReadySession!(target, async (generation) => {
        if (res.destroyed) return null
        return sessionAdmission.admitSession({ ...selection, actorId: actor.id, sessionToken }, generation, issuer, recordStartActivity)
      }))
      release = retained?.release
      if (res.destroyed) { report('cancelled'); return true }
      if (retained === null) { report('fallbackNotRetained'); return false }
      const { user, scope, snapshot, accessRevision } = retained.admission
      const expiresAt = Math.min(retained.admission.expiresAt, forwarded?.claims.expiresAt ?? Infinity)
      if (scope.kind === 'personal' && (user.homePath !== actor.homePath || user.role !== actor.role)) {
        throw new RuntimeAssetUnavailableError(403, 'access-revoked')
      }
      const authorityCurrent = await timeOperation('accessSync', () => monitor.synchronizeTo!(BigInt(accessRevision)))
      if (!authorityCurrent || expiresAt <= Date.now()) throw new RuntimeAssetUnavailableError(409, 'RUNTIME_LEASE_UNAVAILABLE')
      if (res.destroyed) { report('cancelled'); return true }
      const localVerdict = releaseDraftWriter === undefined ? undefined : localStopGate?.()
      if (localVerdict !== undefined && localVerdict !== 'open') throw new RuntimeAssetUnavailableError(503, localVerdict)
      if (forwarded !== undefined && !forwarded.consume()) throw new RuntimeAssetUnavailableError(409, 'RUNTIME_LEASE_UNAVAILABLE')
      expiry = setTimeout(cancel, Math.min(2_147_483_647, expiresAt - Date.now()))
      expiry.unref()
      const ip = clientIp(req)
      delete req.headers[PRINCIPAL_HEADER]
      scrubRuntimeHeaders(req)
      res.setHeader('x-dsh-principal-id', String(user.id))
      res.setHeader('x-dsh-runtime-id', selection.runtimeId)
      const personalDraft = scope.kind !== 'personal' ? undefined
        : releaseDraftWriter !== undefined ? 'prepare'
        : localStopGate !== undefined && req.method === 'POST' && url.pathname === '/api/admit/v1/session.prompt' ? 'admit-input' : undefined
      report('ready')
      await forwardRuntime(req, res, { user, scope, environment: { id: selection.runtimeId, nodeId: selection.nodeId } },
        snapshot, ip, expiresAt, personalDraft)
      return true
    } catch (error) {
      if (res.destroyed) { report('cancelled'); return true }
      if (error instanceof RuntimeAssetUnavailableError) {
        if (runtimeRead && req.method === 'GET' && error.code === 'maintenance') {
          report('fallbackMaintenance')
          return false
        }
        report('refused')
        req.resume()
        res.writeHead(error.status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: error.code === 'maintenance' || error.code === 'stale-epoch' ? error.code
          : error.status === 403 ? 'access-revoked'
          : { code: 'RUNTIME_LEASE_UNAVAILABLE', message: 'The prepared Runtime is no longer ready. Retry explicitly.' } }))
        return true
      }
      if (error instanceof RuntimeLeaseUnavailableError) { report('fallbackNotRetained'); return false }
      report('failed')
      throw error
    } finally {
      req.url = originalUrl
      active.delete(operation)
      if (expiry !== undefined) clearTimeout(expiry)
      await release?.().catch((error: unknown) => { console.error('[gateway] HTTP operation lease release failed:', error) })
      releaseDraftWriter?.()
    }
  }

  const forwardUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer, context: GatewayRequestContext,
    ready: { port: number; generation: number; target: RuntimeTarget }, event: boolean, token?: string, expiresAt?: number): void => {
    const input = {
      user: context.user,
      scope: context.scope,
      runtime: { ...ready.target, generation: ready.generation },
      ...(context.share === undefined ? {} : { share: context.share }),
    }
    const principal = event ? principalSigner?.issueStream(input, expiresAt) : principalSigner?.issue(input, expiresAt)
    if (event && principal !== undefined && token !== undefined && streamPrincipals !== undefined) {
      const lifetime = new AbortController()
      const close = (): void => { lifetime.abort() }
      socket.once('close', close)
      socket.once('error', close)
      streamPrincipals.register({ assertion: principal, token, context, signal: lifetime.signal, cancel: () => { socket.destroy() } })
      if (socket.destroyed) lifetime.abort()
    }
    server.ws(req, socket as Duplex & NodeJS.WritableStream, head, targetOptions(ready.port, principal), () => socket.destroy())
  }

  const readyEvent: ReadyEventHandler = async (req, socket, head, { actor, sessionToken, forwarded, ...selection }) => {
    const monitor = deps.accessMonitor
    if (sessionAdmission === undefined || principalSigner === undefined || instances.retainReadySession === undefined
      || monitor?.synchronizeTo === undefined || !monitor.available) return false
    const target = { kind: 'user' as const, id: actor.id, runtimeId: selection.runtimeId }
    const releaseAccess = retainUpgrade(socket, actor.id)
    let accepted = false
    try {
      const issuer = forwarded === undefined ? undefined : { nodeId: forwarded.claims.issuerNode, publicKey: forwarded.issuerPublicKey }
      const retained = await instances.retainReadySession(target, generation => socket.destroyed ? Promise.resolve(null)
        : sessionAdmission.admitSession({ ...selection, target: 'personal', sessionToken, actorId: actor.id }, generation, issuer))
      if (retained === null) return false
      accepted = true
      const releaseRuntime = (): void => {
        void retained.release().catch(error => { console.error('[gateway] WebSocket activity update failed:', error) })
      }
      if (socket.destroyed) { releaseRuntime(); return true }
      socket.once('close', releaseRuntime)
      const { user, scope, accessRevision, expiresAt, snapshot, placement } = retained.admission
      if (scope.kind !== 'personal' || user.role !== actor.role || user.homePath !== actor.homePath
        || !await monitor.synchronizeTo(BigInt(accessRevision)) || expiresAt <= Date.now()
        || forwarded !== undefined && !forwarded.consume()) socket.destroy()
      else if (!socket.destroyed) {
        delete req.headers[PRINCIPAL_HEADER]
        scrubRuntimeHeaders(req)
        const environment = placement.environment
        forwardUpgrade(req, socket, head, { user, scope, runtime: { ...user, runtimeId: selection.runtimeId },
          environment: { id: environment.id, nodeId: environment.node.id } }, snapshot, true, sessionToken, expiresAt)
      }
      return true
    } catch (error) {
      if (error instanceof RuntimeLeaseUnavailableError) return false
      socket.destroy()
      throw error
    } finally {
      if (!accepted || socket.destroyed) releaseAccess()
    }
  }

  const upgradeRequest: UpgradeHandler = async (req, socket, head, context) => {
    const cookies = parseCookies(req.headers.cookie)
    const token = context.share !== undefined
      ? (context.share.audience === 'guest'
        ? (context.shareCredential?.guestCookie ?? cookies.get(SHARE_COOKIE))
        : (context.shareCredential?.loginToken ?? cookies.get(SESSION_COOKIE)))
      : cookies.get(SESSION_COOKIE)
    const lang = gateLanguage(req.headers.cookie)
    delete req.headers[PRINCIPAL_HEADER]
    scrubRuntimeHeaders(req)
    const pathname = new URL(req.url ?? '/', 'http://gateway.invalid').pathname
    const eventConnection = ['/api/events.mux', '/api/events.host'].includes(pathname)
    const terminalInputConnection = pathname === '/api/terminal/input'
    if (context.share !== undefined && (!eventConnection || context.share.expiresAt <= Date.now())) {
      socket.destroy()
      return
    }
    let ready: { port: number; generation: number; target: RuntimeTarget }
    try {
      await synchronizeAccess(context.forwardedAccessRevision)
      if (socket.destroyed) return
      const resolved = await ensureReady(req, null, context, lang)
      if (resolved === null) throw new Error('runtime did not start')
      ready = resolved
    } catch {
      socket.destroy()
      return
    }
    let admitted = false
    let released = false
    const releaseWebSocketLease = (): void => {
      if (!admitted || released) return
      released = true
      void Promise.resolve(instances.wsRef(ready.target, -1, ready.generation))
        .catch(error => { console.error('[gateway] WebSocket activity update failed:', error) })
    }
    const onSocketClose = (): void => { releaseWebSocketLease() }
    socket.once('close', onSocketClose)
    try {
      await instances.wsRef(ready.target, 1, ready.generation)
      admitted = true
      // The close event may have fired while the serialized admission was
      // waiting. Check the edge explicitly so that a late listener cannot
      // strand the reference forever.
      if (socket.destroyed || socket.readableEnded || socket.writableEnded) {
        releaseWebSocketLease()
        socket.destroy()
        return
      }
    } catch (error) {
      socket.removeListener('close', onSocketClose)
      if (error instanceof RuntimeLeaseUnavailableError) {
        void instances.ensureRunning(context.runtime).catch(() => {})
      }
      socket.destroy()
      return
    }
    try {
      let streamLogin: Awaited<ReturnType<typeof qualifyStream>> | undefined
      if ((eventConnection || terminalInputConnection) && principalSigner !== undefined) {
        if (token === undefined) {
          releaseWebSocketLease()
          socket.destroy()
          return
        }
        let qualified: Awaited<ReturnType<typeof qualifyStream>>
        let computerAllowed: boolean
        if (context.share !== undefined) {
          qualified = await qualifyStream(token, context)
          computerAllowed = qualified !== null
        } else if (deps.qualifyStreamOnComputer !== undefined) {
          qualified = await qualifyStream(token, context)
          computerAllowed = qualified !== null
        } else {
          const computerCheck = deps.computerAccess !== undefined
            ? deps.computerAccess.authorize(context.user.id).then(() => true, (error: unknown) => {
              if (error instanceof ComputerAccessError) return false
              throw error
            })
            : deps.revalidateOnComputer !== undefined
              ? deps.revalidateOnComputer(token).then(user => user !== null && user.id === context.user.id
                && !user.mustChangePassword && user.homePath === context.user.homePath
                && (context.scope.kind !== 'personal' || user.role === context.user.role))
              : Promise.resolve(true)
          ;[qualified, computerAllowed] = await Promise.all([
            qualifyStream(token, context),
            computerCheck,
          ])
        }
        streamLogin = qualified
        await deps.accessMonitor?.synchronize()
        if (!computerAllowed || streamLogin === null || streamLogin.expiresAt <= Date.now()
          || (context.scope.kind === 'personal' && streamLogin.user.role !== context.user.role)
          || socket.destroyed) {
          releaseWebSocketLease()
          socket.destroy()
          return
        }
        context.user = streamLogin.user
        context.scope = streamLogin.scope
        if (streamLogin.share !== undefined) context.share = streamLogin.share
      } else if (!await revalidate(token, context, cookies.get(SHARE_COOKIE)) || socket.destroyed) {
        releaseWebSocketLease()
        socket.destroy()
        return
      }
      if ((terminalInputConnection || context.share !== undefined) && streamLogin !== undefined && streamLogin !== null) {
        const expiry = setTimeout(() => { socket.destroy() }, Math.min(2_147_483_647, Math.max(0, streamLogin.expiresAt - Date.now())))
        expiry.unref()
        socket.once('close', () => { clearTimeout(expiry) })
      }
      forwardUpgrade(req, socket, head, context, ready, eventConnection, token, streamLogin?.expiresAt)
    } catch (error: unknown) {
      releaseWebSocketLease()
      socket.destroy(error instanceof Error ? error : undefined)
    }
  }

  const proxy: ProxyHandler = async (req, res, context) => {
    await deps.computerAccess?.authorize(context.user.id)
    const pathname = new URL(req.url ?? '/', 'http://gateway').pathname
    const operation = {
      userId: context.user.id,
      projectId: context.scope.kind === 'project' ? context.scope.projectId : undefined,
      ...(context.share === undefined ? {} : { shareId: context.share.shareId }),
      documentContent: isDocumentContentTransferPath(pathname),
      cancel: (): void => { res.destroy() },
    }
    active.add(operation)
    try { await proxyRequest(req, res, context) } finally { active.delete(operation) }
  }
  function retainUpgrade(socket: Duplex, userId: number, projectId?: number, shareId?: string): () => void {
    const operation = { userId, projectId, ...(shareId === undefined ? {} : { shareId }), cancel: (): void => { socket.destroy() } }
    active.add(operation)
    const release = (): void => {
      socket.removeListener('close', release)
      active.delete(operation)
    }
    socket.once('close', release)
    return release
  }

  const upgrade: UpgradeHandler = async (req, socket, head, context) => {
    await deps.computerAccess?.authorize(context.user.id)
    const release = retainUpgrade(
      socket,
      context.user.id,
      context.scope.kind === 'project' ? context.scope.projectId : undefined,
      context.share?.shareId,
    )
    try { await upgradeRequest(req, socket, head, context) } catch (error: unknown) {
      release()
      socket.destroy()
      throw error
    }
    if (socket.destroyed) release()
  }
  return { proxy, readySession, readyEvent, upgrade, invalidateAccess, streamPrincipals, close: () => {
    streamPrincipals?.close()
    unsubscribeAccess?.()
    invalidateAccess({})
    active.clear()
    server.close()
  } }
}
