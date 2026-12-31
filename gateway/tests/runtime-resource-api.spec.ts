/** Real bearer, principal, execution-scope and PostgreSQL admission integration. @module */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Pool, PoolClient } from 'pg'
import { RESOURCE_ACTIVE_MODEL_CHECK_HEADER, RESOURCE_BLOCKER_HEADER, RESOURCE_CHANGE_CURSOR_HEADER, RESOURCE_CHANGE_WAIT_TIMING_HEADER,
  RESOURCE_GRANT_AGE_HEADER, RESOURCE_INGRESS_TIMING_HEADER, RESOURCE_PHASE_TIMING_HEADER, RESOURCE_PRESSURE_HEADER,
  RESOURCE_QUALIFIED_GRANT_HEADER, RESOURCE_UNRESERVED_HEADER } from '@deepseek-ai/dsh-resource-budget/wire'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NodeResourceBudgetConfig } from '../src/node-resource-budget.ts'
import { InstanceManager } from '../src/instances.ts'
import { OperationTimings, timeResourceBearer } from '../src/operation-timing.ts'
import { PostgresAuditService } from '../src/postgres/audit-service.ts'
import { PostgresAuthService } from '../src/postgres/auth-service.ts'
import { PostgresCollaborationService } from '../src/postgres/collaboration-service.ts'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
import { PostgresInstanceRepository } from '../src/postgres/instance-repository.ts'
import { PostgresMaintenanceService } from '../src/postgres/maintenance-service.ts'
import { PostgresProjectService } from '../src/postgres/project-service.ts'
import { PostgresResourceDiagnostics } from '../src/postgres/resource-diagnostics.ts'
import { PostgresUserService } from '../src/postgres/user-service.ts'
import { PRINCIPAL_HEADER } from '../src/principal.ts'
import type { ResourceDiagnosticsPage } from '../src/resource-diagnostics.ts'
import type { RuntimeNodeId } from '../src/runtime-catalog.ts'
import { createGatewayServer } from '../src/server.ts'
import { createExecutionFixture } from './execution-fixture.ts'
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'
import { testConfig } from './test-config.ts'

const databaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const describePg = databaseUrl === undefined ? describe.skip : describe
const config: NodeResourceBudgetConfig = {
  sampleMs: 500, staleMs: 2000, cpuTarget: 0.85, eventLoopTargetMs: 100, linuxMemoryReserveRatio: 0.1,
  maxQueued: 16, maxQueuedPerUser: 8, maxQueuedPerProject: 8, maxQueuedBytes: 64 * 1024, maxWaitMs: 30_000,
}
const path = (action: string): string => `/internal/runtime/resources/${action}`
const operation = (sequence: number) => ({ sequence, requestId: randomUUID() })
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })

