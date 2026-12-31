import { parseConversationArchiveId } from '../src/archive-identity.ts'
import { TerminalManagementError } from '../src/terminal-management.ts'
import { WebhookReceiptError } from '../src/postgres/webhook-delivery-service.ts'
import { DesktopAccessError } from '../src/desktop-access.ts'
import { ResourceAccessError } from '../src/resource-access.ts'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAdminApiHandler } from '../src/admin-api.ts'
import { AuditService } from '../src/audit.ts'
import { DesktopCoordinator, SqliteDesktopCoordinatorRepository } from '../src/desktop-coordinator.ts'
import { AuthService } from '../src/auth.ts'
import { CollaborationDeniedError } from '../src/collaboration.ts'
import { BackupError } from '../src/postgres/backup-service.ts'
import { testConfig } from './test-config.ts'
import { barrier, deferred } from './barrier.ts'
import { openDb } from '../src/db.ts'
import { InstanceManager, RuntimeStartBlockedError, RuntimeStopError, type RuntimeStopLease, type RuntimeStopReceipt, type RuntimeTargetInput } from '../src/instances.ts'
import { RuntimeCapacityError } from '../src/runtime-capacity.ts'
import { RuntimeAccountError } from '../src/launcher.ts'
import { LocalRuntimeOwnerEvidenceMissingError, LocalRuntimeRebootRequiredError } from '../src/local-runtime-control.ts'
import { NodeResourceBudgetError } from '../src/node-resource-budget.ts'
import { PostgresCheckoutQueueFullError } from '../src/postgres/database.ts'
import { ModelGovernanceService } from '../src/model-governance.ts'
import { discoverOrganizationModels } from '../src/organization-model-settings.ts'
import { ProjectService } from '../src/projects.ts'
import { createGatewayServer, type GatewayDeps } from '../src/server.ts'
import { UserService } from '../src/users.ts'
import type { GatewayPrincipalClaims } from '../src/principal.ts'
import type { RuntimeCatalogEntry, RuntimeId, RuntimeNodeId } from '../src/runtime-catalog.ts'
import type { DeploymentContext } from '../src/deployment-protocol.ts'
import type { ConversationArchiveDetail, ConversationArchiveRow } from '../src/postgres/conversation-archive-service.ts'

let closer: (() => Promise<void>) | undefined
afterEach(async () => { const close = closer; closer = undefined; await close?.() })

