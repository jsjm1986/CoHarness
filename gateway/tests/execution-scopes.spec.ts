/** Immutable request participants over real Gateway HTTP and PostgreSQL. */
import { postgresTestDatabaseUrl, provisionPostgresTestDatabase } from './postgres-test-database.mjs'
import { resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { Client, type Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
import { GatewayExecutionIdentity, verifyExecutionAttribution, type ExecutionIdentityState } from '../src/execution-identity.ts'
import { PostgresPluginInventory } from '../src/plugin-inventory.ts'
import { PostgresUserService } from '../src/postgres/user-service.ts'
import { StewardQueryService } from '../src/postgres/steward-query.ts'
import { StewardAccess } from '../src/steward-access.ts'
import { testConfig } from './test-config.ts'
import { createExecutionFixture, type Receipt } from './execution-fixture.ts'

const baseDatabaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const isolatedDatabase = baseDatabaseUrl === undefined ? undefined : await provisionPostgresTestDatabase(baseDatabaseUrl)
const databaseUrl = isolatedDatabase?.url
afterAll(async () => { await isolatedDatabase?.drop() })
const describePg = databaseUrl === undefined ? describe.skip : describe
let pool: Pool
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })

async function fixture() {
  const f = await createExecutionFixture(pool)
  cleanup.push(f.dispose)
  const enter = async (sessionId: string, receipt: Receipt & { messageId: string; contentHash: string }, currentScopeId: string | null = null) => {
    const response = await f.call<ExecutionIdentityState>('enter', { sessionId, inputId: receipt.inputId,
      messageId: receipt.messageId, contentHash: receipt.contentHash, currentScopeId, unverifiedHistory: false })
    expect(response.status).toBe(200)
    expect(response.body.scopeId).toMatch(/^[0-9a-f-]{36}$/u)
    return response.body
  }
  const authorize = (sessionId: string, state: ExecutionIdentityState) => f.call('authorize', {
    sessionId, scopeId: state.scopeId, capability: 'auto-review', unverifiedHistory: state.unverifiedHistory,
  })
  const inherit = async (parentSessionId: string, state: ExecutionIdentityState) => {
    const sessionId = await f.session(f.project, parentSessionId)
    const response = await f.call<ExecutionIdentityState>('inherit', { sessionId, parentSessionId,
      scopeId: state.scopeId, inputs: state.inputs, primaryActorUserId: state.primaryActorUserId, unverifiedHistory: state.unverifiedHistory })
    expect(response.status).toBe(200)
    return { id: sessionId, state: response.body }
  }
  return { ...f, enter, authorize, inherit }
}

