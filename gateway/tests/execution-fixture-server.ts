/** Source-launched PostgreSQL/HTTP fixture for root Loader integration tests. @module */
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import { loadConfig } from '../src/config.ts'
import { DesktopAccess } from '../src/desktop-access.ts'
import { TerminalAccess } from '../src/terminal-access.ts'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
import { PRINCIPAL_HEADER } from '../src/principal.ts'
import { createExecutionFixture } from './execution-fixture.ts'
import { PostgresModelGovernanceService } from '../src/postgres/model-governance-service.ts'
import { OrganizationModelCredentialCipher } from '../src/organization-model-credentials.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { PostgresCollaborationService } from '../src/postgres/collaboration-service.ts'
import { PostgresUserService } from '../src/postgres/user-service.ts'
import { PostgresProjectService } from '../src/postgres/project-service.ts'
import { PostgresAuthService } from '../src/postgres/auth-service.ts'
import { PostgresAuditService } from '../src/postgres/audit-service.ts'
import { PostgresRuntimeCatalog } from '../src/postgres/runtime-catalog.ts'
import { PostgresProgressService } from '../src/postgres/progress-service.ts'
import { InstanceManager } from '../src/instances.ts'
import { GatewayRuntimeRouter, LocalRuntimeAdapter } from '../src/runtime-router.ts'
import { createGatewayServer } from '../src/server.ts'
import type { RuntimeNodeId } from '../src/runtime-catalog.ts'
import { testConfig } from './test-config.ts'
import { createUsageIntakeServer } from '../src/usage-intake.ts'

const url = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
if (url === undefined || process.send === undefined) throw new Error('execution fixture requires a disposable database and IPC parent')
const pool = createPostgresPool(url, { max: 10 })
let prepared: Awaited<ReturnType<typeof createExecutionFixture>> | undefined
let continueStartup!: (allowed: boolean) => void
const continuation = new Promise<boolean>(resolve => { continueStartup = resolve })
const startup = (async () => {
  await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
  prepared = await createExecutionFixture(pool, {
    performanceEnabled: true,
    resourceBudget: { ...loadConfig({}).resourceBudget, sampleMs: 20, staleMs: 300_000 },
  })
  reply({ initializing: true })
  if (!process.connected) continueStartup(false)
  if (await continuation) {
    // These peers supply authorization facts without running model work in this fixture.
    for (const runtime of [prepared.other, prepared.personal, prepared.peerPersonal]) {
      assert.equal((await prepared.call('/internal/runtime/resources/register', {}, undefined, runtime)).status, 200)
    }
    await prepared.resourceBudget!.observe({ maintenanceEpoch: 0n, capturedAt: performance.now(), cpu: 0, memory: 'normal', eventLoopMs: 0, parallelism: 64 })
  }
  return prepared
})()
let stopping: Promise<void> | undefined
let usageServer: ReturnType<typeof createUsageIntakeServer> | undefined
let closeHandoffAccount: (() => Promise<void>) | undefined
async function openHandoffAccount(f: Awaited<ReturnType<typeof createExecutionFixture>>) {
  const root = await mkdtemp(resolve(tmpdir(), 'project-question-account-'))
  const cfg = testConfig(root)
  const context = f.context
  const users = new PostgresUserService(context, cfg)
  const collaboration = new PostgresCollaborationService(context)
  const progress = new PostgresProgressService(context, { collaboration }, cfg.progress)
  const runtimeCatalog = new PostgresRuntimeCatalog(context, cfg.runtimeCatalog)
  const nodeId = context.nodeId as RuntimeNodeId
  const instances = new InstanceManager(f.instances, cfg)
  const server = createGatewayServer({ cfg, users, projects: new PostgresProjectService(context, cfg), collaboration,
    auth: new PostgresAuthService(context, cfg), audit: new PostgresAuditService(context), projectDecisions: collaboration, instances, progress,
    runtimeRouter: new GatewayRuntimeRouter(new LocalRuntimeAdapter({ collaboration, instances }), { localNodeId: nodeId, catalog: runtimeCatalog }),
    nodeServiceIdentity: { organizationId: f.organizationId, nodeId, authorize: async () => { throw new Error('unexpected node hop') } } })
  closeHandoffAccount = async () => {
    try {
      if (server.listening) {
        server.closeAllConnections()
        await new Promise<void>((ready, reject) => server.close(error => error ? reject(error) : ready()))
      }
      await progress.close()
      // The Loader in the parent process owns these Runtime generations.
      await instances.stopAll(true)
    } finally { await rm(root, { recursive: true, force: true }) }
  }
  const password = randomUUID()
  for (const actor of [f.member, f.peer]) await users.changeOwnPassword(actor.id, password)
  await new Promise<void>((ready, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', ready) })
  const base = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port)
  cfg.publicOrigins.push(base)
  return { base, nodeId, password, member: f.member.username, peer: f.peer.username }
}
const stop = (): Promise<void> => {
  continueStartup(false)
  return stopping ??= (async () => {
    try { await startup } catch (_startupFailed) {
      // The startup caller reports this failure; cleanup still owns acquired resources.
    }
    try {
      if (usageServer !== undefined) {
        usageServer.closeAllConnections()
        await new Promise<void>(resolve => { usageServer!.close(() => { resolve() }) })
      }
      await closeHandoffAccount?.()
      await prepared?.dispose()
    } finally { await pool.end() }
  })()
}
function reply(message: Record<string, unknown>): void {
  if (!process.connected) return
  process.send?.(message, (error) => {
    if (error === null) return
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPIPE' && code !== 'ERR_IPC_CHANNEL_CLOSED') process.exitCode = 1
    void stop().catch(() => { process.exitCode = 1 })
  })
}
const bootstrap = (message: unknown): void => {
  if (typeof message === 'object' && message !== null && 'continueStartup' in message && message.continueStartup === true) {
    continueStartup(true)
  }
}
process.on('message', bootstrap)
process.on('disconnect', () => { void stop().catch(() => { process.exitCode = 1 }) })
const fixture = await startup.catch(async (error: unknown) => {
  try { await stop() } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], 'execution fixture startup and cleanup failed')
  }
  throw error
})
process.off('message', bootstrap)
if (!process.connected) await stop()