async function login(base: string, username: string, password: string): Promise<string> {
  const loginRes = await fetch(`${base}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
    body: new URLSearchParams({ username, password }),
  })
  return (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

function desktopClaims(over: { runtimeId?: number; userId?: number } = {}): GatewayPrincipalClaims {
  return {
    version: 1,
    issuer: 'harness-gateway',
    audience: 'dsh-runtime',
    organization: 'org',
    user: { id: over.userId ?? 7, username: 'u7', displayName: 'U7', role: 'user' },
    scope: { kind: 'personal' },
    runtime: { kind: 'user', id: over.runtimeId ?? 7, generation: 1 },
    issuedAt: 0,
    expiresAt: 0,
    nonce: 'n',
  }
}

async function setup(
  archives?: GatewayDeps['archives'],
  governance?: GatewayDeps['governance'],
  withDesktops = false,
  environment?: (root: string) => NodeJS.ProcessEnv,
) {
  const root = mkdtempSync(join(tmpdir(), 'hgw-'))
  const db = openDb(join(root, 'g.sqlite'))
  const cfg = testConfig(root, {
    HGW_USERS_ROOT: join(root, 'users'), HGW_PROJECTS_ROOT: join(root, 'projects'), ...environment?.(root),
  })
  const instances = new InstanceManager(db, cfg)
  const stoppedTargets: RuntimeTargetInput[] = []
  const stop = instances.stop.bind(instances)
  instances.stop = async (target, reason, administratorUserId) => {
    stoppedTargets.push(target)
    if (typeof target !== 'number' && target.kind === 'project') return { generation: 1, shutdownOutcome: 'unconfirmed' }
    return stop(target, reason, administratorUserId)
  }
  const withStopped = instances.withStopped.bind(instances)
  instances.withStopped = async <T>(target: RuntimeTargetInput,
    operation: (lease: RuntimeStopLease | undefined, receipt: RuntimeStopReceipt) => Promise<T>, projectActorUserId?: number): Promise<T> => {
    stoppedTargets.push(target)
    if (typeof target !== 'number' && target.kind === 'project') return operation(undefined, { generation: 1, shutdownOutcome: 'unconfirmed' })
    return withStopped(target, operation, projectActorUserId)
  }
  let now = Date.now()
  const desktops = withDesktops
    ? new DesktopCoordinator(
        new SqliteDesktopCoordinatorRepository(db),
        instances,
        { grantTtlMs: 1_000, stoppingTtlMs: 1_000, queueTtlMs: 5_000, queueCapacity: 8, idleTtlMs: 1_800_000 },
        undefined,
        () => now,
      )
    : undefined
  await desktops?.initialize()
  const deps: GatewayDeps = {
    cfg,
    auth: new AuthService(db, cfg),
    users: new UserService(db, cfg),
    projects: new ProjectService(db, cfg),
    audit: new AuditService(db),
    instances,
    governance: governance ?? new ModelGovernanceService(db),
    ...(archives === undefined ? {} : { archives }),
    ...(desktops === undefined ? {} : { desktops }),
  }
  const admin = await deps.users.create({ username: 'boss', password: 'pw-12345678', role: 'admin' })
  await deps.users.changeOwnPassword(admin.id, 'pw-12345678')
  const member = await deps.users.create({ username: 'worker', password: 'pw-12345678' })
  await deps.users.changeOwnPassword(member.id, 'pw-12345678')
  const invalidated: Array<{ userId?: number; projectId?: number }> = []
  const server = createGatewayServer(deps, {
    admin: createAdminApiHandler(deps, undefined, subject => invalidated.push(subject)),
    adminRoot: join(root, 'public/admin'),
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  closer = async () => {
    await instances.stopAll()
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  cfg.publicOrigins.push(base)
  const cookie = await login(base, 'boss', 'pw-12345678')
  return { deps, base, cookie, root, member, admin, stoppedTargets, invalidated, desktops, advance: (ms: number) => { now += ms } }
}

describe('admin JSON API', () => {
  it('isolates verification host administration and rejects activation when the project plugin is off', async () => {
    const { deps, base, cookie, admin } = await setup()
    const member = await login(base, 'worker', 'pw-12345678')
    const list = vi.fn(async () => [])
    const change = vi.fn(async () => ({ action: 'enable' as const, targetId: 7, revision: '2' }))
    deps.verificationHosts = { list, change, resolve: async () => { throw new Error('Runtime authorization is unavailable') } }
    const url = base + '/admin/api/verification-hosts'
    const request = { action: 'enable', targetId: 7, revision: '1' }
    const enable = (principal: string, origin = base) => fetch(url, {
      method: 'POST', headers: { cookie: principal, origin, 'content-type': 'application/json' }, body: JSON.stringify(request),
    })
    expect((await fetch(url, { headers: { cookie: member } })).status).toBe(403)
    expect((await enable(member)).status).toBe(403)
    expect(list).not.toHaveBeenCalled()
    expect(await (await fetch(url, { headers: { cookie } })).json()).toEqual({ available: false, hosts: [] })
    expect(list).toHaveBeenCalledWith(admin.id)
    expect((await enable(cookie)).status).toBe(409)
    deps.cfg.verificationPackage = '/fixture/verification'
    expect((await enable(cookie, 'https://other.invalid')).status).toBe(403)
    expect(change).not.toHaveBeenCalled()
    expect((await enable(cookie)).status).toBe(200)
    expect(change).toHaveBeenCalledWith(admin.id, request)
  })

  it('identifies a project generation from its exact catalog row and starts only that project allocation', async () => {
    const { deps, base, cookie, admin } = await setup()
    const project = await deps.projects.create({ name: 'Reviewed', createdBy: admin.id })
    const node = '10000000-0000-4000-8000-000000000001' as RuntimeNodeId
    const id = '10000000-0000-4000-8000-000000000002' as RuntimeId
    const row: RuntimeCatalogEntry = { id, owner: { kind: 'project', id: project.id, name: project.name },
      node: { id: node, name: 'Computer', status: 'active', lastHeartbeatAt: null },
      generation: 4, observedState: 'stopped', routing: 'local' }
    deps.nodeServiceIdentity = { nodeId: node, organizationId: 'test', authorize: vi.fn() }
    deps.instances.resolveTarget = vi.fn(async () => ({ kind: 'project' as const, id: project.id, runtimeId: id }))
    const resolveForAdministrator = vi.fn(async () => row)
    deps.runtimeCatalog = { pageForAdministrator: vi.fn(), pageForAccount: vi.fn(), resolveForAccount: vi.fn(), resolveForAdministrator }
    const start = vi.spyOn(deps.instances, 'ensureRunning').mockResolvedValue({ port: 17171, generation: 5, runtimeId: id })
    const detail = await fetch(`${base}/admin/api/projects/${project.id}?display=directory`, { headers: { cookie } })
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({ configurationSummary: { runtimeId: id, nodeId: node,
      runtimeGeneration: 4, runtimeState: 'stopped' } })
    const post = () => fetch(`${base}/admin/api/projects/${project.id}/instance/start?dshNode=${node}&dshRuntime=${id}`,
      { method: 'POST', headers: { cookie, origin: base } })
    const authorized = await post()
    expect(authorized.status).toBe(204)
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ kind: 'project', id: project.id, runtimeId: id }), 'explicit', admin.id)
    resolveForAdministrator.mockResolvedValueOnce({ ...row, owner: { kind: 'personal', id: project.id, name: 'Another owner' } })
    expect((await post()).status).toBe(400)
    resolveForAdministrator.mockResolvedValueOnce({ ...row, node: { ...row.node, id: '10000000-0000-4000-8000-000000000003' as RuntimeNodeId } })
    expect((await post()).status).toBe(503)
    expect(start).toHaveBeenCalledTimes(1)
    expect(await deps.audit.query({ action: 'admin.project-instances.start' })).toHaveLength(1)
  })

  it('reports the current computer and forwarding scope from one authorized deployment revision', async () => {
    const { deps, base, cookie } = await setup()
    const entry = { nodeId: '10000000-0000-4000-8000-000000000001' as DeploymentContext['entry']['nodeId'], name: deps.cfg.computeNodeName }
    const policy: DeploymentContext = { mode: 'multi', revision: '7', entry, primary: { ...entry, origin: base },
      scope: 'organization', role: 'primary', refreshAfterMs: 30000, legacyMigrationRequired: false }
    const adminRead = vi.fn(async () => policy)
    deps.nodeServiceIdentity = { nodeId: entry.nodeId, organizationId: 'test', authorize: vi.fn() }
    deps.topology = { adminRead, read: vi.fn(), save: vi.fn(), preflight: vi.fn(), candidates: vi.fn(), assertNode: vi.fn() }
    const response = await fetch(`${base}/admin/api/deployment/current-node`, { headers: { cookie } })
    expect(await response.json()).toEqual({ ...entry, forwardingEnabled: true, deployment: policy })
    expect(adminRead).toHaveBeenCalledTimes(1)
  })

  it('rejects an outdated model price edit and accepts a refreshed catalog row', async () => {
    const { base, cookie, deps } = await setup()
    const url = `${base}/admin/api/models`
    const put = (body: object) => fetch(url, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const original = { provider: 'p', model: 'm', displayName: 'Original', enabled: true, adminAllowed: true,
      userAllowed: false, inputMicrosPerMillion: 1, outputMicrosPerMillion: 2,
      cacheReadMicrosPerMillion: 3, cacheWriteMicrosPerMillion: 4 }
    expect((await put(original)).status).toBe(204)
    const first = { ...original, userAllowed: true }
    expect((await put({ ...first, expected: original })).status).toBe(204)
    const stale = await put({ ...original, expected: original, inputMicrosPerMillion: 5 })
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchInlineSnapshot(`
      {
        "error": "settings-conflict",
      }
    `)
    expect(await deps.governance!.listModels()).toEqual([first])
    expect((await put({ ...first, expected: { ...first, model: 'other' } })).status).toBe(409)
    expect((await put({ ...first, expected: { ...first, enabled: null } })).status).toBe(400)
    expect((await put({ ...first, expected: first, enabled: undefined })).status).toBe(400)
    const latest = { ...first, inputMicrosPerMillion: 5 }
    expect((await put({ ...latest, expected: first })).status).toBe(204)
    expect(await deps.governance!.listModels()).toEqual([latest])
    expect(await deps.audit.query({ action: 'admin.models.upsert' })).toHaveLength(3)
    expect((await put({ provider: 'p', model: 'other', displayName: 'Other' })).status).toBe(204)
    expect((await deps.governance!.listModels()).find(row => row.model === 'other')).toMatchObject({
      enabled: true, adminAllowed: true, userAllowed: false, inputMicrosPerMillion: 0,
    })
  })

  it('applies accepted numeric quota subjects to the same account used by quota reads', async () => {
    const { base, cookie, member } = await setup()
    const response = await fetch(`${base}/admin/api/quotas`, { method: 'PUT',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ subjectType: 'user', subjectId: String(member.id).padStart(3, '0'), tokenLimit: 0, companyCostMicrosLimit: null }),
    })
    expect(response.status).toBe(204)
    const read = await fetch(`${base}/admin/api/quotas?subjectType=user&subjectId=${String(member.id)}`, { headers: { cookie } })
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ tokenMode: 'custom', tokenLimit: 0, companyCostMode: 'unlimited' })
  })

  it.each(['model', 'user-access', 'quota'] as const)('refuses retained administrator %s mutation after service admission waits', async kind => {
    const { base, cookie, deps, admin, member } = await setup()
    const governance = deps.governance!
    const keeper = await deps.users.create({ username: 'keeper-admin', password: 'pw-12345678', role: 'admin' })
    await governance.upsertModel({ provider: 'p', model: 'm', displayName: 'Original', enabled: true,
      adminAllowed: true, userAllowed: false, inputMicrosPerMillion: 0, outputMicrosPerMillion: 0,
      cacheReadMicrosPerMillion: 0, cacheWriteMicrosPerMillion: 0 })
    const state = async () => ({ models: await governance.listModels(), overrides: await governance.userOverrides(member.id),
      quota: await governance.roleQuota?.('user'), revision: await governance.configurationRevision?.() })
    const before = await state()
    let entered!: () => void, release!: () => void
    const observed = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const queued = <Args extends unknown[]>(operation: (...args: Args) => unknown) => async (...args: Args): Promise<void> => {
      entered(); await gate; await operation(...args)
    }
    if (kind === 'model') governance.upsertModel = queued(governance.upsertModel.bind(governance))
    else if (kind === 'user-access') governance.setUserAccess = queued(governance.setUserAccess.bind(governance))
    else governance.setQuota = queued(governance.setQuota.bind(governance))
    const path = kind === 'model' ? 'models' : kind === 'user-access' ? 'model-access' : 'quotas'
    const body = kind === 'model' ? { provider: 'p', model: 'm', displayName: 'Withdrawn' }
      : kind === 'user-access' ? { userId: member.id, provider: 'p', model: 'm', allowed: true }
        : { subjectType: 'role', subjectId: 'user', tokenLimit: 0, companyCostMicrosLimit: null }
    const pending = fetch(`${base}/admin/api/${path}`, { method: 'PUT',
      headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ ...body, actorUserId: keeper.id }),
    }).then(async response => ({ status: response.status, body: await response.text() }))
    try {
      await observed; await deps.users.setRole(admin.id, 'user'); release()
      expect(await pending).toEqual({ status: 403, body: JSON.stringify({ error: 'forbidden' }) })
      expect(await state()).toEqual(before)
      const action = kind === 'model' ? 'admin.models.upsert' : kind === 'user-access' ? 'admin.models.user-access' : 'admin.models.quota'
      expect(await deps.audit.query({ action })).toHaveLength(0)
      expect(await deps.audit.query({ action: 'admin.request' })).toEqual([expect.objectContaining({ status: 403 })])
    } finally { release(); await pending }
  })

  it.each(['start', 'stop', 'restart'] as const)('refuses administrator %s after revocation during target lookup', async action => {
    const { deps, base, cookie, member, admin } = await setup()
    await deps.users.create({ username: 'keeper-admin', password: 'pw-12345678', role: 'admin' })
    const lookup = deps.users.getById.bind(deps.users)
    let entered!: () => void, release!: () => void
    const observed = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    deps.users.getById = async id => {
      const user = await lookup(id)
      if (id === member.id) { entered(); await gate }
      return user
    }
    const before = { state: await deps.instances.stateOf(member.id), generation: await deps.instances.generationOf(member.id),
      reason: await deps.instances.stopReasonOf(member.id) }
    const prepare = vi.fn(() => { throw new Error('Revoked administration cannot prepare a Runtime') })
    deps.instances.beforeStart = prepare
    const pending = fetch(`${base}/admin/api/users/${member.id}/instance/${action}`, {
      method: 'POST', headers: { cookie, origin: base },
    })
    try {
      await observed
      await deps.users.setRole(admin.id, 'user')
      release()
      const response = await pending
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'forbidden' })
      expect(prepare).not.toHaveBeenCalled()
      expect({ state: await deps.instances.stateOf(member.id), generation: await deps.instances.generationOf(member.id),
        reason: await deps.instances.stopReasonOf(member.id) }).toEqual(before)
      expect(await deps.audit.query({ action: `admin.instances.${action}` })).toEqual([])
    } finally { release(); await pending }
  })

  it('keeps disabled account model inspection available with no effective access', async () => {
    const { deps, base, cookie, member } = await setup()
    await deps.governance!.upsertModel({ provider: 'p', model: 'm', displayName: 'M', enabled: true,
      adminAllowed: true, userAllowed: true, inputMicrosPerMillion: 0, outputMicrosPerMillion: 0,
      cacheReadMicrosPerMillion: 0, cacheWriteMicrosPerMillion: 0 })
    await deps.governance!.setUserAccess(member.id, 'p', 'm', true)
    await deps.users.setStatus(member.id, 'disabled')
    const response = await fetch(`${base}/admin/api/model-access?userId=${member.id}`, { headers: { cookie } })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ effective: { defaultAllowed: false, models: [], providers: [] },
      overrides: [{ provider: 'p', model: 'm', allowed: true }] })
  })

  it('refuses disabled model inspection when a legacy policy adapter has no revision reader', async () => {
    const { deps, base, cookie, member } = await setup()
    await deps.users.setStatus(member.id, 'disabled')
    Object.assign(deps.governance!, { configurationRevision: undefined })
    const response = await fetch(`${base}/admin/api/model-access?userId=${member.id}`, { headers: { cookie } })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'model-policy-revision-unavailable' })
  })

  it('stops a Runtime without restarting when one account patch changes role and disables it', async () => {
    const { deps, base, cookie, member, stoppedTargets } = await setup()
    deps.instances.stateOf = async () => 'ready'
    const start = vi.fn(async () => { throw new Error('Disabled accounts cannot start a Runtime') })
    deps.instances.ensureRunning = start
    const response = await fetch(`${base}/admin/api/users/${member.id}`, {
      method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'admin', status: 'disabled' }),
    })
    expect(response.status).toBe(204)
    expect(await deps.users.getById(member.id)).toMatchObject({ role: 'admin', status: 'disabled' })
    expect(start).not.toHaveBeenCalled()
    expect(stoppedTargets).toContain(member.id)
    expect(await deps.audit.query({ action: 'admin.instances.restart-failed' })).toEqual([])
  })

  it.each([
    { failure: new RuntimeAccountError('harness-unprovisioned', 'missing'), status: 409, code: 'RUNTIME_ACCOUNT_NOT_PROVISIONED' },
    { failure: new RuntimeAccountError('harness-unverified', 'unavailable'), status: 503, code: 'RUNTIME_ACCOUNT_VERIFICATION_UNAVAILABLE' },
    { failure: new RuntimeStartBlockedError('unavailable'), status: 503, code: 'INSTANCE_UNAVAILABLE' },
    { failure: new RuntimeStartBlockedError('manual'), status: 409, code: 'INSTANCE_STOPPED' },
    { failure: new RuntimeCapacityError('timeout'), status: 503, code: 'INSTANCE_CAPACITY' },
    { failure: new NodeResourceBudgetError(409, 'stale-generation', 'Runtime allocation is no longer pending'), status: 409, code: 'resource-stale-generation' },
    { failure: new PostgresCheckoutQueueFullError(1), status: 503, code: 'DB_CHECKOUT_QUEUE_FULL' },
  ])('reports and audits Runtime admission $code with HTTP $status', async ({ failure, status, code }) => {
    const { deps, base, cookie, member } = await setup()
    deps.instances.ensureRunning = async () => { throw failure }
    const response = await fetch(`${base}/admin/api/users/${member.id}/instance/start`, {
      method: 'POST', headers: { cookie, origin: base },
    })
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({ error: failure instanceof RuntimeCapacityError
      ? 'The server is at its Runtime capacity. Try again after another Runtime is released.'
      : failure instanceof PostgresCheckoutQueueFullError ? 'The database is at capacity. Reload the current state before trying again.' : failure.message, code })
    expect((await deps.audit.query({ action: 'admin.request' })).some(event => event.status === status)).toBe(true)
    expect(await deps.audit.query({ action: 'admin.instances.start' })).toEqual([])
  })

  it('reports the host restart required to retire a lost POSIX Runtime', async () => {
    const { deps, base, cookie, member } = await setup()
    const failure = new LocalRuntimeRebootRequiredError()
    deps.instances.stop = async () => { throw failure }
    const response = await fetch(`${base}/admin/api/users/${member.id}/instance/stop`, {
      method: 'POST', headers: { cookie, origin: base },
    })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: failure.message, code: failure.code })
  })

  it.each(['restart-host', 'verify-ownership'] as const)('reports missing Runtime ownership with %s guidance after a failed restart', async recovery => {
    const { deps, base, cookie, member } = await setup()
    const failure = new LocalRuntimeOwnerEvidenceMissingError(recovery)
    deps.instances.stop = async () => { throw new RuntimeStopError(failure) }
    const start = vi.fn(async () => { throw new Error('Runtime must remain fenced') })
    deps.instances.ensureRunning = start
    const response = await fetch(`${base}/admin/api/users/${member.id}/instance/restart`, {
      method: 'POST', headers: { cookie, origin: base },
    })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: failure.message, code: 'LOCAL_RUNTIME_OWNER_EVIDENCE_MISSING' })
    expect(start).not.toHaveBeenCalled()
  })

  it('returns a fixed input error for an unsupported discovery protocol', async () => {
    const { deps, base, cookie } = await setup()
    deps.governance!.discoverOrganizationModels = request => discoverOrganizationModels({ ...request, allowPrivateNetwork: true })
    const response = await fetch(`${base}/admin/api/model-settings/discover`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ api: 'custom', baseURL: 'https://models.example.test' }),
    })
    const body: unknown = await response.json()
    expect({ status: response.status, body }).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "model-discovery-failed",
        },
        "status": 400,
      }
    `)
  })

  it('rejects an invalid organization provider id before invoking the storage service', async () => {
    const { deps, base, cookie } = await setup()
    const upsertProvider = vi.fn(async () => {})
    Object.assign(deps.governance!, { upsertProvider })
    const response = await fetch(`${base}/admin/api/model-providers`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'invalid-prefix', displayName: 'Invalid', driver: 'pi-ai',
        protocol: 'openai-completions', baseURL: 'https://example.com/v1', authMode: 'none', status: 'disabled' }),
    })
    expect(response.status).toBe(400)
    expect((await response.json() as { error: string }).error).toContain('org- prefix')
    expect(upsertProvider).not.toHaveBeenCalled()
  })

  it('rejects a provider profile carried on the row route before invoking the storage service', async () => {
    const { deps, base, cookie } = await setup()
    const upsertProvider = vi.fn(async () => {})
    Object.assign(deps.governance!, { upsertProvider })
    const response = await fetch(`${base}/admin/api/model-providers`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'org-primary', displayName: 'Primary', driver: 'pi-ai',
        protocol: 'openai-completions', baseURL: 'https://example.com/v1', authMode: 'none', status: 'draft',
        profile: { models: [{ id: 'chat' }] } }),
    })
    expect(response.status).toBe(400)
    expect((await response.json() as { error: string }).error).toContain('model-settings')
    expect(upsertProvider).not.toHaveBeenCalled()
  })

  it('restricts bounded webhook delivery diagnostics to authenticated administrators', async () => {
    const { deps, base, cookie } = await setup()
    const url = `${base}/admin/api/webhook-deliveries?endpointId=70ee10ba-3cb9-4e4f-91dd-03606a5527cb&limit=10`
    expect((await fetch(url, { headers: { cookie } })).status).toBe(503)
    const list = vi.fn(async () => ({ items: [], nextCursor: null }))
    deps.webhookDeliveries = { list }
    const member = await login(base, 'worker', 'pw-12345678')
    expect((await fetch(url, { headers: { cookie: member } })).status).toBe(403)
    expect(list).not.toHaveBeenCalled()
    const response = await fetch(url, { headers: { cookie } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [], nextCursor: null })
    expect(list).toHaveBeenCalledWith(1, '70ee10ba-3cb9-4e4f-91dd-03606a5527cb', undefined, 10)
    list.mockRejectedValueOnce(new WebhookReceiptError(400, 'invalid webhook receipt query'))
    expect((await fetch(`${url}&cursor=invalid`, { headers: { cookie } })).status).toBe(400)
  })

  it('restricts terminal metadata and generation-bound cleanup to administrators', async () => {
    const { deps, base, cookie, admin, member } = await setup()
    const target = { kind: 'user' as const, id: member.id }
    const entry = { nodeId: 'node-a', generation: 3, ownerId: 'b0e81aa9-219c-44d6-8d42-af333c722db6', id: 'terminal-1' }
    const list = vi.fn(async () => ({ nodeId: entry.nodeId, target, generation: 3, terminals: [] }))
    const close = vi.fn(async () => {})
    deps.terminalManagement = { list, close }
    const url = `${base}/admin/api/terminals?kind=user&id=${member.id}`
    const worker = await login(base, 'worker', 'pw-12345678')
    expect((await fetch(url, { headers: { cookie: worker } })).status).toBe(403)
    const request = (auth = cookie, origin = base) => fetch(`${base}/admin/api/terminals/close`, {
      method: 'POST', headers: { cookie: auth, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: target.kind, targetId: target.id, ...entry }),
    })
    expect((await request(worker)).status).toBe(403)
    expect((await request(cookie, 'https://foreign.invalid')).status).toBe(403)
    expect(list).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    const response = await fetch(url, { headers: { cookie } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ nodeId: 'node-a', target, generation: 3, terminals: [] })
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ id: admin.id }), target)
    close.mockRejectedValueOnce(new TerminalManagementError(409, 'terminal runtime changed; reload inventory'))
    expect((await request()).status).toBe(409)
    expect(await deps.audit.query({ action: 'admin.terminals.close' })).toEqual([])
    expect((await request()).status).toBe(200)
    expect(close).toHaveBeenLastCalledWith(expect.objectContaining({ id: admin.id }), target, entry)
    const audit = await deps.audit.query({ action: 'admin.terminals.close' })
    expect(audit).toHaveLength(1)
    expect(JSON.parse(audit[0]!.detail)).toEqual({ target, ...entry })
    expect((await fetch(`${base}/admin/api/terminals?kind=unknown&id=1`, { headers: { cookie } })).status).toBe(400)
    delete deps.terminalManagement
    expect((await fetch(url, { headers: { cookie } })).status).toBe(503)
    expect((await request()).status).toBe(503)
  })

  it('validates Auto eligibility as a strict boolean before changing any user field', async () => {
    const { deps, base, cookie, member, invalidated } = await setup()
    for (const autoReviewEligible of [null, 0, 1, 'true', [], {}]) {
      const response = await fetch(`${base}/admin/api/users/${member.id}`, {
        method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: 'must not change', autoReviewEligible }),
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: 'invalid autoReviewEligible' })
    }
    expect((await deps.users.getById(member.id))?.displayName).toBe(member.displayName)
    expect(invalidated).toEqual([])
  })

  it('refuses Auto eligibility updates when a legacy user service has no atomic patch', async () => {
    const { deps, base, cookie, member, invalidated } = await setup()
    const descriptor = Object.getOwnPropertyDescriptor(deps.users, 'patch')
    Object.defineProperty(deps.users, 'patch', { value: undefined, configurable: true })
    try {
      const response = await fetch(`${base}/admin/api/users/${member.id}`, {
        method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ autoReviewEligible: true, displayName: 'must not change' }),
      })
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'user-eligibility-update-unavailable' })
      expect(await deps.users.getById(member.id)).toMatchObject({ displayName: member.displayName, autoReviewEligible: false })
      expect(invalidated).toEqual([])
    } finally {
      if (descriptor === undefined) delete deps.users.patch
      else Object.defineProperty(deps.users, 'patch', descriptor)
    }
  })

  it('lets only administrators grant Auto eligibility without selecting a session preset', async () => {
    const { deps, base, cookie, member, root, invalidated, stoppedTargets } = await setup()
    const settingsPath = join(root, 'users/worker/dsh/settings.yaml')
    const permissionDefaults = 'permission:\n  defaultPreset: workspace-write\n'
    writeFileSync(settingsPath, permissionDefaults)
    expect(await deps.users.getById(member.id)).toMatchObject({ autoReviewEligible: false })
    const workerCookie = await login(base, 'worker', 'pw-12345678')
    const project = await deps.projects.createManaged!({ name: 'owned', ownerUserId: member.id })
    for (const forbiddenCookie of [workerCookie, `${workerCookie}; hgw_scope=project:${project.id}`]) {
      const forbidden = await fetch(`${base}/admin/api/users/${member.id}`, {
        method: 'PATCH', headers: { cookie: forbiddenCookie, origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ autoReviewEligible: true }),
      })
      expect(forbidden.status).toBe(403)
    }
    for (const autoReviewEligible of [true, false]) {
      const response = await fetch(`${base}/admin/api/users/${member.id}`, {
        method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ autoReviewEligible }),
      })
      expect(response.status).toBe(204)
      expect(await deps.users.getById(member.id)).toMatchObject({ autoReviewEligible })
      const list = await fetch(`${base}/admin/api/users`, { headers: { cookie } })
      expect(await list.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: member.id, autoReviewEligible })]))
    }
    expect(invalidated).toEqual([{ userId: member.id }, { userId: member.id }])
    expect(stoppedTargets).toEqual([])
    expect(readFileSync(settingsPath, 'utf8')).toBe(permissionDefaults)
    const audits = await deps.audit.query({ action: 'admin.users.auto-review-eligibility' })
    expect(audits).toHaveLength(2)
    expect(audits.map(row => JSON.parse(row.detail))).toEqual(expect.arrayContaining([
      { id: member.id, autoReviewEligible: true }, { id: member.id, autoReviewEligible: false },
    ]))
  })

  it('lists, reads, and batches archive lifecycle actions for administrators', async () => {
    const row: ConversationArchiveRow = {
      archiveId: parseConversationArchiveId('22000000-0000-4000-8000-000000000022')!,
      rootSessionId: 'session-archive-1', title: '已归档对话', contentPreview: '首条用户内容摘要', creator: { id: 2, displayName: 'worker' },
      project: null, runtime: { kind: 'user', id: 2 }, workspace: null, state: 'archived',
      archivedAt: 1000, restoredAt: null, trashedAt: null, purgeAfter: null, syncState: 'synced',
      childCount: 0, messageCount: 2, updatedAt: 1000,
    }
    const detail: ConversationArchiveDetail = { record: row, descendants: [], events: [], hasMore: false }
    const calls: string[] = []
    const archives = {
      adminList: async () => [row],
      detail: async () => detail,
      status: async (id: string) => id === row.archiveId ? { ...row, syncState: 'conflict', lastSyncError: 'Stop active resources first' } : null,
      setState: async (id: string, state: 'archived' | 'trash') => { calls.push(`${state}:${id}`); return { ...row, state } },
      purge: async (id: string) => { calls.push(`purge:${id}`); return true },
    } as unknown as GatewayDeps['archives']
    const { base, cookie } = await setup(archives)
    const list = await fetch(`${base}/admin/api/archives/records?state=archived&q=归档`, { headers: { cookie } })
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual([row])
    const read = await fetch(`${base}/admin/api/archives/records/${row.archiveId}`, { headers: { cookie } })
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual(detail)
    const status = await fetch(`${base}/admin/api/archives/records/${row.archiveId}/status`, { headers: { cookie } })
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({ syncState: 'conflict', lastSyncError: 'Stop active resources first' })
    expect((await fetch(`${base}/admin/api/archives/records/22000000-0000-4000-8000-000000000023/status`, { headers: { cookie } })).status).toBe(404)
    expect((await fetch(`${base}/admin/api/archives/records/${row.archiveId}/status`)).status).toBe(401)
    const action = await fetch(`${base}/admin/api/archives/records/actions`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'restore', archiveIds: [row.archiveId], idempotencyKey: 'archive-test' }),
    })
    expect(action.status).toBe(200)
    expect(await action.json()).toMatchObject({ results: [{ archiveId: row.archiveId, ok: true }] })
    for (const path of ['/admin/api/archives', `/admin/api/archives/${row.rootSessionId}`, `/admin/api/archives/${row.rootSessionId}/status`, `/admin/api/archives/${row.rootSessionId}/export`]) {
      const legacy = await fetch(`${base}${path}`, { headers: { cookie } })
      expect(legacy.status).toBe(410)
      expect(await legacy.json()).toMatchObject({ error: 'archive-api-upgrade-required' })
    }
    for (const archiveIds of [[row.rootSessionId], [row.archiveId, row.archiveId.toUpperCase()]]) {
      const invalid = await fetch(`${base}/admin/api/archives/records/actions`, {
        method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'trash', archiveIds }),
      })
      expect(invalid.status).toBe(400)
    }
    expect((await fetch(`${base}/admin/api/archives/records/${row.rootSessionId}/status`, { headers: { cookie } })).status).toBe(400)
    expect(calls).toEqual([`archived:${row.archiveId}`])
  })

  it('separates the usage overview from contributor activity reports', async () => {
    const { base, cookie } = await setup()
    const overview = await fetch(`${base}/admin/api/usage/overview?month=2026-08`, { headers: { cookie } })
    expect(overview.status).toBe(200)
    expect(await overview.json()).toMatchObject({ month: '2026-08', users: expect.any(Array), projects: { totalTokens: 0 } })
    const contributors = await fetch(`${base}/admin/api/usage/contributors?month=2026-08`, { headers: { cookie } })
    expect(contributors.status).toBe(200)
    expect(await contributors.json()).toMatchObject({ month: '2026-08', rows: [], unattributed: { totalTokens: 0 } })
    const health = await fetch(`${base}/admin/api/usage/health?month=2026-08`, { headers: { cookie } })
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ month: '2026-08', missingUsageCalls: 0, maxIntakeLagMs: 0 })
  })

  it('bounds per-user usage summary concurrency', async () => {
    let active = 0
    let maxActive = 0
    const completed: number[] = []
    const governance = {
      summary: async (subject: { kind: 'user'; id: number }, month?: string) => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise<void>(resolve => setTimeout(resolve, 5))
        active--
        completed.push(subject.id)
        return {
          month: month ?? '2026-08',
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          estimatedCostMicros: 0,
          companyCostMicros: 0,
          calls: 0,
          missingUsageCalls: 0,
          tokenLimit: null,
          companyCostMicrosLimit: null,
          alerts: [],
        }
      },
    } as unknown as GatewayDeps['governance']
    const { base, cookie, deps } = await setup(undefined, governance)
    for (let index = 0; index < 25; index++) {
      await deps.users.create({ username: `worker-${index}`, password: 'pw-12345678' })
    }

    const response = await fetch(`${base}/admin/api/usage?month=2026-08`, { headers: { cookie } })
    expect(response.status).toBe(200)
    const rows = await response.json() as Array<{ userId: number }>
    expect(rows).toHaveLength(27)
    expect(maxActive).toBe(8)
    expect(completed).toHaveLength(27)
  })

  it('lets an admin create a project and assign members; non-admin is 403', async () => {
    const { base, cookie, root, member, invalidated } = await setup()
    const shared = join(root, 'shared'); mkdirSync(shared)
    const created = await fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alpha', path: shared }),
    })
    expect(created.status).toBe(200)
    const project = await created.json() as { id: number }
    expect((await fetch(`${base}/admin/api/projects/${project.id}/members/${member.id}`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'ro' }),
    })).status).toBe(204)
    expect(invalidated).toContainEqual({ userId: member.id })
    const workerCookie = await login(base, 'worker', 'pw-12345678')
    const forbidden = await fetch(`${base}/admin/api/users`, { headers: { cookie: workerCookie } })
    expect(forbidden.status).toBe(403)
    expect(forbidden.headers.get('content-type')).toMatch(/json/)
    expect(await forbidden.json()).toEqual({ error: 'forbidden' })
  })

  it('includes inherited project quota configuration on project detail', async () => {
    const { base, cookie, root, deps } = await setup()
    const shared = join(root, 'shared-quota'); mkdirSync(shared)
    const created = await fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Quota', path: shared }),
    })
    const project = await created.json() as { id: number }
    const list = vi.spyOn(deps.projects, 'list')
    const get = vi.spyOn(deps.projects, 'getById')
    expect((await fetch(`${base}/admin/api/projects?display=directory`, { headers: { cookie } })).status).toBe(200)
    expect(list).toHaveBeenCalledWith('directory')
    expect((await fetch(`${base}/admin/api/projects/${project.id}?display=directory`, { headers: { cookie } })).status).toBe(200)
    expect(get).toHaveBeenCalledWith(project.id, 'directory')
    const detail = await fetch(`${base}/admin/api/projects/${project.id}`, { headers: { cookie } })
    expect(get).toHaveBeenCalledWith(project.id)
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({
      id: project.id,
      name: 'Quota',
      quota: { source: 'inherit', tokenLimit: null, companyCostMicrosLimit: null },
    })
  })

  it('returns a stable error when a project directory is missing', async () => {
    const { base, cookie, root } = await setup()
    const response = await fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Missing', path: join(root, 'missing') }),
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'project-path-not-found' })
  })

  it('creates the project directory when the API receives only a name', async () => {
    const { base, cookie, root } = await setup()
    const response = await fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name: '产品文档' }),
    })
    expect(response.status).toBe(200)
    const project = await response.json() as { name: string; path: string }
    const expectedPath = realpathSync(join(root, 'projects', '产品文档'))
    expect(project).toMatchObject({ name: '产品文档', path: expectedPath })
    expect(existsSync(expectedPath)).toBe(true)
    expect(statSync(expectedPath).isDirectory()).toBe(true)
  })

  it('lets only administrators browse host directories and omits registered projects', async () => {
    const { base, cookie, root } = await setup()
    const existing = join(root, 'existing-project')
    const hidden = join(root, '.hidden-project')
    mkdirSync(existing)
    mkdirSync(hidden)
    const first = await fetch(`${base}/admin/api/project-directories?path=${encodeURIComponent(root)}`, {
      headers: { cookie },
    })
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({
      scope: 'filesystem',
      entries: expect.arrayContaining([
        { name: 'existing-project', path: realpathSync(existing), hidden: false },
        { name: '.hidden-project', path: realpathSync(hidden), hidden: true },
      ]),
    })

    const created = await fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Existing', path: existing }),
    })
    expect(created.status).toBe(200)
    const second = await fetch(`${base}/admin/api/project-directories?path=${encodeURIComponent(root)}`, {
      headers: { cookie },
    })
    const listing = await second.json() as { entries: Array<{ path: string }> }
    expect(listing.entries.some(entry => entry.path === realpathSync(existing))).toBe(false)

    const workerCookie = await login(base, 'worker', 'pw-12345678')
    const forbidden = await fetch(`${base}/admin/api/project-directories`, { headers: { cookie: workerCookie } })
    expect(forbidden.status).toBe(403)
    expect(await forbidden.json()).toEqual({ error: 'forbidden' })
  })

  it('hides the Steward source and workspace and rejects direct imports of both', async () => {
    const { base, cookie, root, deps } = await setup(undefined, undefined, false, dir => ({
      HGW_STEWARD: 'on', HGW_STEWARD_ROOT: join(dir, 'steward'), HGW_STEWARD_SOURCE: join(dir, 'source'),
    }))
    const source = join(root, 'source')
    const workspace = join(root, 'steward', 'workspace')
    const sibling = join(root, 'source-copy')
    for (const path of [source, workspace, sibling]) mkdirSync(path, { recursive: true })
    const browse = (path: string) => fetch(`${base}/admin/api/project-directories?path=${encodeURIComponent(path)}`, {
      headers: { cookie },
    })
    const listing = await browse(root)
    expect(listing.status).toBe(200)
    const { entries } = await listing.json() as { entries: Array<{ path: string }> }
    const visible = entries.map(entry => entry.path)
    expect(visible).toContain(realpathSync(sibling))
    expect(visible).not.toContain(realpathSync(source))
    expect(visible).not.toContain(realpathSync(join(root, 'steward')))
    for (const path of [source, workspace]) {
      const direct = await browse(path)
      expect(direct.status).toBe(400)
      expect(await direct.json()).toEqual({ error: 'project-directory-path-reserved' })
      const imported = await fetch(`${base}/admin/api/projects`, {
        method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Reserved', path }),
      })
      expect(imported.status).toBe(400)
      expect(await imported.json()).toEqual({ error: 'project-path-reserved' })
    }
    expect(await deps.projects.list()).toEqual([])
  })

  it('enforces explicit project reservations over HTTP without a Steward checkout', async () => {
    const { base, cookie, root } = await setup(undefined, undefined, false, dir => {
      const source = join(dir, 'team', 'source')
      mkdirSync(source, { recursive: true })
      return { HGW_STEWARD_SOURCE: '', HGW_PROJECT_RESERVED_ROOTS: JSON.stringify([source]) }
    })
    const team = join(root, 'team')
    const sibling = join(team, 'source-copy')
    mkdirSync(sibling)
    const listing = await fetch(`${base}/admin/api/project-directories?path=${encodeURIComponent(team)}`, { headers: { cookie } })
    expect(listing.status).toBe(200)
    const { selectable, entries } = await listing.json() as { selectable: boolean; entries: Array<{ name: string }> }
    const create = (path: string) => fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Team project', path }),
    })
    const denied = await create(join(team, 'source'))
    expect(denied.status).toBe(400)
    const body = await denied.json()
    const allowed = await create(sibling)
    await allowed.arrayBuffer()
    expect(allowed.status).toBe(200)
    const transcript = [
      { selectable, entries: entries.map(entry => entry.name) },
      { status: denied.status, body }, { status: allowed.status },
    ]
    await expect(transcript.map(row => JSON.stringify(row)).join('\n') + '\n')
      .toMatchFileSnapshot(join(import.meta.dirname, 'expected/projects/reserved-directories.jsonl'))
  })

  it('returns stable policy errors for invalid, reserved, and overlapping project paths', async () => {
    const { base, cookie, root, admin } = await setup()
    const request = (name: string, path: string) => fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name, path }),
    })

    const relative = await request('Relative', 'relative/project')
    expect(relative.status).toBe(400)
    expect(await relative.json()).toEqual({ error: 'project-path-not-absolute' })

    const reserved = await request('Reserved', admin.homePath)
    expect(reserved.status).toBe(400)
    expect(await reserved.json()).toEqual({ error: 'project-path-reserved' })

    const projectPath = join(root, 'overlap')
    const nestedPath = join(projectPath, 'nested')
    mkdirSync(nestedPath, { recursive: true })
    expect((await request('Parent', projectPath)).status).toBe(200)
    const overlap = await request('Nested', nestedPath)
    expect(overlap.status).toBe(409)
    expect(await overlap.json()).toEqual({ error: 'project-path-overlap' })
  })

  it('deletes a user after stopping the runtime, revoking access, and recording the action', async () => {
    const { base, cookie, member, admin, deps, stoppedTargets } = await setup()
    const memberCookie = await login(base, 'worker', 'pw-12345678')
    const memberToken = memberCookie.split('=')[1]
    expect(memberToken).toBeTruthy()
    const res = await fetch(`${base}/admin/api/users/${member.id}`, {
      method: 'DELETE', headers: { cookie, origin: base },
    })
    expect(res.status).toBe(204)
    expect(stoppedTargets).toContainEqual(member.id)
    expect(await deps.users.getById(member.id)).toBeNull()
    expect(await deps.auth.validate(memberToken!)).toBeNull()
    expect((await deps.audit.query({ action: 'admin.users.delete' }))[0]).toMatchObject({
      userId: admin.id,
      action: 'admin.users.delete',
    })
  })

  it('rejects deleting the current administrator', async () => {
    const { base, cookie, admin, deps } = await setup()
    const res = await fetch(`${base}/admin/api/users/${admin.id}`, {
      method: 'DELETE', headers: { cookie, origin: base },
    })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'cannot-delete-self' })
    expect(await deps.users.getById(admin.id)).not.toBeNull()
  })

  it('returns one user and lists its stored project memberships', async () => {
    const { base, cookie, member, admin, deps } = await setup()
    const detail = await fetch(`${base}/admin/api/users/${member.id}`, { headers: { cookie } })
    expect(detail.status).toBe(200)
    const detailBody = await detail.json()
    expect(detailBody).toMatchObject({ id: member.id, username: 'worker' })
    const listRow = (await deps.users.list()).find(user => user.id === member.id)
    expect(detailBody.port).toBe(listRow?.port)
    expect(typeof detailBody.port).toBe('number')
    expect(detailBody.instanceState).toBe(listRow?.instanceState)
    expect(typeof detailBody.instanceState).toBe('string')
    expect((await fetch(`${base}/admin/api/users/99999`, { headers: { cookie } })).status).toBe(404)

    const empty = await fetch(`${base}/admin/api/users/${member.id}/memberships`, { headers: { cookie } })
    expect(empty.status).toBe(200)
    expect(await empty.json()).toEqual({ memberships: [] })

    const project = await deps.projects.createManaged!({ name: 'owned', ownerUserId: admin.id })
    await deps.projects.setMember(project.id, member.id, 'ro')
    const listed = await fetch(`${base}/admin/api/users/${member.id}/memberships`, { headers: { cookie } })
    expect(await listed.json()).toEqual({
      memberships: [expect.objectContaining({ projectId: project.id, name: 'owned', mode: 'ro' })],
    })
    expect((await fetch(`${base}/admin/api/users/99999/memberships`, { headers: { cookie } })).status).toBe(404)
  })

  it('reads the stored per-user quota and rejects missing subjects', async () => {
    const { base, cookie, member } = await setup()
    const initial = await fetch(`${base}/admin/api/quotas?subjectType=user&subjectId=${member.id}`, { headers: { cookie } })
    expect(initial.status).toBe(200)
    expect(await initial.json()).toEqual({
      tokenMode: 'inherit', tokenLimit: null,
      companyCostMode: 'inherit', companyCostMicrosLimit: null,
    })

    const write = await fetch(`${base}/admin/api/quotas`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        subjectType: 'user', subjectId: String(member.id),
        tokenLimit: 5000, companyCostMicrosLimit: null,
      }),
    })
    expect(write.status).toBe(204)
    const stored = await fetch(`${base}/admin/api/quotas?subjectType=user&subjectId=${member.id}`, { headers: { cookie } })
    expect(await stored.json()).toEqual({
      tokenMode: 'custom', tokenLimit: 5000,
      companyCostMode: 'unlimited', companyCostMicrosLimit: null,
    })

    expect((await fetch(`${base}/admin/api/quotas?subjectType=user&subjectId=99999`, { headers: { cookie } })).status).toBe(404)
    expect((await fetch(`${base}/admin/api/quotas?subjectType=team&subjectId=1`, { headers: { cookie } })).status).toBe(400)
  })

  it('reads stored project quotas and rejects missing or malformed project subjects', async () => {
    const { base, cookie, deps, admin } = await setup()
    const project = await deps.projects.create({ name: 'quota-proj', createdBy: admin.id })
    const initial = await fetch(`${base}/admin/api/quotas?subjectType=project&subjectId=${project.id}`, { headers: { cookie } })
    expect(initial.status).toBe(200)
    expect(await initial.json()).toEqual({ source: 'inherit', tokenLimit: null, companyCostMicrosLimit: null })
    const writeRole = await fetch(`${base}/admin/api/quotas`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        subjectType: 'role', subjectId: 'user',
        tokenLimit: 12_345, companyCostMicrosLimit: 9_000_000,
      }),
    })
    expect(writeRole.status).toBe(204)
    const inherited = await fetch(`${base}/admin/api/quotas?subjectType=project&subjectId=${project.id}`, { headers: { cookie } })
    expect(inherited.status).toBe(200)
    expect(await inherited.json()).toEqual({ source: 'inherit', tokenLimit: 12_345, companyCostMicrosLimit: 9_000_000 })
    expect((await fetch(`${base}/admin/api/quotas?subjectType=project`, { headers: { cookie } })).status).toBe(400)
    expect((await fetch(`${base}/admin/api/quotas?subjectType=project&subjectId=abc`, { headers: { cookie } })).status).toBe(400)
    expect((await fetch(`${base}/admin/api/quotas?subjectType=project&subjectId=99999`, { headers: { cookie } })).status).toBe(404)
  })

  it('rejects unknown or conflicting query parameters on /admin/api/usage', async () => {
    const { base, cookie } = await setup()
    expect((await fetch(`${base}/admin/api/usage?subjectType=user&subjectId=1`, { headers: { cookie } })).status).toBe(400)
    expect((await fetch(`${base}/admin/api/usage?userId=1&projectId=1`, { headers: { cookie } })).status).toBe(400)
  })

  it('reads stored role quotas and rejects malformed role subjects', async () => {
    const { base, cookie } = await setup()
    const initial = await fetch(`${base}/admin/api/quotas?subjectType=role&subjectId=user`, { headers: { cookie } })
    expect(initial.status).toBe(200)
    expect(await initial.json()).toEqual({ tokenLimit: null, companyCostMicrosLimit: null })

    const write = await fetch(`${base}/admin/api/quotas`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        subjectType: 'role', subjectId: 'user',
        tokenLimit: 0, companyCostMicrosLimit: 2_500_000,
      }),
    })
    expect(write.status).toBe(204)
    const stored = await fetch(`${base}/admin/api/quotas?subjectType=role&subjectId=user`, { headers: { cookie } })
    expect(await stored.json()).toEqual({ tokenLimit: 0, companyCostMicrosLimit: 2_500_000 })
    expect(await (await fetch(`${base}/admin/api/quotas?subjectType=role&subjectId=admin`, { headers: { cookie } })).json())
      .toEqual({ tokenLimit: null, companyCostMicrosLimit: null })

    expect((await fetch(`${base}/admin/api/quotas?subjectType=role&subjectId=owner`, { headers: { cookie } })).status).toBe(400)
    expect((await fetch(`${base}/admin/api/quotas?subjectType=role`, { headers: { cookie } })).status).toBe(400)
    expect((await fetch(`${base}/admin/api/quotas?subjectType=team&subjectId=1`, { headers: { cookie } })).status).toBe(400)
    const memberCookie = await login(base, 'worker', 'pw-12345678')
    expect((await fetch(`${base}/admin/api/quotas?subjectType=role&subjectId=user`, { headers: { cookie: memberCookie } })).status).toBe(403)
    expect((await fetch(`${base}/admin/api/quotas?subjectType=role&subjectId=user`)).status).toBe(401)
  })

  it('answers 503 when the role quota read is unavailable', async () => {
    const { base, cookie, deps } = await setup()
    const service = deps.governance as { roleQuota?: unknown }
    const original = service.roleQuota
    Object.assign(service, { roleQuota: undefined })
    try {
      expect((await fetch(`${base}/admin/api/quotas?subjectType=role&subjectId=user`, { headers: { cookie } })).status).toBe(503)
      expect((await fetch(`${base}/admin/api/quotas?subjectType=user&subjectId=99999`, { headers: { cookie } })).status).toBe(404)
    } finally {
      Object.assign(service, { roleQuota: original })
    }
  })

  it('returns JSON { error: "origin not allowed" } for /admin/api CSRF failures', async () => {
    const { base, cookie } = await setup()
    const res = await fetch(`${base}/admin/api/users`, {
      method: 'POST',
      headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.status).toBe(403)
    expect(res.headers.get('content-type')).toMatch(/json/)
    expect(await res.json()).toEqual({ error: 'origin not allowed' })
  })

  it('returns 409 when patching the last admin away', async () => {
    const { base, cookie, admin } = await setup()
    const res = await fetch(`${base}/admin/api/users/${admin.id}`, {
      method: 'PATCH',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'cannot-remove-last-admin' })
  })

  it('does not persist displayName when a later PATCH field fails', async () => {
    const { base, cookie, admin, deps } = await setup()
    const original = (await deps.users.getById(admin.id))!.displayName
    const lastAdmin = await fetch(`${base}/admin/api/users/${admin.id}`, {
      method: 'PATCH',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Should Not Stick', status: 'disabled' }),
    })
    expect(lastAdmin.status).toBe(409)
    expect((await deps.users.getById(admin.id))?.displayName).toBe(original)
    const invalidRole = await fetch(`${base}/admin/api/users/${admin.id}`, {
      method: 'PATCH',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Also Not Stick', role: 'nope' }),
    })
    expect(invalidRole.status).toBe(400)
    expect((await deps.users.getById(admin.id))?.displayName).toBe(original)
  })

  it('rewrites runtime grants when a user gains or loses the administrator role', async () => {
    const { base, cookie, root, member } = await setup()
    const grantsPath = join(root, 'users', 'worker', 'dsh', 'directory-grants.json')
    const promote = await fetch(`${base}/admin/api/users/${member.id}`, {
      method: 'PATCH',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    })
    expect(promote.status).toBe(204)
    const filesystemRoot = parse(member.homePath).root
    expect(JSON.parse(readFileSync(grantsPath, 'utf8'))).toEqual([
      { path: filesystemRoot, mode: 'rw', label: filesystemRoot },
    ])

    const demote = await fetch(`${base}/admin/api/users/${member.id}`, {
      method: 'PATCH',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'user' }),
    })
    expect(demote.status).toBe(204)
    expect(JSON.parse(readFileSync(grantsPath, 'utf8'))).toEqual([
      { path: member.homePath, mode: 'rw', label: '主目录' },
    ])
  })

  it('reports an unclassified storage error to the operator and returns a generic service error', async () => {
    const { base, cookie, deps } = await setup()
    const failure = new Error('database connection closed')
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      vi.spyOn(deps.users, 'list').mockRejectedValueOnce(failure)
      const response = await fetch(`${base}/admin/api/users`, { headers: { cookie } })
      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ error: 'internal error' })
      expect(report).toHaveBeenCalledWith('[gateway] admin api failed:', failure)
    } finally { report.mockRestore() }
  })

  it('records a service error when applying grants fails before restart', async () => {
    const { base, cookie, root, member } = await setup()
    const shared = join(root, 'shared'); mkdirSync(shared)
    const created = await fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alpha', path: shared }),
    })
    const project = await created.json() as { id: number }
    expect((await fetch(`${base}/admin/api/projects/${project.id}/members/${member.id}`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'ro' }),
    })).status).toBe(204)
    const grantsPath = join(root, 'users', 'worker', 'dsh', 'directory-grants.json')
    unlinkSync(grantsPath)
    mkdirSync(grantsPath)
    const res = await fetch(`${base}/admin/api/projects/${project.id}/members/${member.id}`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'rw' }),
    })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'internal error' })
  })

  it('filters audit entries by userId and omits detail', async () => {
    const { base, cookie, deps, member, admin } = await setup()
    deps.audit.write({ userId: member.id, action: 'login', ip: '1.1.1.1', detail: '{"password":"x"}' })
    deps.audit.write({ userId: admin.id, action: 'admin.users', ip: '2.2.2.2', detail: '{"body":true}' })
    const res = await fetch(`${base}/admin/api/audit?userId=${member.id}`, { headers: { cookie } })
    expect(res.status).toBe(200)
    const rows = await res.json() as Array<{ userId: number; action: string; detail?: string }>
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every(r => r.userId === member.id)).toBe(true)
    expect(rows.every(r => r.detail === undefined)).toBe(true)
  })

  it('rejects invalid audit filters and reports the total row count', async () => {
    const { base, cookie, deps, member } = await setup()
    deps.audit.write({ userId: member.id, action: 'login', ip: '1.1.1.1' })
    for (const bad of ['userId=abc', 'userId=-1', 'family=nonsense', 'outcome=maybe', 'from=5&to=1', 'limit=NaN']) {
      const res = await fetch(`${base}/admin/api/audit?${bad}`, { headers: { cookie } })
      expect(res.status).toBe(400)
    }
    const res = await fetch(`${base}/admin/api/audit?family=auth&userId=${member.id}`, { headers: { cookie } })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-total-count')).toBe('1')
    const rows = await res.json() as Array<{ action: string; username: string | null }>
    expect(rows).toEqual([expect.objectContaining({ action: 'login', username: 'worker' })])
  })

  it.each(['limit=1.5', 'offset=1.5', 'limit=1e100', 'offset=1e100', 'offset=9007199254740992'])(
    'rejects non-integral or unsafe audit pagination: %s', async query => {
      const { base, cookie } = await setup()
      const response = await fetch(`${base}/admin/api/audit?${query}`, { headers: { cookie } })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: 'invalid audit pagination' })
    },
  )

  it('records a failed mutating admin request once', async () => {
    const { base, cookie, deps, admin } = await setup()
    const res = await fetch(`${base}/admin/api/users/${admin.id}`, {
      method: 'DELETE', headers: { cookie, origin: base },
    })
    expect(res.status).toBe(409)
    const rows = await deps.audit.query({ action: 'admin.request' })
    expect(rows).toEqual([
      expect.objectContaining({ userId: admin.id, methodPath: `DELETE /admin/api/users/${admin.id}`, status: 409 }),
    ])
  })

  it('returns safe audit targets and revisions while withholding secrets and raw details', async () => {
    const { base, cookie, deps, admin } = await setup()
    await deps.audit.write({ userId: admin.id, action: 'admin.ssh-targets.update', status: 200,
      detail: JSON.stringify({ targetId: 17, revision: '9', name: 'private-name', password: 'fixture-secret', fields: { token: 'private' } }) })
    const res = await fetch(`${base}/admin/api/audit?action=admin.ssh-targets.update`, { headers: { cookie } })
    expect(res.status).toBe(200)
    const rows = await res.json() as Array<Record<string, unknown>>
    expect(rows[0]).toMatchObject({ outcome: 'success', metadata: { targetId: 17, revision: '9' } })
    expect(rows[0]).not.toHaveProperty('detail')
    expect(JSON.stringify(rows)).not.toContain('fixture-secret')
    expect(JSON.stringify(rows)).not.toContain('private-name')
  })

  it('rewrites grants on member write and on project delete', async () => {
    const { base, cookie, root, member, stoppedTargets } = await setup()
    const shared = join(root, 'shared'); mkdirSync(shared)
    const created = await fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alpha', path: shared }),
    })
    const project = await created.json() as { id: number }
    expect((await fetch(`${base}/admin/api/projects/${project.id}/members/${member.id}`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'rw' }),
    })).status).toBe(204)
    const grantsPath = join(root, 'users', 'worker', 'dsh', 'directory-grants.json')
    const afterAdd = JSON.parse(readFileSync(grantsPath, 'utf8')) as Array<{ label: string }>
    expect(afterAdd.some(g => g.label === 'Alpha')).toBe(true)
    expect((await fetch(`${base}/admin/api/projects/${project.id}`, {
      method: 'DELETE', headers: { cookie, origin: base },
    })).status).toBe(204)
    expect(stoppedTargets).toContainEqual({ kind: 'project', id: project.id })
    const afterDelete = JSON.parse(readFileSync(grantsPath, 'utf8')) as Array<{ label: string }>
    expect(afterDelete.some(g => g.label === 'Alpha')).toBe(false)
  })

  it('returns a conflict when a private conversation blocks member removal', async () => {
    const { base, cookie, root, member, deps } = await setup()
    const shared = join(root, 'shared-private'); mkdirSync(shared)
    const created = await fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Private', path: shared }),
    })
    const project = await created.json() as { id: number }
    deps.projects.removeMember = async () => { throw new CollaborationDeniedError('visibility-locked') }

    const response = await fetch(`${base}/admin/api/projects/${String(project.id)}/members/${String(member.id)}`, {
      method: 'DELETE', headers: { cookie, origin: base },
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'visibility-locked' })
  })

  it('requires explicit quota fields so omission cannot grant unlimited usage', async () => {
    const { base, cookie } = await setup()
    for (const body of [
      { subjectType: 'role', subjectId: 'user', tokenLimit: 100 },
      { subjectType: 'role', subjectId: 'user', companyCostMicrosLimit: 100 },
    ]) {
      const response = await fetch(`${base}/admin/api/quotas`, {
        method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(response.status).toBe(400)
      expect((await response.json() as { error: string }).error).toMatch(/required/)
    }
    expect((await fetch(`${base}/admin/api/quotas`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        subjectType: 'role', subjectId: 'user', tokenLimit: null, companyCostMicrosLimit: null,
      }),
    })).status).toBe(204)
  })
  it('shows personal Provider/model registration history without exposing secrets', async () => {
    const { base, cookie, deps, member } = await setup()
    deps.governance?.ingestRegistration({ kind: 'user', id: member.id }, {
      kind: 'model-registration', eventId: 'admin-registration-1', occurredAt: 100,
      provider: 'custom gateway', action: 'provider-created', scope: 'personal',
    })
    deps.governance?.ingestRegistration({ kind: 'user', id: member.id }, {
      kind: 'model-registration', eventId: 'admin-registration-2', occurredAt: 101,
      provider: 'custom gateway', model: 'chat-v2', action: 'model-created', scope: 'personal',
    })
    const response = await fetch(`${base}/admin/api/model-registrations?userId=${String(member.id)}`, { headers: { cookie } })
    expect(response.status).toBe(200)
    const report = await response.json() as { summary: { providerCount: number; modelCount: number }; rows: Array<Record<string, unknown>> }
    expect(report.summary).toMatchObject({ providerCount: 1, modelCount: 1 })
    expect(report.rows).toHaveLength(2)
    expect(JSON.stringify(report)).not.toContain('secret')
  })
  it('rejects invalid JSON with 400 and leaves non-api /admin unhandled', async () => {
    const { base, cookie } = await setup()
    const bad = await fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: 'not-json',
    })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ error: 'invalid json' })
    expect((await fetch(`${base}/admin`, { headers: { cookie } })).status).toBe(404)
  })
})