describePg('Runtime resource HTTP admission', () => {
  let pool: Pool
  beforeAll(async () => {
    pool = createPostgresPool(databaseUrl!, { max: 8 })
    await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
  })
  afterAll(async () => { await pool?.end() })

  async function fixture(options: Parameters<typeof createExecutionFixture>[1] = {}) {
    const f = await createExecutionFixture(pool, { ...options, resourceBudget: config })
    cleanups.push(f.dispose)
    for (const runtime of [f.project, f.other, f.personal, f.peerPersonal]) {
      expect(await f.call(path('register'), {}, undefined, runtime)).toEqual({ status: 200, body: { nextSequence: 1, policy: config } })
    }
    const grant = (count: number) => pool.query(`UPDATE harness.node_resource_state SET credits=credits+$3,valid_until='infinity'
      WHERE organization_id=$1 AND node_id=$2`, [f.organizationId, f.context.nodeId, count])
    return { ...f, grant }
  }

  it('distinguishes same-kind ancestors and their current occupancy without changing the strict status response', async () => {
    const f = await fixture()
    const parent = await f.session(f.personal)
    const child = await f.session(f.personal, parent)
    const { body: state } = await f.enter(parent, await f.admit(parent, f.admin, f.personal), f.personal)
    const inherited = await f.call<{ scopeId: string }>('inherit', { sessionId: child, parentSessionId: parent,
      inputs: state.inputs, scopeId: state.scopeId, primaryActorUserId: state.primaryActorUserId, unverifiedHistory: false }, undefined, f.personal)
    expect(inherited.status).toBe(200)
    const send = async (action: string, value: object) => {
      const response = await fetch(f.base + path(action), { method: 'POST', headers: f.headers(f.personal), body: JSON.stringify(value) })
      const body: unknown = await response.json()
      expect(response.status).toBe(200)
      return { body, blocker: response.headers.get(RESOURCE_BLOCKER_HEADER), pressure: response.headers.get(RESOURCE_PRESSURE_HEADER),
        unreserved: response.headers.get(RESOURCE_UNRESERVED_HEADER) }
    }
    const submit = (ref: ReturnType<typeof operation>, sessionId: string, kind = 'model') =>
      send('request', { ...ref, kind, origin: { kind: 'session', sessionId, scopeId: sessionId === child ? inherited.body.scopeId : state.scopeId } })
    const watch = () => pool.query(`SELECT uncertain_since::text FROM harness.node_resource_requests
      WHERE organization_id=$1 AND sequence=1`, [f.organizationId])
    const sample = { maintenanceEpoch: 0n, cpu: 0.1, memory: 'normal' as const, eventLoopMs: 1, parallelism: 4 }
    const first = operation(1), other = operation(3)
    const body = { state: 'refused', reason: 'nested-capacity' }
    await f.grant(1)
    expect(await submit(first, parent)).toEqual({ body: { state: 'active' }, blocker: null, pressure: null, unreserved: null })
    expect(await submit(operation(2), child)).toEqual({ body, blocker: 'active', pressure: 'exhausted', unreserved: '1' })
    await f.grant(1)
    expect(await submit(other, child)).toMatchObject({ body: { state: 'active' } })
    await send('finish', { ...first, outcome: 'uncertain' })
    const since = (await watch()).rows
    expect(since).toEqual([{ uncertain_since: expect.any(String) }])
    await send('finish', { ...first, outcome: 'uncertain' })
    expect(await f.call(path('finish'), { ...first, outcome: 'not-started' }, undefined, f.personal))
      .toEqual({ status: 409, body: { error: 'resource-uncertain-operation' } })
    expect((await watch()).rows).toEqual(since)
    await f.resourceBudget!.observe({ ...sample, capturedAt: performance.now(), memoryAvailableRatio: config.linuxMemoryReserveRatio })
    expect(await submit(operation(4), child)).toEqual({ body, blocker: 'both', pressure: 'memory', unreserved: '1' })
    await send('finish', { ...other, outcome: 'not-started' })
    await f.resourceBudget!.observe({ ...sample, capturedAt: performance.now(), cpu: config.cpuTarget })
    expect(await submit(operation(5), child)).toEqual({ body, blocker: 'uncertain', pressure: 'cpu', unreserved: '1' })
    const process = operation(6)
    expect(await submit(process, child, 'process')).toEqual({ body: { state: 'queued' }, blocker: null, pressure: 'cpu', unreserved: null })
    await f.resourceBudget!.observe({ ...sample, capturedAt: performance.now(), eventLoopMs: config.eventLoopTargetMs })
    expect(await send('statuses', { operations: [first, process] })).toEqual({
      body: [{ state: 'uncertain' }, { state: 'queued' }], blocker: null, pressure: 'event-loop', unreserved: null,
    })
    await pool.query("UPDATE harness.node_resource_state SET valid_until=clock_timestamp() WHERE organization_id=$1", [f.organizationId])
    expect(await send('statuses', { operations: [process] })).toMatchObject({ pressure: 'stale' })
    const diagnostics = new PostgresResourceDiagnostics(f.context, { pageSize: 10, maxBytes: 16_384 }, 30_000)
    const page = await diagnostics.page(f.admin, new URLSearchParams())
    expect(page).toMatchObject({ reason: 'stale', credits: 0, rejected: 3, rejections: { 'nested-capacity': 3 },
      totals: { active: 0, queued: 1, uncertain: 1 }, sample: { eventLoopMs: config.eventLoopTargetMs } })
    const detail = await diagnostics.page(f.admin, new URLSearchParams({ runtimeId: f.personal.runtimeId, generation: String(f.personal.generation) }))
    expect(detail.reservations).toMatchObject([
      { sessionId: parent, kind: 'model', state: 'uncertain', operationId: first.requestId, uncertainMs: expect.any(Number) },
      { sessionId: child, kind: 'process', state: 'queued', operationId: process.requestId, uncertainMs: null },
    ])
    await send('finish', { ...first, outcome: 'quiescent' })
    expect(await submit(operation(7), child)).toEqual({ body: { state: 'queued' }, blocker: null, pressure: 'stale', unreserved: null })
  })

  it('accepts pre-diagnostics SQL calls and counts a rejected sequence once without a reservation', async () => {
    const f = await fixture(), { id, generation, runtimeId } = f.personal
    const legacy = () => pool.query(`SELECT * FROM harness.request_node_resource($1,$2,'user',$3,$4,$5,NULL,$6::jsonb,
      1,$7,'process',$3,0,NULL,'metadata',$8,NULL,'runtime',false)`,
    [f.organizationId, f.context.nodeId, id, generation, runtimeId, JSON.stringify(config), randomUUID(), config.maxQueuedBytes + 1])
    await f.grant(1)
    expect((await legacy()).rows).toEqual([{ limits: config, state: 'refused', refusal: 'queue-bytes' }])
    expect((await legacy()).rows).toEqual([{ limits: config, state: 'closed', refusal: null }])
    const diagnostics = new PostgresResourceDiagnostics(f.context, { pageSize: 1, maxBytes: 16_384 }, 30_000)
    const page = await diagnostics.page(f.admin, new URLSearchParams())
    expect(page).toMatchObject({ credits: 1, reason: null, rejected: 1, rejections: { 'queue-bytes': 1 },
      totals: { queued: 0, active: 0, uncertain: 0 } })
  })

  it('keeps post-reservation revocations eligible for cancellation and never advertises an unreserved refusal', async () => {
    const f = await fixture()
    const ref = operation(1), budget = f.resourceBudget!
    const original = budget.requestWithDiagnostics.bind(budget)
    vi.spyOn(budget, 'requestWithDiagnostics').mockImplementationOnce(async (...args) => {
      const decision = await original(...args)
      await pool.query('DELETE FROM harness.project_members WHERE project_id=$1 AND user_id=$2', [f.project.uuid, f.member.uuid])
      return decision
    })
    await f.grant(1)
    const origin = { kind: 'principal', assertion: f.headers(f.project, f.member)[PRINCIPAL_HEADER] }
    const response = await fetch(f.base + path('request'), { method: 'POST', headers: f.headers(f.project),
      body: JSON.stringify({ ...ref, kind: 'model', origin }) })
    expect(await response.json()).toEqual({ state: 'refused', reason: 'authority-unavailable' })
    for (const header of [RESOURCE_BLOCKER_HEADER, RESOURCE_UNRESERVED_HEADER, RESOURCE_PRESSURE_HEADER]) {
      expect(response.headers.has(header)).toBe(false)
    }
    expect((await budget.snapshot()).kinds.model.active).toBe(1)
    expect(await f.call(path('finish'), { ...ref, outcome: 'not-started' })).toEqual({ status: 200, body: {} })
    expect((await budget.snapshot()).kinds.model.active).toBe(0)
  })

  it('serves bounded read-only diagnostics for an administrator on the selected computer and exact generation', async () => {
    const f = await fixture()
    const root = await mkdtemp(join(tmpdir(), 'admin-resource-diagnostics-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const cfg = testConfig(root), limits = { pageSize: 4, maxBytes: 16_384 }
    const diagnostics = new PostgresResourceDiagnostics(f.context, limits, cfg.runtimeCleanupTimeoutMs)
    const server = createGatewayServer({ cfg, users: new PostgresUserService(f.context, cfg),
      auth: new PostgresAuthService(f.context, cfg), projects: new PostgresProjectService(f.context, cfg),
      audit: new PostgresAuditService(f.context), instances: new InstanceManager(f.instances, cfg), resourceDiagnostics: diagnostics,
      nodeServiceIdentity: { nodeId: f.context.nodeId as RuntimeNodeId, organizationId: f.organizationId,
        authorize: async () => { throw new Error('No node bridge in this fixture') } } })
    cleanups.push(() => new Promise<void>((closed, reject) => {
      server.close(error => error === undefined ? closed() : reject(error))
      server.closeAllConnections()
    }))
    await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    cfg.publicOrigins.push(base)
    const url = base + '/admin/api/performance/resources'
    const login = async (id: string) => {
      const token = randomUUID()
      await pool.query(`INSERT INTO harness.auth_sessions(organization_id,user_id,token_hash,created_at,expires_at,absolute_expires_at,last_seen_at)
        VALUES($1,$2,$3,now(),now()+interval '10 minutes',now()+interval '20 minutes',now())`,
      [f.organizationId, id, createHash('sha256').update(token).digest()])
      return { cookie: 'hgw_session=' + token, origin: base }
    }
    const headers = await login(f.admin.uuid)
    expect((await fetch(url)).status).toBe(401)
    expect((await fetch(url, { headers: await login(f.member.uuid) })).status).toBe(403)
    expect((await fetch(url, { headers, method: 'POST' })).status).toBe(405)
    const remoteNode = new URLSearchParams({ dshNode: randomUUID() })
    expect((await fetch(url + '?' + remoteNode.toString(), { headers })).status).toBe(503)
    await expect(diagnostics.page(f.admin, remoteNode)).rejects.toMatchObject({ code: 'runtime-catalog/target-mismatch' })
    for (const bad of ['generation=1', 'limit=0', 'limit=5', 'limit=1&limit=1', 'cursor=_',
      'runtimeId=invalid&generation=1', `runtimeId=${f.project.runtimeId}&generation=0`]) {
      expect((await fetch(url + '?' + bad, { headers })).status, bad).toBe(400)
    }
    const refs = [operation(1), operation(2), operation(3)]
    await f.grant(2)
    for (const ref of refs) {
      expect((await f.call(path('request'), { ...ref, kind: 'model', origin: { kind: 'runtime' } })).status).toBe(200)
    }
    expect((await f.call(path('finish'), { ...refs[0], outcome: 'uncertain' })).status).toBe(200)
    const read = async (query: string) => {
      const res = await fetch(url + '?' + query, { headers })
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      return await res.json() as ResourceDiagnosticsPage
    }
    const query = 'dshNode=' + f.context.nodeId
    const first = await read(query + '&limit=1')
    expect(first).toMatchObject({ nodeId: f.context.nodeId, nodeName: f.context.nodeName,
      totals: { active: 1, uncertain: 1, queued: 1 }, limits: { uncertainWarningMs: cfg.runtimeCleanupTimeoutMs },
      nextCursor: expect.any(String), sample: null, reservations: [] })
    expect(first.owners).toMatchObject([{ kind: 'project', name: 'first', ownerId: f.project.id, runtimeId: f.project.runtimeId,
      generation: f.project.generation, active: 1, uncertain: 1, queued: 1, restartable: true,
      oldestQueuedMs: expect.any(Number), oldestActiveMs: expect.any(Number), oldestUncertainMs: expect.any(Number) }])
    const rest = await read(query + '&cursor=' + first.nextCursor!)
    expect(rest.nextCursor).toBeNull()
    expect(rest.owners.map(owner => owner.runtimeId)).toEqual([f.other.runtimeId, f.personal.runtimeId, f.peerPersonal.runtimeId])
    const focus = query + '&runtimeId=' + f.project.runtimeId + '&generation=' + String(f.project.generation)
    expect((await fetch(url + '?' + focus + '&cursor=' + first.nextCursor!, { headers })).status).toBe(400)
    expect((await fetch(url + '?runtimeId=' + randomUUID() + '&generation=1', { headers })).status).toBe(404)
    const detail = await read(focus + '&limit=2')
    expect(detail.owners).toEqual([])
    expect(detail.reservations.map(item => item.operationId)).toEqual(refs.slice(0, 2).map(item => item.requestId))
    const remaining = await read(focus + '&cursor=' + detail.nextCursor!)
    expect(remaining.reservations).toMatchObject([{ operationId: refs[2]!.requestId, state: 'queued' }])
    expect(remaining.nextCursor).toBeNull()
    const encoded = JSON.stringify([first, rest, detail, remaining])
    for (const secret of [f.admin.uuid, f.personal.token, f.admin.homePath, 'principal_admin', 'fingerprint', 'scope_id']) {
      expect(encoded).not.toContain(secret)
    }

    const cursor = new URLSearchParams({ cursor: first.nextCursor! })
    await expect(diagnostics.page(f.peer, cursor)).rejects.toMatchObject({ code: 'runtime-catalog/invalid-cursor' })
    const capped = new PostgresResourceDiagnostics(f.context, { ...limits, maxBytes: Buffer.byteLength(JSON.stringify(first)) + 20 }, cfg.runtimeCleanupTimeoutMs)
    expect((await capped.page(f.admin, new URLSearchParams())).owners).toHaveLength(1)
    const tiny = new PostgresResourceDiagnostics(f.context, { ...limits, maxBytes: 5 }, cfg.runtimeCleanupTimeoutMs)
    await expect(tiny.page(f.admin, new URLSearchParams())).rejects.toMatchObject({ status: 413 })
    await pool.query('UPDATE harness.node_resource_requests SET uncertain_since=NULL WHERE organization_id=$1 AND sequence=1', [f.organizationId])
    await f.instances.markStopping({ kind: 'project', id: f.project.id }, f.project.generation)
    expect((await read(query + '&limit=1')).owners[0]).toMatchObject({ restartable: false, uncertain: 1, oldestUncertainMs: null })
    expect((await f.resourceBudget!.snapshot()).kinds.model).toMatchObject({ active: 2, uncertain: 1, queued: 1 })
    await pool.query("UPDATE harness.memberships SET role='member' WHERE user_id=$1", [f.admin.uuid])
    await expect(diagnostics.page(f.admin, cursor)).rejects.toMatchObject({ status: 403 })
  })

  it('attributes one queued bearer query to its own resource exchange', async () => {
    const limited = createPostgresPool(databaseUrl!, { max: 1 })
    cleanups.push(() => limited.end())
    const ring = new OperationTimings(3)
    const server = createServer((req, res) => {
      void ring.run(req, res, async () => {
        await timeResourceBearer(() => limited.query('SELECT 1'))
        await limited.query('SELECT 2')
        res.end()
      }).catch(() => { res.statusCode = 500; res.end() })
    })
    cleanups.push(() => new Promise<void>((closed, reject) => {
      server.close(error => error === undefined ? closed() : reject(error))
      server.closeAllConnections()
    }))
    await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/runtime/resources`
    const held = await limited.connect()
    const request = fetch(`${url}/request`, { method: 'POST' })
    try {
      await expect.poll(() => limited.waitingCount).toBe(1)
    } finally { held.release() }
    const submitted = await request
    expect(submitted.status).toBe(200)
    await submitted.text()
    const statuses = await fetch(`${url}/statuses`, { method: 'POST' })
    expect(statuses.status).toBe(200)
    await statuses.text()
    const finishId = randomUUID()
    const completed = await fetch(`${url}/finish`, { method: 'POST', headers: { 'x-dsh-operation-id': finishId } })
    expect(completed.status).toBe(200)
    await completed.text()
    expect(ring.samples()).toMatchObject(['resourceRequest', 'resourceStatuses', 'resourceFinish'].map(operation => ({
      operation, resourceBearerDatabase: { queries: 1, queryMs: expect.any(Number), poolWaitMs: expect.any(Number), connectionSetupMs: 0 },
      sql: { governance: { count: 2 } }, databaseCheckout: { governance: { reused: 2, opened: 0 } },
    })))
    expect(ring.samples()[0]!.resourceBearerDatabase!.poolWaitMs).toBeGreaterThan(0)
    expect(submitted.headers.get('x-dsh-operation-id')).toBe(ring.samples()[0]!.id)
    expect(statuses.headers.get('x-dsh-operation-id')).toBe(ring.samples()[1]!.id)
    expect(completed.headers.get('x-dsh-operation-id')).toBe(finishId)
  })

  it('reserves a known personal model operation once after rechecking scope, permission, lease and epoch', async () => {
    const resourceCheckout = new AsyncLocalStorage<number>()
    const f = await fixture({ executionWriteEpoch: 1n, resourceStatusWaitMs: 1500, resourceCheckout,
      performanceEnabled: true, nodeConnection: { id: randomUUID(), epoch: 1 } })
    const root = await mkdtemp(join(tmpdir(), 'hgw-resource-admission-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const cfg = testConfig(root)
    const credentials = new PostgresInstanceRepository(f.context, cfg.instancePortBase, undefined, undefined, 60_000)
    for (const runtime of [f.personal, f.peerPersonal]) expect(await credentials.authenticateRuntimeToken(runtime.token)).not.toBeNull()
    const authenticate = vi.fn(async (token: string) => await f.instances.authenticateRuntimeToken(token) ?? false)
    const maintenance = new PostgresMaintenanceService(f.context, cfg.nodeStaleMs)
    const maintenanceGate = vi.fn(async () => (await maintenance.writeGate(1n)).verdict)
    const timings = new OperationTimings(4)
    let writers = 0
    const runtime = Object.assign((...args: Parameters<typeof f.handler>) =>
      timings.run(args[0], args[1], () => f.handler(...args)), f.handler)
    const server = createGatewayServer({ cfg, resourceCheckout, maintenanceGate, users: new PostgresUserService(f.context, cfg),
      auth: new PostgresAuthService(f.context, cfg), projects: new PostgresProjectService(f.context, cfg),
      audit: new PostgresAuditService(f.context), instances: new InstanceManager(f.instances, cfg),
      writerSpan() { writers += 1; return () => { writers -= 1 } } }, {
      runtime,
      runtimeAuthorize: req => authenticate(req.headers.authorization?.slice('Bearer '.length) ?? ''),
      runtimePersonalExecutionCandidate: req => credentials.personalExecutionCandidate(req.headers.authorization?.slice('Bearer '.length) ?? ''),
      runtimePersonalExecutionStopGate: () => 'open',
    })
    cleanups.push(() => new Promise<void>((closed, reject) => {
      server.close(error => error === undefined ? closed() : reject(error))
      server.closeAllConnections()
    }))
    await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
    const http = (action: string, payload: object, runtime = f.personal, headers: Record<string, string> = {}) => {
      const endpoint = action === 'enter' ? '/internal/runtime/execution/enter' : path(action)
      return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${endpoint}`, {
        method: 'POST', body: JSON.stringify(payload), headers: { ...f.headers(runtime), ...headers },
      })
    }
    const call = async <Body = unknown>(...args: Parameters<typeof http>) => {
      const response = await http(...args)
      return { status: response.status, body: await response.json() as Body }
    }
    const sessionId = await f.session(f.personal)
    const input = await f.admit(sessionId, f.admin, f.personal)
    const entry = { sessionId, inputId: input.inputId, messageId: input.messageId, contentHash: input.contentHash, currentScopeId: null }
    expect((await call('enter', { ...entry, contentHash: '0'.repeat(64) })).status).toBe(403)
    expect(await call('enter', entry, f.peerPersonal)).toMatchObject({ status: 404 })
    const [entered, replay] = await Promise.all([call<{ scopeId: string }>('enter', entry), call('enter', entry)])
    expect(entered).toMatchObject({ status: 200, body: { scopeId: expect.any(String) } })
    expect(replay).toEqual(entered)
    expect(await pool.query('SELECT 1 FROM harness.execution_scopes WHERE organization_id=$1 AND session_id=$2',
      [f.organizationId, sessionId])).toMatchObject({ rowCount: 1 })
    expect(timings.samples().filter(sample => sample.operation === 'executionEnter' && sample.status === 200)
      .some(sample => sample.sql.governance.count <= 3)).toBe(true)
    authenticate.mockClear()
    maintenanceGate.mockClear()
    const request = { ...operation(1), kind: 'model', origin: { kind: 'session', sessionId, scopeId: entered.body.scopeId } }
    const reservations = async () => (await pool.query('SELECT sequence FROM harness.node_resource_requests WHERE organization_id=$1 ORDER BY sequence',
      [f.organizationId])).rows.map(row => String(row.sequence))
    const grant = (enabled: boolean, client: Pool | PoolClient = pool) => client.query(`UPDATE harness.computer_use_permissions SET enabled=$4
      WHERE organization_id=$1 AND node_id=$2 AND user_id=$3`, [f.organizationId, f.context.nodeId, f.admin.uuid, enabled])

    expect(await call('request', request, f.peerPersonal)).toMatchObject({ status: 403, body: { error: 'execution-forbidden' } })
    const blocker = await pool.connect()
    let pending: ReturnType<typeof call> | undefined
    try {
      await blocker.query('BEGIN')
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid
      await blocker.query('SELECT 1 FROM harness.node_resource_state WHERE organization_id=$1 AND node_id=$2 FOR UPDATE',
        [f.organizationId, f.context.nodeId])
      pending = call('request', request)
      void pending.catch(() => { /* The test awaits the result after releasing its lock. */ })
      await expect.poll(async () => (await pool.query<{ blocked: boolean }>(`SELECT EXISTS(SELECT FROM pg_stat_activity
        WHERE $1::int=ANY(pg_blocking_pids(pid))) blocked`, [pid])).rows[0]!.blocked, { timeout: 3000 }).toBe(true)
      await blocker.query('SELECT 1 FROM harness.users WHERE id=$1 FOR UPDATE', [f.admin.uuid])
      await grant(false, blocker)
      await blocker.query('COMMIT')
    } finally {
      try { await blocker.query('ROLLBACK') } finally { blocker.release() }
      await pending?.catch(() => { /* Release the observed request if the concurrent setup failed. */ })
    }
    expect(await pending).toMatchObject({ status: 401, body: { error: 'invalid-runtime-token' } })
    expect(await reservations()).toEqual([])
    await grant(true)
    await pool.query('UPDATE harness.node_agents SET lease_expires_at=clock_timestamp() WHERE organization_id=$1', [f.organizationId])
    expect(await call('request', request)).toMatchObject({ status: 401, body: { error: 'invalid-runtime-token' } })
    expect(await reservations()).toEqual([])
    await pool.query("UPDATE harness.node_agents SET lease_expires_at=clock_timestamp()+interval '1 hour' WHERE organization_id=$1", [f.organizationId])
    await f.grant(1)
    const granted = { status: 200, body: { state: 'active' } }
    const submissionResponse = await http('request', request)
    expect(submissionResponse.headers.get(RESOURCE_QUALIFIED_GRANT_HEADER)).toBe('1')
    expect({ status: submissionResponse.status, body: await submissionResponse.json() }).toEqual(granted)
    expect(timings.samples().at(-1)?.sql.governance.count).toBe(1)
    expect(await call('request', request)).toEqual(granted)
    expect(timings.samples().at(-1)?.sql.governance.count).toBe(1)
    expect(await reservations()).toEqual(['1'])
    await pool.query(`UPDATE harness.node_resource_state SET limits=jsonb_set(limits,'{sampleMs}','400')
      WHERE organization_id=$1 AND node_id=$2`, [f.organizationId, f.context.nodeId])
    expect(await call('request', request)).toEqual(granted)
    expect(timings.samples().at(-1)?.sql.governance.count).toBe(4)
    await pool.query(`UPDATE harness.node_resource_state SET limits=jsonb_set(limits,'{sampleMs}','0')
      WHERE organization_id=$1 AND node_id=$2`, [f.organizationId, f.context.nodeId])
    expect(await call('request', { ...request, ...operation(2) })).toEqual({ status: 400, body: { error: 'resource-message' } })
    expect(await reservations()).toEqual(['1'])
    expect((await pool.query('SELECT last_sequence::int FROM harness.node_resource_runtimes WHERE organization_id=$1 AND runtime_id=$2',
      [f.organizationId, f.personal.runtimeId])).rows).toEqual([{ last_sequence: 1 }])
    await pool.query(`UPDATE harness.node_resource_state SET limits=$3::jsonb WHERE organization_id=$1 AND node_id=$2`,
      [f.organizationId, f.context.nodeId, JSON.stringify(config)])
    expect(authenticate).not.toHaveBeenCalled()
    expect(maintenanceGate).not.toHaveBeenCalled()
    const check = { operations: [{ sequence: request.sequence, requestId: request.requestId }] }
    const hint = { [RESOURCE_ACTIVE_MODEL_CHECK_HEADER]: '1' }
    const active = { status: 200, body: [{ state: 'active' }] }
    expect(await call('statuses', check)).toEqual(active)
    const ordinaryQueries = timings.samples().at(-1)!.sql.governance.count
    expect(await call('statuses', check, f.personal, hint)).toEqual(active)
    expect(ordinaryQueries).toBeGreaterThan(1)
    expect(timings.samples().at(-1)?.sql.governance.count).toBe(1)
    expect(await call('statuses', { operations: [operation(1)] }, f.personal, hint)).toEqual({
      status: 409, body: { error: 'resource-owner-mismatch' },
    })
    const otherSession = await f.session(f.personal)
    const anotherInput = await f.admit(otherSession, f.admin, f.personal)
    const otherEntry = await call<{ scopeId: string }>('enter', { sessionId: otherSession, inputId: anotherInput.inputId,
      messageId: anotherInput.messageId, contentHash: anotherInput.contentHash, currentScopeId: null })
    expect(otherEntry.status).toBe(200)
    const queued = operation(2)
    const submission = await http('request', { ...queued, kind: 'model',
      origin: { kind: 'session', sessionId: otherSession, scopeId: otherEntry.body.scopeId } })
    expect(await submission.json()).toEqual({ state: 'queued' })
    expect(timings.samples().at(-1)).toMatchObject({
      operation: 'resourceRequest',
      resourceQueue: { reason: 'no-local-observation' },
    })
    const cursor = submission.headers.get(RESOURCE_CHANGE_CURSOR_HEADER)
    expect(submission.headers.get(RESOURCE_QUALIFIED_GRANT_HEADER)).toBeNull()
    expect(cursor).toBe(f.resourceBudget!.changeCursor)
    await f.resourceBudget!.observe({ maintenanceEpoch: 0n, capturedAt: performance.now() - config.sampleMs - 10, cpu: 0.95, memory: 'normal', eventLoopMs: 2, parallelism: 4 })
    expect(await call('statuses', { operations: [queued] }, f.personal, hint)).toEqual({
      status: 200, body: [{ state: 'queued' }],
    })
    expect(timings.samples().at(-1)).toMatchObject({
      operation: 'resourceStatuses',
      resourceQueue: { reason: 'pressure-cpu', cpu: 0.95, memory: 'normal', sampleCredits: 0, sampleApplied: true },
    })
    const refreshed = await http('statuses', { operations: [queued] }, f.personal, { ...hint, [RESOURCE_CHANGE_CURSOR_HEADER]: cursor! })
    expect(await refreshed.json()).toEqual([{ state: 'queued' }])
    expect(refreshed.headers.get(RESOURCE_PRESSURE_HEADER)).toBe('cpu')
    expect(timings.samples().at(-1)?.sql.governance.count).toBe(1)
    const waitForChange = vi.spyOn(f.resourceBudget!, 'waitForChange')
    const timeout = cfg.databaseConnectionTimeoutMs
    try {
      cfg.databaseConnectionTimeoutMs = config.sampleMs
      const short = await http('statuses', { operations: [queued] }, f.personal, {
        ...hint, [RESOURCE_CHANGE_CURSOR_HEADER]: f.resourceBudget!.changeCursor,
      })
      expect(await short.json()).toEqual([{ state: 'queued' }])
      expect(short.headers.has(RESOURCE_CHANGE_CURSOR_HEADER)).toBe(false)
      expect(waitForChange).not.toHaveBeenCalled()
    } finally { cfg.databaseConnectionTimeoutMs = timeout }
    const awaiting = http('statuses', { operations: [queued] }, f.personal, {
      ...hint, [RESOURCE_CHANGE_CURSOR_HEADER]: f.resourceBudget!.changeCursor, 'x-dsh-operation-id': queued.requestId,
    })
    try {
      await expect.poll(() => waitForChange.mock.calls.length).toBe(1)
      expect(writers).toBe(0)
      expect(await reservations()).toEqual(['1', '2'])
      await f.resourceBudget!.observe({ maintenanceEpoch: 0n, capturedAt: performance.now(), cpu: 0, memory: 'normal', eventLoopMs: 0, parallelism: 1 })
      const dispatch = await awaiting
      expect(dispatch.status).toBe(200)
      expect(await dispatch.json()).toEqual([{ state: 'active' }])
      expect(dispatch.headers.has(RESOURCE_PRESSURE_HEADER)).toBe(false)
      expect(dispatch.headers.get(RESOURCE_GRANT_AGE_HEADER)).toMatch(/^\d+$/u)
      expect(dispatch.headers.get(RESOURCE_CHANGE_WAIT_TIMING_HEADER)).toMatch(/^\d+\.\d{2}$/u)
      expect(Number(dispatch.headers.get(RESOURCE_CHANGE_WAIT_TIMING_HEADER))).toBeGreaterThan(0)
      expect(timings.samples(queued.requestId).at(-1)).toMatchObject({ operation: 'resourceStatuses', sql: { governance: { count: 1 } },
        phases: { resourceChangeWait: expect.any(Number) } })
    } finally {
      waitForChange.mockRestore()
      await awaiting.catch(() => { /* Ensure the bounded waiter settles under a failed assertion. */ })
    }
    const completion = { ...queued, outcome: 'quiescent' }
    const correlation = { 'x-dsh-operation-id': queued.requestId }
    const mismatchedFinish = await http('finish', { ...completion, requestId: randomUUID() }, f.personal, correlation)
    expect(mismatchedFinish.status).toBe(409)
    expect(mismatchedFinish.headers.get(RESOURCE_PHASE_TIMING_HEADER)).toMatch(/^\[\d+(?:\.\d+)?,0,\d+(?:\.\d+)?\]$/u)
    await mismatchedFinish.json()
    expect(await reservations()).toEqual(['1', '2'])
    const finished = await http('finish', completion, f.personal, correlation)
    expect(finished.headers.get('x-dsh-operation-id')).toBe(queued.requestId)
    expect(finished.headers.get('cache-control')).toBe('no-store')
    expect(finished.headers.get(RESOURCE_INGRESS_TIMING_HEADER)).toMatch(/^\[\d+(?:\.\d+)?,\d+(?:\.\d+)?\]$/u)
    expect(finished.headers.get(RESOURCE_PHASE_TIMING_HEADER)).toMatch(/^\[\d+(?:\.\d+)?,0,\d+(?:\.\d+)?\]$/u)
    expect({ status: finished.status, body: await finished.json() }).toEqual({ status: 200, body: {} })
    expect(await reservations()).toEqual(['1'])
    expect(timings.samples(queued.requestId).filter(sample => sample.operation === 'resourceFinish')).toMatchObject([
      { status: 409, durationMs: expect.any(Number), phases: { resourceFinishDatabase: expect.any(Number) } },
      { status: 200, durationMs: expect.any(Number), phases: { resourceFinishDatabase: expect.any(Number) } },
    ])
    await grant(false)
    expect(await call('statuses', check, f.personal, hint)).toMatchObject({ status: 401 })
    expect(await reservations()).toEqual(['1'])
    await grant(true)
    await pool.query('UPDATE harness.node_agents SET lease_expires_at=clock_timestamp() WHERE organization_id=$1', [f.organizationId])
    expect(await call('statuses', check, f.personal, hint)).toMatchObject({ status: 401 })
    await pool.query("UPDATE harness.node_agents SET lease_expires_at=clock_timestamp()+interval '1 hour' WHERE organization_id=$1", [f.organizationId])
    const fenced = await pool.query(`UPDATE harness.cluster_control SET write_epoch=2
      WHERE organization_id=$1 AND mode='serving' AND write_epoch=1`, [f.organizationId])
    expect(fenced.rowCount).toBe(1)
    expect(await call('statuses', check, f.personal, hint)).toMatchObject({ status: 503 })
    expect(await call('request', { ...request, ...operation(3) })).toMatchObject({ status: 503, body: { error: 'execution-writes-unavailable' } })
    expect(await reservations()).toEqual(['1'])
    expect(await call('request', request, { ...f.personal, token: randomUUID() })).toMatchObject({ status: 401 })
  })

  async function stewardFixture() {
    const f = await fixture()
    await pool.query("UPDATE harness.projects SET kind='steward',steward_node_id=$2 WHERE id=$1", [f.project.uuid, f.context.nodeId])
    await pool.query('DELETE FROM harness.project_members WHERE project_id=$1', [f.project.uuid])
    const otherNode = (await pool.query<{ id: string }>(`INSERT INTO harness.compute_nodes(organization_id,name)
      VALUES($1,'Other Steward computer') RETURNING id`, [f.organizationId])).rows[0]!.id
    await pool.query(`INSERT INTO harness.steward_access_policies(organization_id,user_id,node_id,enabled,revision)
      VALUES($1,$2,$3,true,1),($1,$2,$4,true,1)`, [f.organizationId, f.admin.uuid, f.context.nodeId, otherNode])
    const qualify = (enabled: boolean, database: Pool | PoolClient = pool) => database.query(`UPDATE harness.steward_access_policies SET enabled=$4,revision=revision+1
      WHERE organization_id=$1 AND user_id=$2 AND node_id=$3`, [f.organizationId, f.admin.uuid, f.context.nodeId, enabled])
    return { ...f, qualify, collaboration: new PostgresCollaborationService(f.context) }
  }

  it('reports bounded resource contention through HTTP and admits the exact operation after recovery', async () => {
    const boundedPool = createPostgresPool(databaseUrl!, { max: 8, lock_timeout: 40, statement_timeout: 300 })
    cleanups.push(() => boundedPool.end())
    const f = await createExecutionFixture(boundedPool, { resourceBudget: config })
    cleanups.push(f.dispose)
    for (const runtime of [f.project, f.other, f.peerPersonal]) {
      expect((await f.call(path('register'), {}, undefined, runtime)).status).toBe(200)
    }
    const transcript: unknown[] = []
    transcript.push(await f.call(path('register'), {}, undefined, f.personal))
    await pool.query(`UPDATE harness.node_resource_state SET credits=1,valid_until='infinity'
      WHERE organization_id=$1 AND node_id=$2`, [f.organizationId, f.context.nodeId])
    const holder = await pool.connect()
    cleanups.push(async () => { await holder.query('ROLLBACK'); holder.release() })
    await holder.query('BEGIN')
    await holder.query('SELECT 1 FROM harness.node_resource_state WHERE organization_id=$1 AND node_id=$2 FOR UPDATE',
      [f.organizationId, f.context.nodeId])
    const request = { ...operation(1), kind: 'process', origin: { kind: 'runtime' } }
    transcript.push(await f.call(path('request'), request, undefined, f.personal))
    expect((await pool.query('SELECT 1 FROM harness.node_resource_requests WHERE organization_id=$1', [f.organizationId])).rowCount).toBe(0)
    await holder.query('COMMIT')
    transcript.push(await f.call(path('request'), request, undefined, f.personal))
    transcript.push(await f.call(path('request'), request, undefined, f.personal))
    expect((await pool.query('SELECT 1 FROM harness.node_resource_requests WHERE organization_id=$1', [f.organizationId])).rowCount).toBe(1)
    transcript.push(await f.call(path('finish'), { sequence: request.sequence, requestId: request.requestId, outcome: 'quiescent' }, undefined, f.personal))
    expect(transcript).toMatchInlineSnapshot(`
      [
        {
          "body": {
            "nextSequence": 1,
            "policy": {
              "cpuTarget": 0.85,
              "eventLoopTargetMs": 100,
              "linuxMemoryReserveRatio": 0.1,
              "maxQueued": 16,
              "maxQueuedBytes": 65536,
              "maxQueuedPerProject": 8,
              "maxQueuedPerUser": 8,
              "maxWaitMs": 30000,
              "sampleMs": 500,
              "staleMs": 2000,
            },
          },
          "status": 200,
        },
        {
          "body": {
            "error": "resource-database-busy",
          },
          "status": 503,
        },
        {
          "body": {
            "state": "active",
          },
          "status": 200,
        },
        {
          "body": {
            "state": "active",
          },
          "status": 200,
        },
        {
          "body": {},
          "status": 200,
        },
      ]
    `)
  })

  it('derives queue ownership from the entire immutable execution scope and preserves it on retry', async () => {
    const f = await fixture()
    const sessionId = await f.session()
    const input = await f.admit(sessionId, f.member)
    const entered = await f.call<{ scopeId: string }>('enter', { sessionId, inputId: input.inputId,
      messageId: input.messageId, contentHash: input.contentHash, currentScopeId: null })
    expect(entered.status).toBe(200)
    const request = { ...operation(1), kind: 'model', origin: { kind: 'session', sessionId, scopeId: entered.body.scopeId } }
    await f.grant(1)
    expect(await f.call(path('request'), { ...request, actorId: f.admin.id })).toMatchObject({ status: 400 })
    expect(await f.call(path('request'), request)).toEqual({ status: 200, body: { state: 'active' } })
    expect(await f.call(path('request'), request)).toEqual({ status: 200, body: { state: 'active' } })
    const rows = await pool.query<{ actor: string; project: string; total: string }>(`SELECT actor_public_id::text actor,
      project_public_id::text project,count(*)::text total FROM harness.node_resource_requests
      WHERE organization_id=$1 GROUP BY actor_public_id,project_public_id`, [f.organizationId])
    expect(rows.rows).toEqual([{ actor: String(f.member.id), project: String(f.project.id), total: '1' }])
    expect(await f.call(path('request'), { ...request, requestId: randomUUID() })).toEqual({ status: 409, body: { error: 'resource-request-conflict' } })
    expect(await f.call(path('request'), { ...request, sequence: 2 })).toEqual({ status: 409, body: { error: 'resource-operation-conflict' } })
  })

  it('denies a queued origin after any captured participant loses eligibility and permits its exact cancellation', async () => {
    const f = await fixture()
    const sessionId = await f.session()
    for (const person of [f.admin, f.member]) await f.enter(sessionId, await f.admit(sessionId, person))
    const request = { ...operation(1), kind: 'process', origin: { kind: 'session', sessionId } }
    expect(await f.call(path('request'), request)).toEqual({ status: 200, body: { state: 'queued' } })
    await pool.query("UPDATE harness.memberships SET status='disabled' WHERE organization_id=$1 AND user_id=$2", [f.organizationId, f.member.uuid])
    expect(await f.call(path('request'), request)).toMatchObject({ status: 403, body: { error: 'execution-forbidden' } })
    const next = await f.call(path('register'), {})
    expect(next.body).toMatchObject({ nextSequence: 2 })
    expect(await f.call(path('finish'), { ...request, origin: undefined, kind: undefined, outcome: 'not-started' })).toMatchObject({ status: 200 })
    expect((await f.resourceBudget!.snapshot()).kinds.process.queued).toBe(0)
  })

  it('requires the exact operation identity for polls and completion, including cancellation', async () => {
    const f = await fixture()
    const ref = operation(1)
    await f.grant(1)
    expect(await f.call(path('request'), { ...ref, kind: 'process', origin: { kind: 'runtime' } })).toMatchObject({ status: 200, body: { state: 'active' } })
    const other = { ...ref, requestId: randomUUID() }
    for (const outcome of ['not-started', 'quiescent', 'uncertain']) {
      expect(await f.call(path('finish'), { ...other, outcome })).toEqual({ status: 409, body: { error: 'resource-owner-mismatch' } })
    }
    expect(await f.call(path('statuses'), { operations: [other] })).toEqual({ status: 409, body: { error: 'resource-owner-mismatch' } })
    expect(await f.call(path('statuses'), { operations: [{ ...ref, requestId: ref.requestId.toUpperCase() }] })).toEqual({ status: 200, body: [{ state: 'active' }] })
    expect((await f.resourceBudget!.snapshot()).kinds.process).toMatchObject({ active: 1, uncertain: 0 })
    expect(await f.call(path('finish'), { ...ref, outcome: 'uncertain' })).toMatchObject({ status: 200 })
    expect((await f.resourceBudget!.snapshot()).kinds.process).toMatchObject({ active: 1, uncertain: 1 })
    expect(await f.call(path('finish'), { ...ref, outcome: 'quiescent' })).toMatchObject({ status: 200 })
    expect((await f.resourceBudget!.snapshot()).kinds.process.active).toBe(0)
  })

  it('accepts exact cleanup after account revocation and while stopping, but no other API access', async () => {
    const f = await fixture()
    const refs = [operation(1), operation(2)]
    await f.grant(2)
    for (const ref of refs) expect(await f.call(path('request'), { ...ref, kind: 'model', origin: { kind: 'runtime' } }, undefined, f.personal)).toMatchObject({ status: 200, body: { state: 'active' } })
    await pool.query("UPDATE harness.users SET status='disabled' WHERE id=$1", [f.admin.uuid])
    expect(await f.call(path('register'), {}, undefined, f.personal)).toMatchObject({ status: 401 })
    expect(await f.call(path('finish'), { ...refs[0], outcome: 'quiescent' }, undefined, f.personal)).toMatchObject({ status: 200 })
    await f.instances.markStopping({ kind: 'user', id: f.personal.id }, f.personal.generation)
    expect(await f.call(path('statuses'), { operations: refs }, undefined, f.personal)).toMatchObject({ status: 401 })
    expect(await f.call('capture', { sessionId: randomUUID() }, undefined, f.personal)).toMatchObject({ status: 401 })
    expect(await f.call(path('finish'), { ...refs[1], outcome: 'quiescent' }, undefined, f.personal)).toMatchObject({ status: 200 })
    await f.instances.markStopped({ kind: 'user', id: f.personal.id }, f.personal.generation)
    expect(await f.call(path('finish'), { ...refs[1], outcome: 'quiescent' }, undefined, f.personal)).toMatchObject({ status: 401 })
    expect((await f.resourceBudget!.snapshot()).kinds.model.active).toBe(0)
  })

  it('rejects foreign node tokens, obsolete generations and cross-Runtime operation completion', async () => {
    const f = await fixture()
    const ref = operation(1)
    await f.grant(1)
    expect(await f.call(path('request'), { ...ref, kind: 'process', origin: { kind: 'runtime' } })).toMatchObject({ status: 200 })
    expect(await f.call(path('finish'), { ...ref, outcome: 'quiescent' }, undefined, f.personal)).toEqual({ status: 409, body: { error: 'resource-unknown-operation' } })
    const newToken = randomUUID()
    await f.instances.markStopped({ kind: 'project', id: f.project.id }, f.project.generation)
    await f.instances.beginStart({ kind: 'project', id: f.project.id }, Date.now(), createHash('sha256').update(newToken).digest())
    expect(await f.call(path('finish'), { ...ref, outcome: 'quiescent' })).toMatchObject({ status: 401 })
    const replacement = { ...f.project, token: newToken, generation: f.project.generation + 1 }
    expect(await f.call(path('register'), {}, undefined, replacement)).toMatchObject({ status: 200, body: { nextSequence: 1 } })
    expect(await f.call(path('finish'), { ...ref, outcome: 'quiescent' }, undefined, replacement)).toEqual({ status: 409, body: { error: 'resource-unknown-operation' } })
    const otherNode = (await pool.query<{ id: string }>('INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2) RETURNING id', [f.organizationId, randomUUID()])).rows[0]!.id
    await f.instances.markStopped({ kind: 'project', id: f.project.id }, replacement.generation)
    await pool.query('UPDATE harness.instances SET assigned_node_id=$2 WHERE organization_id=$1 AND project_id=$3', [f.organizationId, otherNode, f.project.uuid])
    const remoteToken = randomUUID()
    const remoteGeneration = await new PostgresInstanceRepository({ ...f.context, nodeId: otherNode }, 48000)
      .beginStart({ kind: 'project', id: f.project.id }, Date.now(), createHash('sha256').update(remoteToken).digest())
    expect(await f.call(path('register'), {}, undefined, { ...f.project, token: remoteToken, generation: remoteGeneration })).toMatchObject({ status: 401 })
    expect((await f.resourceBudget!.snapshot()).kinds.process.active).toBe(1)
  })

  it('denies new work for a disabled organization while retaining exact cleanup', async () => {
    const f = await fixture()
    const ref = operation(1)
    await f.grant(1)
    expect(await f.call(path('request'), { ...ref, kind: 'model', origin: { kind: 'runtime' } })).toMatchObject({ status: 200, body: { state: 'active' } })
    await pool.query("UPDATE harness.organizations SET status='disabled' WHERE id=$1", [f.organizationId])
    expect(await f.call(path('register'), {})).toMatchObject({ status: 401 })
    expect(await f.call(path('statuses'), { operations: [ref] })).toMatchObject({ status: 401 })
    expect(await f.call(path('finish'), { ...ref, outcome: 'quiescent' })).toMatchObject({ status: 200 })
    expect((await f.resourceBudget!.snapshot()).kinds.model.active).toBe(0)
  })

  it('withdraws a deleted personal owner without dropping its outstanding cleanup', async () => {
    const f = await fixture()
    const ref = operation(1)
    await f.grant(1)
    expect(await f.call(path('request'), { ...ref, kind: 'process', origin: { kind: 'runtime' } }, undefined, f.personal)).toMatchObject({ status: 200 })
    await pool.query('UPDATE harness.users SET deleted_at=clock_timestamp() WHERE id=$1', [f.admin.uuid])
    expect(await f.call(path('register'), {}, undefined, f.personal)).toMatchObject({ status: 401 })
    expect(await f.call(path('finish'), { ...ref, outcome: 'quiescent' }, undefined, f.personal)).toMatchObject({ status: 200 })
  })

  it('resolves signed agentless actors freshly and rejects forged, restricted or foreign principals', async () => {
    const f = await fixture()
    const request = { ...operation(1), kind: 'process', origin: { kind: 'principal', assertion: f.headers(f.project, f.member)[PRINCIPAL_HEADER]! } }
    for (const assertion of ['invalid', f.headers(f.other, f.member)[PRINCIPAL_HEADER]!]) {
      expect(await f.call(path('request'), { ...request, origin: { kind: 'principal', assertion } })).toMatchObject({ status: 403 })
    }
    const restricted = f.principals.issue({ user: f.admin, runtime: { kind: 'project', id: f.project.id, generation: f.project.generation },
      scope: { kind: 'project', projectId: f.project.id, projectName: 'Project', mode: 'ro' }, purpose: 'archive-read' })
    expect(await f.call(path('request'), { ...request, origin: { kind: 'principal', assertion: restricted } })).toMatchObject({ status: 403 })
    expect(await f.call(path('request'), request)).toMatchObject({ status: 200, body: { state: 'queued' } })
    await pool.query('DELETE FROM harness.project_members WHERE organization_id=$1 AND project_id=$2 AND user_id=$3', [f.organizationId, f.project.uuid, f.member.uuid])
    expect(await f.call(path('request'), request)).toMatchObject({ status: 403 })
    expect(await f.call(path('finish'), { sequence: request.sequence, requestId: request.requestId, outcome: 'not-started' })).toMatchObject({ status: 200 })
  })

  it('requires current Steward qualification on the resource Runtime computer', async () => {
    const f = await stewardFixture()
    expect((await f.collaboration.projectForUser(f.project.id, f.admin.id))?.mode).toBe('rw')
    const ref = operation(1)
    const origin = { kind: 'principal', assertion: f.headers(f.project, f.admin)[PRINCIPAL_HEADER]! }
    const request = { ...ref, kind: 'process', origin }
    const transcript = [await f.call(path('request'), request)]
    await f.qualify(false)
    expect(await f.collaboration.projectForUser(f.project.id, f.admin.id)).toBeNull()
    await f.grant(1)
    transcript.push(await f.call(path('statuses'), { operations: [ref] }))
    transcript.push(await f.call(path('request'), request))
    transcript.push(await f.call(path('request'), { ...request, ...operation(2) }))
    transcript.push(await f.call(path('finish'), { ...ref, outcome: 'not-started' }))
    const snapshot = await f.resourceBudget!.snapshot()
    expect(transcript).toEqual([
      { status: 200, body: { state: 'queued' } },
      { status: 200, body: [{ state: 'refused', reason: 'authority-unavailable' }] },
      { status: 403, body: { error: 'execution-forbidden', message: 'resource principal is no longer eligible' } },
      { status: 403, body: { error: 'execution-forbidden', message: 'resource principal is no longer eligible' } },
      { status: 200, body: {} },
    ])
    expect(snapshot.kinds.process).toMatchObject({ active: 0, queued: 0, uncertain: 0 })
    await f.qualify(true)
    await f.grant(1)
    const restored = operation(2)
    expect(await f.call(path('request'), { ...request, ...restored })).toEqual({ status: 200, body: { state: 'active' } })
    expect(await f.call(path('finish'), { ...restored, outcome: 'quiescent' })).toEqual({ status: 200, body: {} })
  })

  it('withdraws Steward execution scopes and queued model work with the local qualification', async () => {
    const f = await stewardFixture()
    const sessionId = await f.session()
    const input = await f.admit(sessionId, f.admin)
    const entered = await f.call<{ scopeId: string }>('enter', { sessionId, inputId: input.inputId,
      messageId: input.messageId, contentHash: input.contentHash, currentScopeId: null })
    expect(entered.status).toBe(200)
    const authorization = { sessionId, scopeId: entered.body.scopeId, capability: 'execute' }
    expect(await f.call('authorize', authorization)).toMatchObject({ status: 200 })
    const ref = operation(1)
    const request = { ...ref, kind: 'model', origin: { kind: 'session', sessionId, scopeId: authorization.scopeId } }
    expect(await f.call(path('request'), request)).toEqual({ status: 200, body: { state: 'queued' } })

    const writer = await pool.connect()
    let pending: ReturnType<typeof f.call>
    try {
      await writer.query('BEGIN')
      const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid
      await writer.query('SELECT 1 FROM harness.users WHERE id=$1 FOR UPDATE', [f.admin.uuid])
      await f.qualify(false, writer)
      pending = f.call('authorize', authorization)
      void pending.catch(() => { /* The awaited result below reports a failed request. */ })
      await expect.poll(async () => (await pool.query<{ waiting: boolean }>(`SELECT EXISTS(
        SELECT 1 FROM pg_stat_activity activity WHERE $1::int=ANY(pg_blocking_pids(activity.pid))
        AND activity.query LIKE '%FOR SHARE OF u,m%') waiting`, [pid])).rows[0]!.waiting, { timeout: 5000 }).toBe(true)
      await writer.query('COMMIT')
    } finally {
      try { await writer.query('ROLLBACK') } finally { writer.release() }
    }
    await f.grant(1)
    const denied = [
      await pending,
      await f.call(path('request'), request),
      await f.call(path('statuses'), { operations: [ref] }),
    ]
    expect(denied).toMatchObject([
      { status: 403, body: { error: 'execution-forbidden' } },
      { status: 403, body: { error: 'execution-forbidden' } },
      { status: 200, body: [{ state: 'refused', reason: 'authority-unavailable' }] },
    ])
    expect(await f.call(path('finish'), { ...ref, outcome: 'not-started' })).toEqual({ status: 200, body: {} })
    await f.qualify(true)
    expect(await f.call('authorize', authorization)).toMatchObject({ status: 200 })
  })

  it('bounds malformed messages and batches before database work and isolates the cleanup method', async () => {
    const f = await fixture()
    const invalid = [null, {}, { ...operation(1), kind: 'model', origin: { kind: 'runtime', actorId: f.member.id } },
      { ...operation(1), kind: 'model', origin: { kind: 'session', sessionId: 's', scopeId: 'invalid' } },
      { ...operation(1), sequence: 0, kind: 'model', origin: { kind: 'runtime' } }]
    for (const body of invalid) expect(await f.call(path('request'), body)).toEqual({ status: 400, body: { error: 'resource-message' } })
    expect(await f.call(path('statuses'), { operations: Array.from({ length: 1025 }, () => operation(1)) })).toMatchObject({ status: 413 })
    expect(await f.call(path('statuses'), { operations: Array.from({ length: 513 }, () => operation(1)) })).toEqual({ status: 400, body: { error: 'resource-message' } })
    expect(await f.call(path('register'), { extra: 'x'.repeat(64 * 1024) })).toMatchObject({ status: 413 })
    expect(await f.call(path('no-such-action'), {})).toEqual({ status: 404, body: { error: 'resource-endpoint' } })
    const invalidJson = await fetch(`${f.base}${path('request')}`, { method: 'POST', headers: f.headers(f.project), body: '{' })
    expect(invalidJson.status).toBe(400)
    await invalidJson.arrayBuffer()
    const wrongMethod = await fetch(`${f.base}${path('finish')}`, { headers: f.headers(f.project) })
    expect(wrongMethod.status).toBe(405)
    await wrongMethod.arrayBuffer()
    await f.instances.markStopping({ kind: 'project', id: f.project.id }, f.project.generation)
    const response = await fetch(`${f.base}${path('finish')}`, { headers: f.headers(f.project) })
    expect(response.status).toBe(401)
  })

  it('fences an unstarted registration before accepting a delayed request', async () => {
    const f = await fixture()
    const ref = operation(1)
    expect(await f.call(path('finish'), { ...ref, outcome: 'not-started' })).toMatchObject({ status: 200 })
    await f.grant(1)
    expect(await f.call(path('request'), { ...ref, kind: 'model', origin: { kind: 'runtime' } })).toEqual({ status: 200, body: { state: 'closed' } })
    expect(await f.call(path('register'), {})).toMatchObject({ body: { nextSequence: 2 } })
    expect((await f.resourceBudget!.snapshot()).kinds.model.active).toBe(0)
  })

  it('rechecks every stored scope participant at grant without releasing unconfirmed work', async () => {
    const f = await fixture()
    const sessionId = await f.session()
    let scopeId: string | null = null
    for (const person of [f.admin, f.member]) {
      const input = await f.admit(sessionId, person)
      const entered: { status: number; body: { scopeId: string } } = await f.call<{ scopeId: string }>('enter', { sessionId, inputId: input.inputId,
        messageId: input.messageId, contentHash: input.contentHash, currentScopeId: scopeId })
      expect(entered.status).toBe(200)
      scopeId = entered.body.scopeId
    }
    const ref = operation(1)
    expect(await f.call(path('request'), { ...ref, kind: 'model', origin: { kind: 'session', sessionId, scopeId } }))
      .toMatchObject({ status: 200, body: { state: 'queued' } })
    expect(await f.call(path('request'), { ...operation(2), kind: 'model', origin: { kind: 'session', sessionId } }))
      .toMatchObject({ status: 403 })
    await pool.query("UPDATE harness.memberships SET status='disabled' WHERE organization_id=$1 AND user_id=$2", [f.organizationId, f.admin.uuid])
    await f.grant(1)
    expect(await f.call(path('statuses'), { operations: [ref] })).toEqual({ status: 200,
      body: [{ state: 'refused', reason: 'authority-unavailable' }] })
    expect((await f.resourceBudget!.snapshot()).kinds.model.active).toBe(1)
    expect(await f.call(path('finish'), { ...ref, outcome: 'not-started' })).toMatchObject({ status: 200 })
    expect((await f.resourceBudget!.snapshot()).kinds.model.active).toBe(0)
  })

  it('uses the accepted principal identity after assertion expiry and still checks current eligibility', async () => {
    const f = await fixture()
    const ref = operation(1)
    const origin = { kind: 'principal', assertion: f.headers(f.project, f.member)[PRINCIPAL_HEADER]! }
    expect(await f.call(path('request'), { ...ref, kind: 'process', origin })).toMatchObject({ status: 200, body: { state: 'queued' } })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 120_000)
      expect(() => f.principals.verify(origin.assertion)).toThrow('expired')
      await f.grant(1)
      expect(await f.call(path('statuses'), { operations: [ref] })).toEqual({ status: 200, body: [{ state: 'active' }] })
      await pool.query('DELETE FROM harness.project_members WHERE organization_id=$1 AND project_id=$2 AND user_id=$3',
        [f.organizationId, f.project.uuid, f.member.uuid])
      expect(await f.call(path('statuses'), { operations: [ref] })).toEqual({ status: 200,
        body: [{ state: 'refused', reason: 'authority-unavailable' }] })
    } finally { vi.useRealTimers() }
    expect(await f.call(path('finish'), { ...ref, outcome: 'quiescent' })).toMatchObject({ status: 200 })
  })

  it('retains administrative requirements through queueing and rejects inconsistent durable origins', async () => {
    const f = await fixture()
    const ref = operation(1)
    const assertion = f.principals.issue({ user: f.admin,
      runtime: { kind: 'project', id: f.project.id, generation: f.project.generation, runtimeId: f.project.runtimeId },
      scope: { kind: 'project', projectId: f.project.id, projectName: 'Project', mode: 'rw' }, purpose: 'plugin-admin' })
    expect(await f.call(path('request'), { ...ref, kind: 'process', origin: { kind: 'principal', assertion } }))
      .toMatchObject({ status: 200, body: { state: 'queued' } })
    await pool.query("UPDATE harness.memberships SET role='member' WHERE organization_id=$1 AND user_id=$2", [f.organizationId, f.admin.uuid])
    await f.grant(1)
    expect(await f.call(path('statuses'), { operations: [ref] })).toEqual({ status: 200,
      body: [{ state: 'refused', reason: 'authority-unavailable' }] })
    for (const update of ["origin_kind='session'", "origin_kind='runtime'", "origin_kind=NULL"]) {
      await expect(pool.query(`UPDATE harness.node_resource_requests SET ${update} WHERE organization_id=$1`, [f.organizationId]))
        .rejects.toMatchObject({ code: '23514' })
    }
    expect(await f.call(path('finish'), { ...ref, outcome: 'not-started' })).toMatchObject({ status: 200 })
  })
})