describePg('current execution scopes', () => {
  const observeClientQueries = () => vi.spyOn(Client.prototype, 'query')
  let clientQueries: ReturnType<typeof observeClientQueries>
  beforeAll(async () => {
    clientQueries = observeClientQueries()
    pool = createPostgresPool(databaseUrl!, { max: 10 })
    await pool.query('DROP SCHEMA IF EXISTS harness CASCADE')
    await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
  })
  afterAll(async () => {
    await pool?.end()
    clientQueries?.mockRestore()
  })

  it('binds local Steward diagnostics to the live actor and withholds results after grant withdrawal', async () => {
    const state = vi.fn(async () => ({ revision: '0', appliedRevision: '0', generation: 1, state: null, observed: null }))
    const f = await createExecutionFixture(pool, { steward: context => ({
      stewardQuery: new StewardQueryService(context, true, pool),
      stewardDiagnostics: {
        nodeSample: () => ({ reason: 'pressure-memory', memory: 'warning', observationAgeMs: 43 }),
        users: new PostgresUserService(context, testConfig('/tmp/steward-diagnostics')),
        management: { inventory: () => new PostgresPluginInventory(context).list(), state },
      },
    }) })
    cleanup.push(f.dispose)
    const { project, other, context, admin, organizationId } = f
    const post = async (data: object, runtime = project) => fetch(f.base + '/internal/runtime/steward/diagnostics', {
      method: 'POST', headers: f.headers(runtime), body: JSON.stringify(data),
    })
    await pool.query("UPDATE harness.projects SET kind='steward',steward_node_id=$2 WHERE id=$1", [project.uuid, context.nodeId])
    const access = new StewardAccess(context)
    const owner = { kind: 'user' as const, id: admin.id }
    const grant = async (enabled: boolean) => access.set(owner, enabled, (await access.get(owner)).revision)
    await grant(true)
    const sessionId = await f.session()
    const { messageId, contentHash, inputId } = await f.admit(sessionId)
    const entered = await f.call<ExecutionIdentityState>('enter', { sessionId, inputId, messageId, contentHash,
      currentScopeId: null, unverifiedHistory: false })
    expect(entered.status).toBe(200)
    const source = { sessionId, scopeId: entered.body.scopeId }
    const inventory = new PostgresPluginInventory(context)
    await inventory.report({ organizationId, generation: other.generation, projectInternalId: other.uuid,
      target: { kind: 'project', id: other.id, runtimeId: other.runtimeId } }, {
      plugins: [{ entryId: 'reports', enabled: true, moduleName: 'secret-module', fiberPhase: 'failed' }],
      restartNotice: { target: 'reports', reason: 'host-module' },
      bundles: [{ name: 'reports', enabled: true, installed: true, optional: false, removable: true,
        version: '2.0.1', meta: { title: { en: 'Reporting tools', zh: '报表工具' }, description: 'secret-description' },
        source: 'file:/secret-path', error: { code: 'load', diagnostic: 'secret-log' }, rows: [], overrides: [] }],
    })
    const list = await post(source)
    expect(list.status).toBe(200)
    expect(list.headers.get('cache-control')).toBe('no-store')
    const summary = await list.json()
    expect(summary.currentNodeSample).toMatchObject({ reason: 'pressure-memory', observationAgeMs: 43 })
    expect(summary.rows[0]).toMatchObject({ runtimeId: other.runtimeId, issue: 'plugin', failedEntries: 1, bundleErrors: 1,
      failedEntryExamples: ['reports'], bundleErrorExamples: ['reports'] })
    expect(JSON.stringify(summary)).not.toContain('secret')
    expect(summary.overview).toMatchObject({ currentReports: 1, pluginIssues: 1, restartNotices: 1 })
    expect(summary.rows[0].restartNotice).toEqual({ target: 'reports', reason: 'host-module' })
    for (const plugin of ['报表', 'REPORTING', 'reports', '*']) {
      const search = await (await post({ ...source, plugin })).json()
      expect(search).toMatchObject({ total: 1, matches: [{ name: 'reports', version: '2.0.1',
        runtimeId: other.runtimeId, selected: true, activeEntries: 0, loadError: true, report: 'current' }] })
      expect(JSON.stringify(search)).not.toContain('secret')
    }
    expect((await (await post({ ...source, plugin: 'secret' })).json()).matches).toEqual([])
    expect((await post({ ...source, plugin: '*', runtimeId: project.runtimeId })).status).toBe(400)
    expect((await post({ ...source, plugin: '*' }, other)).status).toBe(403)
    expect((await post(source, other)).status).toBe(403)
    expect((await post({ ...source, actor: admin.id })).status).toBe(400)
    expect((await post({ sessionId })).status).toBe(400)
    expect((await post({ ...source, sessionId: randomUUID() })).status).not.toBe(200)
    expect((await post({ ...source, runtimeId: randomUUID() })).status).toBe(404)
    expect(await (await post({ ...source, runtimeId: project.runtimeId })).json()).toMatchObject({ profile: 'fixed' })
    expect(state).not.toHaveBeenCalled()
    const detail = { ...source, runtimeId: other.runtimeId }
    const response = await (await post(detail)).json()
    expect(response).toMatchObject({ failedEntryExamples: ['reports'], bundleErrorExamples: ['reports'] })
    expect(JSON.stringify(response)).not.toContain('secret')
    expect(state).toHaveBeenCalledWith(expect.objectContaining({ id: admin.id }),
      { kind: 'project', id: other.id, runtimeId: other.runtimeId })
    state.mockClear()
    for (const runtime of [f.personal, f.peerPersonal]) {
      await f.instances.markStopped({ kind: 'user', id: runtime.id, runtimeId: runtime.runtimeId }, runtime.generation, 'failed')
    }
    state.mockRejectedValueOnce(new Error('secret file path'))
    const failures = await (await post(source)).json()
    expect(failures.rows[0]).toMatchObject({ issue: 'runtime', profile: 'unknown' })
    expect(failures.rows[1]).toMatchObject({ issue: 'runtime' })
    expect(failures.rows[1]).not.toHaveProperty('profile')
    expect(JSON.stringify(failures)).not.toContain('secret')
    expect(state).toHaveBeenCalledOnce()
    await f.instances.markStopped({ kind: 'project', id: other.id, runtimeId: other.runtimeId }, other.generation, 'manual')
    const stopped = await (await post({ ...source, plugin: 'reports' })).json()
    expect(stopped.matches[0].report).toBe('historical')
    expect(stopped.matches[0]).not.toHaveProperty('restartNotice')
    expect(stopped.overview).toMatchObject({ currentReports: 0, pluginIssues: 0, restartNotices: 0 })
    const holdId = randomUUID()
    const before = createHash('sha256').update('old selection').digest('hex')
    const after = createHash('sha256').update('new selection').digest('hex')
    await pool.query('UPDATE harness.instances SET plugin_start_guard=$3 WHERE organization_id=$1 AND runtime_id=$2',
      [organizationId, other.runtimeId, { id: holdId, phase: 'paused', source: 'admin', revision: '0',
        before, after, reason: 'process-exited' }])
    const held = await (await post(detail)).json()
    expect(held.protection).toEqual({ phase: 'paused', reason: 'process-exited' })
    expect(held).not.toHaveProperty('retry')
    for (const internal of [holdId, before, after]) expect(JSON.stringify(held)).not.toContain(internal)
    state.mockImplementationOnce(async () => {
      await grant(false)
      return { revision: '0', appliedRevision: '0', generation: 1, state: null, observed: null }
    })
    const revoked = await post(detail)
    expect(revoked.status).toBe(403)
    expect(await revoked.text()).not.toContain('reports')
    expect((await post(source)).status).toBe(403)
  })

  it('authorizes inherited personal witnesses and checks current computer access on every dispatch', async () => {
    const f = await createExecutionFixture(pool, { executionWriteEpoch: 1n })
    cleanup.push(f.dispose)
    const parent = await f.session(f.personal)
    const parentInput = await f.admit(parent, f.admin, f.personal)
    const parentEntry = await f.call<ExecutionIdentityState>('enter', { sessionId: parent,
      inputId: parentInput.inputId, messageId: parentInput.messageId, contentHash: parentInput.contentHash,
      currentScopeId: null, unverifiedHistory: false }, undefined, f.personal)
    expect(parentEntry.status).toBe(200)
    const parentScope = parentEntry.body
    const child = await f.session(f.personal, parent)
    const inherited = await f.call<ExecutionIdentityState>('inherit', { sessionId: child, parentSessionId: parent,
      scopeId: parentScope.scopeId, inputs: parentScope.inputs, primaryActorUserId: f.admin.id, unverifiedHistory: false }, undefined, f.personal)
    expect(inherited.status).toBe(200)
    const childInput = await f.admit(child, f.admin, f.personal)
    const combined = await f.call<ExecutionIdentityState>('enter', { sessionId: child,
      inputId: childInput.inputId, messageId: childInput.messageId, contentHash: childInput.contentHash,
      currentScopeId: inherited.body.scopeId, unverifiedHistory: false }, undefined, f.personal)
    expect(combined.status).toBe(200)
    expect(combined.body.inputs).toHaveLength(2)
    const request = { sessionId: child, scopeId: combined.body.scopeId, capability: 'execute', unverifiedHistory: false }
    expect(await f.call('authorize', request, undefined, f.personal)).toEqual({ status: 200, body: combined.body })
    expect((await f.call('authorize', { ...request, sessionId: parent }, undefined, f.personal)).status).toBe(403)
    expect((await f.call('authorize', request, undefined, f.peerPersonal)).status).toBe(403)

    const identity = new GatewayExecutionIdentity(pool, f.context.nodeId)
    const authenticated = (await f.instances.authenticateRuntimeToken(f.personal.token))!
    await expect(identity.authorize(authenticated, request, { bearer: f.personal.token, epoch: 2n })).rejects.toMatchObject({ status: 503 })
    await pool.query(`UPDATE harness.computer_use_permissions SET enabled=false
      WHERE organization_id=$1 AND node_id=$2 AND user_id=$3`, [f.organizationId, f.context.nodeId, f.admin.uuid])
    await expect(identity.authorize(authenticated, request, { bearer: f.personal.token, epoch: 1n })).rejects.toMatchObject({ status: 403 })
    expect((await f.call('authorize', request, undefined, f.personal)).status).toBe(401)
  })

  it('allows a new qualified initiator after an ordinary historical participant and retains both audit witnesses', async () => {
    const f = await fixture(), id = await f.session()
    const old = await f.enter(id, await f.admit(id, f.member))
    expect((await f.authorize(id, old)).status).toBe(403)
    const admitted = await f.admit(id, f.admin)
    clientQueries.mockClear()
    const current = await f.enter(id, admitted)
    const statements = clientQueries.mock.calls.flatMap(([query]) => typeof query === 'string' ? [query] : [])
    const actorLookups = statements.filter(sql => /FROM harness\.users\s+WHERE organization_id=\$1 AND id=ANY\(\$2::uuid\[\]\) ORDER BY public_id/u.test(sql))
    const scopeLookups = statements.filter(sql => /FROM harness\.execution_scopes WHERE .*fingerprint=\$6/u.test(sql))
    expect(actorLookups).toHaveLength(1)
    expect(scopeLookups).toHaveLength(1)
    expect(current.actors).toEqual([{ userId: f.admin.id }])
    expect((await f.authorize(id, current)).status).toBe(200)
    expect((await f.call('selection', { sessionId: id, capability: 'auto-review' }, f.admin)).status).toBe(204)
    expect((await f.call('selection', { sessionId: id, capability: 'auto-review' }, f.member)).status).toBe(403)
    const audit = await f.call<ExecutionIdentityState>('capture', { sessionId: id })
    expect(audit.body.actors).toEqual([{ userId: f.admin.id }, { userId: f.member.id }].sort((a,b) => a.userId-b.userId))
    for (const state of [old, current]) await expect(verifyExecutionAttribution(pool, {
      organizationId: f.organizationId, runtime: f.project, sessionId: id,
      inputIds: state.inputs, primaryActorUserId: state.primaryActorUserId!,
    })).resolves.toBeUndefined()
    expect((await f.call('capture', { sessionId: id, scopeId: current.scopeId }, undefined, f.other)).status).toBe(403)
  })

  it('retains every current input and editor while rejecting removal from captured inheritance', async () => {
    const f = await fixture(), id = await f.session()
    const a = await f.admit(id, f.member), first = await f.enter(id, a)
    const b = await f.admit(id, f.admin), both = await f.enter(id, b, first.scopeId!)
    expect(both.actors).toHaveLength(2)
    expect((await f.authorize(id, both)).status).toBe(403)
    const child = await f.session(f.project, id)
    expect((await f.call('inherit', { sessionId: child, parentSessionId: id, scopeId: both.scopeId,
      inputs: [b.inputId], primaryActorUserId: f.admin.id, unverifiedHistory: false })).status).toBe(403)
    const edited = await f.call<Receipt>('input', { sessionId: id, messageId: a.messageId, kind: 'message',
      contentHash: b.contentHash, previousInputId: a.inputId }, f.admin)
    expect(edited.status).toBe(200)
    const editing = await f.enter(id, { ...edited.body, messageId: a.messageId, contentHash: b.contentHash })
    expect(editing.actors).toHaveLength(2)
    expect((await f.authorize(id, editing)).status).toBe(403)
    await expect(pool.query('UPDATE harness.execution_scopes SET unverified=false WHERE id=$1', [both.scopeId])).rejects.toThrow(/immutable/u)
  })

  it('refuses old Session witnesses after replacing the same account Runtime', async () => {
    const f = await fixture(), runtime = f.personal
    const id = await f.session(runtime), receipt = await f.admit(id, f.admin, runtime)
    expect((await f.call('enter', { sessionId: id, inputId: receipt.inputId, messageId: receipt.messageId,
      contentHash: receipt.contentHash }, undefined, runtime)).status).toBe(200)
    const target = { kind: 'user' as const, id: runtime.id, runtimeId: runtime.runtimeId }
    await f.instances.markStopped(target, runtime.generation)
    await pool.query('DELETE FROM harness.instances WHERE runtime_id=$1', [runtime.runtimeId])
    await f.instances.initialize()
    const nextTarget = await f.instances.resolveTarget({ kind: 'user', id: runtime.id })
    const token = randomUUID(), generation = await f.instances.beginStart(nextTarget, Date.now(), createHash('sha256').update(token).digest())
    await f.instances.markReady(nextTarget, generation)
    const next = { ...runtime, token, generation, runtimeId: nextTarget.runtimeId! }
    expect(next.runtimeId).not.toBe(runtime.runtimeId)
    expect((await f.call('register-session', { sessionId: id }, undefined, next)).status).toBe(200)
    expect(await f.call('capture', { sessionId: id }, undefined, next)).toMatchObject({ status: 200, body: { inputs: [], actors: [] } })
    expect((await f.call('enter', { sessionId: id, inputId: receipt.inputId, messageId: receipt.messageId,
      contentHash: receipt.contentHash }, undefined, next)).status).toBe(403)
    const records = (await pool.query('SELECT runtime_id,actor_witnesses FROM harness.execution_sessions WHERE organization_id=$1 AND session_id=$2',
      [f.organizationId, id])).rows
    expect(records).toHaveLength(2)
    expect(records.find(row => row.runtime_id === runtime.runtimeId)?.actor_witnesses).toEqual({ [f.admin.uuid]: receipt.inputId })
    expect(records.find(row => row.runtime_id === next.runtimeId)?.actor_witnesses).toEqual({})
    await f.session(next)
  })

  it('keeps delayed children and relays bound to their original initiator after a newer turn', async () => {
    const f = await fixture(), id = await f.session()
    const old = await f.enter(id, await f.admit(id, f.member))
    const child = await f.inherit(id, old)
    const current = await f.enter(id, await f.admit(id, f.admin))
    expect((await f.authorize(id, current)).status).toBe(200)
    expect((await f.authorize(child.id, child.state)).status).toBe(403)
    const late = await f.call<ExecutionIdentityState>('relay', { sessionId: id, senderSessionId: child.id,
      messageId: 'late-child-result', scopeId: child.state.scopeId, inputs: child.state.inputs,
      primaryActorUserId: child.state.primaryActorUserId, unverifiedHistory: false })
    expect(late.status).toBe(200)
    expect((await f.authorize(id, late.body)).status).toBe(403)
    expect((await f.authorize(id, current)).status).toBe(200)
    const joined = await f.call<ExecutionIdentityState>('combine', { sessionId: id,
      scopeIds: [current.scopeId, late.body.scopeId], unverified: false })
    expect(joined.status).toBe(200)
    expect((await f.authorize(id, joined.body)).status).toBe(403)
    await pool.query('UPDATE harness.users SET auto_review_eligible=false WHERE id=$1', [f.admin.uuid])
    expect((await f.authorize(id, current)).status).toBe(403)
  })

  it('converts legacy captured work without importing a newer recipient request', async () => {
    const f = await fixture(), id = await f.session()
    const oldInput = await f.admit(id, f.member)
    const old = (await f.call<ExecutionIdentityState>('enter', { sessionId: id, inputId: oldInput.inputId,
      messageId: oldInput.messageId, contentHash: oldInput.contentHash })).body
    expect(old.scopeId).toBeUndefined()
    const child = await f.session(f.project, id)
    const inheritance = { sessionId: child, parentSessionId: id, inputs: old.inputs,
      primaryActorUserId: old.primaryActorUserId, unverifiedHistory: false }
    expect((await f.call('inherit', inheritance)).status).toBe(200)
    const imported = await f.call<ExecutionIdentityState>('inherit', { ...inheritance, scoped: true })
    expect(imported.status).toBe(200)
    expect(imported.body.scopeId).toBeDefined()
    const current = await f.enter(id, await f.admit(id, f.admin))
    const relay = { sessionId: id, senderSessionId: child, messageId: 'legacy-child-completion',
      inputs: old.inputs, primaryActorUserId: old.primaryActorUserId, unverifiedHistory: false, scoped: true }
    const result = await f.call<ExecutionIdentityState>('relay', relay)
    expect(result.status).toBe(200)
    expect(result.body.actors).toEqual([{ userId: f.member.id }])
    expect((await f.authorize(id, result.body)).status).toBe(403)
    expect((await f.authorize(id, current)).status).toBe(200)
    expect((await f.call<ExecutionIdentityState>('relay', relay)).body.scopeId).toBe(result.body.scopeId)
    expect((await f.call('relay', { ...relay, scoped: false })).status).toBe(400)
  })

  it('adds an answerer to the original question execution without replacing a newer request', async () => {
    const f = await fixture(), id = await f.session()
    const old = await f.enter(id, await f.admit(id, f.member))
    const current = await f.enter(id, await f.admit(id, f.admin))
    const answered = await f.call<ExecutionIdentityState>('question', { sessionId: id,
      questionId: 'original-question', answer: { selected: ['yes'] }, scopeId: old.scopeId }, f.admin)
    expect(answered.status).toBe(200)
    expect(answered.body.actors).toHaveLength(2)
    expect((await f.authorize(id, answered.body)).status).toBe(403)
    expect((await f.authorize(id, current)).status).toBe(200)
    const retry = await f.call<ExecutionIdentityState>('question', { sessionId: id,
      questionId: 'original-question', answer: { selected: ['yes'] }, scopeId: old.scopeId }, f.admin)
    expect(retry.body.scopeId).toBe(answered.body.scopeId)
    expect((await f.call('question', { sessionId: id, questionId: 'original-question', answer: { selected: ['yes'] },
      scopeId: current.scopeId }, f.admin)).status).toBe(409)
    const unknown = await f.call<ExecutionIdentityState>('combine', { sessionId: id, scopeIds: [], unverified: true })
    expect(unknown.status).toBe(200)
    expect((await f.authorize(id, unknown.body)).status).toBe(403)
  })
})
