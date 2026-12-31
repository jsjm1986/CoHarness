import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import type { AddressInfo } from 'node:net'
import { PostgresAuditService } from '../src/postgres/audit-service.ts'
import { PostgresAuthService } from '../src/postgres/auth-service.ts'
import { PostgresUserService } from '../src/postgres/user-service.ts'
import { PostgresRuntimeCatalog } from '../src/postgres/runtime-catalog.ts'
import { InstanceManager } from '../src/instances.ts'
import { PostgresPluginInventory } from '../src/plugin-inventory.ts'
import { GatewayPrincipalSigner, verifiedPayload } from '../src/principal.ts'
import { GatewayPluginManagement } from '../src/plugin-management.ts'
import { createGatewayServer, type GatewayDeps } from '../src/server.ts'
import { createAdminApiHandler } from '../src/admin-api.ts'
import type { RuntimeId, RuntimeNodeId } from '../src/runtime-catalog.ts'
import { createPostgresPool, runMigrations, transaction } from '../src/postgres/database.ts'
import { resolvePostgresRuntimeContext, type PostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import { PostgresProjectService } from '../src/postgres/project-service.ts'
import { lockProjectManagement } from '../src/postgres/project-management-authority.ts'
import { PostgresCollaborationService } from '../src/postgres/collaboration-service.ts'
import { PostgresInstanceRepository } from '../src/postgres/instance-repository.ts'
import { PostgresPluginState } from '../src/plugin-state.ts'
import { StewardQueryService } from '../src/postgres/steward-query.ts'
import { StewardAccess, stewardPolicyOwner } from '../src/steward-access.ts'
import { ResourceAccessError } from '../src/resource-access.ts'
import { CollaborationDeniedError } from '../src/collaboration.ts'
import { testConfig } from './test-config.ts'

import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'

const DATABASE_URL = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const describePg = DATABASE_URL === undefined ? describe.skip : describe
const MIGRATIONS = resolve(import.meta.dirname, '../deploy/postgres/migrations')

describe('stewardPolicyOwner', () => {
  it('accepts user owners and rejects every other coordinate', () => {
    expect(stewardPolicyOwner('user', 7)).toEqual({ kind: 'user', id: 7 })
    expect(() => stewardPolicyOwner('project', 7)).toThrow(ResourceAccessError)
    expect(() => stewardPolicyOwner('user', 7, 'plugin')).toThrow(ResourceAccessError)
    expect(() => stewardPolicyOwner('user', 'x')).toThrow(ResourceAccessError)
  })
})

describePg('PostgreSQL steward space', () => {
  let pool: Pool
  let reader: Pool
  let readerName: string
  let root: string
  let organizationId: string
  let context: PostgresRuntimeContext
  let projects: PostgresProjectService
  let collaboration: PostgresCollaborationService
  let instances: PostgresInstanceRepository
  let pluginState: PostgresPluginState
  let stewardQueries: StewardQueryService
  let stewardAccess: StewardAccess
  let admin: { id: string; publicId: number }
  let admin2: { id: string; publicId: number }
  let member: { id: string; publicId: number }
  let outsider: { id: string; publicId: number }
  let stewardInternalId: string
  let stewardPublicId: number
  let standardInternalId: string
  let standardPublicId: number
  let stewardRuntimeId: RuntimeId, standardRuntimeId: RuntimeId
  const sessionRuntimes = new Map<string, RuntimeId>()

  const addUser = async (username: string, role: 'admin' | 'member'): Promise<{ id: string; publicId: number }> => {
    const user = (await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(
      organization_id,username,display_name,home_path) VALUES($1,$2,$3,$4) RETURNING id,public_id`,
    [organizationId, username, username, `/tmp/${username}`])).rows[0]!
    await pool.query(`INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,$3)`,
      [organizationId, user.id, role])
    await pool.query(`INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled)
      SELECT $1,id,$2,true FROM harness.compute_nodes WHERE organization_id=$1`, [organizationId, user.id])
    return { id: user.id, publicId: Number(user.public_id) }
  }

  /** Grant or revoke the steward qualification for one account's public id. */
  const qualify = async (publicId: number, enabled: boolean): Promise<void> => {
    const current = await stewardAccess.get({ kind: 'user', id: publicId })
    await stewardAccess.set({ kind: 'user', id: publicId }, enabled, current.revision)
  }

  /** Insert one root conversation row into the given project. */
  const addConversation = async (projectInternalId: string, creatorInternalId: string,
    visibility: 'project' | 'private'): Promise<string> => {
    const sessionId = randomUUID()
    const runtimeId = projectInternalId === stewardInternalId ? stewardRuntimeId : standardRuntimeId
    sessionRuntimes.set(sessionId, runtimeId)
    await pool.query(`INSERT INTO harness.conversation_sessions(id,organization_id,creator_user_id,project_id,
      session_format_version,created_at,updated_at,visibility,root_session_id,runtime_id)
      VALUES($1,$2,$3,$4,1,now(),now(),$5,$1,$6)`,
      [sessionId, organizationId, creatorInternalId, projectInternalId, visibility, runtimeId])
    return sessionId
  }

  /** Record a granted approval response plus the tool/call event the ask rode on. */
  const addApproval = async (sessionId: string, responderInternalId: string, sql = 'UPDATE harness.projects SET name=name',
    call: { name?: string; dry_run?: boolean } = {}): Promise<string> => {
    const approvalId = randomUUID()
    const callId = randomUUID()
    const runtimeId = sessionRuntimes.get(sessionId)
    if (runtimeId === undefined) throw new Error('Approval fixture Session has no allocation')
    const args = JSON.stringify({ sql, dry_run: call.dry_run })
    const event = JSON.stringify({ type: 'tool/call', data: { callId, name: call.name ?? 'steward_query', arguments: args } })
    const queryFields = JSON.stringify({ callId, argumentsJson: JSON.stringify(args) })
    await pool.query(`INSERT INTO harness.conversation_events(organization_id,runtime_id,session_id,seq,event_type,occurred_at,event,payload_bytes,query_fields)
      SELECT $4,$5,$1,COALESCE(MAX(seq),-1)+1,'tool/call',now(),$2::json,$3,$6::jsonb
      FROM harness.conversation_events WHERE session_id=$1`,
      [sessionId, event, Buffer.byteLength(event), organizationId, runtimeId, queryFields])
    await pool.query(`INSERT INTO harness.conversation_interaction_responses(
      organization_id,runtime_id,interaction_kind,interaction_id,conversation_id,responder_user_id,outcome,call_id)
      VALUES($1,$5,'approval',$2,$3,$4,to_jsonb('allowed-once'::text),$6)`,
      [organizationId, approvalId, sessionId, responderInternalId, runtimeId, callId])
    return approvalId
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'hgw-steward-'))
    pool = createPostgresPool(DATABASE_URL!, { max: 4 })
    await runMigrations(pool, MIGRATIONS)
    const slug = `steward-${randomUUID()}`, nodeName = randomUUID()
    organizationId = (await pool.query<{ id: string }>(
      `INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Steward') RETURNING id`, [slug])).rows[0]!.id
    readerName = (await pool.query<{ reader: string }>('SELECT harness.provision_steward_reader($1) reader', [slug])).rows[0]!.reader
    const readerPassword = randomUUID()
    await pool.query(`ALTER ROLE "${readerName}" PASSWORD '${readerPassword}'`)
    const readerUrl = new URL(DATABASE_URL!)
    readerUrl.username = readerName
    readerUrl.password = readerPassword
    reader = createPostgresPool(readerUrl.toString(), { max: 1 })
    await pool.query('INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2)', [organizationId, nodeName])
    admin = await addUser('steward-admin', 'admin')
    admin2 = await addUser('steward-admin2', 'admin')
    member = await addUser('steward-member', 'member')
    outsider = await addUser('steward-outsider', 'member')
    context = await resolvePostgresRuntimeContext(pool, slug, nodeName)
    const workspace = join(root, 'steward-workspace')
    await mkdir(workspace)
    await mkdir(join(root, 'standard'))
    projects = new PostgresProjectService(context, testConfig(root))
    collaboration = new PostgresCollaborationService(context)
    instances = new PostgresInstanceRepository(context, 41_000)
    pluginState = new PostgresPluginState(context)
    stewardQueries = new StewardQueryService(context, true, context.pool, reader)
    stewardAccess = new StewardAccess(context)

    const steward = await projects.ensureSteward({ name: 'Steward', path: workspace })
    stewardPublicId = steward.id
    stewardInternalId = (await pool.query<{ id: string }>(
      'SELECT id FROM harness.projects WHERE organization_id=$1 AND public_id=$2',
      [organizationId, steward.id])).rows[0]!.id
    const standard = (await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.projects(
      organization_id,name,created_by) VALUES($1,'Standard project',$2) RETURNING id,public_id`,
      [organizationId, admin.id])).rows[0]!
    standardInternalId = standard.id
    standardPublicId = Number(standard.public_id)
    await pool.query(`INSERT INTO harness.project_mounts(organization_id,project_id,node_id,local_path,canonical_path)
      VALUES($1,$2,(SELECT id FROM harness.compute_nodes WHERE organization_id=$1 AND name=$3),$4,$4)`,
      [organizationId, standardInternalId, nodeName, join(root, 'standard')])
    await pool.query(`INSERT INTO harness.project_members(organization_id,project_id,user_id,access_mode)
      VALUES($1,$2,$3,'rw')`, [organizationId, standardInternalId, member.id])
    await instances.initialize()
    stewardRuntimeId = (await instances.resolveTarget({ kind: 'project', id: stewardPublicId })).runtimeId!
    standardRuntimeId = (await instances.resolveTarget({ kind: 'project', id: standardPublicId })).runtimeId!
  }, 60_000)

  afterAll(async () => {
    const failures: unknown[] = []
    try {
      await reader?.end()
      if (readerName !== undefined) await pool.query(`DROP OWNED BY "${readerName}"; DROP ROLE "${readerName}"`)
    } catch (error) { failures.push(error) }
    try { await pool?.end() } catch (error) { failures.push(error) }
    if (root !== undefined) {
      try { await rm(root, { recursive: true, force: true }) } catch (error) { failures.push(error) }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Steward fixture cleanup failed')
  })

  it('seeds the steward project once with an empty member list and stays idempotent', async () => {
    const again = await projects.ensureSteward({ name: 'Steward', path: join(root, 'steward-workspace') })
    expect(again.id).toBe(stewardPublicId)
    expect((await projects.getById(stewardPublicId))?.kind).toBe('steward')
    expect((await pool.query(
      'SELECT COUNT(*)::int count FROM harness.project_members WHERE organization_id=$1 AND project_id=$2',
      [organizationId, stewardInternalId])).rows[0]!.count).toBe(0)
    await expect(pool.query(`INSERT INTO harness.projects(organization_id,name,kind)
      VALUES($1,'Steward clone','steward')`, [organizationId])).rejects.toThrow()
  })

  it('rejects mutations that would break the reserved space', async () => {
    for (const operation of [
      () => projects.rename(stewardPublicId, 'Renamed'),
      () => projects.remove(stewardPublicId),
      () => projects.setMember(stewardPublicId, member.publicId, 'rw'),
      () => projects.removeMember(stewardPublicId, member.publicId),
      () => projects.createInvitation({
        projectId: stewardPublicId, inviteeUserId: member.publicId, inviterUserId: admin.publicId, mode: 'rw',
      }),
    ]) {
      await expect(operation()).rejects.toMatchObject({ code: 'steward-reserved' })
    }
    await projects.rename(standardPublicId, 'Standard renamed')
  })

  it('uses the independent destination for chat while online diagnostics require current node access and an audited administrator', async () => {
    const nodeId = context.nodeId as RuntimeNodeId
    const site = 'https://maintenance.example.test'
    const cfg = testConfig(root, { HGW_STEWARD: 'on', HGW_STEWARD_ROOT: join(root, 'steward'),
      HGW_STEWARD_RESCUE_URLS: JSON.stringify({ [nodeId]: site }) })
    const actor = await addUser('independent-operator', 'admin')
    const password = randomUUID()
    const users = new PostgresUserService(context, cfg)
    await pool.query("INSERT INTO harness.password_credentials(user_id,password_hash,must_change_password) VALUES($1,'fixture',false)", [actor.id])
    await users.changeOwnPassword(actor.publicId, password)
    const account = (await users.getById(actor.publicId))!
    const catalog = new PostgresRuntimeCatalog(context, cfg.runtimeCatalog, nodeId)
    const manager = new InstanceManager(instances, cfg)
    const pair = generateKeyPairSync('ed25519')
    const signer = new GatewayPrincipalSigner(pair.privateKey, 'org', 30_000)
    const inventory = new PostgresPluginInventory(context)
    const deps: GatewayDeps = {
      cfg, users, projects, instances: manager, runtimeCatalog: catalog, stewardAccess, rescueApprovals: signer,
      collaboration: new PostgresCollaborationService(context, nodeId),
      auth: new PostgresAuthService(context, cfg), audit: new PostgresAuditService(context),
      nodeServiceIdentity: { nodeId, organizationId, authorize: async () => { throw new Error('unexpected node hop') } },
      pluginManagement: new GatewayPluginManagement({ users, projects, instances: manager, cfg, pluginState, pluginInventory: inventory }, signer, nodeId),
    }
    const server = createGatewayServer(deps, { admin: createAdminApiHandler(deps) })
    await new Promise<void>((ready, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', ready) })
    const base = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port)
    cfg.publicOrigins.push(base)
    try {
      const session = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { origin: base },
        body: new URLSearchParams({ username: account.username, password }) })
      expect(session.status).toBe(302)
      const cookie = session.headers.get('set-cookie')!.split(';')[0]!
      const report = () => fetch(base + '/admin/api/steward/diagnostics?dshNode=' + nodeId,
        { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: '{}' })
      const enter = (origin: string) => fetch(base + '/admin/steward/diagnostics?origin=' + encodeURIComponent(origin), { headers: { cookie } })
      const challenge = randomUUID()
      const credential = (input: Record<string, unknown>) => fetch(base + '/admin/api/steward/credentials?dshNode=' + nodeId,
        { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' },
          body: JSON.stringify({ nodeId, challenge, action: 'view', password, ...input }) })
      expect((await enter(site)).status).toBe(403)
      expect((await report()).status).toBe(403)
      expect((await credential({})).status).toBe(403)
      expect(await (await fetch(base + '/admin/api/steward', { headers: { cookie } })).json()).not.toHaveProperty('rescue')
      await qualify(actor.publicId, true)
      const overview = await fetch(base + '/admin/api/steward', { headers: { cookie } })
      expect(await overview.json()).toMatchObject({ space: { entryConfigured: true }, rescue: { nodeId, publicUrl: site + '/' } })
      expect((await credential({ password: 'wrong-password' })).status).toBe(403)
      expect((await credential({ nodeId: randomUUID() })).status).toBe(403)
      expect((await credential({ action: 'rotate' })).status).toBe(400)
      const rotated = await credential({ action: 'rotate', confirm: true, origin: 'https://other.example.test' })
      expect(rotated.status).toBe(200)
      expect(rotated.headers.get('cache-control')).toContain('no-store')
      const { approval } = await rotated.json() as { approval: string }
      const claims = verifiedPayload(approval, pair.publicKey, 'rescue') as { expiresAt: number }
      expect(claims).toEqual({ audience: 'coharness-rescue-v1', origin: site, challenge, userId: account.id, action: 'rotate',
        expiresAt: expect.any(Number) })
      expect(claims.expiresAt - Date.now()).toBeLessThanOrEqual(30_000)
      expect(claims.expiresAt).toBeGreaterThan(Date.now())
      const directory = await credential({ action: 'download', password: undefined })
      const html = await directory.text()
      expect(directory.status).toBe(200)
      expect(html).toContain(site)
      for (const value of [password, approval, challenge, '<script']) expect(html).not.toContain(value)
      const audit = await pool.query(`SELECT action, status_code, detail FROM harness.audit_events
        WHERE actor_user_id=$1 AND action LIKE 'admin.steward.rescue.%'`, [actor.id])
      expect(audit.rows).toHaveLength(6)
      for (const value of [password, 'wrong-password', approval, challenge]) expect(JSON.stringify(audit.rows)).not.toContain(value)
      expect((await enter('https://unrelated.example.test')).status).toBe(403)
      const page = await enter(site)
      expect(page.status).toBe(200)
      expect(await page.text()).toContain('data-origin="' + site + '"')
      await expect(catalog.resolveForAccount(account, stewardRuntimeId)).rejects.toMatchObject({ status: 404 })
      await expect(catalog.resolveForOwner(account, { kind: 'project', id: stewardPublicId })).rejects.toMatchObject({ status: 404 })
      expect((await catalog.resolveForAccount(account, standardRuntimeId)).owner.id).toBe(standardPublicId)
      expect((await catalog.resolveForAdministrator(account, stewardRuntimeId)).owner.id).toBe(stewardPublicId)
      await expect(manager.ensureRunning({ kind: 'project', id: stewardPublicId, name: 'Steward', path: join(root, 'steward-workspace'),
        runtimeId: stewardRuntimeId }, 'explicit')).rejects.toMatchObject({ code: 'steward-reserved' })
      const response = await report()
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ scope: 'local-node', overview: { spaces: expect.any(Number) } })
      expect((await pool.query(`SELECT 1 FROM harness.audit_events WHERE actor_user_id=$1 AND action='admin.steward.diagnostics'
        AND detail->'detail'->>'nodeId'=$2 AND status_code=200`, [actor.id, nodeId])).rowCount).toBe(1)
      const list = inventory.list.bind(inventory)
      vi.spyOn(inventory, 'list').mockImplementationOnce(async () => {
        const rows = await list()
        await qualify(actor.publicId, false)
        return rows
      })
      expect((await report()).status).toBe(403)
      await qualify(actor.publicId, true)
      const checkPassword = deps.auth.confirmPassword.bind(deps.auth)
      vi.spyOn(deps.auth, 'confirmPassword').mockImplementationOnce(async (...args) => {
        const verified = await checkPassword(...args)
        await qualify(actor.publicId, false)
        return verified
      })
      expect((await credential({})).status).toBe(403)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(ready => server.close(() => ready()))
      await manager.stopAll(true)
    }
  })

  it('admits only an administrator holding the qualification', async () => {
    expect(await collaboration.projectForUser(stewardPublicId, admin.publicId)).toBeNull()
    expect(await collaboration.projectForUser(stewardPublicId, member.publicId)).toBeNull()
    // The lane layers on the administrator role: a member cannot be granted.
    await expect(stewardAccess.set({ kind: 'user', id: member.publicId }, true, '0'))
      .rejects.toMatchObject({ status: 409 })
    expect(await collaboration.projectForUser(stewardPublicId, member.publicId)).toBeNull()
    // A historical row written for a member stays dead at read time.
    await pool.query(`INSERT INTO harness.steward_access_policies(organization_id,user_id,enabled,revision,node_id)
      VALUES($1,$2,true,1,(SELECT id FROM harness.compute_nodes WHERE organization_id=$1))`, [organizationId, member.id])
    expect(await collaboration.projectForUser(stewardPublicId, member.publicId)).toBeNull()
    expect((await collaboration.projectForUser(standardPublicId, member.publicId))?.mode).toBe('rw')
    expect(await collaboration.projectForUser(standardPublicId, admin.publicId)).not.toBeNull()
    await qualify(admin.publicId, true)
    expect(await collaboration.projectForUser(stewardPublicId, admin.publicId)).toMatchObject({ mode: 'rw' })
    // A role downgrade ends admission immediately even while the grant row stays.
    await pool.query(`UPDATE harness.memberships SET role='member'
      WHERE organization_id=$1 AND user_id=$2`, [organizationId, admin.id])
    expect(await collaboration.projectForUser(stewardPublicId, admin.publicId)).toBeNull()
    await pool.query(`UPDATE harness.memberships SET role='admin'
      WHERE organization_id=$1 AND user_id=$2`, [organizationId, admin.id])
    expect(await collaboration.projectForUser(stewardPublicId, admin.publicId)).toMatchObject({ mode: 'rw' })
    // Stale rows stay revocable through the API.
    await qualify(member.publicId, false)
    await expect(stewardAccess.get({ kind: 'user', id: member.publicId })).resolves.toMatchObject({ enabled: false })
  })

  it('gates conversation access and writes through the lane', async () => {
    const sessionId = await addConversation(stewardInternalId, admin.id, 'project')
    await expect(collaboration.access(outsider.publicId, stewardRuntimeId, sessionId, 'read'))
      .rejects.toBeInstanceOf(CollaborationDeniedError)
    await expect(collaboration.access(member.publicId, stewardRuntimeId, sessionId, 'read'))
      .rejects.toBeInstanceOf(CollaborationDeniedError)
    const access = await collaboration.access(admin.publicId, stewardRuntimeId, sessionId, 'write')
    expect(access).toMatchObject({ canRead: true, canWrite: true })
    const listed = await collaboration.listConversations(admin.publicId, stewardRuntimeId, stewardPublicId)
    expect(listed.map(row => row.sessionId)).toContain(sessionId)
    expect(await collaboration.readableSessionIds(admin.publicId, stewardRuntimeId, stewardPublicId, [sessionId]))
      .toEqual([sessionId])
    expect(await collaboration.readableSessionIds(member.publicId, stewardRuntimeId, stewardPublicId, [sessionId])).toEqual([])
    // Every qualified entrant is an administrator, so a private steward
    // conversation is still readable by other qualified administrators.
    await qualify(admin2.publicId, true)
    const privateId = await addConversation(stewardInternalId, admin.id, 'private')
    expect(await collaboration.readableSessionIds(member.publicId, stewardRuntimeId, stewardPublicId, [privateId])).toEqual([])
    expect(await collaboration.readableSessionIds(admin2.publicId, stewardRuntimeId, stewardPublicId, [privateId])).toEqual([privateId])
  })

  it('excludes the steward instance from idle reaping at the repository level', async () => {
    const node = (await pool.query<{ id: string }>(
      'SELECT id FROM harness.compute_nodes WHERE organization_id=$1', [organizationId])).rows[0]!.id
    // Seeding allocated the steward instance row already; age it past the cutoff.
    await pool.query(`UPDATE harness.instances SET observed_state='ready',
      last_activity_at=now()-interval '2 hours'
      WHERE organization_id=$1 AND project_id=$2`, [organizationId, stewardInternalId])
    await pool.query(`UPDATE harness.instances SET port=$4,observed_state='ready',last_activity_at=now()-interval '2 hours'
      WHERE organization_id=$1 AND project_id=$2 AND assigned_node_id=$3`,
      [organizationId, standardInternalId, node, 42102])
    const idle = await instances.idleTargets(Date.now())
    expect(idle).toContainEqual({ kind: 'project', id: standardPublicId, runtimeId: standardRuntimeId })
    expect(idle).not.toContainEqual({ kind: 'project', id: stewardPublicId, runtimeId: stewardRuntimeId })
    expect(await instances.idleTarget({ kind: 'project', id: stewardPublicId }, Date.now())).toBe(false)
    expect(await instances.idleTarget({ kind: 'project', id: standardPublicId }, Date.now())).toBe(true)
  })

  it('locks plugin composition for the steward target', async () => {
    const owner = { kind: 'project' as const, id: stewardPublicId }
    await expect(pluginState.set(owner, { entries: [], bundles: [] }, '0'))
      .rejects.toMatchObject({ status: 403 })
    await expect(pluginState.publishForSubject(
      { organizationId, target: owner, generation: 1, projectInternalId: stewardInternalId },
      { entries: [], bundles: [] }, '0',
    )).rejects.toMatchObject({ status: 403 })
    const standard = { kind: 'project' as const, id: standardPublicId }
    expect((await pluginState.set(standard, { entries: [], bundles: [] }, '0')).revision).toBe('1')
  })

  it('stewardTarget only trusts the database kind', async () => {
    expect(await stewardQueries.stewardTarget(stewardInternalId)).toBe(true)
    expect(await stewardQueries.stewardTarget(standardInternalId)).toBe(false)
    expect(await stewardQueries.stewardTarget(undefined)).toBe(false)
    expect(await new StewardQueryService(context, false, context.pool).stewardTarget(stewardInternalId)).toBe(false)
  })

  it('executes reads, journals every attempt, and gates writes on a qualified approval', async () => {
    const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
    const read = await stewardQueries.query(subject, { sql: 'SELECT 1 AS one', dryRun: false, rowLimit: 500 })
    expect(read).toMatchObject({ classification: 'read', rows: [{ one: 1 }], truncated: false })

    await expect(stewardQueries.query(subject, {
      sql: 'UPDATE harness.projects SET name=name', dryRun: false, rowLimit: 500,
    })).rejects.toMatchObject({ status: 403, code: 'steward-approval-required' })
    await expect(stewardQueries.query(subject, {
      sql: 'UPDATE harness.projects SET name=name', dryRun: false, approvalId: randomUUID(), rowLimit: 500,
    })).rejects.toMatchObject({ status: 403, code: 'steward-approval-invalid' })

    const plan = await stewardQueries.query(subject, {
      sql: 'UPDATE harness.projects SET name=name WHERE false', dryRun: true, rowLimit: 500,
    })
    expect(plan.classification).toBe('write')
    expect(plan.plan?.length).toBeGreaterThan(0)

    // An unqualified responder's approval does not authorize a write.
    const stewardSession = await addConversation(stewardInternalId, admin.id, 'project')
    const outsiderApproval = await addApproval(stewardSession, outsider.id)
    await expect(stewardQueries.query(subject, {
      sql: 'UPDATE harness.projects SET name=name', dryRun: false, approvalId: outsiderApproval, rowLimit: 500,
    })).rejects.toMatchObject({ status: 403, code: 'steward-approval-invalid' })

    // A member's approval cannot authorize a write even in the steward space.
    const memberApproval = await addApproval(stewardSession, member.id)
    await expect(stewardQueries.query(subject, {
      sql: 'UPDATE harness.projects SET name=name', dryRun: false, approvalId: memberApproval, rowLimit: 500,
    })).rejects.toMatchObject({ status: 403, code: 'steward-approval-invalid' })

    // An approval spends only the statement the operator previewed: the same
    // approval id over a different statement denies before it can be spent.
    const bound = await addApproval(stewardSession, admin.id, 'UPDATE harness.projects SET name=name WHERE id IS NULL')
    await expect(stewardQueries.query(subject, {
      sql: 'UPDATE harness.projects SET name=name', dryRun: false, approvalId: bound, rowLimit: 500,
    })).rejects.toMatchObject({ status: 403, code: 'steward-approval-invalid' })
    const boundApplied = await stewardQueries.query(subject, {
      sql: 'UPDATE harness.projects SET name=name WHERE id IS NULL', dryRun: false, approvalId: bound, rowLimit: 500,
    })
    expect(boundApplied).toMatchObject({ classification: 'write', rowCount: 0 })

    // A qualified administrator's approval inside the steward space executes.
    const granted = await addApproval(stewardSession, admin.id, 'UPDATE harness.projects SET name=name WHERE false')
    const applied = await stewardQueries.query(subject, {
      sql: 'UPDATE harness.projects SET name=name WHERE false', dryRun: false, approvalId: granted, rowLimit: 500,
    })
    expect(applied).toMatchObject({ classification: 'write', rowCount: 0 })

    // An approval granted in a different project does not carry over.
    const foreignSession = await addConversation(standardInternalId, admin.id, 'project')
    const foreignApproval = await addApproval(foreignSession, admin.id)
    await expect(stewardQueries.query(subject, {
      sql: 'UPDATE harness.projects SET name=name', dryRun: false, approvalId: foreignApproval, rowLimit: 500,
    })).rejects.toMatchObject({ status: 403, code: 'steward-approval-invalid' })

    const journal = await pool.query<{ status: string; classification: string; count: string }>(
      `SELECT status,classification,COUNT(*)::text count FROM harness.steward_query_log
      WHERE organization_id=$1 GROUP BY status,classification`, [organizationId])
    const tally = Object.fromEntries(journal.rows.map(row => [`${row.status}:${row.classification}`, Number(row.count)]))
    expect(tally['ok:read']).toBe(1)
    expect(tally['ok:write']).toBe(3)
    expect(tally['denied:write']).toBe(6)

    // Every journaled attempt is mirrored once into the administrator-facing
    // audit log, without the statement text, which stays inside steward_query_log.
    const mirror = await pool.query<{ outcome: string; count: string; detail: Record<string, unknown> }>(
      `SELECT outcome,COUNT(*)::text count,detail FROM harness.audit_events
      WHERE organization_id=$1 AND action='steward.query' GROUP BY outcome,detail`, [organizationId])
    const journaled = journal.rows.reduce((sum, row) => sum + Number(row.count), 0)
    expect(mirror.rows.reduce((sum, row) => sum + Number(row.count), 0)).toBe(journaled)
    expect(journaled).toBe(10)
    expect(mirror.rows.every(row => JSON.stringify(row.detail).includes('UPDATE') === false)).toBe(true)
    expect(mirror.rows.some(row => row.outcome === 'failure')).toBe(true)
    expect(mirror.rows.some(row => row.outcome === 'success')).toBe(true)
  })

  it('reads operational rows using the organization database login and preserves separate approved writes', async () => {
    const privileges = await reader.query(`SELECT
      has_function_privilege('harness.retirement_source_cluster()','EXECUTE') retirement,
      has_column_privilege('harness.projects','name','UPDATE') rename`)
    expect(privileges.rows).toEqual([{ retirement: false, rename: true }])
    expect((await reader.query('UPDATE harness.projects SET name=name')).rowCount).toBe(0)
    expect((await pool.query(`SELECT cmd,permissive FROM pg_policies
      WHERE schemaname='harness' AND tablename='projects' AND policyname='steward_projects_no_reader_updates'`)).rows)
      .toEqual([{ cmd: 'UPDATE', permissive: 'RESTRICTIVE' }])
    const foreign = (await pool.query<{ id: string }>(`INSERT INTO harness.organizations(slug,display_name)
      VALUES($1,'Other Steward fixture') RETURNING id`, [`steward-other-${randomUUID()}`])).rows[0]!.id
    await pool.query(`INSERT INTO harness.projects(organization_id,name) VALUES($1,'Other project')`, [foreign])
    const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
    const sql = 'SELECT DISTINCT organization_id FROM harness.projects'
    expect((await stewardQueries.query(subject, { sql, dryRun: false, rowLimit: 10 })).rows)
      .toEqual([{ organization_id: organizationId }])
    const unconfigured = new StewardQueryService(context, true, context.pool)
    const ownerAsReader = new StewardQueryService(context, true, context.pool, context.pool)
    for (const service of [unconfigured, ownerAsReader]) {
      await expect(service.query(subject, { sql, dryRun: false, rowLimit: 10 }))
        .rejects.toMatchObject({ status: 503, code: 'steward-reader-unavailable' })
      await expect(service.query(subject, { sql, dryRun: true, rowLimit: 10 }))
        .rejects.toMatchObject({ status: 503, code: 'steward-reader-unavailable' })
    }
    expect((await pool.query(`SELECT name FROM harness.projects WHERE organization_id=$1`, [foreign])).rows)
      .toEqual([{ name: 'Other project' }])
  })

  it('accepts only approval for executing the recorded Steward query', async () => {
    await qualify(admin.publicId, true)
    const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
    const session = await addConversation(stewardInternalId, admin.id, 'project')
    const sql = 'UPDATE harness.projects SET name=name WHERE false'
    for (const call of [{ name: 'other_tool' }, { dry_run: true }]) {
      const approvalId = await addApproval(session, admin.id, sql, call)
      await expect(stewardQueries.query(subject, { sql, dryRun: false, approvalId, rowLimit: 1 }))
        .rejects.toMatchObject({ code: 'steward-approval-invalid' })
    }
    const approvalId = await addApproval(session, admin.id, sql, { dry_run: false })
    await expect(stewardQueries.query(subject, { sql, dryRun: false, approvalId, rowLimit: 1 }))
      .resolves.toMatchObject({ classification: 'write', rowCount: 0 })
  })

  it('executes a read-only CTE and requires exact one-use approval for a modifying CTE', async () => {
    const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
    const read = await stewardQueries.query(subject, { sql: 'WITH t AS (SELECT 1 AS one) SELECT * FROM t',
      dryRun: false, rowLimit: 5 })
    expect(read).toMatchObject({ classification: 'read', rows: [{ one: 1 }] })

    const write = {
      sql: 'WITH changed AS (UPDATE harness.projects SET name=name WHERE false RETURNING id) SELECT * FROM changed',
      dryRun: false,
      rowLimit: 5,
    }
    await expect(stewardQueries.query(subject, write)).rejects.toMatchObject({ status: 403, code: 'steward-approval-required' })
    const session = await addConversation(stewardInternalId, admin.id, 'project')
    const approvalId = await addApproval(session, admin.id, write.sql)
    await expect(stewardQueries.query(subject, { ...write, approvalId })).resolves.toMatchObject({ classification: 'write', rowCount: 0 })
    await expect(stewardQueries.query(subject, { ...write, approvalId }))
      .rejects.toMatchObject({ status: 403, code: 'steward-approval-invalid' })
  })

  it('lets Postgres enforce read-only execution beyond the keyword classifier', async () => {
    const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
    await expect(stewardQueries.query(subject, {
      sql: `WITH d AS (DELETE FROM harness.projects WHERE false RETURNING id) SELECT id FROM d`,
      dryRun: false, rowLimit: 500,
    })).rejects.toMatchObject({ status: 403, code: 'steward-approval-required' })
    await expect(stewardQueries.query(subject, {
      sql: 'EXPLAIN ANALYZE UPDATE harness.projects SET name=name WHERE false', dryRun: false, rowLimit: 500,
    })).rejects.toMatchObject({ status: 403, code: 'steward-approval-required' })
    const sql = 'SELECT id FROM harness.projects WHERE false FOR UPDATE'
    await expect(stewardQueries.query(subject, { sql, dryRun: false, rowLimit: 500 })).rejects.toThrow(/read-only transaction/)

    const journal = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text count FROM harness.steward_query_log
      WHERE organization_id=$1 AND classification='read' AND status='error' AND statement=$2`, [organizationId, sql])
    expect(Number(journal.rows[0]!.count)).toBe(1)
  })

  it('denies read-lane statements that call session-escaping functions', async () => {
    const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
    const deniedStatements = [
      `SELECT set_config('search_path','public',false)`,
      'SELECT pg_terminate_backend(1)',
      'SELECT pg_cancel_backend(1)',
      'SELECT pg_advisory_lock(1)',
      'SELECT pg_sleep(60)',
      "SELECT pg_read_file('/etc/passwd')",
      "SELECT * FROM dblink('dbname=x','SELECT 1') AS d(v int)",
      "SELECT '/* ', pg_sleep(60), ' */'",
      "SELECT E'\\'', pg_sleep(60), ''",
      'SELECT U&"pg_\\0073leep"(60)',
      ...['pg_sleep_for', 'pg_sleep_until', 'pg_advisory_xact_lock', 'pg_advisory_xact_lock_shared',
        'pg_try_advisory_xact_lock', 'pg_try_advisory_xact_lock_shared', 'query_to_xml', 'query_to_xmlschema',
        'query_to_xml_and_xmlschema', 'pg_notify'].map(name => `SELECT 1 AS "${name}"`),
    ]
    for (const sql of deniedStatements) {
      await expect(stewardQueries.query(subject, { sql, dryRun: false, rowLimit: 1 }))
        .rejects.toMatchObject({ status: 403, code: 'steward-statement-forbidden' })
    }
    // Denied names inside literals or comments do not shift the verdict.
    const literal = await stewardQueries.query(subject, {
      sql: `SELECT 'pg_terminate_backend' AS name -- pg_advisory_lock
`, dryRun: false, rowLimit: 1,
    })
    expect(literal.rows).toEqual([{ name: 'pg_terminate_backend' }])
    const journal = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text count FROM harness.steward_query_log
      WHERE organization_id=$1 AND status='denied' AND error='statement-forbidden'`, [organizationId])
    expect(Number(journal.rows[0]!.count)).toBe(deniedStatements.length)
  })

  it('keeps dry-run EXPLAIN pinned to planning: option tricks and the deny-list still apply', async () => {
    const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
    // A payload-led ANALYZE used to complete `EXPLAIN` into `EXPLAIN ANALYZE`
    // and execute the inner statement with no approval or deny-list scrutiny.
    // With the explicit ANALYZE OFF option list the leading keyword no longer
    // parses, so every attempt fails at planning and is journaled as an error.
    for (const sql of [
      'ANALYZE SELECT pg_sleep(60)',
      'ANALYZE VERBOSE UPDATE harness.projects SET name=name',
      'SELECT 1; ANALYZE SELECT 1',
    ]) {
      await expect(stewardQueries.query(subject, { sql, dryRun: true, rowLimit: 1 })).rejects.toThrow()
    }
    // The read-lane deny list screens dry-run previews the same as execution.
    await expect(stewardQueries.query(subject, {
      sql: 'SELECT pg_sleep(60)', dryRun: true, rowLimit: 1,
    })).rejects.toMatchObject({ status: 403, code: 'steward-statement-forbidden' })
    // Ordinary plans still return.
    const plan = await stewardQueries.query(subject, { sql: 'SELECT 1', dryRun: true, rowLimit: 1 })
    expect(plan.plan?.length).toBeGreaterThan(0)
  })

  it('spends an allowed-once approval on exactly one write, including under concurrency', async () => {
    const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
    const stewardSession = await addConversation(stewardInternalId, admin.id, 'project')
    const write = { sql: 'UPDATE harness.projects SET name=name WHERE false', dryRun: false, rowLimit: 500 }
    const approval = await addApproval(stewardSession, admin.id, write.sql)

    await stewardQueries.query(subject, { ...write, approvalId: approval })
    await expect(stewardQueries.query(subject, { ...write, approvalId: approval }))
      .rejects.toMatchObject({ status: 403, code: 'steward-approval-invalid' })

    const concurrent = await addApproval(stewardSession, admin.id, write.sql)
    const [first, second] = await Promise.allSettled([
      stewardQueries.query(subject, { ...write, approvalId: concurrent }),
      stewardQueries.query(subject, { ...write, approvalId: concurrent }),
    ])
    expect([first, second].filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect([first, second].filter(result =>
      result.status === 'rejected' && result.reason?.code === 'steward-approval-invalid',
    )).toHaveLength(1)
  })

  it('applies statement byte limits before any authorization work', async () => {
    const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
    await expect(stewardQueries.query(subject, {
      sql: `SELECT '${'x'.repeat(70 * 1024)}'`, dryRun: false, rowLimit: 500,
    })).rejects.toMatchObject({ status: 413, code: 'steward-statement-too-large' })
    // The limit counts wire bytes, not UTF-16 code units.
    await expect(stewardQueries.query(subject, {
      sql: `SELECT '${'维'.repeat(22 * 1024)}'`, dryRun: false, rowLimit: 500,
    })).rejects.toMatchObject({ status: 413, code: 'steward-statement-too-large' })
  })

  it('steward access policies stay user-scoped and versioned', async () => {
    expect(await stewardAccess.get({ kind: 'user', id: admin2.publicId })).toMatchObject({ enabled: true })
    await expect(stewardAccess.set({ kind: 'user', id: admin2.publicId }, false, '999'))
      .rejects.toMatchObject({ status: 409 })
    // The user-only shape is enforced at the schema level, not just the API.
    await expect(pool.query(`INSERT INTO harness.steward_access_policies(
      organization_id,project_id,enabled,revision,node_id) VALUES($1,$2,true,1,(SELECT id FROM harness.compute_nodes WHERE organization_id=$1))`,
      [organizationId, standardInternalId])).rejects.toThrow()
  })

  it('rejects multiple statements before a read can end its read-only transaction', async () => {
    const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
    const original = (await projects.getById(standardPublicId))!.name
    await expect(stewardQueries.query(subject, {
      sql: `SELECT 1; COMMIT; UPDATE harness.projects SET name='escaped-read-only' WHERE id='${standardInternalId}'`,
      dryRun: false, rowLimit: 500,
    })).rejects.toThrow(/multiple commands.*prepared statement/)
    expect((await projects.getById(standardPublicId))!.name).toBe(original)
  })

  it('caps the complete result in UTF-8 bytes while retaining an ordered prefix', async () => {
    const sql = `SELECT i, repeat('维', 8000) AS value FROM generate_series(1, 20) i`
    const result = await stewardQueries.query({ organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }, {
      sql, dryRun: false, rowLimit: 20,
    })
    expect(result.rowCount).toBe(20)
    expect(result.truncated).toBe(true)
    expect(result.rows?.length).toBeGreaterThan(0)
    expect(result.rows).toEqual(Array.from({ length: result.rows!.length }, (_, index) => ({ i: index + 1, value: '维'.repeat(8000) })))
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(256 * 1024)
    const journal = await pool.query<{ result_bytes: number }>(
      'SELECT result_bytes FROM harness.steward_query_log WHERE organization_id=$1 AND statement=$2', [organizationId, sql])
    expect(journal.rows[0]!.result_bytes).toBe(Buffer.byteLength(JSON.stringify(result), 'utf8'))
  })

  it('applies the row limit to dry-run plans', async () => {
    const result = await stewardQueries.query({ organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }, {
      sql: 'SELECT * FROM generate_series(1, 20) i ORDER BY i', dryRun: true, rowLimit: 1,
    })
    expect(result.plan).toHaveLength(1)
    expect(result.rowCount).toBeGreaterThan(1)
    expect(result.truncated).toBe(true)
  })

  it('drains a large read while retaining only the requested rows', async () => {
    const result = await stewardQueries.query({ organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }, {
      sql: 'SELECT i FROM generate_series(1, 10000) i', dryRun: false, rowLimit: 3,
    })
    expect(result).toMatchObject({ rowCount: 10000, rows: [{ i: 1 }, { i: 2 }, { i: 3 }], truncated: true })
  })

  it('omits a single row larger than the result budget', async () => {
    const result = await stewardQueries.query({ organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }, {
      sql: "SELECT repeat(chr(1), 100000) AS value", dryRun: false, rowLimit: 500,
    })
    expect(result).toMatchObject({ columns: ['value'], rowCount: 1, rows: [], truncated: true })
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(256 * 1024)
  })

  it('rejects metadata that exceeds the result budget even without rows', async () => {
    const columns = Array.from({ length: 750 }, (_, index) => `0 AS "${String(index).padStart(3, '0')}${'\u0001'.repeat(60)}"`)
    const sql = `SELECT ${columns.join(', ')} WHERE false`
    expect(Buffer.byteLength(sql, 'utf8')).toBeLessThan(64 * 1024)
    await expect(stewardQueries.query({ organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }, {
      sql, dryRun: false, rowLimit: 1,
    })).rejects.toMatchObject({ status: 413, code: 'steward-result-too-large' })
    const journal = await pool.query<{ status: string }>(
      'SELECT status FROM harness.steward_query_log WHERE organization_id=$1 AND statement=$2', [organizationId, sql])
    expect(journal.rows).toEqual([{ status: 'error' }])
  })

  it('keeps single-statement SHOW, empty reads and quoted semicolons valid', async () => {
    const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
    const show = await stewardQueries.query(subject, { sql: 'SHOW is_superuser', dryRun: false, rowLimit: 1 })
    expect(show).toMatchObject({ columns: ['is_superuser'], rows: [{ is_superuser: 'off' }], rowCount: 1, truncated: false })
    const empty = await stewardQueries.query(subject, { sql: 'SELECT 1 AS value WHERE false', dryRun: false, rowLimit: 1 })
    expect(empty).toMatchObject({ columns: ['value'], rows: [], rowCount: 0, truncated: false })
    const quoted = await stewardQueries.query(subject, { sql: "SELECT '; COMMIT;' AS value", dryRun: false, rowLimit: 1 })
    expect(quoted.rows).toEqual([{ value: '; COMMIT;' }])
  })

  it('returns results and plans before releasing the rolled-back read transaction', async () => {
    const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
    const client = await reader.connect()
    const query = vi.spyOn(client, 'query')
    client.release()
    try {
      const sql = 'SELECT 1 AS value'
      await expect(stewardQueries.query(subject, { sql, dryRun: false, rowLimit: 1 })).resolves.toMatchObject({ rows: [{ value: 1 }] })
      await expect(stewardQueries.query(subject, { sql, dryRun: true, rowLimit: 1 })).resolves.toMatchObject({ plan: expect.any(Array) })
      expect(query.mock.calls.map(call => call[0]).filter(statement => typeof statement === 'string'
        && ['BEGIN READ ONLY', 'COMMIT', 'ROLLBACK', 'DISCARD ALL'].includes(statement)))
        .toEqual(['BEGIN READ ONLY', 'ROLLBACK', 'DISCARD ALL', 'BEGIN READ ONLY', 'ROLLBACK', 'DISCARD ALL'])
    } finally { query.mockRestore() }
  })

  it('drains write RETURNING rows without returning them or losing the affected count', async () => {
    await qualify(admin.publicId, true)
    const stewardSession = await addConversation(stewardInternalId, admin.id, 'project')
    const returning = `UPDATE harness.projects SET name=name WHERE id='${standardInternalId}' RETURNING repeat('维', 100000) AS value`
    const approvalId = await addApproval(stewardSession, admin.id, returning)
    const result = await stewardQueries.query({ organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }, {
      sql: returning,
      dryRun: false, rowLimit: 1, approvalId,
    })
    expect(result).toMatchObject({ columns: ['value'], rows: null, rowCount: 1, truncated: false })
  })

  it('journals reads, plans, errors and denials with a one-connection pool', async () => {
    const single = createPostgresPool(DATABASE_URL!, { max: 1, connectionTimeoutMillis: 1000 })
    try {
      const service = new StewardQueryService({ ...context, pool: single }, true, single, reader)
      const sql = 'SELECT 1 AS single_connection_read'
      const subject = { organizationId, projectInternalId: stewardInternalId, runtimeId: stewardRuntimeId, generation: 1 }
      await service.query(subject, { sql, dryRun: false, rowLimit: 1 })
      await service.query(subject, { sql, dryRun: true, rowLimit: 1 })
      await expect(service.query(subject, { sql: 'SELECT * FROM harness.missing_single_connection_table', dryRun: false, rowLimit: 1 })).rejects.toThrow(/does not exist/)
      const denied = 'UPDATE harness.projects SET name=name WHERE false RETURNING 1 AS single_connection_denial'
      await expect(service.query(subject, { sql: denied, dryRun: false, rowLimit: 1, approvalId: randomUUID() }))
        .rejects.toMatchObject({ code: 'steward-approval-invalid' })
      const journal = await pool.query<{ count: number }>(
        'SELECT COUNT(*)::int count FROM harness.steward_query_log WHERE organization_id=$1 AND statement=$2', [organizationId, sql])
      expect(journal.rows[0]!.count).toBe(2)
      const unsuccessful = await pool.query<{ status: string }>(
        'SELECT status FROM harness.steward_query_log WHERE organization_id=$1 AND statement=ANY($2::text[]) ORDER BY status',
        [organizationId, ['SELECT * FROM harness.missing_single_connection_table', denied]])
      expect(unsuccessful.rows).toEqual([{ status: 'denied' }, { status: 'error' }])
    } finally { await single.end() }
  })

  it('rechecks the Steward computer grant in the project management transaction', async () => {
    await pool.query(`INSERT INTO harness.password_credentials(user_id,password_hash,must_change_password)
      VALUES($1,'fixture',false) ON CONFLICT (user_id) DO NOTHING`, [admin2.id])
    await qualify(admin2.publicId, true)
    const admit = () => transaction(pool, client => lockProjectManagement(client, context, stewardPublicId, admin2.publicId))
    const permit = (enabled: boolean) => pool.query(`UPDATE harness.computer_use_permissions SET enabled=$4
      WHERE organization_id=$1 AND node_id=$2 AND user_id=$3`, [organizationId, context.nodeId, admin2.id, enabled])
    await expect(admit()).resolves.toBe(stewardInternalId)
    await permit(false)
    try { await expect(admit()).rejects.toMatchObject({ code: 'forbidden' }) }
    finally { await permit(true) }
    await expect(admit()).resolves.toBe(stewardInternalId)
  })
})
