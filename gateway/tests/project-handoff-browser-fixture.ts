/** A manually stopped project backed by the production account, progress and decision PostgreSQL services. */
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { GatewayExecutionIdentity } from '../src/execution-identity.ts'
import { GatewayPrincipalSigner } from '../src/principal.ts'
import { InstanceManager } from '../src/instances.ts'
import { PostgresAuditService } from '../src/postgres/audit-service.ts'
import { PostgresAuthService } from '../src/postgres/auth-service.ts'
import { PostgresCollaborationService } from '../src/postgres/collaboration-service.ts'
import { PostgresConversationStore } from '../src/postgres/conversation-repository.ts'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
import { PostgresInstanceRepository } from '../src/postgres/instance-repository.ts'
import { PostgresProgressService } from '../src/postgres/progress-service.ts'
import { PostgresProjectService } from '../src/postgres/project-service.ts'
import { PostgresRuntimeCatalog } from '../src/postgres/runtime-catalog.ts'
import { resolvePostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import { PostgresUserService } from '../src/postgres/user-service.ts'
import { createProxyHandlers } from '../src/proxy.ts'
import type { RuntimeNodeId } from '../src/runtime-catalog.ts'
import { GatewayRuntimeRouter, LocalRuntimeAdapter } from '../src/runtime-router.ts'
import { createGatewayServer, type GatewayDeps } from '../src/server.ts'
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'
import { testConfig } from './test-config.ts'

/**
 * Open an isolated organization on the caller's disposable PostgreSQL cluster.
 * @param databaseUrl - disposable cluster database URL, validated before migration.
 * @param lifecycle - retain the registered ready generation for a live browser, or manually stop it before returning.
 * @returns exact browser target, role fixtures, independently readable Session and committed rows, and a disposer.
 */
export async function projectHandoffBrowserFixture(databaseUrl: string, lifecycle: 'stopped' | 'ready' = 'stopped') {
  const url = postgresTestDatabaseUrl(databaseUrl)
  if (!url) throw new Error('A disposable PostgreSQL database is required')
  const root = await mkdtemp(join(tmpdir(), 'hgw-project-handoff-browser-'))
  const owners: Array<() => unknown> = [() => rm(root, { recursive: true, force: true })]
  const close = async (): Promise<void> => {
    const failures: unknown[] = []
    for (const release of owners.splice(0).reverse()) {
      try { await release() } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, 'Project handoff browser fixture cleanup failed')
  }
  try {
    const cfg = testConfig(root)
    const pool = createPostgresPool(url, { max: 5 })
    owners.push(() => pool.end())
    await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
    const slug = 'handoff-' + randomUUID()
    await pool.query(`WITH org AS (INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Release planning') RETURNING id)
      INSERT INTO harness.compute_nodes(organization_id,name) SELECT id,'release-node' FROM org`, [slug])
    const context = await resolvePostgresRuntimeContext(pool, slug, 'release-node')
    const users = new PostgresUserService(context, cfg)
    const password = 'synthetic-handoff-password'
    const members = []
    for (const [username, displayName] of Object.entries({ owner: 'Release owner', reviewer: 'Rae <review>', cowriter: 'Kai & Lin', reader: 'Ari Observer' })) {
      const user = await users.create({ username, password, displayName })
      await users.changeOwnPassword(user.id, password)
      members.push(user)
    }
    const [owner, writer, other, observer] = members
    if (!owner || !writer || !other || !observer) throw new Error('Missing project members')
    const projects = new PostgresProjectService(context, cfg)
    const project = await projects.createManaged({ name: 'Release planning', ownerUserId: owner.id })
    await projects.setMember(project.id, writer.id, 'rw')
    await projects.setMember(project.id, other.id, 'rw')
    await projects.setMember(project.id, observer.id, 'ro')
    const ids = (await pool.query<{ actor: string; project: string }>(`SELECT u.id actor, p.id project
      FROM harness.users u JOIN harness.projects p USING (organization_id)
      WHERE u.organization_id=$1 AND u.public_id=$2 AND p.public_id=$3`, [context.organizationId, owner.id, project.id])).rows[0]!
    const allocations = new PostgresInstanceRepository(context, cfg.instancePortBase)
    const runtimeId = (await allocations.resolveTarget({ kind: 'project', id: project.id })).runtimeId!
    const collaboration = new PostgresCollaborationService(context)
    const progress = new PostgresProgressService(context, { collaboration }, cfg.progress)
    owners.push(() => progress.close())
    const target = { kind: 'project' as const, id: project.id, runtimeId }
    const credential = { organizationId: context.organizationId, target, generation: 1, projectInternalId: ids.project }
    const sessions = new PostgresConversationStore(pool, undefined, context.nodeId).forRuntime({ organizationId: context.organizationId, runtimeId }, credential)
    await pool.query("UPDATE harness.computer_use_permissions SET enabled=true WHERE organization_id=$1 AND node_id=$2", [context.organizationId, context.nodeId])
    await pool.query("UPDATE harness.instances SET generation=1,desired_state='running',observed_state='ready',runtime_token_hash=$2,runtime_token_issued_at=now() WHERE runtime_id=$1",
      [runtimeId, Buffer.alloc(32, 53)])
    const identity = new GatewayExecutionIdentity(pool, context.nodeId)
    const signer = new GatewayPrincipalSigner(generateKeyPairSync('ed25519').privateKey, context.organizationSlug, 60000)
    const principal = signer.verify(signer.issue({ user: owner, runtime: { ...target, generation: 1 },
      scope: { kind: 'project', projectId: project.id, projectName: project.name, mode: 'rw' } }))
    const sessionId = 'release-window-review', callId = 'release-window-business-decision', decisionId = 'release-window'
    const question = 'Which release window should we use?', summary = 'Release readiness review is complete.'
    const questions = [{ id: 'window', header: 'Release window', question,
      options: [{ label: 'Thursday 09:00 UTC' }, { label: 'Friday 14:00 UTC' }] }]
    const header = { id: sessionId, runtimeId, organizationId: context.organizationId, projectId: ids.project, creatorUserId: ids.actor,
      visibility: 'project' as const, sessionFormatVersion: SESSION_FORMAT_VERSION, createdAt: 1000, cwd: project.path }
    async function openQuestion(id: string, visibility: 'private' | 'project', key: string, call: string, items: typeof questions) {
      const original = { ...header, id, visibility }
      await sessions.create(original)
      await identity.register(credential, { sessionId: id }, original)
      const messageId = randomUUID(), hash = createHash('sha256').update('release planning').digest('hex')
      const input = await identity.input(credential, principal, { sessionId: id, messageId, kind: 'message', contentHash: hash })
      const captured = await identity.enter(credential, { sessionId: id, messageId, inputId: input.inputId, contentHash: hash, currentScopeId: null })
      await sessions.append(id, randomUUID(), [
        { seq: 0, time: 1000, type: 'tool/call', data: { turn: 1, step: 1, name: 'ask_user_question', callId: call, arguments: JSON.stringify({ questions: items }) } },
        { seq: 1, time: 1001, type: 'project-question/opened', data: { decisionId: key, callId: call, questions: items, scopeId: captured.scopeId } },
      ])
    }
    await openQuestion(sessionId, 'project', decisionId, callId, questions)
    await openQuestion('private-release', 'private', 'private-review', 'private-call', [{ id: 'private', header: 'Private',
      question: 'Private owner discussion', options: [{ label: 'Hold' }] }])
    const stopRegisteredGeneration = () => pool.query("UPDATE harness.instances SET desired_state='stopped',observed_state='stopped',runtime_token_hash=null,runtime_token_issued_at=null WHERE runtime_id=$1", [runtimeId])
    if (lifecycle === 'stopped') await stopRegisteredGeneration()
    await pool.query(`INSERT INTO harness.project_journal(organization_id,project_id,kind,content,activity_count)
      VALUES($1,$2,'current',$3,3)`, [context.organizationId, ids.project, JSON.stringify({ summary, sections: { decided: [], doing: [], done: [], blocked: [] } })])
    const runtimeCatalog = new PostgresRuntimeCatalog(context, cfg.runtimeCatalog)
    const instances = new InstanceManager(allocations, cfg)
    owners.push(async () => {
      if (lifecycle === 'ready') await stopRegisteredGeneration()
      await instances.stopAll(lifecycle === 'ready')
    })
    let starts = 0
    instances.liveEndpoint = async () => null
    instances.stopReasonOf = async () => 'manual'
    instances.ensureRunning = async () => { starts++; throw new Error('The project handoff must not launch a workbench') }
    instances.startRequest = () => { starts++; throw new Error('The project handoff must not request a startup') }
    const nodeId = context.nodeId as RuntimeNodeId
    const deps: GatewayDeps = { cfg, users, projects, auth: new PostgresAuthService(context, cfg), audit: new PostgresAuditService(context),
      instances, collaboration, projectDecisions: collaboration, progress, runtimeCatalog,
      runtimeRouter: new GatewayRuntimeRouter(new LocalRuntimeAdapter({ collaboration, instances }), { localNodeId: nodeId, catalog: runtimeCatalog }),
      nodeServiceIdentity: { organizationId: context.organizationId, nodeId, authorize: async () => { throw new Error('Unexpected node hop') } } }
    const proxy = createProxyHandlers(deps)
    owners.push(() => proxy.close())
    const server = createGatewayServer(deps, proxy)
    await new Promise<void>((ready, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', ready) })
    owners.push(() => new Promise<void>((done, reject) => {
      server.closeAllConnections()
      server.close(error => { if (error) reject(error); else done() })
    }))
    const origin = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port)
    cfg.publicOrigins.push(origin)
    const selectors = new URLSearchParams({ dshTarget: 'project:' + project.id, dshRuntime: runtimeId, dshNode: nodeId })
    const witness = async () => (await pool.query<{ version: number; state: string; answers: unknown }>(`SELECT d.version,d.state,v.answers
      FROM harness.project_decisions d LEFT JOIN harness.project_decision_versions v USING(organization_id,runtime_id,decision_id,version)
      WHERE d.organization_id=$1 AND d.runtime_id=$2 AND d.decision_id=$3`, [context.organizationId, runtimeId, decisionId])).rows[0]!
    return { origin, selectors, password, owner, writer, other, observer, sessionId, callId, decisionId, question, summary,
      starts: () => starts, witness, restrictWriter: (userId: number) => projects.setMember(project.id, userId, 'ro'), readSession: () => sessions.load(sessionId), close }
  } catch (error) {
    try { await close() } catch (cleanupError) { throw new AggregateError([error, cleanupError]) }
    throw error
  }
}