process.on('message', (message: unknown) => {
  void (async () => {
    if (message === null || typeof message !== 'object' || !('id' in message) || typeof message.id !== 'number'
      || !('action' in message) || typeof message.action !== 'string') throw new Error('invalid execution fixture command')
    let value: unknown
    if (message.action === 'session') {
      const parent = 'parentSessionId' in message ? message.parentSessionId : undefined
      if (parent !== undefined && typeof parent !== 'string') throw new Error('invalid fixture parent Session')
      const cwd = 'cwd' in message ? message.cwd : undefined
      if (cwd !== undefined && typeof cwd !== 'string') throw new Error('invalid fixture Session directory')
      value = await fixture.session('other' in message && message.other === true ? fixture.other : fixture.project, parent, false, cwd)
    } else if (message.action === 'handoff-account') {
      if (closeHandoffAccount !== undefined) throw new Error('account Gateway is already listening')
      value = await openHandoffAccount(fixture)
    } else if (message.action === 'stop-project') {
      assert.equal(await fixture.instances.markStopping(fixture.project, fixture.project.generation, 'manual'), true)
      assert.equal(await fixture.instances.markStopped(fixture.project, fixture.project.generation, 'manual'), true)
      await fixture.resourceBudget?.stopped(fixture.project, fixture.project.generation)
    } else if (message.action === 'restart-project') {
      const token = randomUUID()
      fixture.project.generation = await fixture.instances.beginStart(fixture.project, Date.now(), createHash('sha256').update(token).digest(), 'explicit')
      fixture.project.token = token
      await fixture.instances.markReady(fixture.project, fixture.project.generation)
      await fixture.resourceBudget?.observe({ maintenanceEpoch: 0n, capturedAt: performance.now(), cpu: 0, memory: 'normal', eventLoopMs: 0, parallelism: 64 })
      value = { token, generation: fixture.project.generation }
    } else if (message.action === 'terminal-enable') {
      const policies = new TerminalAccess(fixture.context)
      await policies.set({ kind: 'project', id: fixture.project.id }, true, '0')
      for (const user of [fixture.admin, fixture.member]) await policies.set({ kind: 'user', id: user.id }, true, '0')
      await fixture.accessMonitor.synchronize()
    } else if (message.action === 'revoke') {
      await pool.query("UPDATE harness.project_members SET access_mode='ro' WHERE project_id=$1 AND user_id=$2", [fixture.project.uuid, fixture.member.uuid])
      await fixture.accessMonitor.synchronize()
    } else if (message.action === 'desktop-enable') {
      const policies = new DesktopAccess(fixture.context)
      await policies.set({ kind: 'project', id: fixture.project.id }, true, '0')
      for (const user of [fixture.admin, fixture.member]) await policies.set({ kind: 'user', id: user.id }, true, '0')
      await fixture.accessMonitor.synchronize()
    } else if (message.action === 'desktop-confirmation') {
      if (!('sessionId' in message) || typeof message.sessionId !== 'string'
        || !('desktop' in message) || typeof message.desktop !== 'string') {
        throw new Error('invalid desktop-confirmation command')
      }
      const user = 'user' in message ? message.user : 'admin'
      if (user !== 'admin' && user !== 'member') throw new Error('invalid desktop-confirmation user')
      value = await fixture.call('desktop-confirmation', { sessionId: message.sessionId, desktop: message.desktop },
        user === 'member' ? fixture.member : fixture.admin)
    } else if (message.action === 'conversation') {
      if (!('sessionId' in message) || typeof message.sessionId !== 'string') throw new Error('invalid conversation command')
      value = (await pool.query(`SELECT c.visibility,u.public_id::text AS creator_public_id FROM harness.conversation_sessions c
        JOIN harness.users u ON u.organization_id=c.organization_id AND u.id=c.creator_user_id
        WHERE c.organization_id=$1 AND c.id=$2`, [fixture.organizationId, message.sessionId])).rows[0] ?? null
    } else if (message.action === 'draft-reservation') {
      if (!('sessionId' in message) || typeof message.sessionId !== 'string') throw new Error('invalid draft-reservation command')
      value = (await pool.query(`SELECT draft_id,visibility,lease_expires_at > now() AS live FROM harness.conversation_draft_reservations
        WHERE organization_id=$1 AND session_id=$2`, [fixture.organizationId, message.sessionId])).rows[0] ?? null
    } else if (message.action === 'expire-draft') {
      if (!('sessionId' in message) || typeof message.sessionId !== 'string') throw new Error('invalid expire-draft command')
      value = (await pool.query(`UPDATE harness.conversation_draft_reservations SET lease_expires_at = now() - interval '1 second'
        WHERE organization_id=$1 AND session_id=$2`, [fixture.organizationId, message.sessionId])).rowCount
    } else if (message.action === 'resource-pause') {
      await pool.query('UPDATE harness.node_resource_state SET credits=0,valid_until=NULL,sampled_at=NULL,sampled_before=NULL WHERE organization_id=$1 AND node_id=$2',
        [fixture.organizationId, fixture.context.nodeId])
    } else if (message.action === 'resource-resume') {
      await fixture.resourceBudget!.observe({ maintenanceEpoch: 0n, capturedAt: performance.now(), cpu: 0, memory: 'normal', eventLoopMs: 0, parallelism: 64 })
    } else if (message.action === 'model-governance') {
      if (usageServer !== undefined) throw new Error('usage intake already belongs to this fixture')
      const governance = new PostgresModelGovernanceService(fixture.context, new OrganizationModelCredentialCipher(Buffer.alloc(32, 41)))
      usageServer = createUsageIntakeServer(governance)
      await new Promise<void>((resolve, reject) => {
        const intake = usageServer!
        const failed = (error: Error): void => { reject(error) }
        intake.once('error', failed)
        intake.listen(0, '127.0.0.1', () => { intake.removeListener('error', failed); resolve() })
      })
      const address = usageServer.address()
      if (address === null || typeof address === 'string') throw new Error('owned usage intake did not bind')
      value = { intakeUrl: `http://127.0.0.1:${String(address.port)}/usage`,
        intakeToken: await governance.issueIntakeToken({ kind: 'project', id: fixture.project.id }) }
    } else if (message.action === 'model-usage') {
      value = (await pool.query(`SELECT p.public_id::text AS project_id,u.public_id::text AS actor_user_id,
        usage.session_id,usage.provider_key,usage.model_key,usage.purpose,usage.credential_source,usage.credential_class,
        usage.status,usage.input_tokens,usage.output_tokens
        FROM harness.model_usage usage
        JOIN harness.projects p ON p.id=usage.project_id AND p.organization_id=usage.organization_id
        LEFT JOIN harness.users u ON u.id=usage.actor_user_id AND u.organization_id=usage.organization_id
        WHERE usage.organization_id=$1 ORDER BY usage.occurred_at,usage.event_id`, [fixture.organizationId])).rows
    } else if (message.action === 'resource-snapshot') value = await fixture.resourceBudget!.snapshot()
    else if (message.action === 'stop') await stop()
    else throw new Error('unknown execution fixture command')
    reply({ id: message.id, value })
  })().catch((error: unknown) => {
    const id = message !== null && typeof message === 'object' && 'id' in message ? message.id : null
    reply({ id, error: error instanceof Error ? error.message : 'execution fixture command failed' })
  })
})
if (process.connected) reply({ ready: true,
  credential: { version: 1, gatewayUrl: fixture.base, organization: fixture.context.organizationSlug,
    runtime: { kind: 'project', id: fixture.project.id, generation: fixture.project.generation, runtimeId: fixture.project.runtimeId },
    token: fixture.project.token, principalPublicKey: fixture.publicKey },
  otherCredential: { version: 1, gatewayUrl: fixture.base, organization: fixture.context.organizationSlug,
    runtime: { kind: 'project', id: fixture.other.id, generation: fixture.other.generation, runtimeId: fixture.other.runtimeId },
    token: fixture.other.token, principalPublicKey: fixture.publicKey },
  otherPrincipal: fixture.headers(fixture.other, fixture.admin)[PRINCIPAL_HEADER],
  admin: fixture.admin.id, member: fixture.member.id,
  principals: { terminalAdmin: fixture.principals.issue({ user: fixture.admin, runtime: { kind: 'project', id: fixture.project.id, generation: fixture.project.generation, runtimeId: fixture.project.runtimeId }, purpose: 'terminal-admin',
      scope: { kind: 'project', projectId: fixture.project.id, projectName: 'fixture', mode: 'ro' } }),
    admin: fixture.headers(fixture.project, fixture.admin)[PRINCIPAL_HEADER],
    member: fixture.headers(fixture.project, fixture.member)[PRINCIPAL_HEADER] },
})