describe('admin desktop coordination API', () => {
  it.each(['desktop', 'terminal', 'plugin'] as const)('restricts %s qualification reads and writes to administrators with request protection', async (resource) => {
    const { base, cookie, deps } = await setup()
    const get = vi.fn(async () => ({ kind: 'user' as const, id: 1, enabled: false, revision: '0' }))
    const set = vi.fn(async () => ({ kind: 'user' as const, id: 1, enabled: true, revision: '1' }))
    deps[`${resource}Access`] = { get, set }
    const worker = await login(base, 'worker', 'pw-12345678')
    const url = `${base}/admin/api/${resource}s/permissions`
    expect((await fetch(`${url}?kind=user&id=1`, { headers: { cookie: worker } })).status).toBe(403)
    expect((await fetch(url, { method: 'POST', headers: { cookie: worker, origin: base }, body: '{}' })).status).toBe(403)
    expect((await fetch(url, { method: 'POST', headers: { cookie, origin: 'https://untrusted.example' }, body: '{}' })).status).toBe(403)
    expect(get).not.toHaveBeenCalled()
    expect(set).not.toHaveBeenCalled()
    const read = await fetch(`${url}?kind=user&id=1`, { headers: { cookie } })
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ enabled: false, revision: '0' })
    const saved = await fetch(url, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'user', id: 1, enabled: true, revision: '0' }),
    })
    expect(saved.status).toBe(200)
    expect(set).toHaveBeenCalledWith({ kind: 'user', id: 1 }, true, '0', 1)
    expect(await deps.audit.query({ action: `admin.${resource}s.permission` })).toHaveLength(1)
    set.mockRejectedValueOnce(new DesktopAccessError(409, 'desktop policy changed'))
    const stale = await fetch(url, { method: 'POST', headers: { cookie, origin: base }, body: JSON.stringify({ kind: 'user', id: 1, enabled: false, revision: '0' }) })
    expect(stale.status).toBe(409)
    expect((await fetch(`${url}?kind=all&id=1`, { headers: { cookie } })).status).toBe(400)
    delete deps[`${resource}Access`]
    expect((await fetch(`${url}?kind=user&id=1`, { headers: { cookie } })).status).toBe(503)
  })

  it('restricts memory qualification reads and writes to administrators with request protection', async () => {
    const { base, cookie, deps } = await setup()
    const get = vi.fn(async () => ({ kind: 'user' as const, id: 1, enabled: false, revision: '0' }))
    const set = vi.fn(async () => ({ kind: 'user' as const, id: 1, enabled: true, revision: '1' }))
    deps.memoryAccess = { get, set }
    const worker = await login(base, 'worker', 'pw-12345678')
    const url = `${base}/admin/api/memory/permissions`
    expect((await fetch(`${url}?kind=user&id=1`, { headers: { cookie: worker } })).status).toBe(403)
    expect((await fetch(url, { method: 'POST', headers: { cookie: worker, origin: base }, body: '{}' })).status).toBe(403)
    expect((await fetch(url, { method: 'POST', headers: { cookie, origin: 'https://untrusted.example' }, body: '{}' })).status).toBe(403)
    expect(get).not.toHaveBeenCalled()
    expect(set).not.toHaveBeenCalled()
    const read = await fetch(`${url}?kind=user&id=1`, { headers: { cookie } })
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ enabled: false, revision: '0' })
    const saved = await fetch(url, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'user', id: 1, enabled: true, revision: '0' }),
    })
    expect(saved.status).toBe(200)
    expect(set).toHaveBeenCalledWith({ kind: 'user', id: 1 }, true, '0', 1)
    expect(await deps.audit.query({ action: 'admin.memorys.permission' })).toHaveLength(1)
    set.mockRejectedValueOnce(new ResourceAccessError(409, 'memory policy changed'))
    const stale = await fetch(url, { method: 'POST', headers: { cookie, origin: base }, body: JSON.stringify({ kind: 'user', id: 1, enabled: false, revision: '0' }) })
    expect(stale.status).toBe(409)
    expect((await fetch(`${url}?kind=all&id=1`, { headers: { cookie } })).status).toBe(400)
    delete deps.memoryAccess
    expect((await fetch(`${url}?kind=user&id=1`, { headers: { cookie } })).status).toBe(503)
  })

  it('serves the steward overview and keeps steward writes admin-scoped', async () => {
    const { base, cookie, deps, admin } = await setup()
    const entries = [{
      userId: 7, username: 'root', displayName: 'Root', role: 'admin' as const,
      userStatus: 'active', membershipStatus: 'active',
      grantable: true, qualified: true, effective: true, revision: '3',
    }]
    const list = vi.fn(async () => entries)
    const get = vi.fn(async () => ({ kind: 'user' as const, id: 7, enabled: true, revision: '3' }))
    const set = vi.fn(async () => ({ kind: 'user' as const, id: 7, enabled: true, revision: '4' }))
    deps.stewardAccess = { get, set, list }

    const overview = await fetch(`${base}/admin/api/steward`, { headers: { cookie } })
    expect(overview.status).toBe(200)
    expect(await overview.json()).toEqual({ enabled: false, space: null, members: entries })
    expect(list).toHaveBeenCalledOnce()

    const url = `${base}/admin/api/steward/permissions`
    const saved = await fetch(url, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'user', id: 7, enabled: true, revision: '3' }),
    })
    expect(saved.status).toBe(200)
    expect(set).toHaveBeenCalledWith({ kind: 'user', id: 7 }, true, '3', admin.id)
    expect(await deps.audit.query({ action: 'admin.stewards.permission' })).toHaveLength(1)
    // Steward policies are user-scoped; project owners are rejected.
    expect((await fetch(url, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'project', id: 1, enabled: true, revision: '0' }),
    })).status).toBe(400)
    set.mockRejectedValueOnce(new ResourceAccessError(409, 'steward qualification requires an active organization administrator'))
    expect((await fetch(url, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'user', id: 9, enabled: true, revision: '0' }),
    })).status).toBe(409)
    delete deps.stewardAccess
    expect((await fetch(`${base}/admin/api/steward`, { headers: { cookie } })).status).toBe(503)
    expect((await fetch(`${url}?kind=user&id=7`, { headers: { cookie } })).status).toBe(503)
  })

  it('lists resources and returns a resource snapshot for administrators', async () => {
    const { base, cookie, desktops } = await setup(undefined, undefined, true)
    const acquired = await desktops!.acquire(desktopClaims(), { node: 'node-a', desktop: 'seat-1', requestId: 'r1' })
    expect(acquired.status).toBe('granted')
    const list = await fetch(`${base}/admin/api/desktops`, { headers: { cookie } })
    expect(list.status).toBe(200)
    const { resources } = await list.json() as { resources: Array<{ node: string; desktop: string; state: string }> }
    expect(resources).toEqual([expect.objectContaining({ node: 'node-a', desktop: 'seat-1', state: 'available' })])
    const detail = await fetch(`${base}/admin/api/desktops/detail?node=node-a&desktop=seat-1`, { headers: { cookie } })
    expect(detail.status).toBe(200)
    const snapshot = await detail.json() as { grants: Array<{ grantId: string; state: string }> }
    expect(snapshot.grants).toEqual([expect.objectContaining({ grantId: (acquired as { grantId: string }).grantId, state: 'held' })])
    const read = vi.spyOn(desktops!, 'snapshot')
    const history = new URL(detail.url)
    history.searchParams.set('beforeFencing', '0')
    expect((await fetch(history, { headers: { cookie } })).status).toBe(400)
    expect(read).not.toHaveBeenCalled()
    history.searchParams.set('beforePosition', '3')
    const earlier = await fetch(history, { headers: { cookie } })
    expect(earlier.status).toBe(200)
    expect(await earlier.json()).toMatchObject({ grants: snapshot.grants })
    expect(read).toHaveBeenCalledWith({ node: 'node-a', desktop: 'seat-1' }, { beforeFencing: 0, beforePosition: 3 })
  })

  it('revokes a held grant and writes an audit event', async () => {
    const { base, cookie, desktops, deps } = await setup(undefined, undefined, true)
    const acquired = await desktops!.acquire(desktopClaims(), { node: 'node-a', desktop: 'seat-1', requestId: 'r1' })
    const grantId = (acquired as { grantId: string }).grantId
    const response = await fetch(`${base}/admin/api/desktops/actions`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'revoke', grantId }),
    })
    expect(response.status).toBe(200)
    const snapshot = await desktops!.snapshot({ node: 'node-a', desktop: 'seat-1' })
    expect(snapshot.grants[0]?.state).toBe('stopping')
    const audit = await deps.audit.query({ action: 'admin.desktops.revoke' })
    expect(audit.length).toBeGreaterThan(0)
  })

  it('clears an unavailable resource and writes an audit event', async () => {
    const { base, cookie, desktops, deps, advance } = await setup(undefined, undefined, true)
    await desktops!.acquire(desktopClaims(), { node: 'node-a', desktop: 'seat-1', requestId: 'r1' })
    advance(2_000)
    await desktops!.sweep()
    advance(2_000)
    await desktops!.sweep()
    const snapshot = await desktops!.snapshot({ node: 'node-a', desktop: 'seat-1' })
    expect(snapshot.resource?.state).toBe('unavailable')
    const response = await fetch(`${base}/admin/api/desktops/actions`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'clear', node: 'node-a', desktop: 'seat-1' }),
    })
    expect(response.status).toBe(200)
    const cleared = await desktops!.snapshot({ node: 'node-a', desktop: 'seat-1' })
    expect(cleared.resource?.state).toBe('available')
    const audit = await deps.audit.query({ action: 'admin.desktops.clear' })
    expect(audit.length).toBeGreaterThan(0)
  })

  it('maps coordination errors and rejects malformed requests', async () => {
    const { base, cookie } = await setup(undefined, undefined, true)
    const missing = await fetch(`${base}/admin/api/desktops/actions`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'revoke', grantId: 'nonexistent' }),
    })
    expect(missing.status).toBe(404)
    const malformed = await fetch(`${base}/admin/api/desktops/actions`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'purge' }),
    })
    expect(malformed.status).toBe(400)
    const detail = await fetch(`${base}/admin/api/desktops/detail?node=node-a`, { headers: { cookie } })
    expect(detail.status).toBe(400)
  })

  it('reports unavailable when coordination is disabled', async () => {
    const { base, cookie } = await setup()
    const list = await fetch(`${base}/admin/api/desktops`, { headers: { cookie } })
    expect(list.status).toBe(503)
  })

  it('rejects malformed query ids before any service lookup and keeps 404 for valid missing ids', async () => {
    const { deps, base, cookie, admin, member } = await setup()
    const userLookups = vi.spyOn(deps.users, 'getById')
    const projectLookups = vi.spyOn(deps.projects, 'getById')
    try {
      const malformed = [
        '/admin/api/model-access',
        '/admin/api/model-access?userId=',
        '/admin/api/model-access?userId=abc',
        '/admin/api/model-access?userId=1.5',
        '/admin/api/model-access?userId=0',
        '/admin/api/model-access?userId=-3',
        '/admin/api/model-access?userId=Infinity',
        '/admin/api/model-access?userId=9007199254740993',
        '/admin/api/project-model-access?projectId=abc',
        '/admin/api/project-model-access?projectId=2.5',
        '/admin/api/project-model-access?projectId=0',
        '/admin/api/usage?userId=abc',
        '/admin/api/usage?userId=1e3',
        '/admin/api/usage?projectId=xyz',
        '/admin/api/usage?projectId=-1',
      ]
      for (const path of malformed) {
        const response = await fetch(`${base}${path}`, { headers: { cookie } })
        expect(response.status, path).toBe(400)
      }
      const invalidLookups = [...userLookups.mock.calls, ...projectLookups.mock.calls]
        .map(([id]) => id)
        .filter(id => typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0
          || (id !== admin.id && id !== member.id))
      expect(invalidLookups).toEqual([])

      expect((await fetch(`${base}/admin/api/model-access?userId=424242`, { headers: { cookie } })).status).toBe(404)
      expect((await fetch(`${base}/admin/api/project-model-access?projectId=424242`, { headers: { cookie } })).status).toBe(404)
      expect((await fetch(`${base}/admin/api/usage?userId=424242`, { headers: { cookie } })).status).toBe(404)
      expect((await fetch(`${base}/admin/api/usage?projectId=424242`, { headers: { cookie } })).status).toBe(404)
    } finally {
      userLookups.mockRestore()
      projectLookups.mockRestore()
    }
  })

  it('reports a failed stop after committing membership without attempting a restart', async () => {
    const { deps, base, cookie, admin, member } = await setup()
    const project = await deps.projects.create({ name: 'Stop', createdBy: admin.id })
    deps.instances.stateOf = async () => 'ready'
    deps.instances.stop = async () => { throw new RuntimeStopError(new Error('supervisor unavailable')) }
    const restart = vi.spyOn(deps.instances, 'ensureRunning')
    const res = await fetch(`${base}/admin/api/projects/${project.id}/members/${member.id}`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'rw' }),
    })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'runtime-stop-failed' })
    expect(restart).not.toHaveBeenCalled()
    expect((await deps.projects.membershipsFor?.(member.id))?.some(row => row.projectId === project.id)).toBe(true)
    expect(await deps.audit.query({ action: 'admin.instances.stop-failed' })).toMatchObject([{ userId: admin.id }])
    expect(await deps.audit.query({ action: 'admin.instances.restart-failed' })).toEqual([])
  })

  it('keeps a committed membership change when the runtime restart is audited and fails', async () => {
    const { deps, base, cookie, admin, member, root } = await setup()
    const shared = join(root, 'shared-restart')
    mkdirSync(shared)
    const created = await fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Restart', path: shared }),
    })
    const project = await created.json() as { id: number }
    // The runtime looks ready but refuses to come back up after the policy write.
    deps.instances.stateOf = async () => 'ready'
    deps.instances.ensureRunning = async () => { throw new Error('supervisor refused') }
    const res = await fetch(`${base}/admin/api/projects/${project.id}/members/${member.id}`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'rw' }),
    })
    expect(res.status).toBe(204)
    const events = await deps.audit.query({ action: 'admin.instances.restart-failed' })
    expect(events).toHaveLength(1)
    expect((await deps.projects.membershipsFor?.(member.id))?.some(row => row.projectId === project.id)).toBe(true)
  })

  it('does not let an unrelated restart-failed event hide a grants-file failure', async () => {
    const { deps, base, cookie, admin, member, root } = await setup()
    const shared = join(root, 'shared-grants')
    mkdirSync(shared)
    const created = await fetch(`${base}/admin/api/projects`, {
      method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Grants', path: shared }),
    })
    const project = await created.json() as { id: number }
    expect((await fetch(`${base}/admin/api/projects/${project.id}/members/${member.id}`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'ro' }),
    })).status).toBe(204)
    const grantsPath = join(root, 'users', 'worker', 'dsh', 'directory-grants.json')
    unlinkSync(grantsPath)
    mkdirSync(grantsPath)
    // An unrelated restart-failed row lands inside the same apply window; the
    // grants-file failure must still surface instead of being suppressed.
    const getById = deps.users.getById.bind(deps.users)
    let lookups = 0
    deps.users.getById = async (id: number) => {
      lookups += 1
      if (lookups === 2) {
        await deps.audit.write({ userId: admin.id, action: 'admin.instances.restart-failed', detail: '{"userId":99}' })
      }
      return getById(id)
    }
    const res = await fetch(`${base}/admin/api/projects/${project.id}/members/${member.id}`, {
      method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'rw' }),
    })
    expect(res.status).toBe(500)
  })
})

