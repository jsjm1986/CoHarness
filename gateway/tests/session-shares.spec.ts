import { generateKeyPairSync } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { connect } from 'node:net'
import { once } from 'node:events'
import { Duplex } from 'node:stream'
import { Pool } from 'pg'
import { FileDownloads, type ArtifactReceipt } from '../src/file-downloads.ts'
import { RuntimeStartBlockedError } from '../src/instances.ts'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createAdminApiHandler } from '../src/admin-api.ts'
import type { UserRow } from '../src/auth.ts'
import { GatewayPrincipalSigner } from '../src/principal.ts'
import { isShareAllowedRuntimeRequest } from '../src/proxy.ts'
import type { RuntimeId, RuntimeNodeId } from '../src/runtime-catalog.ts'
import { createGatewayServer, type GatewayDeps, type GatewayHandlers, type GatewayRequestContext } from '../src/server.ts'
import {
  DEFAULT_SESSION_SHARE_POLICY,
  PostgresSessionShareService,
  SHARE_COOKIE,
  SessionShareError,
  type AuthenticatedShareSession,
  type SessionSharePublicInfo,
  type SessionShareService,
  type SessionShareSummaryEntry,
  type SessionShareView,
} from '../src/session-shares.ts'
import type { PostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import { StreamPrincipalLeases } from '../src/stream-principal-leases.ts'
import { testConfig } from './test-config.ts'

const { privateKey } = generateKeyPairSync('ed25519')
const RUNTIME_ID = '11111111-1111-4111-8111-111111111111' as RuntimeId
const NODE_ID = '22222222-2222-4222-8222-222222222222' as RuntimeNodeId
const SHARE_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_SHARE_ID = '44444444-4444-4444-8444-444444444444'

const sharer: UserRow = {
  id: 7,
  username: 'lin',
  displayName: '林工',
  role: 'user',
  status: 'active',
  homePath: '/srv/users/lin',
  mustChangePassword: false,
  autoReviewEligible: false,
}

const adminUser: UserRow = {
  ...sharer,
  id: 1,
  username: 'admin',
  displayName: 'Admin',
  role: 'admin',
}

const namedRecipient: UserRow = {
  ...sharer,
  id: 9,
  username: 'guestuser',
  displayName: '外部协作者',
}

function sampleShareView(overrides: Partial<SessionShareView> = {}): SessionShareView {
  return {
    id: SHARE_ID,
    runtimeId: RUNTIME_ID,
    runtimeKind: 'project',
    nodeId: NODE_ID,
    nodeName: 'mac-mini',
    projectId: 5,
    projectName: '支付重构',
    sessionId: 'sess-alpha',
    sessionTitle: '线上排障',
    sharerUserId: sharer.id,
    sharerUsername: sharer.username,
    sharerDisplayName: sharer.displayName,
    audience: 'guest',
    mode: 'rw',
    tokenPrefix: 'dshs_test123',
    hasPasscode: false,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    createdAt: new Date().toISOString(),
    accessCount: 1,
    active: true,
    ...overrides,
  }
}

function sampleAuthenticatedShare(overrides: Partial<AuthenticatedShareSession> = {}): AuthenticatedShareSession {
  return {
    shareId: SHARE_ID,
    runtimeId: RUNTIME_ID,
    nodeId: NODE_ID,
    nodeName: 'mac-mini',
    runtimeKind: 'project',
    sessionId: 'sess-alpha',
    sessionTitle: '线上排障',
    mode: 'rw',
    audience: 'guest',
    expiresAt: Date.now() + 3_600_000,
    sharer,
    scope: { kind: 'project', projectId: 5, projectName: '支付重构', mode: 'rw', canManage: false },
    runtime: { kind: 'project', id: 5, runtimeId: RUNTIME_ID, name: '支付重构', path: '/srv/projects/pay', steward: false },
    actorDisplayName: '外部访客',
    ...overrides,
  }
}

describe('isShareAllowedRuntimeRequest', () => {
  it('permits static assets and session-scoped reads in ro and rw modes', () => {
    expect(isShareAllowedRuntimeRequest('GET', '/', 'ro')).toBe(true)
    expect(isShareAllowedRuntimeRequest('GET', '/assets/app-abc12345.js', 'ro')).toBe(true)
    expect(isShareAllowedRuntimeRequest('GET', '/plugins/combo.js', 'ro')).toBe(true)
    expect(isShareAllowedRuntimeRequest('GET', '/api/events.mux', 'ro')).toBe(true)
    expect(isShareAllowedRuntimeRequest('GET', '/api/events.host', 'ro')).toBe(true)
    expect(isShareAllowedRuntimeRequest('GET', '/api/workspaceFiles.download', 'ro')).toBe(true)
    expect(isShareAllowedRuntimeRequest('POST', '/api/host.describe', 'ro')).toBe(true)
    expect(isShareAllowedRuntimeRequest('POST', '/api/session.history', 'ro')).toBe(true)
    expect(isShareAllowedRuntimeRequest('POST', '/api/deliverables/list', 'ro')).toBe(true)
  })

  it('enforces ro vs rw boundary and denies out-of-scope routes fail-closed', () => {
    expect(isShareAllowedRuntimeRequest('POST', '/api/session.prompt', 'ro')).toBe(false)
    expect(isShareAllowedRuntimeRequest('POST', '/api/session.prompt', 'rw')).toBe(true)
    expect(isShareAllowedRuntimeRequest('POST', '/api/respond', 'ro')).toBe(false)
    expect(isShareAllowedRuntimeRequest('POST', '/api/respond', 'rw')).toBe(true)
    expect(isShareAllowedRuntimeRequest('POST', '/api/subagents/prompt', 'ro')).toBe(false)
    expect(isShareAllowedRuntimeRequest('POST', '/api/subagents/prompt', 'rw')).toBe(true)
    expect(isShareAllowedRuntimeRequest('POST', '/api/workspaceFiles.upload', 'ro')).toBe(false)
    expect(isShareAllowedRuntimeRequest('POST', '/api/workspaceFiles.upload', 'rw')).toBe(true)

    for (const forbidden of [
      '/api/session.create',
      '/api/session.fork',
      '/api/session.rename',
      '/api/session.search',
      '/api/session.selectModel',
      '/api/workspace.create',
      '/api/workspace.delete',
      '/api/settings.describe',
      '/api/settings.mutate',
      '/api/credentials.describe',
      '/api/terminal/create',
      '/api/terminal/write',
      '/api/documents/list',
      '/api/pluginManager/listPlugins',
      '/api/desktop.status',
      '/admin/api/users',
      '/account/api/context',
    ]) {
      expect(isShareAllowedRuntimeRequest('POST', forbidden, 'rw'), forbidden).toBe(false)
      expect(isShareAllowedRuntimeRequest('GET', forbidden, 'rw'), forbidden).toBe(false)
    }
    expect(isShareAllowedRuntimeRequest('DELETE', '/api/session.history', 'rw')).toBe(false)
  })
})

describe('GatewayPrincipalSigner with share claims', () => {
  it('issues, verifies, and caps share assertions by share.expiresAt', () => {
    const signer = new GatewayPrincipalSigner(privateKey, 'org-1', 60_000)
    const now = Date.now()
    const shareExpiresAt = now + 10_000
    const share = {
      shareId: SHARE_ID,
      sessionId: 'sess-alpha',
      mode: 'ro' as const,
      expiresAt: shareExpiresAt,
      audience: 'guest' as const,
      actorDisplayName: '外部访客',
    }
    const assertion = signer.issue({
      user: sharer,
      scope: { kind: 'project', projectId: 5, projectName: '支付重构', mode: 'ro', canManage: false },
      runtime: { kind: 'project', id: 5, generation: 1, runtimeId: RUNTIME_ID },
      share,
      now,
    })
    const claims = signer.verify(assertion, now + 100)
    expect(claims.share).toEqual(share)
    expect(claims.expiresAt).toBe(shareExpiresAt)
  })

  it('rejects share assertions with manage privileges, mode mismatch, or expired share window', () => {
    const signer = new GatewayPrincipalSigner(privateKey, 'org-1', 60_000)
    const now = Date.now()
    const runtime = { kind: 'project' as const, id: 5, generation: 1, runtimeId: RUNTIME_ID }
    expect(() => signer.issue({
      user: sharer,
      scope: { kind: 'project', projectId: 5, projectName: '支付重构', mode: 'rw', canManage: true },
      runtime,
      now,
      share: {
        shareId: SHARE_ID,
        sessionId: 'sess-alpha',
        mode: 'rw',
        expiresAt: now + 30_000,
        audience: 'guest',
        actorDisplayName: '访客',
      },
    })).toThrow()

    expect(() => signer.issue({
      user: sharer,
      scope: { kind: 'project', projectId: 5, projectName: '支付重构', mode: 'rw', canManage: false },
      runtime,
      now,
      share: {
        shareId: SHARE_ID,
        sessionId: 'sess-alpha',
        mode: 'ro',
        expiresAt: now + 30_000,
        audience: 'guest',
        actorDisplayName: '访客',
      },
    })).toThrow()

    expect(() => signer.issue({
      user: sharer,
      scope: { kind: 'personal' },
      runtime: { kind: 'user', id: sharer.id, generation: 1, runtimeId: RUNTIME_ID },
      now,
      share: {
        shareId: SHARE_ID,
        sessionId: 'sess-alpha',
        mode: 'rw',
        expiresAt: now - 100,
        audience: 'guest',
        actorDisplayName: '访客',
      },
    })).toThrow()
  })
})

describe('StreamPrincipalLeases share renewal and revocation', () => {
  it('renews active share leases and denies them immediately once revoked', async () => {
    const signer = new GatewayPrincipalSigner(privateKey, 'org-1', 30_000)
    let activeShareA = true
    const now = Date.now()
    const shareA = {
      shareId: SHARE_ID,
      sessionId: 'sess-alpha',
      mode: 'rw' as const,
      expiresAt: now + 120_000,
      audience: 'guest' as const,
      actorDisplayName: 'Guest A',
    }
    const runtime = { kind: 'project' as const, id: 5, generation: 1, runtimeId: RUNTIME_ID }
    const leaseRuntime = { target: { kind: 'project' as const, id: 5, runtimeId: RUNTIME_ID }, generation: 1 }
    const leases = new StreamPrincipalLeases({
      signer,
      maxBatchSize: 16,
      synchronize: async () => {},
      qualify: async (_token, ctx) => {
        if (ctx.share?.shareId === SHARE_ID && !activeShareA) return null
        return {
          user: ctx.user,
          expiresAt: ctx.share?.expiresAt ?? now + 120_000,
          scope: ctx.scope,
          ...(ctx.share === undefined ? {} : { share: ctx.share }),
        }
      },
    })

    const normalContext: GatewayRequestContext = {
      user: sharer,
      scope: { kind: 'project', projectId: 5, projectName: '支付重构', mode: 'rw', canManage: true },
      runtime: { kind: 'project', id: 5, name: '支付重构', path: '/srv/pay', runtimeId: RUNTIME_ID },
    }
    const shareContext: GatewayRequestContext = {
      user: sharer,
      scope: { kind: 'project', projectId: 5, projectName: '支付重构', mode: 'rw', canManage: false },
      runtime: { kind: 'project', id: 5, name: '支付重构', path: '/srv/pay', runtimeId: RUNTIME_ID },
      share: shareA,
    }
    const normalAssertion = signer.issueStream({ user: sharer, scope: normalContext.scope, runtime }, now + 120_000)
    const shareAssertion = signer.issueStream({ user: sharer, scope: shareContext.scope, runtime, share: shareA }, shareA.expiresAt)
    const normalId = signer.verify(normalAssertion).nonce
    const shareLeaseId = signer.verify(shareAssertion).nonce
    const cancelNormal = vi.fn()
    const cancelShare = vi.fn()
    const ac = new AbortController()
    try {
      leases.register({ assertion: normalAssertion, token: 'tok-normal', context: normalContext, signal: ac.signal, cancel: cancelNormal })
      leases.register({ assertion: shareAssertion, token: 'tok-share', context: shareContext, signal: ac.signal, cancel: cancelShare })

      const first = await leases.renew(leaseRuntime, { version: 1, leaseIds: [normalId, shareLeaseId] }, async () => true)
      expect(first.leases.map(item => item.status)).toEqual(['renewed', 'renewed'])

      activeShareA = false
      const second = await leases.renew(leaseRuntime, { version: 1, leaseIds: [normalId, shareLeaseId] }, async () => true)
      expect(second.leases.map(item => item.status)).toEqual(['renewed', 'denied'])
      expect(cancelShare).toHaveBeenCalledOnce()
      expect(cancelNormal).not.toHaveBeenCalled()
    } finally {
      ac.abort()
      leases.close()
    }
  })
})

describe('Gateway server and admin-api session sharing routes', () => {
  function createFixture(options: {
    authenticatedShare?: AuthenticatedShareSession | null
    currentUser?: UserRow | null
    personal?: boolean
    policy?: typeof DEFAULT_SESSION_SHARE_POLICY
    downloads?: Required<Pick<GatewayDeps, 'fileDownloads'>> & Pick<GatewayDeps, 'artifactShares'>
  } = {}) {
    const cfg = testConfig('/tmp/dsh-share-test', { HGW_PUBLIC_ORIGINS: 'http://127.0.0.1' })
    const auditEntries: Array<{ action: string; detail?: string }> = []
    const invalidations: unknown[] = []
    const proxiedContexts: GatewayRequestContext[] = []
    const upgradedContexts: GatewayRequestContext[] = []
    let policy = { ...(options.policy ?? DEFAULT_SESSION_SHARE_POLICY) }

    const summarySessions: Record<string, SessionShareSummaryEntry> = {
      'sess-alpha': {
        count: 1,
        canRevokeAll: true,
        mode: 'rw',
        soonestExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        latestExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        hasGuest: true,
        hasNamedUser: false,
      },
    }

    const sessionShares: SessionShareService = {
      getPolicy: vi.fn(async () => policy),
      updatePolicy: vi.fn(async (_adminId, patch) => {
        policy = { ...policy, ...patch }
        return policy
      }),
      createShare: vi.fn(async (_actor, input) => ({
        share: sampleShareView({
          runtimeId: input.runtimeId,
          runtimeKind: input.runtimeKind,
          sessionId: input.sessionId,
          audience: input.audience,
          mode: input.mode,
          ...(input.targetUserId === undefined ? {} : { targetUserId: input.targetUserId, targetUsername: namedRecipient.username, targetDisplayName: namedRecipient.displayName }),
        }),
        token: 'dshs_secret_token_abcdefghijklmnopqrstuvwxyz',
        sharePath: '/s/dshs_secret_token_abcdefghijklmnopqrstuvwxyz',
      })),
      listForSession: vi.fn(async () => [sampleShareView()]),
      listActiveSessionSummary: vi.fn(async () => ({ policy, sessions: summarySessions })),
      listIncomingForUser: vi.fn(async () => [sampleShareView({ audience: 'user', targetUserId: namedRecipient.id })]),
      listForAdmin: vi.fn(async () => [sampleShareView()]),
      revokeAllForSession: vi.fn(async () => [SHARE_ID, OTHER_SHARE_ID]),
      revokeShare: vi.fn(async (_actor, id, reason) => sampleShareView({
        id,
        active: false,
        revokedAt: new Date().toISOString(),
        revokeReason: reason ?? 'sharer',
      })),
      inspectToken: vi.fn(async (rawToken: string): Promise<SessionSharePublicInfo> => {
        if (rawToken === 'dshs_expired_token_12345678901234567890') return { status: 'expired' }
        if (rawToken === 'dshs_named_token_1234567890123456789012') {
          return {
            status: 'active',
            shareId: SHARE_ID,
            audience: 'user',
            mode: 'ro',
            runtimeKind: 'project',
            projectId: 5,
            projectName: '支付重构',
            sharerDisplayName: sharer.displayName,
            sessionTitle: '线上排障',
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            targetUsername: namedRecipient.username,
          }
        }
        return {
          status: 'active',
          shareId: SHARE_ID,
          audience: 'guest',
          mode: 'rw',
          runtimeKind: 'project',
          projectId: 5,
          projectName: '支付重构',
          sharerDisplayName: sharer.displayName,
          sessionTitle: '线上排障',
          hasPasscode: true,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }
      }),
      redeemGuest: vi.fn(async (_token, input) => {
        if (input.passcode !== 'goodpass') throw new SessionShareError(403, 'invalid-passcode', 'Invalid access passcode.')
        return {
          shareId: SHARE_ID,
          cookieToken: 'guest_cookie_token_123',
          expiresAt: Date.now() + 3_600_000,
          destinationPath: `/?dshShare=${SHARE_ID}&dshRuntime=${RUNTIME_ID}&dshNode=${NODE_ID}&dshTarget=project%3A5`,
        }
      }),
      redeemNamedUser: vi.fn(async (_token, user) => {
        if (user.id !== namedRecipient.id) throw new SessionShareError(403, 'share-user-mismatch', 'Wrong account.')
        return {
          shareId: SHARE_ID,
          destinationPath: `/?dshShare=${SHARE_ID}&dshRuntime=${RUNTIME_ID}&dshNode=${NODE_ID}&dshTarget=project%3A5`,
        }
      }),
      authenticateShare: vi.fn(async () => options.authenticatedShare === undefined
        ? sampleAuthenticatedShare()
        : options.authenticatedShare),
      denialReason: async () => 'revoked',
      authenticateGuestCookie: vi.fn(async (cookie) => cookie === 'guest_cookie_token_123'
        ? sampleAuthenticatedShare()
        : null),
      revokeGuestCookie: vi.fn(async () => {}),
    }

    const activeUser = options.currentUser === undefined ? sharer : options.currentUser
    const deps: GatewayDeps = {
      cfg,
      auth: {
        validate: vi.fn(async (token: string) => {
          if (token === 'admin-tok') return adminUser
          if (token === 'user-tok') return activeUser
          if (token === 'named-tok') return namedRecipient
          return null
        }),
        qualifyForStream: vi.fn(async () => null),
        login: vi.fn(async () => 'invalid'),
        confirmPassword: vi.fn(async () => 'invalid'),
        revoke: vi.fn(async () => {}),
      } as never,
      users: {
        list: vi.fn(async () => [sharer, namedRecipient]),
        getById: vi.fn(async (id: number) => (id === adminUser.id ? adminUser : sharer)),
      } as never,
      projects: { getById: vi.fn(async () => ({ id: 5, name: '支付重构', path: '/srv/projects/pay', kind: 'standard' })) } as never,
      audit: {
        write: vi.fn(async (entry: { action: string; detail?: string }) => { auditEntries.push(entry) }),
      } as never,
      instances: {} as never,
      nodeServiceIdentity: {
        nodeId: NODE_ID,
        organizationId: 'org-1',
        authorize: vi.fn(),
      },
      runtimeRouter: {
        resolve: vi.fn(async (user: UserRow) => ({
          resetScope: false,
          context: {
            user,
            scope: options.personal ? { kind: 'personal' }
              : { kind: 'project', projectId: 5, projectName: '支付重构', mode: 'rw', canManage: true },
            runtime: options.personal ? { ...user, runtimeId: RUNTIME_ID }
              : { kind: 'project', id: 5, name: '支付重构', path: '/srv/projects/pay', runtimeId: RUNTIME_ID },
            environment: { id: RUNTIME_ID, nodeId: NODE_ID, nodeName: 'mac-mini' },
          },
        })),
        placement: vi.fn(),
        landing: vi.fn(),
      } as never,
      collaboration: {
        access: vi.fn(async (_uid: number, _rid: string, sessionId: string) => ({
          sessionId,
          rootSessionId: sessionId === 'sub-child' ? 'sess-alpha' : sessionId,
          projectId: 5,
          mode: 'rw',
          canRead: true,
          canWrite: true,
          canManage: true,
          visibility: 'project',
        })),
      } as never,
      sessionShares,
      ...options.downloads,
      externalUsers: {
        resolve: async (_internal,external) => external === 'registered'
          ? { kind: 'external', username: 'Alice', sessionId: 'v', userId: 'a', account: null, expiresAt: new Date(Date.now()+60_000) } : undefined,
        signIn: async () => 'denied', logout: async () => {}, directory: async () => ({users:[],visits:[],more:false}),
        setEnabled: async () => false,
      },
    }

    const invalidateAccess = vi.fn((subject: unknown) => { invalidations.push(subject) })
    const admin = createAdminApiHandler(deps, undefined, invalidateAccess)
    const handlers: GatewayHandlers = {
      admin,
      invalidateAccess,
      proxy: vi.fn(async (_req: IncomingMessage, res: ServerResponse, context: GatewayRequestContext) => {
        proxiedContexts.push(context)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ proxied: true, shareId: context.share?.shareId ?? null }))
      }),
      upgrade: vi.fn(async (_req: IncomingMessage, socket: Duplex, _head: Buffer, context: GatewayRequestContext) => {
        upgradedContexts.push(context)
        socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
      }),
    }

    const server = createGatewayServer(deps, handlers)
    return { server, sessionShares, auditEntries, invalidations, proxiedContexts, upgradedContexts }
  }

  async function startFixture(options: Parameters<typeof createFixture>[0] = {}) {
    const { server, ...fixture } = createFixture(options)
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
    const port = (server.address() as AddressInfo).port
    return {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      port,
      ...fixture,
      close: () => new Promise<void>(resolve => { server.close(() => { resolve() }) }),
    }
  }

  it.each([
    { personal: true, sessionId: 'sess-alpha', allowed: false },
    { personal: false, sessionId: 'sess-alpha', allowed: true },
    { personal: false, sessionId: 'sub-child', allowed: false },
  ])('reports creation permission for $sessionId with personal=$personal', async ({ personal, sessionId, allowed }) => {
    const fx = await startFixture({ personal, policy: { ...DEFAULT_SESSION_SHARE_POLICY, allowPersonalShares: false } })
    try {
      const result = await fetch(fx.baseUrl + '/account/api/session-shares?sessionId=' + sessionId,
        { headers: { cookie: 'hgw_session=user-tok' } })
      expect(result.status).toBe(200)
      expect(await result.json()).toMatchObject({ canCreate: allowed })
    } finally {
      await fx.close()
    }
  })

  function detachedFixture(options: Parameters<typeof createFixture>[0]) {
    const fixture = createFixture(options)
    onTestFinished(async () => {
      const closed = once(fixture.server, 'close')
      fixture.server.close()
      await closed
    })
    return fixture
  }

  it.each([
    ['GET', 'maintenance'], ['GET', 'stale-epoch'], ['GET', 'unavailable'],
    ['HEAD', 'maintenance'], ['HEAD', 'stale-epoch'],
  ] as const)('reports the download admission verdict for %s %s before forwarding', async (method, reason) => {
    const pool = new Pool()
    await pool.end()
    const sql = vi.spyOn(pool,'query')
    const denial = new RuntimeStartBlockedError(reason)
    const fileDownloads = new FileDownloads({
      pool, organizationId:'org-1', nodeId:NODE_ID, organizationSlug:'test', nodeName:'node-1',
    }, async () => { throw denial })
    const { server, proxiedContexts } = detachedFixture({ downloads:{ fileDownloads } })
    const chunks: Buffer[] = []
    const socket = new Duplex({
      read() { /* The request is supplied below. */ },
      write(data,_encoding,next) { chunks.push(Buffer.from(data)); next() },
    })
    const finished = once(socket,'finish')
    server.emit('connection',socket)
    // HTTP/1.0 with connection close frames the JSON body without chunk markers.
    socket.push([method + ' /api/documents/content?id=report.pdf HTTP/1.0','Host: 127.0.0.1','Cookie: hgw_session=user-tok',
      'Connection: close','',''].join('\r\n'))
    await finished
    const response = Buffer.concat(chunks).toString()
    expect(response).toMatch(/^HTTP\/1\.1 503 /u)
    expect(proxiedContexts).toEqual([])
    expect(sql).not.toHaveBeenCalled()
    const payload = response.split('\r\n\r\n')[1]!
    if (method === 'HEAD') expect(payload).toBe('')
    else expect(JSON.parse(payload)).toEqual({ error:reason === 'unavailable'
      ? { code:denial.code,message:denial.message } : reason })
  })

  it('associates the attachment with its admission and refuses combined watch and download requests', async () => {
    const receipts: (ArtifactReceipt | undefined)[] = []
    const open = vi.fn(async () => ({
      revision: 7, scope: 'personal', filename: 'report.csv', content: Buffer.from('sent'),
      downloadable: true, expires_at: new Date(), issue: null, following: false, watch: 'current',
    }))
    const { server } = detachedFixture({ downloads: {
      fileDownloads: {
        async admit(_req,_res,_url,_viewer,_ip,options) { receipts.push(options?.receipt); return true },
        list: vi.fn(),
      },
      artifactShares: { open, audience: async () => 'guest', list: vi.fn(), account: vi.fn(), revoke: vi.fn() },
    } })
    async function post(form: string) {
      const chunks: Buffer[] = []
      const socket = new Duplex({
        read() { /* The request is supplied below. */ },
        write(data,_encoding,next) { chunks.push(Buffer.from(data)); next() },
      })
      const finished = once(socket,'finish')
      server.emit('connection',socket)
      socket.push([`POST /a/dsha_${'x'.repeat(43)} HTTP/1.1`, 'Host: 127.0.0.1', 'Origin: http://127.0.0.1',
        'Cookie: hgw_external=registered', 'Content-Type: application/x-www-form-urlencoded',
        `Content-Length: ${form.length}`, 'Connection: close', '', form].join('\r\n'))
      await finished
      return Buffer.concat(chunks).toString()
    }
    expect(await post('download=1')).toMatch(/\r\n\r\nsent$/u)
    expect(await post('watch=current&download=1')).toMatch(/^HTTP\/1\.1 400 /u)
    expect(open).toHaveBeenCalledTimes(1)
    expect(receipts).toEqual([{ delivered: { filename: 'report.csv', scope: 'personal', revision: 7 } }, {}])
  })

  it('records an authenticated attempt to download a revoked file without counting the link preview', async () => {
    const admit = vi.fn(async () => true)
    const open = vi.fn()
    const fx = await startFixture({ downloads: {
      fileDownloads: { admit, list: vi.fn() },
      artifactShares: { open, audience: async () => undefined, list: vi.fn(), account: vi.fn(), revoke: vi.fn() },
    } })
    try {
      const url = fx.baseUrl + '/a/dsha_' + 'x'.repeat(43)
      const headers = { cookie: 'hgw_external=registered', origin: 'http://127.0.0.1', 'content-type': 'application/x-www-form-urlencoded' }
      expect((await fetch(url, { headers })).status).toBe(404)
      expect(admit).not.toHaveBeenCalled()
      expect((await fetch(url, { method: 'POST', headers, body: 'download=1' })).status).toBe(404)
      expect(admit).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), expect.any(URL),
        { kind: 'external', id: 'a', username: 'Alice' }, expect.any(String), expect.objectContaining({ artifact: expect.any(String) }))
      expect(open).not.toHaveBeenCalled()
    } finally {
      await fx.close()
    }
  })

  it('handles /s/:token landing, guest redemption, /share/api/context, allowlisted proxy, and /share/api/leave', async () => {
    const fx = await startFixture()
    try {
      const landing = await fetch(`${fx.baseUrl}/s/dshs_guest_token_1234567890123456789012`, {
        headers: { accept: 'text/html' },
      })
      expect(landing.status).toBe(401)
      expect(await landing.text()).toContain('/external/session')
      const identified = await fetch(fx.baseUrl + '/s/dshs_guest_token_1234567890123456789012', {
        headers: { accept: 'text/html', cookie: 'hgw_external=registered' },
      })
      expect(identified.status).toBe(200)
      expect(await identified.text()).toContain('passcode')

      const expired = await fetch(`${fx.baseUrl}/s/dshs_expired_token_12345678901234567890`, {
        headers: { accept: 'text/html' },
      })
      expect(expired.status).toBe(410)

      const badPass = await fetch(`${fx.baseUrl}/s/dshs_guest_token_1234567890123456789012/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://127.0.0.1', cookie: 'hgw_external=registered' },
        body: 'passcode=wrong',
        redirect: 'manual',
      })
      expect(badPass.status).toBe(403)

      const redeemed = await fetch(`${fx.baseUrl}/s/dshs_guest_token_1234567890123456789012/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://127.0.0.1', cookie: 'hgw_external=registered' },
        body: 'passcode=goodpass&guestName=Alice',
        redirect: 'manual',
      })
      expect(redeemed.status).toBe(302)
      const location = redeemed.headers.get('location') ?? ''
      expect(location).toContain(`dshShare=${SHARE_ID}`)
      expect(location).not.toContain('dshs_')
      expect(fx.sessionShares.redeemGuest).toHaveBeenLastCalledWith(expect.any(String),
        expect.objectContaining({ visitor: expect.objectContaining({ username: 'Alice' }) }))
      const forged = await fetch(fx.baseUrl + '/s/dshs_guest_token_1234567890123456789012/redeem', {
        method: 'POST', headers: { origin: 'http://127.0.0.1' }, body: 'passcode=goodpass&guestName=Alice',
      })
      expect(forged.status).toBe(401)
      expect(fx.sessionShares.redeemGuest).toHaveBeenCalledTimes(2)
      const cookie = redeemed.headers.get('set-cookie') ?? ''
      expect(cookie).toContain(`${SHARE_COOKIE}=guest_cookie_token_123`)
      expect(cookie).toContain('HttpOnly')

      const ctxRes = await fetch(`${fx.baseUrl}/share/api/context?dshShare=${SHARE_ID}&dshRuntime=${RUNTIME_ID}&dshNode=${NODE_ID}&dshTarget=project%3A5`, {
        headers: { cookie: `${SHARE_COOKIE}=guest_cookie_token_123` },
      })
      expect(ctxRes.status).toBe(200)
      expect(ctxRes.headers.get('x-dsh-principal-id')).toBe(String(sharer.id))
      const ctxBody = await ctxRes.json() as { share: { shareId: string; sessionId: string; mode: string } }
      expect(ctxBody.share).toMatchObject({ shareId: SHARE_ID, sessionId: 'sess-alpha', mode: 'rw' })

      const allowedApi = await fetch(`${fx.baseUrl}/api/session.history?dshShare=${SHARE_ID}&dshRuntime=${RUNTIME_ID}&dshNode=${NODE_ID}&dshTarget=project%3A5`, {
        method: 'POST',
        headers: { cookie: `${SHARE_COOKIE}=guest_cookie_token_123`, origin: 'http://127.0.0.1' },
      })
      expect(allowedApi.status).toBe(200)
      expect(fx.proxiedContexts).toHaveLength(1)
      expect(fx.proxiedContexts[0]?.share?.shareId).toBe(SHARE_ID)

      const forbiddenApi = await fetch(`${fx.baseUrl}/api/terminal/create?dshShare=${SHARE_ID}&dshRuntime=${RUNTIME_ID}&dshNode=${NODE_ID}&dshTarget=project%3A5`, {
        method: 'POST',
        headers: { cookie: `${SHARE_COOKIE}=guest_cookie_token_123`, origin: 'http://127.0.0.1' },
      })
      expect(forbiddenApi.status).toBe(403)
      expect(await forbiddenApi.json()).toEqual({ error: 'share-forbidden' })

      const mismatched = await fetch(`${fx.baseUrl}/api/session.history?dshShare=${SHARE_ID}&dshTarget=personal`, {
        method: 'POST',
        headers: { cookie: `${SHARE_COOKIE}=guest_cookie_token_123`, origin: 'http://127.0.0.1' },
      })
      expect(mismatched.status).toBe(403)
      expect(await mismatched.json()).toEqual({ error: 'share-scope-mismatch' })

      const staticAsset = await fetch(`${fx.baseUrl}/assets/index-12345678.js`, {
        headers: { cookie: `${SHARE_COOKIE}=guest_cookie_token_123` },
      })
      expect(staticAsset.status).toBe(200)

      const leaveRes = await fetch(`${fx.baseUrl}/share/api/leave`, {
        method: 'POST',
        headers: { cookie: `${SHARE_COOKIE}=guest_cookie_token_123`, origin: 'http://127.0.0.1' },
      })
      expect(leaveRes.status).toBe(200)
      expect(fx.sessionShares.revokeGuestCookie).toHaveBeenCalledWith('guest_cookie_token_123')
      expect(leaveRes.headers.get('set-cookie')).toContain('Max-Age=0')
    } finally {
      await fx.close()
    }
  })

  it('supports sharer creation, listing, summary, incoming inbox, revocation, and admin governance', async () => {
    const fx = await startFixture()
    try {
      const summary = await fetch(`${fx.baseUrl}/account/api/session-shares/summary`, {
        headers: { cookie: 'hgw_session=user-tok' },
      })
      expect(summary.status).toBe(200)
      const summaryBody = await summary.json() as { sessions: Record<string, { count: number }> }
      expect(summaryBody.sessions['sess-alpha']?.count).toBe(1)

      const subagentRefused = await fetch(`${fx.baseUrl}/account/api/session-shares`, {
        method: 'POST',
        headers: {
          cookie: 'hgw_session=user-tok',
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
        },
        body: JSON.stringify({
          sessionId: 'sub-child',
          audience: 'guest',
          mode: 'ro',
          ttlSeconds: 3600,
        }),
      })
      expect(subagentRefused.status).toBe(400)
      expect(await subagentRefused.json()).toEqual({ error: 'cannot-share-subagent' })

      const created = await fetch(`${fx.baseUrl}/account/api/session-shares`, {
        method: 'POST',
        headers: {
          cookie: 'hgw_session=user-tok',
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
        },
        body: JSON.stringify({
          sessionId: 'sess-alpha',
          sessionTitle: '线上排障',
          audience: 'user',
          targetUserId: namedRecipient.id,
          mode: 'rw',
          ttlSeconds: 3600,
        }),
      })
      expect(created.status).toBe(201)
      expect(fx.auditEntries.some(e => e.action === 'session-share.created')).toBe(true)

      const incoming = await fetch(`${fx.baseUrl}/account/api/session-shares/incoming`, {
        headers: { cookie: 'hgw_session=named-tok' },
      })
      expect(incoming.status).toBe(200)
      const incomingBody = await incoming.json() as { items: SessionShareView[] }
      expect(incomingBody.items).toHaveLength(1)

      const revoked = await fetch(`${fx.baseUrl}/account/api/session-shares/${SHARE_ID}/revoke`, {
        method: 'POST',
        headers: { cookie: 'hgw_session=user-tok', origin: 'http://127.0.0.1' },
      })
      expect(revoked.status).toBe(200)
      expect(fx.invalidations).toContainEqual({ shareId: SHARE_ID })

      const bulk = await fetch(`${fx.baseUrl}/account/api/session-shares?sessionId=sess-alpha`, {
        method: 'DELETE',
        headers: { cookie: 'hgw_session=user-tok', origin: 'http://127.0.0.1' },
      })
      expect(bulk.status).toBe(200)
      expect(await bulk.json()).toEqual({ revokedCount: 2 })
      expect(fx.invalidations).toContainEqual({ shareId: OTHER_SHARE_ID })

      const forbiddenAdmin = await fetch(`${fx.baseUrl}/admin/api/session-shares`, {
        headers: { cookie: 'hgw_session=user-tok' },
      })
      expect(forbiddenAdmin.status).toBe(403)

      const adminList = await fetch(`${fx.baseUrl}/admin/api/session-shares`, {
        headers: { cookie: 'hgw_session=admin-tok' },
      })
      expect(adminList.status).toBe(200)
      const adminListBody = await adminList.json() as { policy?: unknown; items?: unknown; shares?: unknown }
      expect(Array.isArray(adminListBody.items)).toBe(true)
      expect(adminListBody.policy).toBeDefined()
      expect(adminListBody.shares).toBeUndefined()

      const adminPolicy = await fetch(`${fx.baseUrl}/admin/api/session-shares/policy`, {
        method: 'PUT',
        headers: {
          cookie: 'hgw_session=admin-tok',
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
        },
        body: JSON.stringify({ allowRwShares: false, maxTtlSeconds: 7200 }),
      })
      expect(adminPolicy.status).toBe(200)
      expect(fx.invalidations).toContainEqual({ sharePolicy: true })

      const adminRevoke = await fetch(`${fx.baseUrl}/admin/api/session-shares/${OTHER_SHARE_ID}/revoke`, {
        method: 'POST',
        headers: { cookie: 'hgw_session=admin-tok', origin: 'http://127.0.0.1' },
      })
      expect(adminRevoke.status).toBe(200)
      expect(fx.invalidations).toContainEqual({ shareId: OTHER_SHARE_ID })
    } finally {
      await fx.close()
    }
  })

  it('confines WebSocket upgrades with dshShare to /api/events.mux and /api/events.host', async () => {
    const fx = await startFixture()
    const sendUpgrade = (path: string) => new Promise<string>((resolve, reject) => {
      const client = connect(fx.port, '127.0.0.1', () => {
        client.write(
          `GET ${path} HTTP/1.1\r\n`
          + `Host: 127.0.0.1:${String(fx.port)}\r\n`
          + 'Upgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
          + 'Sec-WebSocket-Version: 13\r\n'
          + `Cookie: ${SHARE_COOKIE}=guest_cookie_token_123\r\n\r\n`,
        )
      })
      let data = ''
      client.on('data', chunk => { data += chunk.toString('utf8') })
      client.on('end', () => { resolve(data) })
      client.on('error', reject)
    })
    try {
      const okMux = await sendUpgrade(`/api/events.mux?dshShare=${SHARE_ID}&dshRuntime=${RUNTIME_ID}&dshNode=${NODE_ID}&dshTarget=project%3A5`)
      expect(okMux).toContain('101 Switching Protocols')
      expect(fx.upgradedContexts).toHaveLength(1)
      expect(fx.upgradedContexts[0]?.share?.shareId).toBe(SHARE_ID)

      const deniedTerminal = await sendUpgrade(`/api/terminal/follow?dshShare=${SHARE_ID}&dshRuntime=${RUNTIME_ID}&dshNode=${NODE_ID}&dshTarget=project%3A5`)
      expect(deniedTerminal).toContain('403 Forbidden')
      expect(deniedTerminal).toContain('share-forbidden')
    } finally {
      await fx.close()
    }
  })

  it('matches personal runtimes by owner_kind = user when creating a personal session share', async () => {
    const queries: string[] = []
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString()
    const createdAt = new Date().toISOString()
    const runQuery = async (sql: string) => {
      queries.push(sql)
      if (sql.includes('FROM harness.session_share_policies')) return { rows: [], rowCount: 0 }
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 }
      if (sql.includes('FROM harness.users u') && sql.includes('JOIN harness.memberships m')) {
        return { rows: [{ id: 'user-internal-7', role: 'admin' }], rowCount: 1 }
      }
      if (sql.includes('FROM harness.runtime_environments e')) {
        // Real schema constrains runtime_environments.owner_kind to 'user' | 'project'.
        return sql.includes("e.owner_kind = 'user'")
          ? { rows: [{ id: RUNTIME_ID, node_id: NODE_ID }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (sql.includes('INSERT INTO harness.session_shares')) {
        return { rows: [{ id: SHARE_ID }], rowCount: 1 }
      }
      if (sql.includes('FROM harness.session_shares s')) {
        return {
          rows: [{
            id: SHARE_ID,
            runtime_id: RUNTIME_ID,
            runtime_kind: 'user',
            node_id: NODE_ID,
            node_name: 'mac-mini',
            project_public_id: null,
            project_name: null,
            session_id: 'sess-personal',
            session_title: 'Compare upload and indexing medians',
            sharer_public_id: String(sharer.id),
            sharer_username: sharer.username,
            sharer_display_name: sharer.displayName,
            audience_kind: 'guest',
            target_public_id: null,
            target_username: null,
            target_display_name: null,
            mode: 'rw',
            token_prefix: 'dshs_test123',
            has_passcode: false,
            label: null,
            expires_at: expiresAt,
            created_at: createdAt,
            revoked_at: null,
            revoke_reason: null,
            last_accessed_at: null,
            access_count: 0,
            last_accessor_label: null,
          }],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 0 }
    }
    const client = { query: runQuery, release: vi.fn() }
    const pool = { query: runQuery, connect: vi.fn(async () => client) }
    const service = new PostgresSessionShareService({
      pool,
      organizationId: 'org-1',
      nodeId: NODE_ID,
    } as never as PostgresRuntimeContext)

    const created = await service.createShare(sharer, {
      runtimeId: RUNTIME_ID,
      runtimeKind: 'user',
      sessionId: 'sess-personal',
      sessionTitle: 'Compare upload and indexing medians',
      audience: 'guest',
      mode: 'rw',
      ttlSeconds: 3600,
    })

    expect(created.share.id).toBe(SHARE_ID)
    expect(created.share.runtimeKind).toBe('user')
    expect(created.sharePath).toMatch(/^\/s\/dshs_/u)
    expect(queries.some(sql => sql.includes("e.owner_kind = 'user'"))).toBe(true)
    expect(queries.some(sql => sql.includes("owner_kind = 'personal'"))).toBe(false)
  })
})
