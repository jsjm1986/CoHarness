import { once } from 'node:events'
import { createServer } from 'node:http'
import { WebSocket } from 'ws'
import { ManagedBrowserDaemon } from '../src/browser-profile-daemon.ts'
import { GatewayBrowserStreamBroker } from '../src/browser-profile-broker.ts'
import { createBrowserProfileController, handleAccountBrowserProfiles, handleAdminBrowserProfiles, handleRuntimeBrowserProfiles } from '../src/browser-profile-api.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
import { resolvePostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import { PostgresUserService } from '../src/postgres/user-service.ts'
import { PostgresProjectService } from '../src/postgres/project-service.ts'
import {
  BrowserProfileService,
  browserLeaseHolderKey,
  type BrowserSessionCaller,
} from '../src/browser-profiles.ts'
import { PostgresSessionShareService } from '../src/session-shares.ts'
import type { RuntimeId } from '../src/runtime-catalog.ts'
import { testConfig } from './test-config.ts'
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'
import { removeFixtureOrganization } from './postgres-fixture-cleanup.ts'

interface StreamSession {
  status: 'acquired'
  wsPath: string
  streamTicket: string
  lease: { id: string }
}

const databaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const describePg = databaseUrl === undefined ? describe.skip : describe

describePg('BrowserProfileService (PostgreSQL)', () => {
  let pool: Pool
  const releases: Array<() => Promise<unknown>> = []

  beforeAll(async () => {
    pool = createPostgresPool(databaseUrl!, { max: 6 })
    await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
  })

  afterEach(async () => {
    for (const release of releases.splice(0).reverse()) {
      await release()
    }
  })

  afterAll(async () => {
    await pool?.end()
  })

  async function setupFixture() {
    const root = await mkdtemp(join(tmpdir(), 'hgw-browser-profiles-'))
    releases.push(() => rm(root, { recursive: true, force: true }))
    const slug = `browser-profiles-${randomUUID()}`
    const orgId = (await pool.query<{ id: string }>(
      `INSERT INTO harness.organizations(slug, display_name) VALUES($1, 'Browser Profiles Test') RETURNING id`,
      [slug],
    )).rows[0]!.id
    releases.push(() => removeFixtureOrganization(pool, orgId))

    await pool.query(`INSERT INTO harness.compute_nodes(organization_id, name) VALUES($1, 'node-alpha')`, [orgId])
    const ctx = await resolvePostgresRuntimeContext(pool, slug, 'node-alpha')
    const cfg = testConfig(root)
    const users = new PostgresUserService(ctx, cfg)
    const projects = new PostgresProjectService(ctx, cfg)

    const admin = await users.create({ username: 'admin', password: 'pw-12345678', role: 'admin' })
    const alice = await users.create({ username: 'alice', password: 'pw-12345678' })
    const bob = await users.create({ username: 'bob', password: 'pw-12345678' })
    const projectDir = join(root, 'ops-team')
    await mkdir(projectDir, { recursive: true })
    const project = await projects.create({ name: 'ops-team', path: projectDir, createdBy: admin.id })

    await projects.setMember(project.id, bob.id, 'rw')
    const uuidOf = async (table: 'users' | 'projects', publicId: number): Promise<string> =>
      (await pool.query<{ id: string }>(
        `SELECT id FROM harness.${table} WHERE organization_id = $1 AND public_id = $2`,
        [orgId, publicId],
      )).rows[0]!.id

    const adminUuid = await uuidOf('users', admin.id)
    const aliceUuid = await uuidOf('users', alice.id)
    const bobUuid = await uuidOf('users', bob.id)
    const projectUuid = await uuidOf('projects', project.id)

    const ensureRuntime = async (ownerKind: 'user' | 'project', ownerId: string): Promise<string> => {
      const existing = await pool.query<{ id: string }>(
        `SELECT id FROM harness.runtime_environments WHERE organization_id = $1 AND owner_kind = $2 AND owner_id = $3 AND retired_at IS NULL LIMIT 1`,
        [orgId, ownerKind, ownerId],
      )
      if (existing.rows[0] !== undefined) return existing.rows[0].id
      const id = randomUUID()
      await pool.query(
        `INSERT INTO harness.runtime_environments(id, organization_id, owner_kind, owner_id, node_id) VALUES($1, $2, $3, $4, $5)`,
        [id, orgId, ownerKind, ownerId, ctx.nodeId],
      )
      return id
    }
    const aliceRuntimeId = await ensureRuntime('user', aliceUuid)
    const projectRuntimeId = await ensureRuntime('project', projectUuid)

    const service = new BrowserProfileService(ctx, {
      hostMountAllowedRoots: [],
      hostMountForbiddenRoots: [root],
      hostPlatform: 'macOS',
      hostArch: 'arm',
    })

    return { ctx, service, adminUuid, aliceUuid, bobUuid, projectUuid, aliceRuntimeId, projectRuntimeId, root, admin, alice, bob, project, projects }
  }

  async function sharedFixture(nativeChrome?: string) {
    const fixture = await setupFixture()
    const { ctx, service, adminUuid, aliceUuid, bobUuid, projectUuid, aliceRuntimeId, projectRuntimeId, root, admin, project } = fixture
    const { nodeId, organizationId } = ctx
    const profile = await service.createProfile({
      nodeId, scope: 'system', ownerUserId: null, createdByUserId: adminUuid, sourceKind: 'managed', displayName: 'Shared',
      ...(nativeChrome && { engineKind: 'chromium_headed_vnc', disableDevtools: false, deniedUrlPatterns: [] }),
    })
    const id = profile.id
    const grant = await service.createGrant({ profileId: id, targetKind: 'user_runtime', targetUserId: aliceUuid, grantedByUserId: adminUuid, allowAgentUse: false })
    const projectGrant = await service.createGrant({ profileId: id, targetKind: 'project_runtime', targetProjectId: projectUuid, grantedByUserId: adminUuid })
    const a: BrowserSessionCaller = { organizationId, nodeId, runtimeId: aliceRuntimeId, runtimeKind: 'user', userId: aliceUuid, projectId: null, rootSessionId: 'session-a' }
    const b: BrowserSessionCaller = { organizationId, nodeId, runtimeId: projectRuntimeId, runtimeKind: 'project', userId: bobUuid, projectId: projectUuid, projectRole: 'rw', rootSessionId: 'session-b' }
    const controller = createBrowserProfileController({
      nodeId, service, enabled: true, hostMountAllowedRoots: [],
      createDaemon: callbacks => new ManagedBrowserDaemon({
        profilesRoot: root, chromeExecutablePath: nativeChrome ?? process.env.HGW_TEST_CHROME_PATH,
        ...(nativeChrome && { vncDisplayBackend: 'xvfb_native' }),
      }, callbacks),
      createBroker: (daemon, change) => new GatewayBrowserStreamBroker(service, daemon, change),
    })
    releases.push(() => controller.dispose())
    const adminRequest = (path: string, method = 'POST', body = '') => handleAdminBrowserProfiles(controller, ctx, {
      method, pathname: '/admin/api/browser-profiles/' + id + '/' + path, adminPublicUserId: admin.id, searchParams: new URLSearchParams(), body,
    })
    const request = async (caller: BrowserSessionCaller, userPublicId: number, profileId = id) => {
      const result = await handleAccountBrowserProfiles(controller, ctx, {
        method: 'POST', pathname: '/account/api/browser-profiles/' + profileId + '/lease/acquire',
        searchParams: new URLSearchParams(), body: JSON.stringify({ sessionId: caller.rootSessionId, controlOwner: 'human' }),
        runtimeId: caller.runtimeId, runtimeKind: caller.runtimeKind, userPublicId,
        ...(caller.runtimeKind === 'project' ? { projectRole: 'rw', projectPublicId: project.id } : {}),
      })
      return result?.body as { status: 'queued' } | (StreamSession & (
        { streamMode: 'screencast' } | { streamMode: 'vnc'; vncPassword: string; vncBackend: string }
      ))
    }
    const acquire = async (caller: BrowserSessionCaller) => {
      const result = await service.acquireSessionLease(id, caller)
      await controller.refreshLiveCache(id)
      if (result.status !== 'acquired') throw new Error('Expected to acquire lease')
      return result.lease
    }
    return { ...fixture, controller, adminRequest, request, grant, projectGrant, a, b, acquire, id, profile }
  }

  it('scopes temporary access to one active Runtime and root without granting a saved identity', async () => {
    const { ctx, service, a, b, alice, aliceUuid, adminUuid, id, project, projects, bob } = await sharedFixture()
    await expect(service.resolveProfileId('temporary', a, false)).rejects.toMatchObject({ code: 'browser-not-open' })
    const [first, again] = await Promise.all([service.resolveProfileId('temporary', a, true), service.resolveProfileId('temporary', a, true)])
    expect(first).toBe(again)
    const second = await service.resolveProfileId('temporary', { ...b, rootSessionId: a.rootSessionId }, true)
    expect(first).not.toBe(second)
    expect((await service.listAdminProfiles()).map(p => p.id)).toEqual([id])
    await expect(service.createGrant({ profileId: first, targetKind: 'user_runtime', targetUserId: aliceUuid,
      grantedByUserId: adminUuid })).rejects.toMatchObject({ status: 400 })
    await expect(service.acquireAdminMaintenanceLease(first, adminUuid)).rejects.toMatchObject({ status: 403 })
    await expect(service.acquireSessionLease(first, b, 'agent')).rejects.toMatchObject({ status: 403 })
    await expect(service.acquireSessionLease(first, { ...a, rootSessionId: 'another' })).rejects.toMatchObject({ status: 403 })
    await expect(service.acquireSessionLease(id, a, 'agent')).rejects.toMatchObject({ status: 403 })
    const mine = await service.createProfile({ nodeId: ctx.nodeId, scope: 'user', ownerUserId: aliceUuid,
      createdByUserId: aliceUuid, sourceKind: 'managed', displayName: 'Personal' })
    await projects.setMember(project.id, alice.id, 'rw')
    await expect(service.acquireSessionLease(mine.id, { ...b, userId: aliceUuid }, 'agent')).rejects.toMatchObject({ status: 403 })
    const login = await service.acquireSessionLease(id, b, 'agent')
    if (login.status !== 'acquired') throw new Error('Expected to hold saved browser')
    await expect(service.acquireSessionLease('default', b, 'agent')).rejects.toMatchObject({ code: 'browser-target-required' })
    await expect(service.resolveProfileId('default', b)).rejects.toMatchObject({ code: 'browser-target-required' })
    await service.releaseLease(id, { actorUserId: b.userId, holderKey: login.lease.holderKey, reason: 'finished' })
    const acquired = await service.acquireSessionLease('default', b, 'agent')
    if (acquired.status !== 'acquired') throw new Error('Temporary browser should be private to this root')
    const { profileId } = acquired.lease
    await expect(service.requireAgentLease(profileId, a)).rejects.toMatchObject({ status: 403 })
    expect((await service.getProfile(profileId))!.idleReleaseSeconds).toBe(300)
    await pool.query("UPDATE harness.browser_profile_leases SET last_activity_at=now()-interval '6 minutes' WHERE id=$1", [acquired.lease.id])
    expect(await service.expireIdleLeases(ctx.nodeId)).toContain(profileId)
    await service.acquireSessionLease('temporary', b, 'agent')
    await projects.removeMember(project.id, bob.id)
    await service.reconcileAccess(profileId)
    expect((await service.getProfile(profileId))!.activeLease).toBeNull()
    await expect(service.acquireSessionLease('temporary', b, 'agent')).rejects.toMatchObject({ status: 403 })
  })

  it.skipIf(!process.env.HGW_TEST_CHROME_PATH)('opens without a grant, respects manual takeover and discards site storage on release', async () => {
    const { controller, service, ctx, project, b, bob, root, id, adminUuid, projectGrant } = await sharedFixture()
    await service.revokeGrant(id, projectGrant.id, adminUuid)
    expect(await service.listAuthorizedForSession(b)).toEqual([])
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html')
      res.end(`<body><script>
        document.body.textContent = document.cookie + '/' + localStorage.getItem('value')
        document.cookie = 'sample=present; Max-Age=3600; Path=/'
        localStorage.setItem('value', 'stored')
      </script></body>`)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    releases.push(async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Loopback listener missing')
    const api = (op: string, input: object = {}) => handleRuntimeBrowserProfiles(controller, {
      req: { method: 'POST' }, url: new URL('http://runtime/internal/runtime/browser-profiles/default/' + op),
      body: JSON.stringify({ sessionId: b.rootSessionId, ...input }), context: ctx,
      subject: { organizationId: ctx.organizationId, projectInternalId: b.projectId!, generation: 1,
        target: { kind: 'project', id: project.id, runtimeId: b.runtimeId as RuntimeId } },
      authorizeExecution: async () => ({ primaryActorUserId: bob.id, actors: [{ userId: bob.id }], revision: '1', inputs: [], unverifiedHistory: false }),
    })
    const open = async () => (await api('action', { operation: { action: 'open', url: 'http://127.0.0.1:' + address.port } }) as { page: string }).page
    await expect(api('action', { operation: { action: 'snapshot' } })).rejects.toMatchObject({ code: 'browser-not-open' })
    expect(await open()).toContain('/null')
    expect(await open()).toContain('sample=present/stored')
    const handoff = await api('lease/handoff', { controlOwner: 'human' }) as { lease: { id: string } }
    await expect(open()).rejects.toMatchObject({ code: 'human-control-required' })
    await expect(api('lease/release')).rejects.toMatchObject({ status: 409 })
    await expect(api('lease/handoff', { controlOwner: 'agent' })).rejects.toMatchObject({ status: 403 })
    await handleAccountBrowserProfiles(controller, ctx, {
      method: 'POST', pathname: '/account/api/browser-profiles/temporary/lease/handoff',
      body: JSON.stringify({ sessionId: b.rootSessionId, leaseId: handoff.lease.id, controlOwner: 'agent' }),
      searchParams: new URLSearchParams(), runtimeId: b.runtimeId, runtimeKind: 'project',
      projectRole: 'rw', projectPublicId: project.id, userPublicId: bob.id,
    })
    expect(await open()).toContain('sample=present/stored')
    await api('lease/release')
    expect(await readdir(join(root, 'temporary'))).toEqual([])
    expect(await open()).toContain('/null')
    await api('lease/release')
    expect(await readdir(join(root, 'temporary'))).toEqual([])
  }, 60_000)

  it.skipIf(!process.env.HGW_TEST_CHROME_PATH)('shares a live Chrome view within a project session, preserves logins across handoff and clears them on reset', async () => {
    const { ctx, controller, service, admin, adminRequest, request, project, projects, id, a, b, alice, bob, grant } = await sharedFixture()
    await projects.setMember(project.id, alice.id, 'rw')
    const viewers: WebSocket[] = []
    const identities = new Map<string, number>()
    const observed = new Map<string, string>()
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/observed') {
        observed.set(url.searchParams.get('step')!, url.searchParams.get('state')!)
        res.end()
        return
      }
      res.setHeader('content-type', 'text/html')
      res.end(`<title>Shared test ${url.pathname}</title><body style="background:orange">Shared session
        <input aria-label="Batch"><select aria-label="Zone"><option>East</option><option>West</option></select>
        <button onclick="document.querySelector('output').textContent = document.querySelector('input').value + '/' + document.querySelector('select').value">Save</button>
        <button onclick="window.open('/popup','_blank')">Other tab</button>
        <output></output><span>${url.pathname === '/popup' ? 'Second tab' : 'Original tab'}</span><script>
        const step = location.pathname.slice(1)
        if (step === 'login') {
          document.cookie = 'qa=ok; Max-Age=3600; Path=/'
          localStorage.setItem('test', 'persist')
        }
        fetch('/observed?step=' + step + '&state=' + encodeURIComponent(document.cookie + '/' + localStorage.getItem('test')))
      </script>`)
    })
    server.on('upgrade', (req, socket, head) => {
      const ticket = new URL(req.url!, 'http://localhost').searchParams.get('ticket')!
      void controller.broker.acceptUpgrade(req, socket, head, ticket, identities.get(ticket)!).catch(() => socket.destroy())
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    releases.push(async () => {
      for (const ws of viewers) ws.terminate()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Loopback listener missing')
    const host = '127.0.0.1:' + address.port
    const attach = async (result: StreamSession, publicId: number) => {
      identities.set(result.streamTicket, publicId)
      const ws = new WebSocket('ws://' + host + result.wsPath)
      viewers.push(ws)
      const frames: string[] = []
      const tabs: string[] = []
      const controls: string[] = []
      const targets = new Map<string, string>()
      ws.on('message', data => {
        const msg = JSON.parse(data.toString())
        if (msg.type === 'frame') frames.push(msg.data)
        if (msg.type === 'control') controls.push(msg.controlOwner)
        if (msg.type === 'tabs') {
          targets.clear()
          for (const tab of msg.tabs) {
            tabs.push(tab.url)
            targets.set(tab.url, tab.targetId)
          }
        }
      })
      await once(ws, 'open', { signal: AbortSignal.timeout(5_000) })
      return { ws, frames, tabs, controls, targets }
    }
    const connect = async (caller: BrowserSessionCaller, publicId: number) => {
      const result = await request(caller, publicId)
      if (result.status !== 'acquired') throw new Error('Expected to join the active session')
      expect(new URL(result.wsPath, 'http://localhost').searchParams.get('dshRuntime')).toBe(caller.runtimeId)
      return attach(result, publicId)
    }
    const visit = async (ws: WebSocket, step: string, expected: string) => {
      ws.send(JSON.stringify({ type: 'navigate', url: 'http://' + host + '/' + step }))
      await vi.waitFor(() => expect(observed.get(step)).toBe(expected), { timeout: 5_000 })
    }
    const maintenance = (await adminRequest('maintenance-session'))?.body as StreamSession
    const route = new URL(maintenance.wsPath, 'http://localhost').searchParams
    expect(route.get('dshNode')).toBe(ctx.nodeId)
    expect(route.has('dshRuntime')).toBe(false)
    const login = await attach(maintenance, admin.id)
    await visit(login.ws, 'login', 'qa=ok/persist')
    expect((await service.getProfile(id))?.lastVerifiedLoginAt).toBeNull()
    expect(await request(b, bob.id)).toMatchObject({ status: 'queued', position: 1 })
    await adminRequest('maintenance-confirm', 'POST', JSON.stringify({ leaseId: maintenance.lease.id }))
    await vi.waitFor(() => expect(login.ws.readyState).toBe(WebSocket.CLOSED))
    expect((await service.getProfile(id))?.lastVerifiedLoginAt).toBeTruthy()

    const first = await connect(b, bob.id)
    await visit(first.ws, 'team', 'qa=ok/persist')
    await vi.waitFor(() => expect(first.frames.length).toBeGreaterThan(0))
    const colleague = await connect(b, alice.id)
    for (const viewer of [first, colleague]) {
      await vi.waitFor(() => {
        expect(viewer.frames.length).toBeGreaterThan(0)
        expect(viewer.tabs).toContain('http://' + host + '/team')
        expect(viewer.tabs).not.toContain('http://' + host + '/login')
      }, { timeout: 5_000 })
    }
    const api = (op: string, input: object = {}) => handleRuntimeBrowserProfiles(controller, {
      req: { method: 'POST' }, url: new URL('http://runtime/internal/runtime/browser-profiles/' + id + '/' + op),
      body: JSON.stringify({ sessionId: b.rootSessionId, ...input }), context: ctx,
      subject: { organizationId: ctx.organizationId, projectInternalId: b.projectId!, generation: 1,
        target: { kind: 'project', id: project.id, runtimeId: b.runtimeId as RuntimeId } },
      authorizeExecution: async () => ({ primaryActorUserId: bob.id, actors: [{ userId: bob.id }], revision: '1', inputs: [], unverifiedHistory: false }),
    })
    const human = (controlOwner: 'agent' | 'human', leaseId: string) => handleAccountBrowserProfiles(controller, ctx, {
      method: 'POST', pathname: '/account/api/browser-profiles/' + id + '/lease/handoff',
      body: JSON.stringify({ sessionId: b.rootSessionId, leaseId, controlOwner }),
      searchParams: new URLSearchParams(), runtimeId: b.runtimeId, runtimeKind: 'project',
      projectRole: 'rw', projectPublicId: project.id, userPublicId: alice.id,
    })
    const leaseId = (await service.getProfile(id))!.activeLease!.id
    const snapshot = () => api('action', { operation: { action: 'snapshot' } })
    await expect(api('lease/acquire')).rejects.toMatchObject({ status: 409 })
    await human('agent', leaseId)
    const runtime = await api('lease/acquire') as { lease: { id: string } }
    expect(runtime).not.toHaveProperty('cdpWsEndpoint')
    await expect(snapshot()).resolves.toMatchObject({ page: expect.stringContaining('Shared session') })
    await expect(api('action', { operation: { action: 'click', ref: 'body', session: 'other' } })).rejects.toMatchObject({ status: 400 })
    const act = async (operation: object) => (await api('action', { operation }) as { page: string }).page
    const page = await act({ action: 'open', url: 'http://' + host + '/form' })
    const field = /textbox "Batch".*?ref=(e[0-9]+)/u.exec(page)?.[1]
    const choice = /combobox "Zone".*?ref=(e[0-9]+)/u.exec(page)?.[1]
    const save = /button "Save".*?ref=(e[0-9]+)/u.exec(page)?.[1]
    expect(field && choice && save).toBeTruthy()
    await act({ action: 'fill', ref: field, text: 'T-347' })
    await act({ action: 'press', text: 'Tab' })
    await act({ action: 'select', ref: choice, text: 'West' })
    await act({ action: 'click', ref: save })
    const form = await act({ action: 'snapshot' })
    expect(form).toContain('T-347/West')
    const popup = /button "Other tab".*?ref=(e[0-9]+)/u.exec(form)?.[1]
    expect(popup).toBeTruthy()
    const original = first.targets.get('http://' + host + '/form')
    expect(original).toBeTruthy()
    await act({ action: 'click', ref: popup })
    const otherUrl = 'http://' + host + '/popup'
    await vi.waitFor(() => expect(first.targets.has(otherUrl)).toBe(true), { timeout: 5000 })
    const readTab = (targetId: string) => api('action', { operation: { action: 'snapshot' }, view: { leaseId, targetId } })
    await expect(readTab(original!)).resolves.toMatchObject({ page: expect.stringContaining('T-347/West') })
    const popupTarget = first.targets.get(otherUrl)!
    await expect(readTab(popupTarget)).rejects.toMatchObject({ code: 'tab-changed' })
    const only = { leaseId, targetId: original! }
    for (const operation of [
      { action: 'tabs' }, { action: 'new_tab' }, { action: 'new_window' }, { action: 'open', url: otherUrl },
      { action: 'switch_tab', tabId: 't2' }, { action: 'close_tab', tabId: 't2' },
    ]) {
      await expect(api('action', { operation, view: only, scope: 'page' })).rejects.toMatchObject({ code: 'page-only' })
    }
    await expect(api('action', { operation: { action: 'tabs' }, view: only })).rejects.toMatchObject({ code: 'page-only' })
    await expect(api('action', { operation: { action: 'switch_tab', tabId: popupTarget } })).rejects.toMatchObject({ status: 400 })
    const tabs = await act({ action: 'tabs' })
    const firstTab = /^\* (t\d+) W1/mu.exec(tabs)?.[1]
    const secondTab = /^(t\d+) W1/mu.exec(tabs)?.[1]
    expect(firstTab && secondTab).toBeTruthy()
    await expect(api('action', { scope: 'browser', view: only, operation: { action: 'switch_tab', tabId: secondTab } }))
      .resolves.toMatchObject({ page: expect.stringContaining('Second tab'), view: { leaseId, targetId: popupTarget } })
    const third = await act({ action: 'new_tab', url: 'http://' + host + '/third' })
    const thirdId = /^\[(t\d+) W1/u.exec(third)?.[1]
    expect(thirdId).toBeTruthy()
    const batch = /textbox "Batch".*?ref=(e[0-9]+)/u.exec(third)?.[1]
    await act({ action: 'fill', ref: batch, text: 'T-347' })
    const fourth = await act({ action: 'new_window', url: 'http://' + host + '/fourth' })
    const fourthId = /^\[(t\d+) W2/u.exec(fourth)?.[1]
    expect(fourthId).toBeTruthy()
    expect(await act({ action: 'tabs' })).toContain('Shared test /fourth')
    await act({ action: 'press', text: 'End' })
    await act({ action: 'press', text: 'Home' })
    await expect(act({ action: 'press', text: 'Control+t' })).rejects.toMatchObject({ status: 400 })
    expect(await act({ action: 'switch_tab', tabId: thirdId })).toContain('T-347')
    await act({ action: 'close_tab', tabId: fourthId })
    await expect(act({ action: 'switch_tab', tabId: fourthId })).rejects.toMatchObject({ code: 'tab-changed' })
    expect(await act({ action: 'switch_tab', tabId: firstTab })).toContain('T-347/West')
    const view = { leaseId, targetId: 'F'.repeat(32) }
    const read = { action: 'snapshot' }
    await expect(api('action', { operation: read, view })).rejects.toMatchObject({ code: 'tab-changed' })
    await expect(api('action', { operation: read, view: { ...view, leaseId: randomUUID() } })).rejects.toMatchObject({ code: 'lease-changed' })
    await human('human', leaseId)
    await expect(api('lease/status', { leaseId })).resolves.toMatchObject({ lease: { id: leaseId, controlOwner: 'human' } })
    await expect(api('lease/status', { leaseId: randomUUID() })).rejects.toMatchObject({ code: 'lease-changed' })
    await expect(api('lease/acquire')).rejects.toMatchObject({ status: 409 })
    await expect(api('lease/handoff', { controlOwner: 'agent' })).rejects.toMatchObject({ status: 403 })
    await expect(api('lease/release')).rejects.toMatchObject({ status: 409 })
    await expect(snapshot()).resolves.toEqual({ pausedLeaseId: leaseId })
    await vi.waitFor(() => {
      expect(first.controls).toEqual(['agent', 'human'])
      expect(colleague.controls).toEqual(first.controls)
    })
    await human('agent', leaseId)
    await expect(act({ action: 'click', ref: save })).rejects.toMatchObject({ code: 'browser-snapshot-required' })
    await expect(snapshot()).resolves.toMatchObject({ page: expect.stringContaining('Shared session') })
    await api('lease/handoff', { controlOwner: 'human', reason: 'Confirm the account' })
    await expect(snapshot()).resolves.toEqual({ pausedLeaseId: leaseId })
    const anotherRoot = { ...b, rootSessionId: 'other-project-session' }
    expect(await request(anotherRoot, bob.id)).toMatchObject({ status: 'queued', position: 1 })
    expect(await request(a, alice.id)).toMatchObject({ status: 'queued', position: 2 })
    await handleAccountBrowserProfiles(controller, ctx, {
      method: 'POST', pathname: '/account/api/browser-profiles/' + id + '/lease/release',
      body: JSON.stringify({ sessionId: b.rootSessionId, leaseId: runtime.lease.id }),
      searchParams: new URLSearchParams(), runtimeId: b.runtimeId, runtimeKind: 'project',
      projectRole: 'rw', projectPublicId: project.id, userPublicId: bob.id,
    })
    await vi.waitFor(() => expect([first.ws.readyState, colleague.ws.readyState]).toEqual([WebSocket.CLOSED, WebSocket.CLOSED]))
    const counts = [first.frames.length, colleague.frames.length]
    const second = await connect(anotherRoot, bob.id)
    await visit(second.ws, 'other-root', 'qa=ok/persist')
    expect(await request(a, alice.id)).toMatchObject({ status: 'queued', position: 1 })
    await adminRequest('force-release')
    await vi.waitFor(() => expect(second.ws.readyState).toBe(WebSocket.CLOSED))
    const next = await connect(a, alice.id)
    await visit(next.ws, 'handoff', 'qa=ok/persist')
    expect([first.frames.length, colleague.frames.length]).toEqual(counts)
    await adminRequest('reset')
    await vi.waitFor(() => expect(next.ws.readyState).toBe(WebSocket.CLOSED))
    const clean = await connect(a, alice.id)
    await visit(clean.ws, 'clean', '/null')
    expect(await api('lease/acquire')).toMatchObject({ status: 'queued', position: 1 })
    await adminRequest('grants/' + grant.id, 'DELETE')
    await vi.waitFor(() => expect(clean.ws.readyState).toBe(WebSocket.CLOSED))
    expect(controller.daemon.hasBrowser(id)).toBe(false)
    expect(await act({ action: 'open', url: 'http://' + host + '/unattended' })).toContain('Shared session')
    await api('lease/release')
  }, 60_000)

  const xvfbChrome = process.env.HGW_TEST_XVFB_CHROME_PATH
  it.skipIf(!xvfbChrome)('shares one private Linux Xvfb desktop per session and isolates another identity', async () => {
    const { startXvfbViewers } = await import('./fixtures/browser-xvfb-viewers.ts')
    const { ctx, root, controller, service, a, b, alice, bob, adminUuid, aliceUuid, projects, project, id, grant, adminRequest, request } = await sharedFixture(xvfbChrome)
    await projects.setMember(project.id, alice.id, 'rw')
    const clients = await startXvfbViewers(root, xvfbChrome!, controller.broker)
    releases.push(clients.close)
    const separate = await service.createProfile({
      nodeId: ctx.nodeId, scope: 'system', ownerUserId: null, createdByUserId: adminUuid, sourceKind: 'managed',
      displayName: 'Independent', engineKind: 'chromium_headed_vnc', disableDevtools: false, deniedUrlPatterns: [],
    })
    await service.createGrant({ profileId: separate.id, targetKind: 'user_runtime', targetUserId: aliceUuid, grantedByUserId: adminUuid })
    const open = async (profileId: string, caller: BrowserSessionCaller) => {
      const result = await service.acquireSessionLease(profileId, caller)
      expect(result.status).toBe('acquired')
      await controller.refreshLiveCache(profileId)
      const profile = await service.getProfile(profileId)
      const fingerprint = await service.getRawFingerprintForLaunch(profileId)
      const desktop = await controller.daemon.ensureVncRunning(profile!, fingerprint!, clients.url)
      expect(desktop.backend).toBe('xvfb_native')
      return desktop
    }
    const watch = async (profileId: string, caller: BrowserSessionCaller, publicId: number) => {
      const result = await request(caller, publicId, profileId)
      if (result.status !== 'acquired' || result.streamMode !== 'vnc') throw new Error('Expected to join the active VNC session')
      expect(result.vncBackend).toBe('xvfb_native')
      return clients.connect(result, publicId)
    }
    const [main, separateDesktop] = await Promise.all([open(id, b), open(separate.id, a)])
    expect(main.vncPort).not.toBe(separateDesktop.vncPort)
    expect(main.vncPassword === separateDesktop.vncPassword).toBe(false)
    const owner = await watch(id, b, bob.id)
    const colleague = await watch(id, b, alice.id)
    const independent = await watch(separate.id, a, alice.id)
    await Promise.all([owner.expectScreen('red'), colleague.expectScreen('red'), independent.expectScreen('red')])
    await colleague.signIn()
    await Promise.all([owner.expectScreen('lime'), colleague.expectScreen('lime'), independent.expectScreen('red')])
    const queued = await request(a, alice.id)
    expect(queued.status).toBe('queued')
    expect(queued).not.toHaveProperty('streamTicket')
    expect(queued).not.toHaveProperty('vncPassword')
    await projects.removeMember(project.id, alice.id)
    await controller.recheckAccess()
    await colleague.disconnected()
    await owner.expectScreen('lime')
    await adminRequest('force-release')
    await owner.disconnected()
    await open(id, a)
    const next = await watch(id, a, alice.id)
    await next.expectScreen('lime')
    await adminRequest('grants/' + grant.id, 'DELETE')
    await next.disconnected()
    await independent.expectScreen('red')
    await independent.signIn()
    await independent.expectScreen('lime')
  }, 100_000)

  it.each([false, true])('confirms uncontested control and rejects a superseded handoff with takeover=%s', async (takeover) => {
    const { ctx, service, controller, project, bob, b, id } = await sharedFixture()
    const result = await service.acquireSessionLease(id, b, 'human')
    if (result.status !== 'acquired') throw new Error('Expected to acquire lease')
    const lease = result.lease
    await controller.refreshLiveCache(id)
    const published = { profileId: id, leaseId: lease.id, fencing: lease.fencing }
    expect(controller.daemon.ownsLease(published, 'human')).toBe(true)
    const handoff = (controlOwner: 'human' | 'agent', gateway = controller) => handleAccountBrowserProfiles(gateway, ctx, {
      method: 'POST', pathname: '/account/api/browser-profiles/' + id + '/lease/handoff',
      body: JSON.stringify({ sessionId: b.rootSessionId, leaseId: lease.id, controlOwner }),
      searchParams: new URLSearchParams(), runtimeId: b.runtimeId, runtimeKind: 'project',
      projectRole: 'rw', projectPublicId: project.id, userPublicId: bob.id,
    })
    // The second window commits between the first COMMIT and its cache refresh.
    const owners: string[] = []
    const response = handoff('agent', {
      ...controller,
      async refreshLiveCache(profileId) {
        const owner = (await service.getProfile(profileId))?.activeLease?.controlOwner
        expect(owner).toBe(owners.length === 0 ? 'agent' : 'human')
        if (owner) owners.push(owner)
        if (takeover && owners.length === 1) await expect(handoff('human')).resolves.toMatchObject({ status: 200 })
        await controller.refreshLiveCache(profileId)
      },
    })
    if (takeover) {
      await expect(response).rejects.toMatchObject({ status: 409, code: 'lease-changed' })
    } else {
      await expect(response).resolves.toMatchObject({ status: 200, body: { lease: { id: lease.id, controlOwner: 'agent' } } })
    }
    expect(owners).toEqual(takeover ? ['agent', 'human'] : ['agent'])
    const owner = takeover ? 'human' : 'agent'
    expect(controller.daemon.ownsLease(published, owner)).toBe(true)
    expect((await service.getProfile(id))?.activeLease).toMatchObject({ id: lease.id, controlOwner: owner })
  })

  it('rejects a takeover committed after the viewer check began but before handoff confirmation', async () => {
    const { ctx, service, controller, project, bob, b, acquire, id } = await sharedFixture()
    const lease = await acquire(b)
    const recheck = controller.broker.recheckViewers.bind(controller.broker)
    const during = vi.spyOn(controller.broker, 'recheckViewers').mockImplementationOnce(async profileId => {
      expect((await service.getProfile(profileId))?.activeLease?.controlOwner).toBe('agent')
      await service.handoffLease(id, lease.holderKey, b.userId, 'human', 'Manual takeover', lease.id)
      await recheck(profileId)
    })
    const warnings = vi.spyOn(console, 'warn')
    try {
      await expect(handleAccountBrowserProfiles(controller, ctx, {
        method: 'POST', pathname: '/account/api/browser-profiles/' + id + '/lease/handoff',
        body: JSON.stringify({ sessionId: b.rootSessionId, leaseId: lease.id, controlOwner: 'agent' }),
        searchParams: new URLSearchParams(), runtimeId: b.runtimeId, runtimeKind: 'project',
        projectRole: 'rw', projectPublicId: project.id, userPublicId: bob.id,
      })).rejects.toMatchObject({ status: 409, code: 'lease-changed' })
      expect(during).toHaveBeenCalledWith(id)
      expect(warnings.mock.calls.some(([label]) => label === '[browser-profiles] viewer refresh failed after handoff conflict')).toBe(false)
      expect(controller.daemon.viewerControl({ profileId: id, leaseId: lease.id, fencing: lease.fencing }))
        .toEqual({ controlOwner: 'human', handoffReason: 'Manual takeover' })
    } finally {
      warnings.mockRestore()
      during.mockRestore()
    }
  })

  it('keeps a confirmed handoff conflict if the recovery read loses its database connection', async () => {
    const { ctx, service, controller, project, bob, b, acquire, id } = await sharedFixture()
    const lease = await acquire(b)
    const dedicated = createPostgresPool(databaseUrl!, { max: 2 })
    let refreshes = 0
    const warnings = vi.spyOn(console, 'warn')
    ctx.pool = dedicated
    try {
      await expect(handleAccountBrowserProfiles({
        ...controller,
        async refreshLiveCache(profileId) {
          refreshes++
          if (refreshes === 1) {
            await controller.refreshLiveCache(profileId)
            await service.handoffLease(id, lease.holderKey, b.userId, 'human', 'Manual takeover', lease.id)
          } else {
            await dedicated.end()
            await controller.refreshLiveCache(profileId)
          }
        },
      }, ctx, {
        method: 'POST', pathname: '/account/api/browser-profiles/' + id + '/lease/handoff',
        body: JSON.stringify({ sessionId: b.rootSessionId, leaseId: lease.id, controlOwner: 'agent' }),
        searchParams: new URLSearchParams(), runtimeId: b.runtimeId, runtimeKind: 'project',
        projectRole: 'rw', projectPublicId: project.id, userPublicId: bob.id,
      })).rejects.toMatchObject({ status: 409, code: 'lease-changed', cause: expect.any(Error) })
      expect(refreshes).toBe(2)
      const event = '[browser-profiles] viewer refresh failed after handoff conflict'
      expect(warnings.mock.calls.filter(([label]) => label === event)).toEqual([[event]])
      expect(controller.daemon.viewerControl({ profileId: id, leaseId: lease.id, fencing: lease.fencing })).toBeUndefined()
    } finally {
      warnings.mockRestore()
      ctx.pool = pool
      if (refreshes < 2) await dedicated.end()
    }
    expect((await service.getProfile(id))?.activeLease?.controlOwner).toBe('human')
  })

  it('owns the published control state after the initial profile read and before viewer registration', async () => {
    const { service, controller, b, id } = await sharedFixture()
    const result = await service.acquireSessionLease(id, b, 'agent')
    if (result.status !== 'acquired') throw new Error('Expected to acquire lease')
    const lease = result.lease
    await controller.refreshLiveCache(id)
    const ticket = { profileId: id, leaseId: lease.id, fencing: lease.fencing }
    const before = await service.getProfile(id)
    expect(before?.activeLease?.controlOwner).toBe('agent')
    await service.handoffLease(id, lease.holderKey, b.userId, 'human', 'Manual takeover', lease.id)
    await controller.refreshLiveCache(id)
    expect(controller.daemon.viewerControl(ticket)).toEqual({ controlOwner: 'human', handoffReason: 'Manual takeover' })
    expect(controller.daemon.viewerControl({ ...ticket, fencing: ticket.fencing + 1 })).toBeUndefined()
    expect(controller.daemon.viewerControl({ ...ticket, leaseId: randomUUID() })).toBeUndefined()
    await service.releaseLease(id, { holderKey: lease.holderKey, actorUserId: b.userId, reason: 'done' })
    await controller.refreshLiveCache(id)
    expect(controller.daemon.viewerControl(ticket)).toBeUndefined()
  })

  it('distinguishes a new manual wait from the same chat joining it through a tool', async () => {
    const { service, a, b, acquire, id } = await sharedFixture()
    const first = await acquire(a)
    const manual = await service.acquireSessionLease(id, b, 'human')
    if (manual.status !== 'queued') throw new Error('Expected a manual ticket')
    expect(manual).toMatchObject({ reused: false, requestedControl: 'human', position: 1 })
    expect(await service.acquireSessionLease(id, b, 'agent')).toMatchObject({
      status: 'queued', reused: true, requestedControl: 'human', queueId: manual.queueId, position: 1,
    })
    const { promotedLease } = await service.releaseLease(id, { holderKey: first.holderKey, actorUserId: a.userId, reason: 'done' })
    expect(promotedLease?.controlOwner).toBe('human')
    await expect(service.requireAgentLease(id, b)).rejects.toMatchObject({ status: 409 })
  })

  it('retains the first queue request, rechecks control and waits for explicit user return', async () => {
    const { ctx, service, a, b, acquire, id } = await sharedFixture()
    const first = await acquire(a)
    expect(await service.acquireSessionLease(id, b, 'agent')).toMatchObject({ status: 'queued', position: 1 })
    expect(await service.acquireSessionLease(id, b, 'human')).toMatchObject({ status: 'queued', position: 1, requestedControl: 'agent' })
    const { promotedLease } = await service.releaseLease(id, { holderKey: first.holderKey, actorUserId: a.userId, reason: 'done' })
    expect(promotedLease?.controlOwner).toBe('agent')
    const lease = await service.requireAgentLease(id, b)
    await expect(service.requireAgentLease(id, { ...b, rootSessionId: 'other' })).rejects.toMatchObject({ status: 409 })
    await service.handoffLease(id, lease.holderKey, b.userId, 'human')
    await pool.query("UPDATE harness.browser_profile_leases SET last_activity_at = now() - interval '2 days' WHERE id = $1", [lease.id])
    expect(await service.expireIdleLeases(ctx.nodeId)).toEqual([])
    await expect(service.acquireSessionLease(id, b, 'agent')).rejects.toMatchObject({ status: 409 })
    await expect(service.releaseLease(id, { holderKey: lease.holderKey, actorUserId: b.userId, reason: 'retry', agentOnly: true }))
      .rejects.toMatchObject({ status: 409 })
    await service.handoffLease(id, lease.holderKey, b.userId, 'agent', undefined, lease.id)
    expect((await service.requireAgentLease(id, b)).id).toBe(lease.id)
  })

  it('disconnects old viewers and retires the browser before a queued session takes over', async () => {
    const { controller, adminRequest, service, a, b, acquire, id } = await sharedFixture()
    const first = await acquire(a)
    const disconnect = vi.spyOn(controller.broker, 'disconnectProfile')
    const stop = vi.spyOn(controller.daemon, 'stopProfile')
    await service.acquireSessionLease(id, b)
    await adminRequest('force-release')
    expect((await service.getProfile(id))?.activeLease?.fencing).toBeGreaterThan(first.fencing)
    expect(disconnect).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledWith(id)
  })

  it('gives only the waiting session a reference to its agent queue entry', async () => {
    const { service, a, b, acquire, id } = await sharedFixture()
    await acquire(a)
    const wait = await service.acquireSessionLease(id, b, 'agent')
    if (wait.status !== 'queued') throw new Error('Expected to queue')
    const visible = async (caller: typeof b) => (await service.listAuthorizedForSession(caller)).find(item => item.id === id)
    expect(await visible(b)).toMatchObject({ callerAgentQueueId: wait.queueId, callerQueuePosition: 1 })
    expect((await visible(a))?.callerAgentQueueId).toBeUndefined()
  })

  it('binds delayed cancellation, release, heartbeat and control changes to the displayed generation', async () => {
    const { service, a, b, acquire, id } = await sharedFixture()
    await acquire(a)
    const waiting = await service.acquireSessionLease(id, b)
    if (waiting.status !== 'queued') throw new Error('Expected to queue')
    await service.releaseLease(id, { force: true, actorUserId: a.userId, reason: 'handoff' })
    const first = await acquire(b)
    expect(await service.cancelQueue(id, first.holderKey, waiting.queueId)).toBe(false)
    expect(await service.promotedLeaseId(id, first.holderKey, waiting.queueId)).toBe(first.id)
    await expect(service.acquireSessionLease(id, b, 'human', { queueId: waiting.queueId })).resolves.toMatchObject({ status: 'acquired', reused: true })
    await service.releaseLease(id, { holderKey: first.holderKey, actorUserId: b.userId, reason: 'done' })
    const second = await acquire(b)
    expect(await service.promotedLeaseId(id, first.holderKey, waiting.queueId)).toBeUndefined()
    await expect(service.acquireSessionLease(id, b, 'human', { queueId: waiting.queueId })).rejects.toMatchObject({ code: 'wait-ended' })
    expect(await service.heartbeatLease(id, first.holderKey, true, { ...first, leaseId: first.id })).toBeNull()
    await expect(service.handoffLease(id, first.holderKey, b.userId, 'agent', undefined, first.id)).rejects.toMatchObject({ status: 409 })
    const stale = await service.releaseLease(id, { holderKey: first.holderKey, actorUserId: b.userId, expectedId: first.id, reason: 'delayed' })
    expect(stale.releasedLeaseId).toBeNull()
    expect((await service.getProfile(id))?.activeLease?.id).toBe(second.id)
  })

  it('retracts a revoked grant from active connections and queued promotions', async () => {
    const { controller, adminRequest, service, a, b, acquire, grant, projectGrant, id } = await sharedFixture()
    const first = await acquire(a)
    const disconnect = vi.spyOn(controller.broker, 'disconnectProfile')
    await service.acquireSessionLease(id, b)
    await adminRequest('grants/' + projectGrant.id, 'DELETE')
    expect(await service.listQueue(id)).toHaveLength(0)
    expect(disconnect).not.toHaveBeenCalled()
    await adminRequest('grants/' + grant.id, 'DELETE')
    expect(await service.heartbeatLease(id, first.holderKey)).toBeNull()
    expect((await service.getProfile(id))?.activeLease).toBeNull()
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('refuses to delete data from a mounted Chrome directory', async () => {
    const { controller, profile, root } = await sharedFixture()
    const dir = join(root, 'Default')
    await mkdir(dir)
    const names = ['Cookies', 'Login Data', 'Preferences', 'Web Data']
    for (const name of names) await writeFile(join(dir, name), 'fixture')
    await expect(controller.daemon.resetProfileSessionData({
      ...profile, sourceKind: 'mounted_host_profile', hostUserDataDir: root,
    })).rejects.toMatchObject({ status: 409 })
    expect((await readdir(dir)).sort()).toEqual(names)
  })

  it('keeps collaborators in the same root session together while checking each viewer identity', async () => {
    const { service, controller, a, b, alice, aliceUuid, bob, projects, project, acquire, id } = await sharedFixture()
    await projects.setMember(project.id, alice.id, 'rw')
    const first = await acquire(b)
    const disconnect = vi.spyOn(controller.broker, 'disconnectProfile')
    const second = await acquire({ ...b, userId: aliceUuid })
    expect(second.id).toBe(first.id)
    expect(disconnect).not.toHaveBeenCalled()
    const ticket = { profileId: id, leaseId: first.id, fencing: first.fencing, actorUserId: aliceUuid, holderKind: first.holderKind }
    expect(await service.authorizeViewer(ticket, alice.id)).toBe(true)
    expect(await service.authorizeViewer(ticket, bob.id)).toBe(false)
    await projects.removeMember(project.id, alice.id)
    expect(await service.authorizeViewer(ticket, alice.id)).toBe(false)
    expect(await service.acquireSessionLease(id, a)).toMatchObject({ status: 'queued' })
  })

  it('keeps human-only grants in human control and denies expired renewals', async () => {
    const { service, a, acquire, id, grant, controller } = await sharedFixture()
    const first = await acquire(a)
    await expect(service.handoffLease(id, first.holderKey, a.userId, 'agent')).rejects.toMatchObject({ status: 403 })
    expect((await service.getProfile(id))?.activeLease?.controlOwner).toBe('human')
    await pool.query(`UPDATE harness.browser_profile_grants SET created_at = now() - interval '2 hours',
      expires_at = now() - interval '1 hour' WHERE id = $1`, [grant.id])
    await controller.recheckAccess()
    expect(await service.heartbeatLease(id, first.holderKey)).toBeNull()
  })

  it('disconnects on grant expiry without waiting for input or an idle sweep', async () => {
    const { service, a, b, acquire, id, grant, controller } = await sharedFixture()
    await acquire(a)
    expect(await service.acquireSessionLease(id, b)).toMatchObject({ status: 'queued' })
    const disconnect = vi.spyOn(controller.broker, 'disconnectProfile')
    await pool.query(`UPDATE harness.browser_profile_grants SET expires_at = clock_timestamp() + interval '500 milliseconds'
      WHERE id = $1`, [grant.id])
    await controller.refreshLiveCache(id)
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalledWith(id, 'lease-changed'), { timeout: 5_000 })
    expect((await service.getProfile(id))?.activeLease?.rootSessionId).toBe(b.rootSessionId)
  })

  it('withdraws access when a live root is shared for external input and preserves read-only collaboration', async () => {
    const { ctx, service, a, b, id, acquire, admin, alice, bob, controller } = await sharedFixture()
    const shares = new PostgresSessionShareService(ctx)
    await shares.updatePolicy(admin.id, { enabled: true, allowPersonalShares: true, allowRwShares: true })
    await pool.query(`INSERT INTO harness.computer_use_permissions(organization_id, node_id, user_id, enabled)
      VALUES ($1, $2, $3, true) ON CONFLICT (organization_id, node_id, user_id) DO UPDATE SET enabled = true`,
    [ctx.organizationId, ctx.nodeId, a.userId])
    const share = (mode: 'ro' | 'rw') => shares.createShare(alice, {
      runtimeId: a.runtimeId as RuntimeId, runtimeKind: 'user', sessionId: a.rootSessionId,
      mode, ttlSeconds: 600, audience: 'user', targetUserId: bob.id,
    })
    const first = await acquire(a)
    await share('ro')
    await controller.recheckAccess()
    expect((await service.getProfile(id))?.activeLease?.id).toBe(first.id)
    expect(await service.acquireSessionLease(id, b)).toMatchObject({ status: 'queued' })
    await share('rw')
    const invalidation = await pool.query(`SELECT 1 FROM harness.outbox WHERE organization_id = $1
      AND topic = 'access.invalidate' AND payload->'subjects' @> $2::jsonb`,
    [ctx.organizationId, JSON.stringify([{ browserProfileId: id }])])
    expect(invalidation.rowCount).toBeGreaterThan(0)
    await controller.invalidateProfile(id)
    expect((await service.getProfile(id))?.activeLease?.rootSessionId).toBe(b.rootSessionId)
    await expect(service.acquireSessionLease(id, a)).rejects.toMatchObject({ status: 403 })
  })

  it('rejects maintenance conflicts without queuing or disconnecting the current session', async () => {
    const { service, a, acquire, id, controller, adminRequest } = await sharedFixture()
    const first = await acquire(a)
    const disconnect = vi.spyOn(controller.broker, 'disconnectProfile')
    for (const op of ['maintenance-session', 'maintenance-restart']) {
      await expect(adminRequest(op)).rejects.toMatchObject({ status: 409 })
    }
    expect(await service.listQueue(id)).toHaveLength(0)
    expect(disconnect).not.toHaveBeenCalled()
    expect((await service.getProfile(id))?.activeLease?.id).toBe(first.id)
  })

  it('fences admission and waits until reset completes before promoting the queue', async () => {
    const { service, a, b, acquire, id, controller, adminRequest } = await sharedFixture()
    await acquire(a)
    await service.acquireSessionLease(id, b)
    vi.spyOn(controller.daemon, 'resetProfileSessionData').mockImplementation(async () => {
      expect(await service.getProfile(id)).toMatchObject({ status: 'resetting', activeLease: null })
      await expect(service.acquireSessionLease(id, a)).rejects.toMatchObject({ status: 403, code: 'browser-profile-forbidden' })
    })
    await adminRequest('reset')
    expect(await service.getProfile(id)).toMatchObject({ status: 'active', activeLease: { actorUserId: b.userId } })
  })

  it('does not expire a successor or a lease that resumed after the scan', async () => {
    const { service, a, b, acquire, id, ctx } = await sharedFixture()
    const first = await acquire(a)
    await service.acquireSessionLease(id, b)
    const age = () => pool.query(`UPDATE harness.browser_profile_leases SET last_activity_at = now() - interval '2 hours' WHERE id = $1`, [first.id])
    const release = service.releaseLease.bind(service)
    await age()
    const spy = vi.spyOn(service, 'releaseLease').mockImplementationOnce(async (pid, options) => {
      await service.heartbeatLease(id, first.holderKey)
      return release(pid, options)
    })
    expect(await service.expireIdleLeases(ctx.nodeId)).toEqual([])
    await age()
    spy.mockImplementationOnce(async (pid, options) => {
      await release(pid, { holderKey: first.holderKey, actorUserId: a.userId, reason: 'done' })
      return release(pid, options)
    })
    expect(await service.expireIdleLeases(ctx.nodeId)).toEqual([])
    expect((await service.getProfile(id))?.activeLease?.actorUserId).toBe(b.userId)
  })

  it('rolls back a failed new launch, keeps reused leases, and requires explicit verification', async () => {
    const { controller, service, id, adminRequest, adminUuid } = await sharedFixture()
    vi.spyOn(controller.daemon, 'ensureRunning').mockRejectedValue(new Error('engine unavailable'))
    await expect(adminRequest('maintenance-session')).rejects.toThrow('engine unavailable')
    expect(await service.getProfile(id)).toMatchObject({ activeLease: null, lastVerifiedLoginAt: null })
    const result = await service.acquireAdminMaintenanceLease(id, adminUuid)
    if (result.status !== 'acquired') throw new Error('maintenance required')
    await expect(adminRequest('maintenance-session')).rejects.toThrow('engine unavailable')
    expect((await service.getProfile(id))?.activeLease?.id).toBe(result.lease.id)
    await service.markVerifiedLogin(id, adminUuid, result.lease.id)
    expect((await service.getProfile(id))?.lastVerifiedLoginAt).toBeTruthy()
    await adminRequest('reset')
    expect((await service.getProfile(id))?.lastVerifiedLoginAt).toBeNull()
  })

  it('releases a newly promoted session when its first launch fails', async () => {
    const { ctx, service, a, b, alice, id, acquire, controller } = await sharedFixture()
    await acquire(b)
    expect(await service.acquireSessionLease(id, a)).toMatchObject({ status: 'queued' })
    await service.releaseLease(id, { force: true, actorUserId: b.userId, reason: 'handoff' })
    vi.spyOn(controller.daemon, 'ensureRunning').mockRejectedValue(new Error('engine unavailable'))
    await expect(handleAccountBrowserProfiles(controller, ctx, {
      method: 'POST', pathname: '/account/api/browser-profiles/' + id + '/lease/acquire', searchParams: new URLSearchParams(),
      body: JSON.stringify({ sessionId: a.rootSessionId }), userPublicId: alice.id, runtimeKind: 'user', runtimeId: a.runtimeId,
    })).rejects.toThrow('engine unavailable')
    expect((await service.getProfile(id))?.activeLease).toBeNull()
  })

  it('requires verified current execution actors for detached project requests', async () => {
    const { controller, ctx, projectRuntimeId, projectUuid, bob, project, projects, id } = await sharedFixture()
    const request = {
      req: { method: 'GET' }, url: new URL('http://runtime/internal/runtime/browser-profiles?sessionId=job'), body: '', context: ctx,
      subject: { organizationId: ctx.organizationId, projectInternalId: projectUuid, generation: 1,
        target: { kind: 'project' as const, id: project.id, runtimeId: projectRuntimeId as RuntimeId } },
    }
    const authorizeExecution = async () => ({ primaryActorUserId: bob.id, actors: [{ userId: bob.id }], revision: '1', inputs: [], unverifiedHistory: false })
    await expect(handleRuntimeBrowserProfiles(controller, request)).rejects.toMatchObject({ status: 403 })
    expect(await handleRuntimeBrowserProfiles(controller, { ...request, authorizeExecution })).toMatchObject({ items: [{ id }] })
    await projects.setMember(project.id, bob.id, 'ro')
    expect(await handleRuntimeBrowserProfiles(controller, { ...request, authorizeExecution })).toEqual({ items: [] })
    await projects.removeMember(project.id, bob.id)
    await expect(handleRuntimeBrowserProfiles(controller, { ...request, authorizeExecution })).rejects.toMatchObject({ status: 403 })
  })

  it('rejects disabled maintenance and other nodes before any browser work', async () => {
    const { ctx, controller, service, id, admin, adminUuid } = await sharedFixture()
    const start = vi.spyOn(controller.daemon, 'ensureRunning')
    await expect(handleAdminBrowserProfiles({ ...controller, enabled: false }, ctx, {
      method: 'POST', pathname: '/admin/api/browser-profiles/' + id + '/maintenance-session',
      adminPublicUserId: admin.id, searchParams: new URLSearchParams(), body: '',
    })).rejects.toMatchObject({ status: 503 })
    await expect(service.createProfile({ nodeId: randomUUID(), sourceKind: 'managed', scope: 'system', ownerUserId: null,
      createdByUserId: adminUuid, displayName: 'Foreign' })).rejects.toMatchObject({ status: 409 })
    const foreign = new BrowserProfileService({ ...ctx, nodeId: randomUUID() as typeof ctx.nodeId }, {
      hostMountAllowedRoots: [], hostMountForbiddenRoots: [],
    })
    expect(await foreign.getRawFingerprintForLaunch(id)).toBeNull()
    expect(start).not.toHaveBeenCalled()
    expect((await service.getProfile(id))?.activeLease).toBeNull()
  })

  it('creates distinct plaintext fingerprints across profiles, grants Runtime access, enforces exclusive FIFO queueing, handoff, and idle release', async () => {
    const { ctx, service, adminUuid, aliceUuid, bobUuid, projectUuid, aliceRuntimeId, projectRuntimeId } = await setupFixture()

    const sysA = await service.createProfile({
      nodeId: ctx.nodeId,
      scope: 'system',
      ownerUserId: null,
      createdByUserId: adminUuid,
      sourceKind: 'managed',
      displayName: 'Google 运营主号',
      siteTags: ['google.com', 'analytics.google.com'],
      idleReleaseSeconds: 120,
    })
    const sysB = await service.createProfile({
      nodeId: ctx.nodeId,
      scope: 'system',
      ownerUserId: null,
      createdByUserId: adminUuid,
      sourceKind: 'managed',
      displayName: 'Google 投放副号',
      siteTags: ['ads.google.com'],
    })
    const personalAlice = await service.createProfile({
      nodeId: ctx.nodeId,
      scope: 'user',
      ownerUserId: aliceUuid,
      createdByUserId: aliceUuid,
      sourceKind: 'managed',
      displayName: 'Alice 个人 GitHub',
      siteTags: ['github.com'],
    })

    // Every profile receives a distinct plaintext collisionKey on the same node.
    expect(sysA.fingerprint.collisionKey).not.toBe(sysB.fingerprint.collisionKey)
    expect(sysA.fingerprint.collisionKey).not.toBe(personalAlice.fingerprint.collisionKey)
    expect(sysA.fingerprint.userAgent).toContain('Chrome/')

    // Grant sysA to project_runtime (rw only) and user_runtime (alice).
    await service.createGrant({
      profileId: sysA.id,
      targetKind: 'project_runtime',
      targetProjectId: projectUuid,
      allowAgentUse: true,
      allowProjectRoMembers: false,
      grantedByUserId: adminUuid,
    })
    await service.createGrant({
      profileId: sysA.id,
      targetKind: 'user_runtime',
      targetUserId: aliceUuid,
      allowAgentUse: true,
      grantedByUserId: adminUuid,
    })

    const alicePersonalCaller: BrowserSessionCaller = {
      organizationId: ctx.organizationId,
      nodeId: ctx.nodeId,
      runtimeId: aliceRuntimeId,
      runtimeKind: 'user',
      userId: aliceUuid,
      projectId: null,
      rootSessionId: 'sess-alice-1',
    }
    const bobProjectRwCaller: BrowserSessionCaller = {
      organizationId: ctx.organizationId,
      nodeId: ctx.nodeId,
      runtimeId: projectRuntimeId,
      runtimeKind: 'project',
      userId: bobUuid,
      projectId: projectUuid,
      projectRole: 'rw',
      rootSessionId: 'sess-proj-1',
    }
    const bobProjectRoCaller: BrowserSessionCaller = {
      ...bobProjectRwCaller,
      projectRole: 'ro',
      rootSessionId: 'sess-proj-ro',
    }

    // Personal Runtime sees personalAlice + granted sysA (never sysB).
    const aliceVisible = await service.listAuthorizedForSession(alicePersonalCaller)
    expect(aliceVisible.map(p => p.id).sort()).toEqual([personalAlice.id, sysA.id].sort())

    // Project rw sees sysA (never personalAlice); project ro sees nothing because allowProjectRoMembers=false.
    expect((await service.listAuthorizedForSession(bobProjectRwCaller)).map(p => p.id)).toEqual([sysA.id])
    expect(await service.listAuthorizedForSession(bobProjectRoCaller)).toEqual([])

    // 1. Alice acquires exclusive lease in human mode.
    const acq1 = await service.acquireSessionLease(sysA.id, alicePersonalCaller, 'human')
    expect(acq1.status).toBe('acquired')
    if (acq1.status !== 'acquired') return
    expect(acq1.reused).toBe(false)
    expect(acq1.lease.controlOwner).toBe('human')

    // 2. Same root session reuses the lease without queueing (human + Agent share one lease).
    await expect(service.acquireSessionLease(sysA.id, alicePersonalCaller, 'agent')).rejects.toMatchObject({ status: 409 })
    const acqSame = await service.acquireSessionLease(sysA.id, alicePersonalCaller, 'human')
    expect(acqSame.status).toBe('acquired')
    if (acqSame.status === 'acquired') {
      expect(acqSame.reused).toBe(true)
      expect(acqSame.lease.id).toBe(acq1.lease.id)
    }

    // 3. Human hands off control to Agent and back.
    const handed = await service.handoffLease(sysA.id, acq1.lease.holderKey, aliceUuid, 'agent', 'agent-step')
    expect(handed.controlOwner).toBe('agent')
    expect(handed.handoffReason).toBe('agent-step')

    // 4. Bob's project session requests the same profile -> strictly queued at position 1!
    const bobQueued = await service.acquireSessionLease(sysA.id, bobProjectRwCaller, 'human')
    expect(bobQueued.status).toBe('queued')
    if (bobQueued.status === 'queued') {
      expect(bobQueued.position).toBe(1)
      expect(bobQueued.aheadCount).toBe(0)
      expect(bobQueued.holderUsername).toBe('alice')
    }

    // 5. Alice releases lease -> Bob is automatically promoted to active lease with higher fencing token!
    const aliceHolderKey = browserLeaseHolderKey({
      kind: 'session',
      organizationId: ctx.organizationId,
      runtimeId: alicePersonalCaller.runtimeId,
      rootSessionId: alicePersonalCaller.rootSessionId,
    })
    const rel = await service.releaseLease(sysA.id, { holderKey: aliceHolderKey, actorUserId: aliceUuid, reason: 'done' })
    expect(rel.releasedLeaseId).toBe(acq1.lease.id)
    expect(rel.promotedLease?.actorUserId).toBe(bobUuid)
    expect(rel.promotedLease?.fencing).toBeGreaterThan(acq1.lease.fencing)

    // 6. Backdate Bob's lease past idle_release_seconds and verify idle sweeper auto-releases it.
    await pool.query(
      `UPDATE harness.browser_profile_leases SET last_activity_at = now() - interval '10 minutes' WHERE id = $1`,
      [rel.promotedLease!.id],
    )
    const expired = await service.expireIdleLeases(ctx.nodeId)
    expect(expired).toContain(sysA.id)
    const afterIdle = await service.getProfile(sysA.id)
    expect(afterIdle?.activeLease).toBeNull()

    // 7. Verify audit trail recorded creation, grants, leases, handoff, and idle expiry.
    const audit = await service.listAuditEvents(sysA.id, { limit: 50 })
    const types = new Set(audit.map(e => e.eventType))
    expect(types.has('profile.created')).toBe(true)
    expect(types.has('grant.created')).toBe(true)
    expect(types.has('lease.acquired')).toBe(true)
    expect(types.has('lease.handoff')).toBe(true)
    expect(types.has('lease.queued')).toBe(true)
    expect(types.has('lease.released')).toBe(true)
    expect(audit.some(e => e.eventType === 'lease.released' && e.actorMode === 'system' && e.detail.reason === 'idle-timeout')).toBe(true)

    // 8. Verify DB trigger records browserProfileId in harness.outbox on profile status change.
    await service.updateProfile(sysA.id, adminUuid, 'admin_maintenance', { status: 'disabled' })
    const inv = await pool.query<{ payload: { subjects?: Array<{ browserProfileId?: string }> } }>(
      `SELECT payload FROM harness.outbox
       WHERE organization_id = $1 AND topic = 'access.invalidate'
         AND payload->'subjects' @> jsonb_build_array(jsonb_build_object('browserProfileId', $2::text))
       ORDER BY created_at DESC LIMIT 1`,
      [ctx.organizationId, sysA.id],
    )
    expect(inv.rows[0]?.payload.subjects?.some(s => s.browserProfileId === sysA.id)).toBe(true)

    // 9. Verify v2 engineKind persistence, proxy exit IP persistence, audit, and cross-profile IP collision alerts.
    const camouProfile = await service.createProfile({
      nodeId: ctx.nodeId,
      scope: 'system',
      ownerUserId: null,
      createdByUserId: adminUuid,
      sourceKind: 'managed',
      engineKind: 'camoucat_vnc',
      displayName: 'Camoucat 社媒账号',
      siteTags: ['x.com'],
    })
    expect(camouProfile.engineKind).toBe('camoucat_vnc')
    expect(camouProfile.fingerprint.enforcementLevel).toBe('cpp_kernel')
    expect(camouProfile.fingerprint.webglRenderer).toBeTruthy()
    expect(camouProfile.fingerprint.fingerprintSeed).toBeGreaterThan(0)

    const checkedA = await service.recordProxyCheckResult(camouProfile.id, adminUuid, 'admin_maintenance', {
      proxyServer: null,
      exitIp: '51.68.172.127',
      countryCode: 'FR',
      colo: 'CDG',
      asn: 'AS16276',
      org: 'OVH SAS',
      risk: 'high_datacenter',
      riskSignals: ['datacenter_asn'],
      suggestedTimezone: 'Europe/Paris',
      suggestedLocale: 'fr-FR',
      checkedAt: new Date().toISOString(),
    })
    expect(checkedA.profile.lastExitIp).toBe('51.68.172.127')
    expect(checkedA.profile.lastExitRisk).toBe('high_datacenter')

    const checkedB = await service.recordProxyCheckResult(sysB.id, adminUuid, 'admin_maintenance', {
      proxyServer: null,
      exitIp: '51.68.172.127',
      countryCode: 'FR',
      colo: 'CDG',
      asn: 'AS16276',
      org: 'OVH SAS',
      risk: 'high_datacenter',
      riskSignals: ['datacenter_asn'],
      suggestedTimezone: 'Europe/Paris',
      suggestedLocale: 'fr-FR',
      checkedAt: new Date().toISOString(),
    })
    expect(checkedB.collisions.some(c => c.profileId === camouProfile.id)).toBe(true)

    const listed = await service.listAdminProfiles({ nodeId: ctx.nodeId })
    const camouRow = listed.find(p => p.id === camouProfile.id)
    expect(camouRow?.ipCollisions?.some(c => c.profileId === sysB.id)).toBe(true)
    const camouDetail = await service.getProfile(camouProfile.id)
    expect(camouDetail?.ipCollisions?.some(c => c.profileId === sysB.id)).toBe(true)
    const camouAudit = await service.listAuditEvents(camouProfile.id, { limit: 10 })
    expect(camouAudit.some(e => e.eventType === 'proxy.checked')).toBe(true)
  })
})