it('admin plugin routes preserve target identity, stream bytes and deny ordinary users', async () => {
  const { deps, base, cookie } = await setup()
  const binding = { nodeId: 'node', target: { kind: 'user' as const, id: 3 }, generation: 7 }
  const invocation = { ...binding, endpoint: 'pluginManager/installBundleStream', rpcId: '00000000-0000-4000-8000-000000000077', args: {} }
  const target = vi.fn(async () => binding)
  const bytes = new TextEncoder().encode(JSON.stringify({ rpcId: invocation.rpcId, type: 'end' }) + '\n')
  const invoked: unknown[] = []
  deps.pluginManagement = { target, async *invoke(admin, input, signal) {
    expect(admin.role).toBe('admin'); expect(signal.aborted).toBe(false); invoked.push(input)
    yield bytes
  }, async state() { throw new Error('not wired in this test') }, async overview() { throw new Error('not wired in this test') }, async inventory() { throw new Error('not wired in this test') }, async saveState() { throw new Error('not wired in this test') } }
  const bound = await fetch(`${base}/admin/api/plugins/target?kind=user&id=3`, { headers: { cookie } })
  expect(await bound.json()).toEqual(binding)
  const response = await fetch(`${base}/admin/api/plugins/invoke`, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(invocation) })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe('application/x-ndjson')
  expect(await response.text()).toBe(new TextDecoder().decode(bytes))
  expect(invoked).toEqual([invocation])
  const memberCookie = await login(base, 'worker', 'pw-12345678')
  const denied = await fetch(`${base}/admin/api/plugins/invoke`, { method: 'POST', headers: { cookie: memberCookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(invocation) })
  expect(denied.status).toBe(403)
  expect(invoked).toHaveLength(1)
})

