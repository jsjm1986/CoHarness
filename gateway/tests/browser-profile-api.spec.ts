import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleAccountBrowserProfiles, handleRuntimeBrowserProfiles, type GatewayBrowserProfileController } from '../src/browser-profile-api.ts'
import { browserLeaseHolderKey, BrowserProfileError, type BrowserProfileView } from '../src/browser-profiles.ts'
import { generateUniqueFingerprint, toPlaintextFingerprintView } from '../src/browser-profile-fingerprint.ts'
import { ManagedBrowserDaemon } from '../src/browser-profile-daemon.ts'
import * as display from '../src/browser-profile-vnc-runner.ts'
import { DEFAULT_SENSITIVE_URL_DENYLIST } from '../src/browser-profile-policy.ts'
import { createGatewayServer, type GatewayDeps } from '../src/server.ts'
import type { GatewayPrincipalClaims } from '../src/principal.ts'
import type { RuntimeId, RuntimeNodeId } from '../src/runtime-catalog.ts'
import type { UserRow } from '../src/auth.ts'
import { testConfig } from './test-config.ts'

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const NODE_ID = '22222222-2222-4222-8222-222222222222' as RuntimeNodeId
const PROFILE_ID = '33333333-3333-4333-8333-333333333333'
const RUNTIME_ID = '44444444-4444-4444-8444-444444444444' as RuntimeId
const USER_UUID = '55555555-5555-4555-8555-555555555555'
const OTHER_USER_UUID = '66666666-6666-4666-8666-666666666666'

const sampleUser: UserRow = {
  id: 7,
  username: 'alice',
  displayName: 'Alice',
  role: 'user',
  status: 'active',
  homePath: '/srv/users/alice',
  mustChangePassword: false,
  autoReviewEligible: false,
}

function sampleProfileView(overrides: Partial<BrowserProfileView> = {}): BrowserProfileView {
  const fp = generateUniqueFingerprint({ existing: [], hostPlatform: 'macOS', hostArch: 'arm' })
  return {
    id: PROFILE_ID,
    organizationId: ORG_ID,
    nodeId: NODE_ID,
    nodeName: 'mac-mini',
    scope: 'system',
    ownerUserId: null,
    ownerPublicUserId: null,
    ownerUsername: null,
    sourceKind: 'managed',
    engineKind: 'chromium_lite',
    displayName: 'Google Workspace 运营账号',
    siteTags: ['google.com'],
    notes: '团队公共运营账号',
    storageSubpath: `${PROFILE_ID}`,
    hostUserDataDir: null,
    hostProfileDirectory: null,
    fingerprint: toPlaintextFingerprintView(fp, 'chromium_lite'),
    policy: {
      disableDevtools: true,
      urlPolicyMode: 'denylist',
      allowedDomains: [],
      deniedUrlPatterns: DEFAULT_SENSITIVE_URL_DENYLIST,
    },
    idleReleaseSeconds: 1800,
    status: 'active',
    lastVerifiedLoginAt: null,
    lastExitIp: null,
    lastExitCountry: null,
    lastExitAsn: null,
    lastExitOrg: null,
    lastExitRisk: null,
    lastProxyCheckedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    activeLease: {
      id: '77777777-7777-4777-8777-777777777777',
      profileId: PROFILE_ID,
      fencing: 1,
      holderKey: 'holder-other',
      holderKind: 'session',
      runtimeId: 'other-runtime-secret',
      rootSessionId: 'other-secret-session',
      actorUserId: OTHER_USER_UUID,
      actorPublicUserId: 9,
      actorUsername: 'bob',
      controlOwner: 'human',
      handoffReason: 'sensitive-handoff-note',
      state: 'held',
      acquiredAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
    },
    queueDepth: 0,
    allowAgentUse: true,
    callerHoldsLease: false,
    callerQueuePosition: null,
    ...overrides,
  }
}