it('keeps the organization digest model when a client submits a non-object body', async () => {
  const { deps, base, cookie, admin } = await setup()
  const setDigestModel = vi.fn(async (model: string | null) => ({ model, candidates: [] }))
  deps.progress = { setDigestModel, digestModelSettings: vi.fn(), progressForUser: vi.fn(), generateNow: vi.fn() }
  const select = (body: unknown) => fetch(`${base}/admin/api/progress/digest-model`, {
    method: 'POST', headers: { origin: base, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  for (const body of [[], 42, 'shared/model', null]) {
    const response = await select(body)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'invalid json' })
  }
  expect(setDigestModel).not.toHaveBeenCalled()
  expect((await select({ model: null })).status).toBe(200)
  expect(setDigestModel).toHaveBeenCalledExactlyOnceWith(null, admin.id)
})

it('ends an in-flight backup preview when the browser closes the request', async () => {
  const { deps, base, cookie } = await setup()
  const entered = deferred<AbortSignal | undefined>()
  const stopped = barrier()
  const controller = new AbortController()
  deps.backupWork = { create: vi.fn(), verify: vi.fn(), async previewNodeConfiguration(_id, _actor, signal) {
    entered.resolve(signal)
    if (signal) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    stopped.resolve()
    throw new BackupError(404, 'backup-not-found')
  } }
  const request = fetch(`${base}/admin/api/backups/node-configuration`, {
    method: 'POST', headers: { origin: base, cookie, 'content-type': 'application/json' },
    signal: controller.signal, body: JSON.stringify({ id: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' }),
  }).catch((error: unknown) => error)
  try {
    const lifetime = await Promise.race([entered.promise, request.then(() => { throw new Error('preview not started') })])
    expect(lifetime?.aborted).toBe(false)
    controller.abort()
    await stopped.promise
    expect(lifetime?.aborted).toBe(true)
  } finally { controller.abort(); await request }
})

it.each(['verify', 'node-configuration'])('refuses malformed %s backup selections before invoking its service', async operation => {
  const { deps, base, cookie } = await setup()
  const lookup = vi.fn(async () => { throw new BackupError(404, 'backup-not-found') })
  deps.backups = { list: lookup, get: lookup, record: lookup, setVerified: lookup }
  deps.backupWork = { create: lookup, verify: lookup, previewNodeConfiguration: lookup }
  const request = (selection: Record<string, unknown>) => fetch(`${base}/admin/api/backups/${operation}`, {
    method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ ...selection, actorUserId: 999 }),
  })
  for (const selection of [{}, { id: null }, { id: 17 }, { id: 'invalid' }, { id: '-'.repeat(36) }, { id: 'f'.repeat(36) }, { id: 'a'.repeat(32) }]) {
    const response = await request(selection)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: typeof selection.id === 'string' ? 'invalid-backup-id' : 'backup-id-required' })
  }
  expect(lookup).not.toHaveBeenCalled()
  const id = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', response = await request({ id })
  expect(response.status).toBe(404); expect(await response.json()).toEqual({ error: 'backup-not-found' })
  const administrator = (await deps.users.list()).find(user => user.username === 'boss')!
  if (operation === 'verify') expect(lookup).toHaveBeenCalledExactlyOnceWith(id, undefined, administrator.id)
  else expect(lookup).toHaveBeenCalledExactlyOnceWith(id, administrator.id, expect.any(AbortSignal))
})

it('aggregates requested deployment sections in one /admin/api/deployment/overview read with per-slice error isolation', async () => {
  const { deps, base, cookie } = await setup()
  deps.cfg.releaseId = 'coharness-fixture-release'
  deps.maintenance = {
    administration: async () => ({
      mode: 'serving', maintenanceEpoch: '1', writeEpoch: '2', reason: null,
      enteredAt: null, updatedAt: '2026-11-23T00:00:00Z', nodes: [], writersQuiesced: true, operations: [],
    }),
    state: vi.fn(),
    enterMaintenance: vi.fn(),
    exitMaintenance: vi.fn(),
    setNodeStatus: vi.fn(),
    listOperations: vi.fn(),
    requestRestore: vi.fn(),
    logOperation: vi.fn(),
  }
  deps.backups = {
    list: async () => [],
    get: async () => { throw new Error('unused') },
    record: async () => { throw new Error('unused') },
    setVerified: async () => { throw new Error('unused') },
  }
  deps.tunnelAccess = {
    view: async () => ({
      supported: true, binary: null, mode: 'off', desired: 'stopped', state: 'stopped',
      publicUrl: null, hostname: null, domain: null, apiTokenConfigured: false,
      lastError: null, revision: 1, startedAt: null, updatedAt: '2026-11-23T00:00:00Z',
    }),
    install: vi.fn(),
    startQuick: vi.fn(),
    startNamed: vi.fn(),
    stop: vi.fn(),
    clear: vi.fn(),
  }

  const invalid = await fetch(`${base}/admin/api/deployment/overview?sections=deployment,bogus`, { headers: { cookie } })
  expect(invalid.status).toBe(400)
  expect(await invalid.json()).toEqual({ error: 'invalid-deployment-overview-sections' })

  const response = await fetch(`${base}/admin/api/deployment/overview?sections=deployment,backups,tunnel,nodeConfiguration`, {
    headers: { cookie },
  })
  expect(response.status).toBe(200)
  const payload = await response.json() as { sections: Record<string, { ok: boolean; status?: number; error?: string; value?: unknown }> }
  expect(payload.sections.deployment).toMatchObject({ ok: true, value: { mode: 'serving', releaseId: 'coharness-fixture-release', migrations: null } })
  const individual = await fetch(`${base}/admin/api/deployment`, { headers: { cookie } })
  expect(await individual.json()).toEqual(payload.sections.deployment!.value)
  delete deps.cfg.releaseId
  const unconfigured = await fetch(`${base}/admin/api/deployment`, { headers: { cookie } })
  expect(await unconfigured.json()).not.toHaveProperty('releaseId')
  expect(payload.sections.backups).toEqual({ ok: true, value: { backups: [] } })
  expect(payload.sections.tunnel).toMatchObject({ ok: true, value: { mode: 'off', revision: 1 } })
  expect(payload.sections.nodeConfiguration).toEqual({ ok: false, status: 503, error: 'node-configuration-unavailable' })
  expect(payload.sections.nodeAccess).toBeUndefined()

  const memberCookie = await login(base, 'worker', 'pw-12345678')
  const denied = await fetch(`${base}/admin/api/deployment/overview?sections=deployment`, { headers: { cookie: memberCookie } })
  expect(denied.status).toBe(403)
})