function makeStubController(items: BrowserProfileView[] = [sampleProfileView()]): GatewayBrowserProfileController {
  return {
    enabled: true,
    hostMountAllowedRoots: [],
    service: {
      listAuthorizedForSession: vi.fn(async () => items),
    } as never,
    daemon: {
      probeHostEngine: vi.fn(() => ({ available: true, executablePath: '/usr/bin/chromium', hasXvfb: true })),
    } as never,
    broker: {
      acceptUpgrade: vi.fn(async () => true),
      disconnectProfile: vi.fn(),
      broadcastControlState: vi.fn(),
      reserveTicket: vi.fn(() => ({ ticket: 'tkt', expiresAt: new Date(Date.now() + 60_000).toISOString() })),
      dispose: vi.fn(),
    } as never,
    refreshLiveCache: vi.fn(async () => {}),
    invalidateProfile: vi.fn(async () => {}),
    recheckAccess: vi.fn(async () => {}),
    sweepIdleLeases: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  }
}

function rawUpgrade(port: number, path: string, headers: Record<string, string> = {}): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ]
      socket.write(lines.join('\r\n'))
    })
    let data = ''
    socket.on('data', chunk => { data += chunk.toString('utf8') })
    socket.on('end', () => resolvePromise(data))
    socket.on('error', reject)
  })
}