it('stops every Runtime and records the status audit even when one Runtime stop fails during user disable', async () => {
  const { base, cookie, member, deps } = await setup()
  const stopped: unknown[] = []
  const targets = [
    { kind: 'user' as const, id: member.id, runtimeId: '00000000-0000-4000-8000-000000000001' as never },
    { kind: 'user' as const, id: member.id, runtimeId: '00000000-0000-4000-8000-000000000002' as never },
  ]
  deps.instances.targetsForOwner = vi.fn(async () => targets)
  deps.instances.stop = vi.fn(async (target: RuntimeTargetInput): Promise<RuntimeStopReceipt> => {
    stopped.push(target)
    if (target === targets[0]) throw new RuntimeStopError(new Error('simulated stop failure'))
    return { generation: 1, shutdownOutcome: 'confirmed' }
  })

  const res = await fetch(`${base}/admin/api/users/${member.id}`, {
    method: 'PATCH',
    headers: { cookie, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'disabled' }),
  })
  expect(res.status).toBe(503)
  expect(await res.json()).toEqual({ error: 'runtime-stop-failed' })
  expect(stopped).toEqual(targets)
  expect((await deps.users.getById(member.id))?.status).toBe('disabled')
  const auditEvents = await deps.audit.query({ action: 'admin.users.status' })
  expect(auditEvents.some(event => event.action === 'admin.users.status' && event.detail.includes(`"id":${member.id}`))).toBe(true)
})