describe('browser-profile-api security boundaries', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn()
  })

  function createDaemon() {
    const profilesRoot = mkdtempSync(join(tmpdir(), 'browser-start-'))
    const daemon = new ManagedBrowserDaemon({ profilesRoot }, { onAudit: vi.fn(), getLiveLeaseContext: () => undefined })
    cleanups.push(() => rmSync(profilesRoot, { recursive: true, force: true }), () => daemon.dispose())
    return daemon
  }

  it('shares in-flight engine probes and retries after a failed probe', async () => {
    const daemon = createDaemon()
    const probe = vi.spyOn(display, 'probeHostBrowserEngines').mockRejectedValue(new Error('unavailable'))
    cleanups.push(() => { probe.mockRestore() })
    const pending = daemon.probeHostEngine()
    expect(daemon.probeHostEngine()).toBe(pending)
    await expect(pending).rejects.toThrow('unavailable')
    await expect(daemon.probeHostEngine()).rejects.toThrow('unavailable')
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('blocks unsupported desktop policies and waits for a concurrent launch to exit before stopping', async () => {
    const daemon = createDaemon()
    const profile = sampleProfileView({ engineKind: 'chromium_headed_vnc' })
    const fingerprint = generateUniqueFingerprint({})
    const launch = Promise.withResolvers<display.RunningVncBrowserSession>()
    const start = vi.spyOn(display, 'launchVncBrowserSession').mockReturnValue(launch.promise)
    cleanups.push(() => { start.mockRestore() })
    await expect(daemon.ensureVncRunning(profile, fingerprint)).rejects.toMatchObject({ code: 'vnc-policy-unsupported' })
    expect(start).not.toHaveBeenCalled()
    const allowed = { ...profile, policy: { ...profile.policy, disableDevtools: false, deniedUrlPatterns: [] } }
    const opening = daemon.ensureVncRunning(allowed, fingerprint)
    const stopping = daemon.stopProfile(profile.id)
    expect(daemon.stopProfile(profile.id)).toBe(stopping)
    await expect(daemon.ensureVncRunning(allowed, fingerprint)).rejects.toMatchObject({ code: 'browser-stopping' })
    const stop = vi.fn(async () => {})
    launch.resolve({
      profileId: profile.id, backend: 'xvfb_native', engineKind: 'chromium_headed_vnc',
      vncHost: '127.0.0.1', vncPassword: 'fixture', vncPort: 5900, stop,
    })
    await expect(opening).rejects.toMatchObject({ code: 'browser-stopping' })
    await stopping
    expect(stop).toHaveBeenCalledOnce()
  })

  it.skipIf(!process.env.HGW_TEST_VNC_DOCKER_IMAGE)('isolates two live Docker desktops and stops them independently', async () => {
    const start = async (id: string) => {
      const userDataDir = mkdtempSync(join(tmpdir(), 'hgw-vnc-'))
      cleanups.push(() => rmSync(userDataDir, { recursive: true, force: true }))
      const session = await display.launchVncBrowserSession({
        profile: sampleProfileView({ id, engineKind: 'camoucat_vnc', sourceKind: 'managed' }),
        userDataDir, fingerprint: generateUniqueFingerprint({}),
        config: { vncDisplayBackend: 'docker_xvfb', vncDockerImage: process.env.HGW_TEST_VNC_DOCKER_IMAGE! },
      })
      let stopped = false
      const stop = async () => {
        if (stopped) return
        await session.stop()
        stopped = true
      }
      cleanups.push(stop)
      return { ...session, stop }
    }
    const a = await start(PROFILE_ID)
    const b = await start('88888888-8888-4888-8888-888888888888')
    expect(a.vncPort).not.toBe(b.vncPort)
    expect(a.containerName).not.toBe(b.containerName)
    expect(a.vncPassword === b.vncPassword).toBe(false)
    await a.stop()
    expect(await display.waitRfbBanner(a.vncHost, a.vncPort, 500)).toBe(false)
    expect(await display.waitRfbBanner(b.vncHost, b.vncPort, 3_000)).toBe(true)
  }, 100_000)

  it('rejects external session-share principals on /internal/runtime/browser-profiles with 403', async () => {
    const controller = makeStubController()
    const now = Date.now()
    const shareClaims: GatewayPrincipalClaims = {
      version: 1,
      issuer: 'harness-gateway',
      audience: 'dsh-runtime',
      organization: ORG_ID,
      issuedAt: now,
      expiresAt: now + 300_000,
      nonce: 'test-nonce',
      user: { id: 7, username: 'alice', displayName: 'Alice', role: 'user' },
      scope: { kind: 'personal' },
      runtime: { kind: 'user', id: 7, generation: 1, runtimeId: RUNTIME_ID },
      share: {
        shareId: '88888888-8888-4888-8888-888888888888',
        sessionId: 'sess-shared',
        mode: 'rw',
        audience: 'guest',
        actorDisplayName: 'Guest',
        expiresAt: now + 3_600_000,
      },
    }

    await expect(handleRuntimeBrowserProfiles(controller, {
      req: { method: 'GET' },
      url: new URL('http://runtime/internal/runtime/browser-profiles'),
      body: '',
      subject: {
        organizationId: ORG_ID,
        target: { kind: 'user', id: 7, runtimeId: RUNTIME_ID },
        generation: 1,
      },
      claims: shareClaims,
      context: {
        pool: { query: vi.fn() } as never,
        nodeId: NODE_ID,
      },
    })).rejects.toSatisfy((error: unknown) =>
      error instanceof BrowserProfileError && error.status === 403 && error.code === 'browser-profile-share-forbidden',
    )
  })

  it('identifies only the promoted lease of an explicit ticket for this account session', async () => {
    const queueId = '88888888-8888-4888-8888-888888888888'
    const leaseId = '77777777-7777-4777-8777-777777777777'
    const controller = makeStubController()
    const cancelQueue = vi.fn(async () => false)
    const promotedLeaseId = vi.fn(async (): Promise<string | undefined> => leaseId)
    Object.assign(controller.service, { resolveProfileId: async () => PROFILE_ID, cancelQueue, promotedLeaseId })
    const pool = { query: vi.fn(async () => ({ rows: [{ id: USER_UUID }] })) } as never
    const cancel = (ticket?: string) => handleAccountBrowserProfiles(controller, { pool, organizationId: ORG_ID, nodeId: NODE_ID }, {
      method: 'POST', pathname: '/account/api/browser-profiles/' + PROFILE_ID + '/queue/cancel',
      searchParams: new URLSearchParams(), body: JSON.stringify({ sessionId: 'my-sess', queueId: ticket }),
      userPublicId: 7, runtimeId: RUNTIME_ID, runtimeKind: 'user',
    })
    const holder = browserLeaseHolderKey({ kind: 'session', organizationId: ORG_ID, runtimeId: RUNTIME_ID, rootSessionId: 'my-sess' })
    expect(await cancel()).toEqual({ status: 200, body: { cancelled: false, promoted: false } })
    cancelQueue.mockResolvedValueOnce(true)
    expect(await cancel(queueId)).toEqual({ status: 200, body: { cancelled: true, promoted: false } })
    expect(promotedLeaseId).not.toHaveBeenCalled()
    promotedLeaseId.mockResolvedValueOnce(undefined)
    expect(await cancel(queueId)).toEqual({ status: 200, body: { cancelled: false, promoted: false } })
    expect(await cancel(queueId)).toEqual({ status: 200, body: { cancelled: false, promoted: true, promotedLeaseId: leaseId } })
    expect(promotedLeaseId).toHaveBeenCalledTimes(2)
    expect(promotedLeaseId).toHaveBeenNthCalledWith(2, PROFILE_ID, holder, queueId)
    expect(controller.refreshLiveCache).not.toHaveBeenCalled()
  })

  it('strips other sessions private metadata from account listings and blocks personal profile creation in project runtime', async () => {
    const controller = makeStubController()
    const pool = {
      query: vi.fn(async () => ({ rows: [{ id: USER_UUID }] })),
    } as never

    const listRes = await handleAccountBrowserProfiles(controller, {
      pool,
      organizationId: ORG_ID,
      nodeId: NODE_ID,
    }, {
      method: 'GET',
      pathname: '/account/api/browser-profiles',
      searchParams: new URLSearchParams('sessionId=my-sess'),
      body: '',
      userPublicId: 7,
      runtimeId: RUNTIME_ID,
      runtimeKind: 'project',
      projectPublicId: 42,
      projectRole: 'rw',
    })

    expect(listRes?.status).toBe(200)
    const body = listRes?.body as { items: BrowserProfileView[]; canCreatePersonal: boolean }
    expect(body.canCreatePersonal).toBe(false)
    expect(body.items[0]?.activeLease?.actorUsername).toBe('bob')
    expect(body.items[0]?.activeLease?.rootSessionId).toBeNull()
    expect(body.items[0]?.activeLease?.runtimeId).toBeNull()
    expect(body.items[0]?.activeLease?.handoffReason).toBeNull()

    await expect(handleAccountBrowserProfiles(controller, {
      pool,
      organizationId: ORG_ID,
      nodeId: NODE_ID,
    }, {
      method: 'POST',
      pathname: '/account/api/browser-profiles/personal',
      searchParams: new URLSearchParams(),
      body: JSON.stringify({ displayName: 'Blocked Personal' }),
      userPublicId: 7,
      runtimeId: RUNTIME_ID,
      runtimeKind: 'project',
      projectPublicId: 42,
      projectRole: 'rw',
    })).rejects.toSatisfy((error: unknown) =>
      error instanceof BrowserProfileError && error.status === 403 && error.code === 'personal-profile-requires-user-runtime',
    )
  })

  it('rejects dshShare and unauthenticated WebSocket upgrades to /api/browser-profiles/ws', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-bp-ws-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const controller = makeStubController()
    const deps: GatewayDeps = {
      cfg: testConfig(root),
      auth: {
        validate: vi.fn(async (token: string) => token === 'valid-tok' ? sampleUser : null),
      } as never,
      users: {} as never,
      projects: {} as never,
      audit: { write: vi.fn(async () => {}), query: vi.fn(async () => []) } as never,
      governance: {} as never,
      instances: {} as never,
      browserProfiles: controller,
      browserProfileContext: { pool: {} as never, organizationId: ORG_ID, nodeId: NODE_ID },
    }
    const server = createGatewayServer(deps, {})
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()))
    cleanups.push(() => new Promise<void>((res, rej) => server.close(err => err ? rej(err) : res())))
    const port = (server.address() as AddressInfo).port

    const shareRes = await rawUpgrade(port, '/api/browser-profiles/ws?dshShare=11111111-1111-4111-8111-111111111111&ticket=abc')
    expect(shareRes).toContain('HTTP/1.1 403 Forbidden')
    expect(shareRes).toContain('browser-profile-share-forbidden')

    const unauthRes = await rawUpgrade(port, '/api/browser-profiles/ws?ticket=abc')
    expect(unauthRes).toContain('HTTP/1.1 401 Unauthorized')

    const missingTicketRes = await rawUpgrade(port, '/api/browser-profiles/ws', { Cookie: 'hgw_session=valid-tok' })
    expect(missingTicketRes).toContain('HTTP/1.1 400 Bad Request')
  })
})
