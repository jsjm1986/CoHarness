import { checkedNodeContentVersions, nodeContentMigrations } from '../src/node-content-manifest.ts'
import type { RuntimeId } from '../src/runtime-catalog.ts'
import { postgresTestDatabaseUrl, provisionPostgresTestDatabase } from './postgres-test-database.mjs'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { Notification, Pool } from 'pg'
import { testConfig } from './test-config.ts'
import { createAdminApiHandler } from '../src/admin-api.ts'
import { createGatewayServer, type GatewayDeps } from '../src/server.ts'
import { writeProjectModelGovernanceFile } from '../src/apply-model-governance.ts'
import { openDb, SCHEMA_VERSION } from '../src/db.ts'
import { PostgresAuditService } from '../src/postgres/audit-service.ts'
import { PostgresAccountPreferencesService } from '../src/postgres/account-preferences-service.ts'
import { PostgresAuthService } from '../src/postgres/auth-service.ts'
import { PostgresCollaborationService } from '../src/postgres/collaboration-service.ts'
import { ConversationArchiveService } from '../src/postgres/conversation-archive-service.ts'
import { ConversationRepository, PostgresConversationStore } from '../src/postgres/conversation-repository.ts'
import type { ConversationEvent, ConversationHeader } from '../src/postgres/conversation-repository.ts'
import { createPostgresPool, runMigrations, migrationPlan } from '../src/postgres/database.ts'
import { DesktopCoordinator } from '../src/desktop-coordinator.ts'
import { checkDesktopHistory } from './desktop-history.ts'
import { PostgresDesktopCoordinatorRepository } from '../src/postgres/desktop-coordinator-repository.ts'
import { PostgresInstanceRepository } from '../src/postgres/instance-repository.ts'
import { PostgresMaintenanceService } from '../src/postgres/maintenance-service.ts'
import {
  PostgresModelGovernanceService,
  projectProviderCredentialRef,
} from '../src/postgres/model-governance-service.ts'
import { OrganizationModelCredentialCipher } from '../src/organization-model-credentials.ts'
import { PostgresProjectService } from '../src/postgres/project-service.ts'
import {
  checkPostgresReadiness,
  type PostgresRuntimeContext,
  resolvePostgresRuntimeContext,
} from '../src/postgres/runtime-context.ts'
import { importSqliteControlPlane } from '../src/postgres/sqlite-import.ts'
import { PostgresUserService } from '../src/postgres/user-service.ts'
import { InstanceManager, type RuntimeTarget } from '../src/instances.ts'
import { GatewayPrincipalSigner, PRINCIPAL_HEADER } from '../src/principal.ts'
import type { GatewayPrincipalClaims } from '../src/principal.ts'
import { createRuntimeApiHandler, type RuntimeCredentialSubject } from '../src/runtime-api.ts'
import { GatewayExecutionIdentity } from '../src/execution-identity.ts'
import { createUsageIntakeServer } from '../src/usage-intake.ts'
import { enableFixtureTopology } from './fixtures/topology-fixture.mjs'
import type { UserRow } from '../src/auth.ts'
import type { UsageEvent } from '../src/model-governance.ts'
import * as Password from '../src/password.ts'

const baseDatabaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const isolatedDatabase = baseDatabaseUrl === undefined ? undefined : await provisionPostgresTestDatabase(baseDatabaseUrl)
const DATABASE_URL = isolatedDatabase?.url
afterAll(async () => { await isolatedDatabase?.drop() })
const describePg = DATABASE_URL === undefined ? describe.skip : describe
const MIGRATIONS = resolve(import.meta.dirname, '../deploy/postgres/migrations')

type RuntimeHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  body: string,
) => Promise<boolean>

async function serveRuntime(handler: RuntimeHandler): Promise<{ base: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const pathname = new URL(req.url ?? '/', 'http://runtime').pathname
      if (!await handler(req, res, pathname, Buffer.concat(chunks).toString('utf8'))) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{"error":"not-found"}')
      }
    })().catch((error: unknown) => {
      if (!res.writableEnded) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(String(error))
      }
    })
  })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const port = (server.address() as AddressInfo).port
  return {
    base: `http://127.0.0.1:${String(port)}`,
    close: () => new Promise(resolveClose => server.close(() => { resolveClose() })),
  }
}

async function sqliteFixture(): Promise<{ file: string; cleanup: () => Promise<void> }> {
  const directory = await mkdtemp(join(tmpdir(), 'hgw-postgres-import-'))
  const file = join(directory, 'gateway.sqlite')
  const db = openDb(file)
  const now = 1_786_698_000_000
  try {
    db.prepare(`INSERT INTO users(id,username,password_hash,display_name,role,status,home_path,must_change_password,created_at,updated_at)
      VALUES(1,'admin','hash-admin','Admin','admin','active','/srv/admin',0,?,?)`).run(now, now)
    db.prepare(`INSERT INTO users(id,username,password_hash,display_name,role,status,home_path,must_change_password,created_at,updated_at)
      VALUES(2,'member','hash-member','Member','user','active','/srv/member',1,?,?)`).run(now, now)
    db.prepare(`INSERT INTO projects(id,name,path,created_by,created_at,updated_at)
      VALUES(1,'Project','/srv/project',1,?,?)`).run(now, now)
    db.prepare(`INSERT INTO project_members(project_id,user_id,mode) VALUES(1,2,'rw')`).run()
    db.prepare(`INSERT INTO project_invitations(
      id,project_id,invitee_user_id,inviter_user_id,mode,status,expires_at,created_at,responded_at
    ) VALUES(1,1,2,1,'ro','pending',NULL,?,NULL)`).run(now)
    db.prepare(`INSERT INTO instances(user_id,port,state,pid,started_at,last_activity_at)
      VALUES(1,19001,'ready',1234,?,?)`).run(now, now)
    db.prepare(`INSERT INTO model_catalog(provider,model,display_name,enabled,created_at,updated_at)
      VALUES('deepseek','chat','DeepSeek Chat',1,?,?)`).run(now, now)
    db.prepare(`INSERT INTO model_role_access(role,provider,model,allowed) VALUES('user','deepseek','chat',1)`).run()
    db.prepare(`INSERT INTO model_user_access(user_id,provider,model,allowed) VALUES(2,'deepseek','chat',0)`).run()
    db.prepare(`INSERT INTO model_prices(id,provider,model,effective_at,input_micros_per_million,
      output_micros_per_million,cache_read_micros_per_million,cache_write_micros_per_million)
      VALUES(1,'deepseek','chat',?,1250000,2500000,125000,500000)`).run(now)
    db.prepare(`INSERT INTO model_quotas(subject_type,subject_id,token_limit,company_cost_micros_limit)
      VALUES('role','user',100000,2000000)`).run()
    db.prepare(`INSERT INTO model_quotas(subject_type,subject_id,token_limit,company_cost_micros_limit)
      VALUES('user','2',50000,-1)`).run()
    db.prepare(`INSERT INTO model_usage(event_id,user_id,occurred_at,received_at,provider,model,purpose,session_id,
      credential_source,credential_class,status,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,
      estimated_cost_micros,company_cost_micros)
      VALUES('usage-1',2,?,?,'deepseek','chat','chat','session-1','user-env','company','succeeded',10,20,3,4,123456,100000)`).run(now, now)
    db.prepare(`INSERT INTO model_usage_alerts(user_id,month,metric,threshold,created_at)
      VALUES(2,'2026-08','tokens',80,?)`).run(now)
    db.prepare(`INSERT INTO model_registration_events(event_id,user_id,occurred_at,received_at,provider,model,action,scope)
      VALUES('registration-1',2,?,?, 'personal-gateway',NULL,'provider-created','personal')`).run(now, now)
    db.prepare(`INSERT INTO audit_log(id,ts,user_id,action,method_path,status,ip,detail)
      VALUES(1,?,1,'login','POST /login',200,'127.0.0.1','ok')`).run(now)
    db.prepare(`INSERT INTO auth_sessions(id,user_id,token_hash,created_at,expires_at,absolute_expires_at,last_seen_at)
      VALUES(1,1,'session-token',?,?,?,?)`).run(now, now + 1_000, now + 2_000, now)
    db.prepare(`INSERT INTO login_attempts(id,username,ip,ts) VALUES(1,'admin','127.0.0.1',?)`).run(now)
    db.prepare(`INSERT INTO model_intake_tokens(user_id,token_hash,created_at) VALUES(1,'intake-token',?)`).run(now)
  } finally {
    db.close()
  }
  return { file, cleanup: () => rm(directory, { recursive: true, force: true }) }
}

describePg('historical project and document migrations', () => {
  it('accepts only the shipped comment variant of node migration 014', async () => {
    const pool = createPostgresPool(DATABASE_URL!, { max: 1 })
    const files = await nodeContentMigrations()
    // SHA-256 of the original migration 014 before the comment-only edit.
    const legacy = 'd33a9a81657f105d2749050208087b5c4229b1f8d10a41c253a6b7ee32e47156'
    try {
      await pool.query('BEGIN')
      await pool.query('CREATE SCHEMA node_content')
      await pool.query('CREATE TABLE node_content.schema_migrations(version integer, name text, checksum text)')
      for (const file of files.slice(0, 16)) {
        await pool.query('INSERT INTO node_content.schema_migrations VALUES($1,$2,$3)',
          [file.version, file.name, file.version === 14 ? legacy : file.checksum])
      }
      await expect(checkedNodeContentVersions(pool, files)).resolves.toBe(16)
      const changed = files.map(file => file.version === 14 ? { ...file, checksum: '0'.repeat(64) } : file)
      await expect(checkedNodeContentVersions(pool, changed)).rejects.toThrow('checksums differ')
      await pool.query("UPDATE node_content.schema_migrations SET checksum=repeat('0',64) WHERE version=14")
      await expect(checkedNodeContentVersions(pool, files)).rejects.toThrow('checksums differ')
    } finally {
      await pool.query('ROLLBACK')
      await pool.end()
    }
  })

  it('preserves a legacy tool result cut inside a surrogate pair when backfilling visibility', async () => {
    const db = await provisionPostgresTestDatabase(DATABASE_URL!)
    const pool = createPostgresPool(db.url, { max: 1 })
    const prior = await mkdtemp(join(tmpdir(), 'hgw-before-content-'))
    try {
      const files = (await readdir(MIGRATIONS)).filter(name => name.endsWith('.sql') && Number(name.slice(0, 3)) <= 15)
      await Promise.all(files.map(name => copyFile(join(MIGRATIONS, name), join(prior, name))))
      await runMigrations(pool, prior)
      const org = (await pool.query("INSERT INTO harness.organizations(slug,display_name) VALUES('legacy','Legacy') RETURNING id")).rows[0].id
      const owner = (await pool.query("INSERT INTO harness.users(organization_id,username,display_name,home_path) VALUES($1,'owner','Owner','/owner') RETURNING id", [org])).rows[0].id
      const node = (await pool.query("INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'mac') RETURNING id", [org])).rows[0].id
      await pool.query('INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port) VALUES($1,$2,$3,48000)', [org, owner, node])
      await pool.query(`INSERT INTO harness.conversation_sessions(
        id,organization_id,creator_user_id,session_format_version,created_at,updated_at,visibility,root_session_id,cwd)
        VALUES('truncated',$1,$2,0,now(),now(),'personal','truncated','/owner')`, [org, owner])
      const event = JSON.stringify({ type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'tail🙂'.slice(0, -1) }] } } })
      await pool.query(`INSERT INTO harness.conversation_events(session_id,seq,event_type,occurred_at,event,payload_bytes)
        VALUES('truncated',0,'tool/result',now(),$1::json,octet_length($1::text))`, [event])
      await runMigrations(pool, MIGRATIONS)
      const result = await pool.query(`SELECT s.has_visible_content,e.event::text AS original
        FROM harness.conversation_sessions s JOIN harness.conversation_events e ON e.session_id=s.id WHERE s.id='truncated'`)
      expect(result.rows).toEqual([{ has_visible_content: true, original: event }])
    } finally {
      await pool.end()
      await db.drop()
      await rm(prior, { recursive: true, force: true })
    }
  })

  it('upgrades a Steward whose node-qualified name and first fallback are already taken', async () => {
    const db = await provisionPostgresTestDatabase(DATABASE_URL!)
    const pool = createPostgresPool(db.url, { max: 1 })
    const prior = await mkdtemp(join(tmpdir(), 'hgw-before-steward-'))
    try {
      const files = (await readdir(MIGRATIONS)).filter(name => name.endsWith('.sql') && Number(name.slice(0, 3)) <= 123)
      await Promise.all(files.map(name => copyFile(join(MIGRATIONS, name), join(prior, name))))
      await runMigrations(pool, prior)
      const org = (await pool.query("INSERT INTO harness.organizations(slug,display_name) VALUES('review','Review') RETURNING id")).rows[0].id
      const node = (await pool.query("INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'mac') RETURNING id", [org])).rows[0].id
      const steward = (await pool.query("INSERT INTO harness.projects(organization_id,name,kind) VALUES($1,'House','steward') RETURNING id", [org])).rows[0].id
      await pool.query("INSERT INTO harness.project_mounts(organization_id,project_id,node_id,local_path,canonical_path) VALUES($1,$2,$3,'/house','/house')", [org, steward, node])
      await pool.query("INSERT INTO harness.projects(organization_id,name,status) VALUES($1,'house·mac','active'),($1,'House·mac-steward','archived')", [org])
      await runMigrations(pool, MIGRATIONS)
      const rows = (await pool.query('SELECT name,kind,steward_node_id FROM harness.projects WHERE organization_id=$1', [org])).rows
      expect(rows).toHaveLength(3)
      expect(rows.find(row => row.kind === 'steward')).toMatchObject({ name: 'House·mac-steward-2', steward_node_id: node })
      expect(rows.filter(row => row.kind === 'standard').map(row => row.name).sort()).toEqual(['House·mac-steward', 'house·mac'])
      expect((await runMigrations(pool, MIGRATIONS)).applied).toEqual([])
    } finally {
      await pool.end()
      await db.drop()
      await rm(prior, { recursive: true, force: true })
    }
  })
})

describePg('PostgreSQL baseline', () => {
  let pool: Pool
  let organizationId: string
  let userId: string
  let baselineNodeId: string
  let baselineRuntimeId: RuntimeId

  beforeAll(async () => {
    pool = createPostgresPool(DATABASE_URL!, { max: 4 })
    await pool.query('DROP SCHEMA IF EXISTS harness CASCADE')
    const legacyMigrations = await mkdtemp(join(tmpdir(), 'hgw-postgres-migrations-'))
    try {
      const migrationNames = (await readdir(MIGRATIONS))
        .filter(name => Number(name.slice(0, 3)) <= 15)
      await Promise.all(migrationNames.map(name => copyFile(join(MIGRATIONS, name), join(legacyMigrations, name))))
      expect(await runMigrations(pool, legacyMigrations)).toEqual({
        applied: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        current: 15,
      })
      const legacyOrganization = await pool.query<{ id: string }>(
        `INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Legacy NUL') RETURNING id`,
        [`legacy-nul-${randomUUID()}`],
      )
      const legacyOrganizationId = legacyOrganization.rows[0]!.id
      const legacyUser = await pool.query<{ id: string }>(`INSERT INTO harness.users(
        organization_id,username,display_name,home_path
      ) VALUES($1,'legacy','Legacy','/tmp/legacy') RETURNING id`, [legacyOrganizationId])
      const legacyUserId = legacyUser.rows[0]!.id
      const legacyNodeId = (await pool.query<{ id: string }>(
        "INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'legacy-runtime-node') RETURNING id", [legacyOrganizationId],
      )).rows[0]!.id
      const legacyInstanceId = (await pool.query<{ id: string }>(`INSERT INTO harness.instances(
        organization_id,user_id,assigned_node_id,port) VALUES($1,$2,$3,48000) RETURNING id`,
      [legacyOrganizationId, legacyUserId, legacyNodeId])).rows[0]!.id
      await pool.query(`INSERT INTO harness.conversation_sessions(
        id,organization_id,creator_user_id,session_format_version,created_at,updated_at,
        visibility,root_session_id,cwd
      ) VALUES('legacy-nul-session',$1,$2,0,now(),now(),'personal','legacy-nul-session','/tmp/legacy')`, [
        legacyOrganizationId, legacyUserId,
      ])
      const legacyEvent = JSON.stringify({
        type: 'user/message',
        data: {
          content: [{ type: 'text', text: 'legacy\u0000message' }],
          source: { kind: 'user' },
        },
      })
      await pool.query(`INSERT INTO harness.conversation_events(
        session_id,seq,event_type,occurred_at,event,payload_bytes
      ) VALUES('legacy-nul-session',0,'user/message',now(),$1::json,octet_length($1::text))`, [legacyEvent])
      const beforeNodePolicies = join(legacyMigrations, 'before-node-policies')
      await mkdir(beforeNodePolicies)
      const beforeNodePolicyNames = (await readdir(MIGRATIONS)).filter(name => name.endsWith('.sql') && Number(name.slice(0, 3)) <= 79)
      await Promise.all(beforeNodePolicyNames.map(name => copyFile(join(MIGRATIONS, name), join(beforeNodePolicies, name))))
      const prior = await runMigrations(pool, beforeNodePolicies)
      const orphan = (await pool.query<{ id: string }>(`INSERT INTO harness.users(organization_id,username,display_name,home_path)
        VALUES($1,'unplaced','Unplaced','/tmp/unplaced') RETURNING id`, [legacyOrganizationId])).rows[0]!.id
      await pool.query(`INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'member')
        ON CONFLICT DO NOTHING`, [legacyOrganizationId, legacyUserId, orphan])
      for (const lane of ['desktop', 'terminal', 'memory']) await pool.query(`INSERT INTO harness.${lane}_access_policies(organization_id,user_id,enabled,revision)
        VALUES($1,$2,true,3)`, [legacyOrganizationId, legacyUserId])
      await pool.query(`INSERT INTO harness.desktop_access_policies(organization_id,user_id,enabled,revision)
        VALUES($1,$2,true,1)`, [legacyOrganizationId, orphan])
      await expect(runMigrations(pool, MIGRATIONS)).rejects.toMatchObject({ code: 'P0001' })
      expect((await pool.query('SELECT max(version)::integer version FROM harness.schema_migrations')).rows[0]?.version).toBe(79)
      expect((await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_schema='harness'
        AND table_name='desktop_access_policies' AND column_name='node_id'`)).rowCount).toBe(0)
      await pool.query('UPDATE harness.desktop_access_policies SET enabled=false,revision=revision+1 WHERE organization_id=$1 AND user_id=$2',
        [legacyOrganizationId, orphan])
      const current = await runMigrations(pool, MIGRATIONS)
      const migrated = { applied: [...prior.applied, ...current.applied], current: current.current }
      const supported = (await migrationPlan(pool, MIGRATIONS)).current
      expect(supported).toBeGreaterThanOrEqual(100)
      expect(migrated).toEqual({ applied: Array.from({ length: supported - 15 }, (_value, index) => index + 16), current: supported })
      for (const lane of ['desktop', 'terminal', 'memory']) expect((await pool.query(`SELECT node_id,enabled,revision::text
        FROM harness.${lane}_access_policies WHERE organization_id=$1 AND user_id=$2`, [legacyOrganizationId, legacyUserId])).rows)
        .toEqual([{ node_id: legacyNodeId, enabled: true, revision: '3' }])
      expect((await pool.query('SELECT enabled FROM harness.computer_use_permissions WHERE organization_id=$1 AND node_id=$2 AND user_id=$3',
        [legacyOrganizationId, legacyNodeId, legacyUserId])).rows[0]?.enabled).toBe(true)
      expect((await pool.query(`SELECT r.id,r.owner_kind,r.owner_id,r.node_id,i.runtime_id
        FROM harness.runtime_environments r JOIN harness.instances i ON i.runtime_id=r.id
        WHERE r.id=$1`, [legacyInstanceId])).rows).toEqual([{
        id: legacyInstanceId, owner_kind: 'user', owner_id: legacyUserId, node_id: legacyNodeId, runtime_id: legacyInstanceId,
      }])
      const legacyFacts = await pool.query<{
        has_visible_content: boolean
        visible_content_seq: string | null
        last_prompt_at: string | null
      }>(`SELECT has_visible_content,visible_content_seq,last_prompt_at::text AS last_prompt_at
        FROM harness.conversation_sessions WHERE id='legacy-nul-session'`)
      expect(legacyFacts.rows).toEqual([{
        has_visible_content: true,
        visible_content_seq: '0',
        last_prompt_at: expect.any(String),
      }])
    } finally {
      await rm(legacyMigrations, { recursive: true, force: true })
    }
    expect(await runMigrations(pool, MIGRATIONS))
      .toEqual({ applied: [], current: (await migrationPlan(pool, MIGRATIONS)).current })
    const pushTables = await pool.query<{ table_name: string }>(`SELECT table_name
      FROM information_schema.tables
      WHERE table_schema='harness' AND table_name IN ('push_devices','push_deliveries')
      ORDER BY table_name`)
    expect(pushTables.rows).toEqual([
      { table_name: 'push_deliveries' },
      { table_name: 'push_devices' },
    ])
    const documentTables = await pool.query<{ table_name: string }>(`SELECT table_name
      FROM information_schema.tables WHERE table_schema='harness' AND table_name LIKE 'document_%' ORDER BY table_name`)
    expect(documentTables.rows).toEqual([
      { table_name: 'document_catalog' },
      { table_name: 'document_history' },
      { table_name: 'document_operation_items' },
      { table_name: 'document_operations' },
      { table_name: 'document_projection_checkpoints' },
      { table_name: 'document_scope_placement' },
      { table_name: 'document_scope_writers' },
      { table_name: 'document_transfer_delivery' },
    ])
    const archiveTables = await pool.query<{ table_name: string }>(`SELECT table_name
      FROM information_schema.tables WHERE table_schema='harness' AND table_name LIKE 'conversation_archive_%' ORDER BY table_name`)
    expect(archiveTables.rows).toEqual([
      { table_name: 'conversation_archive_commands' },
      { table_name: 'conversation_archive_file_cleanup' },
      { table_name: 'conversation_archive_records' },
      { table_name: 'conversation_archive_search' },
    ])
    const archiveMessageCount = await pool.query<{ is_nullable: string; column_default: string | null }>(`SELECT is_nullable,column_default
      FROM information_schema.columns
      WHERE table_schema='harness' AND table_name='conversation_archive_records' AND column_name='message_count'`)
    expect(archiveMessageCount.rows[0]?.is_nullable).toBe('NO')
    expect(archiveMessageCount.rows[0]?.column_default).toMatch(/0/)
    const cleanupIndexes = await pool.query<{ indexname: string }>(`SELECT indexname
      FROM pg_indexes WHERE schemaname='harness' AND indexname IN ('conversation_archive_file_cleanup_due','content_files_organization_path')
      ORDER BY indexname`)
    expect(cleanupIndexes.rows).toEqual([
      { indexname: 'content_files_organization_path' },
      { indexname: 'conversation_archive_file_cleanup_due' },
    ])
    const providerColumn = await pool.query<{ is_nullable: string; column_default: string | null }>(`SELECT is_nullable,column_default
      FROM information_schema.columns
      WHERE table_schema='harness' AND table_name='push_devices' AND column_name='provider'`)
    expect(providerColumn.rows).toEqual([{ is_nullable: 'NO', column_default: "'fcm'::text" }])
    const projectModelDefaultColumn = await pool.query<{ is_nullable: string; column_default: string | null }>(`SELECT is_nullable,column_default
      FROM information_schema.columns
      WHERE table_schema='harness' AND table_name='projects' AND column_name='model_access_default_allowed'`)
    expect(projectModelDefaultColumn.rows).toEqual([{ is_nullable: 'NO', column_default: 'false' }])
    const homeColumns = await pool.query<{ table_name: string; is_nullable: string }>(`SELECT table_name,is_nullable
      FROM information_schema.columns WHERE table_schema='harness' AND column_name='home_path' ORDER BY table_name`)
    expect(homeColumns.rows).toEqual([{ table_name: 'node_user_accounts', is_nullable: 'NO' }, { table_name: 'users', is_nullable: 'NO' }])
    const organization = await pool.query<{ id: string }>(
      `INSERT INTO harness.organizations(slug,display_name) VALUES('test','Test') RETURNING id`,
    )
    organizationId = organization.rows[0]!.id
    const user = await pool.query<{ id: string }>(`INSERT INTO harness.users(
      organization_id,username,display_name,home_path
    ) VALUES($1,'alice','Alice','/tmp/alice') RETURNING id`, [organizationId])
    userId = user.rows[0]!.id
    await pool.query("INSERT INTO harness.password_credentials(user_id,password_hash,must_change_password) VALUES($1,'fixture',false)", [userId])
    baselineNodeId = (await pool.query<{ id: string }>(`INSERT INTO harness.compute_nodes(organization_id,name)
      VALUES($1,'baseline-storage') RETURNING id`, [organizationId])).rows[0]!.id
    baselineRuntimeId = (await pool.query<{ runtime_id: RuntimeId }>(`INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port)
      VALUES($1,$2,$3,45999) RETURNING runtime_id`, [organizationId, userId, baselineNodeId])).rows[0]!.runtime_id
  }, 60_000)

  afterAll(async () => { await pool?.end() })

  async function executionBillingFixture(kind: 'user' | 'project' = 'project') {
    const slug = `billing-${randomUUID()}`, nodeName = randomUUID()
    const org = (await pool.query<{ id: string }>(`INSERT INTO harness.organizations(slug,display_name)
      VALUES($1,'Execution billing') RETURNING id`, [slug])).rows[0]!.id
    await pool.query('INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2)', [org, nodeName])
    const context = await resolvePostgresRuntimeContext(pool, slug, nodeName)
    const people: Array<UserRow & { uuid: string }> = []
    for (const name of ['primary', 'second', 'unrelated']) {
      const row = (await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(
        organization_id,username,display_name,home_path,auto_review_eligible)
        VALUES($1,$2::text,$2::text,$3,true) RETURNING id,public_id`, [org, name, `/tmp/${slug}/${name}`])).rows[0]!
      await pool.query(`INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'member')`, [org, row.id])
      await pool.query('INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled) VALUES($1,$2,$3,true)',
        [org, context.nodeId, row.id])
      people.push({ uuid: row.id, id: Number(row.public_id), username: name, displayName: name,
        homePath: `/tmp/${slug}/${name}`, role: 'user', status: 'active', mustChangePassword: false, autoReviewEligible: true })
    }
    const primary = people[0]!, second = people[1]!, unrelated = people[2]!
    const project = (await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.projects(
      organization_id,name,created_by) VALUES($1,'Billing project',$2) RETURNING id,public_id`, [org, primary.uuid])).rows[0]!
    for (const person of people) await pool.query(`INSERT INTO harness.project_members(organization_id,project_id,user_id,access_mode)
      VALUES($1,$2,$3,'rw')`, [org, project.id, person.uuid])
    await pool.query(`INSERT INTO harness.project_mounts(organization_id,project_id,node_id,local_path,canonical_path)
      VALUES($1,$2,$3,$4,$4)`, [org, project.id, context.nodeId, `/tmp/${slug}/project`])
    await new PostgresInstanceRepository(context, 48_000).initialize()
    const target = await new PostgresInstanceRepository(context, 48_000).resolveTarget(kind === 'project' ? { kind, id: Number(project.public_id) } : { kind, id: primary.id })
    const subject: RuntimeCredentialSubject = { organizationId: org, target, generation: 1,
      ...kind === 'project' ? { projectInternalId: project.id } : { userInternalId: primary.uuid } }
    const authority = new GatewayExecutionIdentity(pool, context.nodeId)
    const conversations = new ConversationRepository(pool, { organizationId: org, runtimeId: target.runtimeId! })
    const sessionId = randomUUID()
    const register = async (id: string, parentSessionId?: string) => {
      if (kind === 'project') await conversations.create({ runtimeId: target.runtimeId!, id, organizationId: org, projectId: project.id,
        creatorUserId: primary.uuid, sessionFormatVersion: 3, createdAt: Date.now(), visibility: 'project',
        ...parentSessionId === undefined ? {} : { parentSessionId } })
      await authority.register(subject, { sessionId: id, ...parentSessionId === undefined ? {} : { parentSessionId } },
        kind === 'project' ? await conversations.readHeader(id) : undefined)
    }
    await register(sessionId)
    const signer = new GatewayPrincipalSigner(generateKeyPairSync('ed25519').privateKey, slug, 60_000)
    const admit = async (person: UserRow, entered = true) => {
      const messageId = randomUUID(), contentHash = createHash('sha256').update(messageId).digest('hex')
      const principal = signer.verify(signer.issue({ user: person, runtime: { ...target, generation: 1 },
        scope: kind === 'project' ? { kind: 'project', projectId: target.id, projectName: 'Billing project', mode: 'rw' } : { kind: 'personal' } }))
      const receipt = await authority.input(subject, principal, { sessionId, messageId, contentHash, kind: 'message' })
      if (entered) await authority.enter(subject, { sessionId, messageId, contentHash, inputId: receipt.inputId })
      return receipt.inputId
    }
    const inputIds = [await admit(primary)]
    if (kind === 'project') inputIds.push(await admit(second))
    const governance = new PostgresModelGovernanceService(context, new OrganizationModelCredentialCipher(Buffer.alloc(32, 19)))
    await governance.upsertProvider({ provider: 'org-billing', displayName: 'Billing', driver: 'pi-ai', protocol: 'openai-completions',
      baseURL: 'https://billing.example.test/v1', authMode: 'none', status: 'draft' })
    await governance.upsertModel({ provider: 'org-billing', model: 'review', displayName: 'Review', enabled: true,
      inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000, cacheReadMicrosPerMillion: 0, cacheWriteMicrosPerMillion: 0 })
    const token = await governance.issueIntakeToken(target)
    const server = createUsageIntakeServer(governance)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const post = async (event: unknown) => {
      const response = await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/usage`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(event),
      })
      const body = await response.text()
      return { status: response.status, body: body === '' ? null : JSON.parse(body) }
    }
    const usage: UsageEvent = { eventId: randomUUID(), occurredAt: Date.now(), provider: 'org-billing', model: 'review', purpose: 'auto-review',
      sessionId, actorUserId: primary.id, executionInputIds: inputIds, credentialSource: 'organization', credentialClass: 'company',
      status: 'succeeded', usage: { inputTokens: 3, outputTokens: 2 } }
    return { org, people, primary, second, unrelated, target, subject, authority, governance, sessionId, register, admit, post, usage,
      close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
  }

  it('records delayed Auto fees once against historical project inputs after revocation and deletion', async () => {
    const f = await executionBillingFixture()
    try {
      await pool.query('UPDATE harness.users SET auto_review_eligible=false,status=\'disabled\',deleted_at=now() WHERE id=$1', [f.primary.uuid])
      await expect(f.authority.authorize(f.subject, { sessionId: f.sessionId, capability: 'auto-review' })).rejects.toThrow(/eligible/)
      expect(await f.post(f.usage)).toEqual({ status: 200, body: { inserted: true, alerts: 0 } })
      expect(await f.post(f.usage)).toEqual({ status: 200, body: { inserted: false, alerts: 0 } })
      const rows = await pool.query<{ actor_user_id: string; user_id: string | null; purpose: string }>(`SELECT actor_user_id,user_id,purpose
        FROM harness.model_usage WHERE organization_id=$1`, [f.org])
      expect(rows.rows).toEqual([{ actor_user_id: f.primary.uuid, user_id: null, purpose: 'auto-review' }])
      expect(await f.governance.summary(f.target)).toMatchObject({ totalTokens: 5, estimatedCostMicros: 7, companyCostMicros: 7 })
      const { executionInputIds: _proof, ...legacy } = f.usage
      expect((await f.post({ ...legacy, eventId: randomUUID() })).status).toBe(400)
    } finally { await f.close() }
  })

  it.each(['user', 'project'] as const)('prices and deduplicates proved native search usage for the %s subject', async (kind) => {
    const f = await executionBillingFixture(kind)
    try {
      for (const [credentialSource, credentialClass] of [['file', 'personal'], ['organization', 'company']] as const) {
        const usage = { ...f.usage, eventId: randomUUID(), purpose: 'web-search', credentialSource, credentialClass }
        expect(await f.post(usage)).toEqual({ status: 200, body: { inserted: true, alerts: 0 } })
        expect(await f.post(usage)).toEqual({ status: 200, body: { inserted: false, alerts: 0 } })
      }
      const result = await pool.query<{ purpose: string; credential_source: string; credential_class: string;
        actor_user_id: string; user_id: string | null; estimated_cost_micros: string; company_cost_micros: string }>(`
        SELECT purpose,credential_source,credential_class,actor_user_id,user_id,
          (estimated_cost*1000000)::bigint::text AS estimated_cost_micros,
          (company_cost*1000000)::bigint::text AS company_cost_micros
        FROM harness.model_usage WHERE organization_id=$1 ORDER BY credential_source`, [f.org])
      expect(result.rows).toEqual([
        { purpose: 'web-search', credential_source: 'file', credential_class: 'personal', actor_user_id: kind === 'project' ? f.primary.uuid : null,
          user_id: kind === 'user' ? f.primary.uuid : null, estimated_cost_micros: '7', company_cost_micros: '0' },
        { purpose: 'web-search', credential_source: 'organization', credential_class: 'company', actor_user_id: kind === 'project' ? f.primary.uuid : null,
          user_id: kind === 'user' ? f.primary.uuid : null, estimated_cost_micros: '7', company_cost_micros: '7' },
      ])
      expect(await f.governance.summary(f.target)).toMatchObject({ totalTokens: 10, estimatedCostMicros: 14, companyCostMicros: 7 })
    } finally { await f.close() }
  })

  it('refuses malformed or unrelated fee proofs through the real intake without actorless fallback', async () => {
    const f = await executionBillingFixture()
    try {
      const unentered = await f.admit(f.unrelated, false)
      const { actorUserId: _actor, ...withoutActor } = f.usage
      for (const invalid of [
        { ...f.usage, executionInputIds: [] }, { ...f.usage, executionInputIds: [randomUUID()] },
        { ...f.usage, executionInputIds: [unentered] }, { ...f.usage, executionInputIds: null },
        { ...f.usage, sessionId: randomUUID() }, { ...f.usage, actorUserId: f.unrelated.id }, withoutActor,
      ]) expect((await f.post({ ...invalid, eventId: randomUUID() })).status).toBe(400)
      expect((await pool.query('SELECT event_id FROM harness.model_usage WHERE organization_id=$1', [f.org])).rows).toEqual([])
      const child = randomUUID()
      await f.register(child, f.sessionId)
      await f.authority.inherit(f.subject, { sessionId: child, parentSessionId: f.sessionId, inputs: f.usage.executionInputIds,
        primaryActorUserId: f.primary.id, unverifiedHistory: false })
      expect((await f.post({ ...f.usage, sessionId: child })).status).toBe(200)
      expect(await f.governance.summary(f.target)).toMatchObject({ totalTokens: 5, estimatedCostMicros: 7 })
    } finally { await f.close() }
  })

  it('keeps proved personal Auto fees on the owner only after revocation and deletion', async () => {
    const f = await executionBillingFixture('user')
    try {
      expect((await f.post({ ...f.usage, actorUserId: f.unrelated.id })).status).toBe(400)
      await pool.query('UPDATE harness.users SET auto_review_eligible=false,status=\'disabled\',deleted_at=now() WHERE id=$1', [f.primary.uuid])
      await pool.query(await readFile(resolve(import.meta.dirname, '../deploy/postgres/migrations/074_deleted_model_relationships.sql'), 'utf8'))
      expect(await f.post(f.usage)).toEqual({ status: 200, body: { inserted: true, alerts: 0 } })
      const rows = await pool.query<{ actor_user_id: string | null; user_id: string; project_id: string | null }>(`SELECT actor_user_id,user_id,project_id
        FROM harness.model_usage WHERE organization_id=$1`, [f.org])
      expect(rows.rows).toEqual([{ actor_user_id: null, user_id: f.primary.uuid, project_id: null }])
      expect(await f.governance.summary(f.target)).toMatchObject({ totalTokens: 5, estimatedCostMicros: 7 })
    } finally { await f.close() }
  })


  it('rechecks plugin management authority through HTTP after PostgreSQL revocation', async () => {
    const suffix = randomUUID()
    const profileSlug = `profile-management-${suffix}`
    const organization = await pool.query<{ id: string }>(
      `INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Profile tests') RETURNING id`, [profileSlug])
    const profileOrganizationId = organization.rows[0]!.id
    const inserted = await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(
      organization_id,username,display_name,home_path
    ) VALUES($1,$2,'Profile administrator','/tmp/profile-admin') RETURNING id,public_id`,
    [profileOrganizationId, `profile-admin-${suffix}`])
    const administrator = inserted.rows[0]!
    const publicId = Number(administrator.public_id)
    await pool.query(`INSERT INTO harness.memberships(organization_id,user_id,role,status)
      VALUES($1,$2,'admin','active')`, [profileOrganizationId, administrator.id])
    const nodeName = `profile-admin-${suffix}`
    await pool.query(`INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2)`,
      [profileOrganizationId, nodeName])
    const context = await resolvePostgresRuntimeContext(pool, profileSlug, nodeName)
    await pool.query('INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled) VALUES($1,$2,$3,true)',
      [profileOrganizationId, context.nodeId, administrator.id])
    const instances = new PostgresInstanceRepository(context, 47000)
    await instances.initialize()
    const runtimeToken = randomUUID()
    const target = await instances.resolveTarget({ kind: 'user', id: publicId })
    const generation = await instances.beginStart(target, Date.now(),
      createHash('sha256').update(runtimeToken).digest())
    const { privateKey } = generateKeyPairSync('ed25519')
    const principals = new GatewayPrincipalSigner(privateKey, profileSlug, 60_000)
    const assertion = principals.issue({
      user: { id: publicId, username: `profile-admin-${suffix}`, displayName: 'Profile administrator',
        role: 'admin', status: 'active', mustChangePassword: false, autoReviewEligible: false, homePath: '/tmp/profile-admin' },
      scope: { kind: 'personal' }, runtime: { ...target, generation },
    })
    const runtime = await serveRuntime(createRuntimeApiHandler({
      context, instances, principals,
      conversations: new PostgresConversationStore(pool),
      collaboration: new PostgresCollaborationService(context),
      governance: { resolveOrganizationCredential: async () => null },
    }))
    const authorize = async (token: string = runtimeToken, principal: string | null = assertion): Promise<number> => {
      const response = await fetch(`${runtime.base}/internal/runtime/plugin-management/authorize`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`,
          ...(principal === null ? {} : { [PRINCIPAL_HEADER]: principal }) },
      })
      await response.arrayBuffer()
      return response.status
    }
    try {
      expect(await authorize()).toBe(204)
      expect(await authorize('wrong-runtime')).toBe(401)
      expect(await authorize(runtimeToken, null)).toBe(403)
      await pool.query(`UPDATE harness.memberships SET role='member'
        WHERE organization_id=$1 AND user_id=$2`, [profileOrganizationId, administrator.id])
      expect(await authorize()).toBe(403)
      await pool.query(`UPDATE harness.memberships SET role='admin',status='disabled'
        WHERE organization_id=$1 AND user_id=$2`, [profileOrganizationId, administrator.id])
      expect(await authorize()).toBe(401)
      await pool.query(`UPDATE harness.memberships SET status='active'
        WHERE organization_id=$1 AND user_id=$2`, [profileOrganizationId, administrator.id])
      expect(await authorize()).toBe(204)
      await pool.query(`UPDATE harness.organizations SET status='disabled' WHERE id=$1`, [profileOrganizationId])
      expect(await authorize()).toBe(401)
      await pool.query(`UPDATE harness.organizations SET status='active' WHERE id=$1`, [profileOrganizationId])
      expect(await authorize()).toBe(204)
      await pool.query(`UPDATE harness.users SET status='disabled' WHERE id=$1`, [administrator.id])
      expect(await authorize()).toBe(401)
    } finally {
      await runtime.close()
    }
  })

  it('preserves published journal and resource-budget migration identities', async () => {
    expect((await pool.query('SELECT version,name,checksum FROM harness.schema_migrations WHERE version IN (59,61) ORDER BY version')).rows)
      .toEqual([
        { version: 59, name: '059_project_journal.sql', checksum: 'f5633d1213202ad0d7d157f7b49105c52e90eccb49c99b0e72c97e0756f43bf8' },
        { version: 61, name: '061_node_resource_budget.sql', checksum: '3127ec906b09bcef3aa990af08c1f68d45573bb3eb0611a6a91e332f12a5003b' },
      ])
  })

  it('rejects changed or unknown applied migrations', async () => {
    const original = await pool.query<{ name: string; checksum: string }>(
      'SELECT name,checksum FROM harness.schema_migrations WHERE version=1',
    )
    await pool.query(`UPDATE harness.schema_migrations SET checksum=$1 WHERE version=1`, ['0'.repeat(64)])
    try {
      await expect(runMigrations(pool, MIGRATIONS)).rejects.toThrow(/differs from the applied checksum/)
    } finally {
      await pool.query(`UPDATE harness.schema_migrations SET checksum=$1 WHERE version=1`, [original.rows[0]!.checksum])
    }
    // Use the applied PostgreSQL ledger rather than the independent SQLite
    // control-plane version: PostgreSQL can carry more migrations than SQLite.
    const latest = await pool.query<{ version: number }>('SELECT max(version) AS version FROM harness.schema_migrations')
    const unknownVersion = Number(latest.rows[0]?.version ?? SCHEMA_VERSION) + 1
    await pool.query(`INSERT INTO harness.schema_migrations(version,name,checksum) VALUES($1,$2,$3)`, [
      unknownVersion, `${String(unknownVersion).padStart(3, '0')}_unknown.sql`, '0'.repeat(64),
    ])
    try {
      await expect(runMigrations(pool, MIGRATIONS)).rejects.toThrow(
        new RegExp(`unknown PostgreSQL migration version ${String(unknownVersion)}`),
      )
    } finally {
      await pool.query('DELETE FROM harness.schema_migrations WHERE version=$1', [unknownVersion])
    }
  })

  it('survives a checked-out client being terminated mid-transaction', async () => {
    // The gateway crash chain: PostgreSQL kills an idle-in-transaction backend,
    // the checked-out client emits 'error', and an unhandled event would crash
    // the process. The connect() wrapper must absorb it while the query rejects.
    const client = await pool.connect()
    let failure: Error | null = null
    try {
      await client.query('BEGIN')
      const backend = await client.query<{ pg_backend_pid: number }>('SELECT pg_backend_pid()')
      const terminated = await pool.query<{ pg_terminate_backend: boolean }>(
        'SELECT pg_terminate_backend($1)', [backend.rows[0]!.pg_backend_pid])
      expect(terminated.rows[0]!.pg_terminate_backend).toBe(true)
      // Terminating the backend races this client's socket close; an in-flight
      // query rejects through the promise while no 'error' event may escape
      // as uncaught.
      try {
        await client.query('SELECT pg_sleep(30)')
        throw new Error('the terminated backend answered a query')
      } catch (queryError) {
        failure = queryError instanceof Error ? queryError : new Error(String(queryError))
      }
      expect(failure.message).not.toBe('the terminated backend answered a query')
    } finally {
      if (failure === null) client.release()
      else client.release(failure)
    }
    expect((await pool.query('SELECT 1 AS one')).rows[0]).toMatchObject({ one: 1 })
  })

  it('rejects a document owner from another organization', async () => {
    const otherOrganization = await pool.query<{ id: string }>(
      `INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Other') RETURNING id`,
      [`other-doc-fk-${randomUUID()}`],
    )
    const otherUser = await pool.query<{ id: string }>(`INSERT INTO harness.users(
      organization_id,username,display_name,home_path
    ) VALUES($1,'other-owner','Other owner','/tmp/other-owner') RETURNING id`, [otherOrganization.rows[0]!.id])
    await expect(pool.query(`INSERT INTO harness.document_catalog(
      organization_id,scope_kind,scope_user_id,runtime_doc_id,name,bytes,media_type,modified_at_ms,owner_user_id,node_id
    ) VALUES($1,'personal',$2,'cross-org.txt','cross-org.txt',1,'text/plain',1,$3,$4)`, [
      organizationId,
      userId,
      otherUser.rows[0]!.id,
      baselineNodeId,
    ])).rejects.toMatchObject({ code: '23503' })
  })

  it('keeps actor attribution confined to project-owned usage rows', async () => {
    await expect(pool.query(`INSERT INTO harness.model_usage(
      organization_id,event_id,user_id,actor_user_id,occurred_at,provider_key,model_key,purpose,
      credential_source,credential_class,status
    ) VALUES($1,'personal-actor',$2,$2,now(),'provider','model','assistant','user-env','company','succeeded')`,
    [organizationId, userId])).rejects.toMatchObject({ code: '23514' })
  })

  it('isolates encrypted organization credentials and enforces user and project model access', async () => {
    const suffix = randomUUID().slice(0, 8)
    const sharedUserPublicId = 9_000_000 + Number.parseInt(suffix, 16)
    const sharedProjectPublicId = sharedUserPublicId + 1
    const createOrganization = async (label: string): Promise<{
      context: Awaited<ReturnType<typeof resolvePostgresRuntimeContext>>
      userId: number
      projectId: number
    }> => {
      const slug = `credential-${label}-${suffix}`
      const nodeName = `credential-node-${label}`
      const organization = await pool.query<{ id: string }>(`INSERT INTO harness.organizations(
        slug,display_name
      ) VALUES($1,$2) RETURNING id`, [slug, `Credential ${label}`])
      const isolatedOrganizationId = organization.rows[0]!.id
      await pool.query(`INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2)`, [
        isolatedOrganizationId,
        nodeName,
      ])
      const user = await pool.query<{ id: string }>(`INSERT INTO harness.users(
        organization_id,public_id,username,display_name,home_path
      ) VALUES($1,$2,$3,$4,$5) RETURNING id`, [
        isolatedOrganizationId,
        sharedUserPublicId,
        `credential-${label}`,
        `Credential ${label}`,
        `/tmp/credential-${label}`,
      ])
      await pool.query(`INSERT INTO harness.memberships(organization_id,user_id,role,status)
        VALUES($1,$2,'member','active')`, [isolatedOrganizationId, user.rows[0]!.id])
      await pool.query(`INSERT INTO harness.projects(
        organization_id,public_id,name,created_by
      ) VALUES($1,$2,$3,$4)`, [
        isolatedOrganizationId,
        sharedProjectPublicId,
        `Credential Project ${label}`,
        user.rows[0]!.id,
      ])
      return {
        context: await resolvePostgresRuntimeContext(pool, slug, nodeName),
        userId: sharedUserPublicId,
        projectId: sharedProjectPublicId,
      }
    }

    const first = await createOrganization('first')
    const second = await createOrganization('second')
    const cipher = new OrganizationModelCredentialCipher(Buffer.alloc(32, 11))
    const firstGovernance = new PostgresModelGovernanceService(first.context, cipher)
    const secondGovernance = new PostgresModelGovernanceService(second.context, cipher)
    const provider = {
      provider: 'org-shared',
      displayName: 'Shared Provider',
      driver: 'pi-ai' as const,
      protocol: 'openai-responses' as const,
      baseURL: 'https://models.example.test/v1',
      authMode: 'api-key' as const,
    }
    const model = {
      provider: provider.provider,
      model: 'chat',
      displayName: 'Chat',
      enabled: true,
      adminAllowed: true,
      userAllowed: false,
      inputMicrosPerMillion: 0,
      outputMicrosPerMillion: 0,
      cacheReadMicrosPerMillion: 0,
      cacheWriteMicrosPerMillion: 0,
    }
    const credentialRef = 'DSH_ORG_SHARED_API_KEY'

    await firstGovernance.upsertProvider({ ...provider, status: 'draft', credential: 'sk-first' })
    await firstGovernance.upsertModel(model)
    await firstGovernance.upsertProvider({ ...provider, status: 'enabled' })
    expect(await firstGovernance.resolveOrganizationCredential(
      { kind: 'user', id: first.userId },
      credentialRef,
    )).toBeNull()
    await firstGovernance.setUserAccess(first.userId, provider.provider, model.model, true)
    const credentialQuery = vi.spyOn(pool, 'query')
    try {
      expect(await firstGovernance.resolveOrganizationCredential(
        { kind: 'user', id: first.userId },
        credentialRef,
      )).toBe('sk-first')
      expect(credentialQuery).toHaveBeenCalledTimes(1)
    } finally { credentialQuery.mockRestore() }
    await pool.query(`UPDATE harness.projects SET model_access_default_allowed=true
      WHERE organization_id=$1 AND public_id=$2`, [first.context.organizationId, first.projectId])
    expect(await firstGovernance.resolveOrganizationCredential(
      { kind: 'project', id: first.projectId },
      credentialRef,
    )).toBe('sk-first')
    await firstGovernance.setProjectAccess(first.projectId, provider.provider, model.model, false)
    expect(await firstGovernance.resolveOrganizationCredential(
      { kind: 'project', id: first.projectId },
      credentialRef,
    )).toBeNull()
    await firstGovernance.setProjectAccess(first.projectId, provider.provider, model.model, true)
    expect(await firstGovernance.resolveOrganizationCredential(
      { kind: 'project', id: first.projectId },
      credentialRef,
    )).toBe('sk-first')

    const encryptedBefore = await pool.query<{ nonce: Buffer; ciphertext: Buffer }>(`SELECT
      credential.nonce,credential.ciphertext
      FROM harness.organization_model_credentials credential
      JOIN harness.model_providers provider ON provider.id=credential.provider_id
      WHERE credential.organization_id=$1 AND provider.provider_key=$2`, [
      first.context.organizationId,
      provider.provider,
    ])
    expect(encryptedBefore.rows[0]?.ciphertext.equals(Buffer.from('sk-first'))).toBe(false)
    await firstGovernance.upsertProvider({ ...provider, status: 'enabled', credential: 'sk-replaced' })
    const encryptedAfter = await pool.query<{ nonce: Buffer; ciphertext: Buffer }>(`SELECT
      credential.nonce,credential.ciphertext
      FROM harness.organization_model_credentials credential
      JOIN harness.model_providers provider ON provider.id=credential.provider_id
      WHERE credential.organization_id=$1 AND provider.provider_key=$2`, [
      first.context.organizationId,
      provider.provider,
    ])
    expect(encryptedAfter.rows[0]?.nonce.equals(encryptedBefore.rows[0]!.nonce)).toBe(false)
    expect(encryptedAfter.rows[0]?.ciphertext.equals(encryptedBefore.rows[0]!.ciphertext)).toBe(false)
    expect(await firstGovernance.resolveOrganizationCredential(
      { kind: 'user', id: first.userId },
      credentialRef,
    )).toBe('sk-replaced')
    await firstGovernance.setUserAccess(first.userId, provider.provider, model.model, false)
    expect(await firstGovernance.resolveOrganizationCredential(
      { kind: 'user', id: first.userId },
      credentialRef,
    )).toBeNull()
    await firstGovernance.setProjectAccess(first.projectId, provider.provider, model.model, false)
    expect(await firstGovernance.resolveOrganizationCredential(
      { kind: 'project', id: first.projectId },
      credentialRef,
    )).toBeNull()

    await secondGovernance.upsertProvider({ ...provider, status: 'draft', credential: 'sk-second' })
    await secondGovernance.upsertModel({ ...model, userAllowed: true })
    await secondGovernance.upsertProvider({ ...provider, status: 'enabled' })
    expect(await secondGovernance.resolveOrganizationCredential(
      { kind: 'user', id: second.userId },
      credentialRef,
    )).toBe('sk-second')
    await firstGovernance.setUserAccess(first.userId, provider.provider, model.model, true)
    expect(await firstGovernance.resolveOrganizationCredential(
      { kind: 'user', id: first.userId },
      credentialRef,
    )).toBe('sk-replaced')

    const { organizationId: tenant, nodeId: node } = first.context
    await enableFixtureTopology(first.context)
    await pool.query(`INSERT INTO harness.node_agents
      (organization_id,node_id,credential_hash,connection_id,connection_epoch,lease_expires_at)
      VALUES($1,$2,$3,$4,1,clock_timestamp()+interval '1 hour')`,
    [tenant, node, createHash('sha256').update(randomUUID()).digest(), randomUUID()])
    const instances = new PostgresInstanceRepository(first.context, 49_000)
    await pool.query(`INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port,storage_layout)
      SELECT $1,id,$2,49000,'isolated' FROM harness.users WHERE organization_id=$1 AND public_id=$3`, [tenant, node, first.userId])
    const target = await instances.resolveTarget({ kind: 'user', id: first.userId })
    const bearer = randomUUID(), fence = { bearer, epoch: 1n }
    const generation = await instances.beginStart(target, Date.now(), createHash('sha256').update(bearer).digest())
    await instances.markReady(target, generation)
    const subject = await instances.authenticateRuntimeToken(bearer, true)
    expect(subject).not.toBeNull()
    const use = { provider: provider.provider, baseURL: provider.baseURL }
    const fetchCredential = () => firstGovernance.resolvePersonalRuntimeCredential(subject!, credentialRef, fence, use)
    const fencedQueries = vi.spyOn(pool, 'query')
    try {
      expect(await fetchCredential()).toEqual({ status: 'ok', value: 'sk-replaced' })
      expect(fencedQueries).toHaveBeenCalledTimes(1)
    } finally { fencedQueries.mockRestore() }
    expect(await firstGovernance.resolvePersonalRuntimeCredential(subject!, credentialRef, fence,
      { ...use, baseURL: 'https://replacement.example/v1' })).toEqual({ status: 'ok', value: null })
    expect(await firstGovernance.resolvePersonalRuntimeCredential({ ...subject!, generation: generation + 1 }, credentialRef, fence))
      .toEqual({ status: 'invalid-runtime-token' })
    expect(await secondGovernance.resolvePersonalRuntimeCredential(subject!, credentialRef, fence)).toEqual({ status: 'invalid-runtime-token' })
    await firstGovernance.setUserAccess(first.userId, provider.provider, model.model, false)
    expect(await fetchCredential()).toEqual({ status: 'ok', value: null })
    await firstGovernance.setUserAccess(first.userId, provider.provider, model.model, true)
    await pool.query(`INSERT INTO harness.cluster_control(organization_id,mode,write_epoch) VALUES($1,'maintenance',1)`, [tenant])
    expect(await fetchCredential()).toEqual({ status: 'maintenance' })
    await pool.query("UPDATE harness.cluster_control SET mode='serving',write_epoch=2 WHERE organization_id=$1", [tenant])
    expect(await fetchCredential()).toEqual({ status: 'stale-epoch' })
    await pool.query('UPDATE harness.cluster_control SET write_epoch=1 WHERE organization_id=$1', [tenant])
    await pool.query('UPDATE harness.computer_use_permissions SET enabled=false WHERE organization_id=$1 AND node_id=$2 AND user_id=$3',
      [tenant, node, subject!.userInternalId])
    expect(await fetchCredential()).toEqual({ status: 'invalid-runtime-token' })
    await pool.query('UPDATE harness.computer_use_permissions SET enabled=true WHERE organization_id=$1 AND node_id=$2 AND user_id=$3',
      [tenant, node, subject!.userInternalId])
    await pool.query("UPDATE harness.node_agents SET lease_expires_at=clock_timestamp() - interval '1 second' WHERE organization_id=$1 AND node_id=$2",
      [tenant, node])
    expect(await fetchCredential()).toEqual({ status: 'invalid-runtime-token' })

    await firstGovernance.upsertProvider({ ...provider, status: 'disabled', credential: null })
    expect((await firstGovernance.listProviders())[0]).toMatchObject({ credentialConfigured: false })
    const remaining = await pool.query<{ count: string }>(`SELECT COUNT(*)::text count
      FROM harness.organization_model_credentials WHERE organization_id=$1`, [first.context.organizationId])
    expect(remaining.rows[0]?.count).toBe('0')
    expect(await secondGovernance.resolveOrganizationCredential(
      { kind: 'user', id: second.userId },
      credentialRef,
    )).toBe('sk-second')
  })

  it('drops the old organization credential when a shared profile changes its reference', async () => {
    const suffix = randomUUID().slice(0, 8)
    const publicUserId = 10_000_000 + Number.parseInt(suffix, 16)
    const slug = `credential-rotate-${suffix}`
    const nodeName = `credential-rotate-node-${suffix}`
    const organization = await pool.query<{ id: string }>(`INSERT INTO harness.organizations(
      slug,display_name
    ) VALUES($1,'Credential Rotation') RETURNING id`, [slug])
    const isolatedOrganizationId = organization.rows[0]!.id
    await pool.query(`INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2)`, [
      isolatedOrganizationId,
      nodeName,
    ])
    const user = await pool.query<{ id: string }>(`INSERT INTO harness.users(
      organization_id,public_id,username,display_name,home_path
    ) VALUES($1,$2,$3,'Credential Rotation','/tmp/credential-rotation') RETURNING id`, [
      isolatedOrganizationId,
      publicUserId,
      `credential-rotate-${suffix}`,
    ])
    await pool.query(`INSERT INTO harness.memberships(organization_id,user_id,role,status)
      VALUES($1,$2,'member','active')`, [isolatedOrganizationId, user.rows[0]!.id])

    const context = await resolvePostgresRuntimeContext(pool, slug, nodeName)
    const governance = new PostgresModelGovernanceService(
      context,
      new OrganizationModelCredentialCipher(Buffer.alloc(32, 12)),
    )
    const provider = 'org-rotate'
    const model = 'chat'
    const oldRef = 'DSH_ORG_ROTATE_API_KEY'
    const newRef = 'DSH_ORG_ROTATED_API_KEY'

    await governance.mutateOrganizationModelSettings([{
      op: 'set',
      path: ['providers', provider],
      value: {
        displayName: 'Rotation Provider',
        apiKeyEnv: oldRef,
        api: 'openai-responses',
        baseURL: 'https://models.example.test/v1',
        models: [{ id: model, name: 'Chat' }],
      },
    }])
    await governance.setOrganizationCredential(oldRef, 'sk-old')
    await governance.setUserAccess(publicUserId, provider, model, true)
    expect(await governance.resolveOrganizationCredential({ kind: 'user', id: publicUserId }, oldRef)).toBe('sk-old')
    expect((await governance.listProviders()).find(row => row.provider === provider)).toMatchObject({
      status: 'enabled',
      credentialRef: oldRef,
      credentialConfigured: true,
    })

    const current = await governance.describeOrganizationModelSettings()
    await governance.mutateOrganizationModelSettings([{
      op: 'set',
      path: ['providers', provider, 'apiKeyEnv'],
      value: newRef,
    }], current.namespaces[0]!.revision)

    expect(await governance.resolveOrganizationCredential({ kind: 'user', id: publicUserId }, oldRef)).toBeNull()
    expect(await governance.resolveOrganizationCredential({ kind: 'user', id: publicUserId }, newRef)).toBeNull()
    expect((await governance.listProviders()).find(row => row.provider === provider)).toMatchObject({
      status: 'draft',
      credentialRef: newRef,
      credentialConfigured: false,
    })
    const remaining = await pool.query<{ count: string }>(`SELECT COUNT(*)::text count
      FROM harness.organization_model_credentials credential
      JOIN harness.model_providers provider ON provider.id=credential.provider_id
      WHERE credential.organization_id=$1 AND provider.provider_key=$2`, [context.organizationId, provider])
    expect(remaining.rows[0]?.count).toBe('0')

    await governance.setOrganizationCredential(newRef, 'sk-new')
    expect(await governance.resolveOrganizationCredential({ kind: 'user', id: publicUserId }, oldRef)).toBeNull()
    expect(await governance.resolveOrganizationCredential({ kind: 'user', id: publicUserId }, newRef)).toBe('sk-new')
    expect((await governance.listProviders()).find(row => row.provider === provider)).toMatchObject({
      status: 'enabled',
      credentialRef: newRef,
      credentialConfigured: true,
    })
  })

  it('reuses stored organization and project credentials for model discovery', async () => {
    const suffix = randomUUID().slice(0, 8)
    const organizationProvider = `org-discovery-${suffix}`
    const organizationCredential = `DSH_DISCOVERY_${suffix.toUpperCase()}_API_KEY`
    const projectPublicId = 20_000_000 + Number.parseInt(suffix, 16)
    const projectProvider = 'relay'
    const projectCredential = projectProviderCredentialRef(projectPublicId, projectProvider)
    const seenKeys: string[] = []
    const seenRequests: Array<{ path: string; key: string }> = []
    const relay = await serveRuntime(async (req, res, pathname) => {
      const authorization = req.headers.authorization
      const key = typeof authorization === 'string' && authorization.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length)
        : ''
      seenRequests.push({ path: pathname, key })
      if (req.method !== 'GET' || pathname !== '/models') return false
      seenKeys.push(key)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'discovered-chat', name: 'Discovered Chat' }] }))
      return true
    })
    try {
      const governance = new PostgresModelGovernanceService(
        {
          pool,
          organizationId,
          organizationSlug: 'test',
          nodeId: '00000000-0000-0000-0000-000000000000',
          nodeName: 'test-node',
        },
        new OrganizationModelCredentialCipher(Buffer.alloc(32, 13)),
      )
      await governance.mutateOrganizationModelSettings([{
        op: 'set',
        path: ['providers', organizationProvider],
        value: {
          displayName: 'Discovery organization route',
          api: 'openai-completions',
          baseURL: relay.base,
          apiKeyEnv: organizationCredential,
          models: [{ id: 'configured-chat', name: 'Configured Chat' }],
        },
      }])
      await governance.setOrganizationCredential(organizationCredential, 'organization-discovery-key')
      await expect(governance.discoverOrganizationModels({
        provider: organizationProvider,
        baseURL: relay.base,
        api: 'openai-completions',
      })).resolves.toEqual([{ id: 'discovered-chat', name: 'Discovered Chat' }])
      const previousRequests = seenRequests.length
      await expect(governance.discoverOrganizationModels({
        provider: organizationProvider,
        baseURL: `${relay.base}/different-endpoint`,
        api: 'openai-completions',
      })).rejects.toMatchObject({
        name: 'GatewayInputError', message: 'model-discovery-failed', cause: { code: 'DISCOVERY_FAILED' },
      })
      expect(seenRequests.slice(previousRequests)).toEqual([
        { path: '/different-endpoint/models', key: '' },
        { path: '/different-endpoint/v1/models', key: '' },
      ])

      await pool.query(`INSERT INTO harness.projects(
        organization_id,public_id,name,created_by
      ) VALUES($1,$2,$3,$4)`, [organizationId, projectPublicId, `Discovery project ${suffix}`, userId])
      await governance.mutateProjectModelSettings(projectPublicId, [{
        op: 'set',
        path: ['providers', projectProvider],
        value: {
          displayName: 'Discovery project route',
          api: 'openai-completions',
          baseURL: relay.base,
          apiKeyEnv: projectCredential,
          models: [{ id: 'configured-chat', name: 'Configured Chat' }],
        },
      }])
      await governance.setProjectCredential(projectPublicId, projectCredential, 'project-discovery-key')
      await expect(governance.discoverProjectModels({
        projectId: projectPublicId,
        provider: projectProvider,
        baseURL: relay.base,
        api: 'openai-completions',
        allowPrivateNetwork: true,
      })).resolves.toEqual([{ id: 'discovered-chat', name: 'Discovered Chat' }])
      expect(seenKeys).toEqual(['organization-discovery-key', 'project-discovery-key'])
    } finally {
      await relay.close()
    }
  })

  it('stores arbitrary session ids, full JSON strings, and searchable nested tool results', async () => {
    const sessions = new ConversationRepository(pool, { organizationId: organizationId, runtimeId: baselineRuntimeId })
    const sessionId = 'session-not-a-uuid'
    await sessions.create({ runtimeId: baselineRuntimeId, id: sessionId, organizationId, creatorUserId: userId,
      sessionFormatVersion: 0, createdAt: Date.now(), cwd: '/tmp/alice' })
    const batchId = randomUUID()
    const events = [
      { type: 'user/message', seq: 0, time: Date.now(), data: {
        role: 'user', source: { kind: 'user' }, content: [
          { type: 'text', text: '企业级 Agent 对话' },
          { type: 'text', text: 'Literal 100%_verified\\path' },
          { type: 'text', text: 'context '.repeat(1000) + 'contained-needle' },
        ],
      } },
      { type: 'tool/result', seq: 1, time: Date.now(), data: { message: { content: [{
        type: 'tool-result', toolCallId: 'call-1', content: [
          { type: 'text', text: '工具执行完成' }, { type: 'text', text: 'contained-nedle' },
        ],
      }] } } },
      { type: 'session/state', seq: 2, time: Date.now(), data: {
        changes: [{ action: 'set', scope: '.\0virtual-module', path: ['ready'], value: true }],
      } },
    ]
    expect(await sessions.append(sessionId, batchId, events)).toBe('inserted')
    expect(await sessions.append(sessionId, batchId, events)).toBe('duplicate')
    expect(await sessions.readFrom(sessionId, 0)).toEqual(events)
    expect((await sessions.search(organizationId, 'Agent 对话'))[0]).toMatchObject({ sessionId, seq: 0 })
    expect((await sessions.search(organizationId, '工具执行'))[0]).toMatchObject({ sessionId, seq: 1 })
    expect((await sessions.search(organizationId, 'contained-needle', 1))[0]).toMatchObject({ sessionId, seq: 0 })
    expect((await sessions.search(organizationId, '100%_verified\\path'))[0]).toMatchObject({ sessionId, seq: 0 })
    expect((await sessions.search(organizationId, '%')).map(row => row.seq)).toEqual([0])
    expect(await sessions.search(organizationId, '   ')).toEqual([])
    await expect(sessions.append(sessionId, randomUUID(), [{ ...events[0]!, seq: 4 }]))
      .rejects.toThrow(/expected seq 3/)
    await expect(sessions.append(sessionId, randomUUID(), [{
      type: 'assistant/message',
      seq: 3,
      time: Date.now(),
      data: { message: { content: [{ type: 'text', text: '<thinking>private</thinking>answer' }] } },
    }])).rejects.toThrow(/unnormalized tagged thinking/)
  })

  it('serializes concurrent retries of one append batch', async () => {
    const sessions = new ConversationRepository(pool, { organizationId: organizationId, runtimeId: baselineRuntimeId })
    const sessionId = 'concurrent-session'
    await sessions.create({ runtimeId: baselineRuntimeId, id: sessionId, organizationId, creatorUserId: userId,
      sessionFormatVersion: 0, createdAt: Date.now() })
    const batchId = randomUUID()
    const events = [{ type: 'turn/start', seq: 0, time: Date.now(), data: { turn: 1 } }]
    expect((await Promise.all([
      sessions.append(sessionId, batchId, events), sessions.append(sessionId, batchId, events),
    ])).sort()).toEqual(['duplicate', 'inserted'])

    const otherSession = 'other-concurrent-session'
    await sessions.create({ runtimeId: baselineRuntimeId, id: otherSession, organizationId, creatorUserId: userId,
      sessionFormatVersion: 0, createdAt: Date.now() })
    await expect(sessions.append(otherSession, batchId, events))
      .rejects.toThrow(/batch id reused with different content/)
  })

  it('migrates a legacy body transactionally, preserves the predecessor, and accepts continuation', async () => {
    const sessions = new ConversationRepository(pool, { organizationId: organizationId, runtimeId: baselineRuntimeId })
    const sessionId = `migrate-${randomUUID().slice(0, 8)}`
    const now = Date.now()
    await sessions.create({ runtimeId: baselineRuntimeId, id: sessionId, organizationId, creatorUserId: userId,
      sessionFormatVersion: 0, createdAt: now, cwd: '/tmp/migrate' })
    const events = [
      { type: 'user/message', seq: 0, time: now, data: {
        content: [{ type: 'text', text: 'legacy migrate-search marker' }],
        source: { kind: 'user' },
      } },
      { type: 'turn/start', seq: 1, time: now + 1, data: { turn: 1 } },
    ]
    await sessions.append(sessionId, randomUUID(), events)
    const source = (await sessions.revision(sessionId))!
    const migrate = (_header: ConversationHeader, stored: ConversationEvent[]) => ({
      sessionFormatVersion: 3,
      seedLength: null,
      events: [
        { type: 'system/message', seq: 0, time: stored[0]!.time, surfaceOp: 'append', data: {
          message: { id: 'migrated-system', content: [{ type: 'text', text: 'migrated preamble' }] },
        } },
        ...stored.map((event, index) => ({ ...event, seq: index + 1 })),
      ],
    })
    const first = await sessions.migrate(sessionId, `mig-${sessionId}`, source, 3, migrate)
    expect(first).toEqual({ status: 'committed', revision: '3:3', nextSeq: 3, seedLength: null })

    const active = await sessions.readFrom(sessionId, 0)
    expect(active.map(event => event.seq)).toEqual([0, 1, 2])
    expect(active.map(event => event.type)).toEqual(['system/message', 'user/message', 'turn/start'])
    const header = await sessions.readHeader(sessionId)
    expect(header).toMatchObject({ sessionFormatVersion: 3 })
    expect(header?.seedLength).toBeUndefined()
    expect((await sessions.search(organizationId, 'migrate-search'))[0])
      .toMatchObject({ sessionId, seq: 1 })
    const counters = await pool.query<{
      next_seq: string; event_count: string; has_visible_content: boolean; visible_content_seq: string | null
    }>(`SELECT next_seq::text,event_count::text,has_visible_content,visible_content_seq::text
      FROM harness.conversation_sessions WHERE id=$1`, [sessionId])
    expect(counters.rows).toEqual([{ next_seq: '3', event_count: '3', has_visible_content: true, visible_content_seq: '1' }])

    const receipts = await pool.query<{
      from_format_version: number; to_format_version: number; source_revision: string; event_count: string
    }>(`SELECT from_format_version,to_format_version,source_revision,event_count::text
      FROM harness.conversation_migrations WHERE session_id=$1`, [sessionId])
    expect(receipts.rows).toEqual([{
      from_format_version: 0, to_format_version: 3, source_revision: source, event_count: '2',
    }])
    const preserved = await pool.query<{ seq: string; event_type: string }>(`SELECT me.seq::text,me.event_type
      FROM harness.conversation_migrated_events me
      JOIN harness.conversation_migrations m ON m.id=me.migration_id
      WHERE m.session_id=$1 ORDER BY me.seq`, [sessionId])
    expect(preserved.rows).toEqual([
      { seq: '0', event_type: 'user/message' },
      { seq: '1', event_type: 'turn/start' },
    ])

    await expect(sessions.migrate(sessionId, `mig-${sessionId}`, first.revision, 3, migrate))
      .resolves.toMatchObject({ status: 'current', nextSeq: 3 })
    await expect(sessions.migrate(sessionId, `mig-other-${sessionId}`, first.revision, 3, migrate))
      .resolves.toMatchObject({ status: 'current', nextSeq: 3 })

    await expect(sessions.append(sessionId, randomUUID(), [
      { type: 'user/message', seq: 3, time: now + 9, data: {
        content: [{ type: 'text', text: 'continued after migration' }],
        source: { kind: 'user' },
      } },
    ])).resolves.toBe('inserted')
    expect((await sessions.readFrom(sessionId, 0)).map(event => event.seq)).toEqual([0, 1, 2, 3])
  })

  it('rejects stale revisions, gaps, and downgrades without touching the body', async () => {
    const sessions = new ConversationRepository(pool, { organizationId: organizationId, runtimeId: baselineRuntimeId })
    const sessionId = `migrate-stale-${randomUUID().slice(0, 8)}`
    const now = Date.now()
    await sessions.create({ runtimeId: baselineRuntimeId, id: sessionId, organizationId, creatorUserId: userId,
      sessionFormatVersion: 0, createdAt: now })
    const events = [
      { type: 'turn/start', seq: 0, time: now, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: now + 1, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    await sessions.append(sessionId, randomUUID(), events)
    const source = (await sessions.revision(sessionId))!
    const identity = (_header: ConversationHeader, stored: ConversationEvent[]) => ({
      sessionFormatVersion: 3,
      seedLength: null,
      events: stored.map((event, index) => ({ ...event, seq: index })),
    })

    await sessions.append(sessionId, randomUUID(), [
      { type: 'turn/start', seq: 2, time: now + 2, data: { turn: 2 } },
    ])
    await expect(sessions.migrate(sessionId, 'mig-stale', source, 3, identity))
      .rejects.toThrow(/conversation changed while its format migration was preparing/)

    const current = (await sessions.revision(sessionId))!
    await expect(sessions.migrate(sessionId, 'mig-gap', current, 3,
      (_header, stored) => ({
        sessionFormatVersion: 3,
        seedLength: null,
        events: stored.map((event, index) => ({ ...event, seq: index + 7 })),
      })))
      .rejects.toThrow(/invalid successor body/)
    await expect(sessions.migrate(sessionId, 'mig-mismatch', current, 3,
      (_header, stored) => ({
        sessionFormatVersion: 2,
        seedLength: null,
        events: stored.map((event, index) => ({ ...event, seq: index })),
      })))
      .rejects.toThrow(/invalid successor body/)

    expect((await pool.query(
      `SELECT 1 FROM harness.conversation_migrations WHERE session_id=$1`, [sessionId],
    )).rows).toEqual([])
    expect((await sessions.readFrom(sessionId, 0)).map(event => event.seq)).toEqual([0, 1, 2])
    expect((await sessions.readHeader(sessionId))?.sessionFormatVersion).toBe(0)

    const upgraded = (_header: ConversationHeader, stored: ConversationEvent[]) => ({
      sessionFormatVersion: 3,
      seedLength: null,
      events: stored.map((event, index) => ({ ...event, seq: index })),
    })
    const committed = await sessions.migrate(sessionId, 'mig-done', current, 3, upgraded)
    expect(committed.status).toBe('committed')
    await expect(sessions.migrate(sessionId, 'mig-down', committed.revision, 2, upgraded))
      .rejects.toThrow(/already uses a newer format/)
    await expect(sessions.migrate(sessionId, 'mig-done', committed.revision, 3, upgraded))
      .resolves.toMatchObject({ status: 'current' })
  })

  it('remigrates a child session and recomputes the root mirror', async () => {
    const sessions = new ConversationRepository(pool, { organizationId: organizationId, runtimeId: baselineRuntimeId })
    const suffix = randomUUID().slice(0, 8)
    const rootId = `migrate-root-${suffix}`
    const childId = `migrate-child-${suffix}`
    const now = Date.now()
    await sessions.create({ runtimeId: baselineRuntimeId, id: rootId, organizationId, creatorUserId: userId,
      sessionFormatVersion: 0, createdAt: now })
    await sessions.create({ runtimeId: baselineRuntimeId, id: childId, organizationId, creatorUserId: userId,
      sessionFormatVersion: 0, createdAt: now, rootSessionId: rootId, parentSessionId: rootId })
    await sessions.append(childId, randomUUID(), [
      { type: 'user/message', seq: 0, time: now, data: {
        content: [{ type: 'text', text: 'child legacy prompt' }],
        source: { kind: 'user' },
      } },
    ])
    const source = (await sessions.revision(childId))!
    const result = await sessions.migrate(childId, `mig-${childId}`, source, 3,
      (_header, stored) => ({
        sessionFormatVersion: 3,
        seedLength: null,
        events: [
          { type: 'system/message', seq: 0, time: stored[0]!.time, surfaceOp: 'append', data: {
            message: { id: 'child-system', content: [{ type: 'text', text: 'child preamble' }] },
          } },
          ...stored.map((event, index) => ({ ...event, seq: index + 1 })),
        ],
      }))
    expect(result.status).toBe('committed')
    const root = await pool.query<{
      has_visible_content: boolean; visible_content_seq: string | null
    }>(`SELECT has_visible_content,visible_content_seq::text
      FROM harness.conversation_sessions WHERE id=$1`, [rootId])
    expect(root.rows).toEqual([{ has_visible_content: true, visible_content_seq: '1' }])
    expect((await sessions.readFrom(childId, 0)).map(event => event.seq)).toEqual([0, 1])
  })

  it('allocates mounted project runtimes at or above the configured base', async () => {
    const suffix = randomUUID().slice(0, 8)
    const organization = await pool.query<{ id: string }>(`INSERT INTO harness.organizations(
      slug,display_name
    ) VALUES($1,'Project Port Test') RETURNING id`, [`project-port-${suffix}`])
    const isolatedOrganizationId = organization.rows[0]!.id
    const node = await pool.query<{ id: string }>(`INSERT INTO harness.compute_nodes(
      organization_id,name
    ) VALUES($1,$2) RETURNING id`, [isolatedOrganizationId, `project-port-node-${suffix}`])
    const isolatedNodeId = node.rows[0]!.id
    const creator = await pool.query<{ id: string }>(`INSERT INTO harness.users(
      organization_id,username,display_name,home_path
    ) VALUES($1,$2,'Project Creator',$3) RETURNING id`,
    [isolatedOrganizationId, `project-port-user-${suffix}`, `/tmp/project-port-user-${suffix}`])
    const project = await pool.query<{ id: string }>(`INSERT INTO harness.projects(
      organization_id,name,created_by
    ) VALUES($1,'Mounted Project',$2) RETURNING id`, [isolatedOrganizationId, creator.rows[0]!.id])
    await pool.query(`INSERT INTO harness.instances(
      organization_id,user_id,assigned_node_id,port
    ) VALUES($1,$2,$3,46000)`, [isolatedOrganizationId, creator.rows[0]!.id, isolatedNodeId])
    await pool.query(`INSERT INTO harness.project_mounts(
      organization_id,project_id,node_id,local_path,canonical_path
    ) VALUES($1,$2,$3,$4,$4)`,
    [isolatedOrganizationId, project.rows[0]!.id, isolatedNodeId, `/tmp/project-port-${suffix}`])

    const instances = new PostgresInstanceRepository({
      pool,
      organizationId: isolatedOrganizationId,
      organizationSlug: `project-port-${suffix}`,
      nodeId: isolatedNodeId,
      nodeName: `project-port-node-${suffix}`,
    }, 47000)
    await instances.initialize()
    await instances.initialize()

    const assigned = await pool.query<{ port: number; count: string }>(`SELECT min(port) port,count(*)::text count
      FROM harness.instances WHERE organization_id=$1 AND assigned_node_id=$2 AND project_id=$3`,
    [isolatedOrganizationId, isolatedNodeId, project.rows[0]!.id])
    expect(assigned.rows[0]).toEqual({ port: 47000, count: '1' })
  })

  it('repairs authorized users imported without a PostgreSQL instance row', async () => {
    const suffix = randomUUID().slice(0, 8)
    const organization = await pool.query<{ id: string }>(`INSERT INTO harness.organizations(
      slug,display_name
    ) VALUES($1,'User Instance Repair Test') RETURNING id`, [`user-instance-${suffix}`])
    const isolatedOrganizationId = organization.rows[0]!.id
    const node = await pool.query<{ id: string }>(`INSERT INTO harness.compute_nodes(
      organization_id,name
    ) VALUES($1,$2) RETURNING id`, [isolatedOrganizationId, `user-instance-node-${suffix}`])
    const isolatedNodeId = node.rows[0]!.id
    const user = await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(
      organization_id,username,display_name,home_path
    ) VALUES($1,$2,'Imported User',$3) RETURNING id,public_id::text`,
    [isolatedOrganizationId, `imported-user-${suffix}`, `/tmp/imported-user-${suffix}`])
    await pool.query(`INSERT INTO harness.memberships(organization_id,user_id,role)
      VALUES($1,$2,'member')`, [isolatedOrganizationId, user.rows[0]!.id])
    await pool.query('INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled) VALUES($1,$2,$3,true)',
      [isolatedOrganizationId, isolatedNodeId, user.rows[0]!.id])

    const instances = new PostgresInstanceRepository({
      pool,
      organizationId: isolatedOrganizationId,
      organizationSlug: `user-instance-${suffix}`,
      nodeId: isolatedNodeId,
      nodeName: `user-instance-node-${suffix}`,
    }, 47100)
    await instances.initialize()
    await instances.initialize()

    const assigned = await pool.query<{ port: number; count: string }>(`SELECT min(port) port,count(*)::text count
      FROM harness.instances WHERE organization_id=$1 AND assigned_node_id=$2 AND user_id=$3`,
    [isolatedOrganizationId, isolatedNodeId, user.rows[0]!.id])
    expect(assigned.rows[0]).toEqual({ port: 47100, count: '1' })
    expect(await instances.portOf({ kind: 'user', id: Number(user.rows[0]!.public_id) })).toBe(47100)
  })

  it('distinguishes unavailable owners and assignments from an eligible runtime requiring explicit start', async () => {
    const slug = `start-eligibility-${randomUUID()}`
    const organization = (await pool.query<{ id: string }>(
      "INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Start eligibility') RETURNING id", [slug])).rows[0]!.id
    await pool.query("INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'start-node')", [organization])
    const context = await resolvePostgresRuntimeContext(pool, slug, 'start-node')
    const user = (await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(organization_id,username,display_name,home_path)
      VALUES($1,'start-user','Start user','/fixture/start-user') RETURNING id,public_id::text`, [organization])).rows[0]!
    await pool.query("INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'member')", [organization, user.id])
    await pool.query('INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled) VALUES($1,$2,$3,true)',
      [organization, context.nodeId, user.id])
    const instances = new PostgresInstanceRepository(context, 47110), target = { kind: 'user' as const, id: Number(user.public_id) }
    await instances.initialize()
    await instances.markStopped(target, await instances.generationOf(target), 'manual')
    for (const intent of ['passive', 'webhook'] as const) {
      await expect(instances.beginStart(target, Date.now(), Buffer.alloc(32, 1), intent))
        .rejects.toMatchObject({ code: 'INSTANCE_STOPPED', reason: 'manual' })
    }
    const first = await instances.beginStart(target, Date.now(), Buffer.alloc(32, 1), 'explicit')
    await instances.markReady(target, first)
    await instances.markStopped(target, first, 'idle')
    const second = await instances.beginStart(target, Date.now(), Buffer.alloc(32, 2), 'webhook')
    expect(second).toBe(first + 1)
    await instances.markReady(target, second)
    await instances.markStopped(target, second, 'manual')
    const state = async () => (await pool.query(`SELECT generation::text,observed_state,desired_state,stop_reason,runtime_token_hash
      FROM harness.instances WHERE organization_id=$1 AND user_id=$2`, [organization, user.id])).rows
    const unavailable = async () => {
      const before = await state()
      for (const intent of ['passive', 'explicit', 'webhook'] as const) {
        await expect(instances.beginStart(target, Date.now(), Buffer.alloc(32, 3), intent))
          .rejects.toMatchObject({ code: 'INSTANCE_UNAVAILABLE', reason: 'unavailable' })
      }
      expect(await state()).toEqual(before)
    }
    await pool.query("UPDATE harness.users SET status='disabled' WHERE id=$1", [user.id])
    await unavailable()
    await pool.query("UPDATE harness.users SET status='active',deleted_at=now() WHERE id=$1", [user.id])
    await unavailable()
    await pool.query('UPDATE harness.users SET deleted_at=NULL WHERE id=$1', [user.id])
    await pool.query("UPDATE harness.memberships SET status='disabled' WHERE user_id=$1", [user.id])
    await unavailable()
    await pool.query("UPDATE harness.memberships SET status='active' WHERE user_id=$1", [user.id])
    await pool.query('DELETE FROM harness.instances WHERE organization_id=$1 AND user_id=$2', [organization, user.id])
    await unavailable()
    const project = (await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.projects(organization_id,name,created_by)
      VALUES($1,'Start project',$2) RETURNING id,public_id::text`, [organization, user.id])).rows[0]!
    await pool.query(`INSERT INTO harness.project_mounts(organization_id,project_id,node_id,local_path,canonical_path)
      VALUES($1,$2,$3,'/fixture/project','/fixture/project')`, [organization, project.id, context.nodeId])
    await instances.initialize()
    const projectTarget = { kind: 'project' as const, id: Number(project.public_id) }
    await instances.markStopped(projectTarget, await instances.generationOf(projectTarget), 'manual')
    const projectGeneration = await instances.generationOf(projectTarget)
    await pool.query("UPDATE harness.projects SET status='archived' WHERE id=$1", [project.id])
    for (const intent of ['passive', 'explicit', 'webhook'] as const) {
      await expect(instances.beginStart(projectTarget, Date.now(), Buffer.alloc(32, 4), intent))
        .rejects.toMatchObject({ code: 'INSTANCE_UNAVAILABLE', reason: 'unavailable' })
    }
    expect(await instances.generationOf(projectTarget)).toBe(projectGeneration)
    expect(await instances.stateOf(projectTarget)).toBe('stopped')
  })

  it('reuses PostgreSQL node-local port holes without crossing the configured base', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-postgres-port-base-'))
    const suffix = randomUUID().slice(0, 8)
    try {
      const organization = await pool.query<{ id: string }>(`INSERT INTO harness.organizations(
        slug,display_name
      ) VALUES($1,'Port Base Test') RETURNING id`, [`port-base-${suffix}`])
      const isolatedOrganizationId = organization.rows[0]!.id
      const node = await pool.query<{ id: string }>(`INSERT INTO harness.compute_nodes(
        organization_id,name
      ) VALUES($1,$2) RETURNING id`, [isolatedOrganizationId, `port-base-node-${suffix}`])
      const isolatedNodeId = node.rows[0]!.id
      const creator = await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(
        organization_id,username,display_name,home_path
      ) VALUES($1,$2,'Legacy Creator',$3) RETURNING id,public_id::text`,
      [isolatedOrganizationId, `port-base-creator-${suffix}`, join(root, 'legacy')])
      await pool.query(`INSERT INTO harness.instances(
        organization_id,user_id,assigned_node_id,port
      ) VALUES($1,$2,$3,46000)`, [isolatedOrganizationId, creator.rows[0]!.id, isolatedNodeId])
      const context = {
        pool,
        organizationId: isolatedOrganizationId,
        organizationSlug: `port-base-${suffix}`,
        nodeId: isolatedNodeId,
        nodeName: `port-base-node-${suffix}`,
      }
      const cfg = testConfig(root, {
        HGW_USERS_ROOT: join(root, 'users'),
        HGW_INSTANCE_PORT_BASE: '47000',
        HGW_ORGANIZATION_SLUG: context.organizationSlug,
        HGW_COMPUTE_NODE_NAME: context.nodeName,
      })
      const shared = join(root, 'shared')
      await mkdir(shared)
      const projects = new PostgresProjectService(context, cfg)
      const firstProject = await projects.create({
        name: 'Port Base Project', path: shared, createdBy: Number(creator.rows[0]!.public_id),
      })
      const projectPort = await pool.query<{ port: number }>(`SELECT port FROM harness.instances i
        JOIN harness.projects p ON p.id=i.project_id WHERE p.organization_id=$1 AND p.public_id=$2`,
      [isolatedOrganizationId, firstProject.id])
      expect(projectPort.rows[0]?.port).toBe(47000)

      const secondPath = join(root, 'shared-2')
      await mkdir(secondPath)
      const secondProject = await projects.create({
        name: 'Port Base Project 2', path: secondPath, createdBy: Number(creator.rows[0]!.public_id),
      })
      const secondPort = await pool.query<{ port: number }>(`SELECT port FROM harness.instances i
        JOIN harness.projects p ON p.id=i.project_id WHERE p.organization_id=$1 AND p.public_id=$2`,
      [isolatedOrganizationId, secondProject.id])
      expect(secondPort.rows[0]?.port).toBe(47001)

      await projects.remove(firstProject.id)
      const replacementPath = join(root, 'shared-3')
      await mkdir(replacementPath)
      const replacementProject = await projects.create({
        name: 'Port Base Project 3', path: replacementPath, createdBy: Number(creator.rows[0]!.public_id),
      })
      const replacementPort = await pool.query<{ port: number }>(`SELECT port FROM harness.instances i
        JOIN harness.projects p ON p.id=i.project_id WHERE p.organization_id=$1 AND p.public_id=$2`,
      [isolatedOrganizationId, replacementProject.id])
      expect(replacementPort.rows[0]?.port).toBe(47000)

      await projects.remove(replacementProject.id)
      const users = new PostgresUserService(context, cfg)
      const user = await users.create({ username: `port-base-user-${suffix}`, password: 'pw-12345678' })
      const userPort = await pool.query<{ port: number }>(`SELECT port FROM harness.instances i
        JOIN harness.users u ON u.id=i.user_id WHERE u.organization_id=$1 AND u.public_id=$2`,
      [isolatedOrganizationId, user.id])
      expect(userPort.rows[0]?.port).toBe(47000)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('applies the administrator import path policy in PostgreSQL', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-postgres-project-paths-'))
    const suffix = randomUUID().slice(0, 8)
    try {
      const organization = await pool.query<{ id: string }>(`INSERT INTO harness.organizations(
        slug,display_name
      ) VALUES($1,'Project Path Test') RETURNING id`, [`project-path-${suffix}`])
      const isolatedOrganizationId = organization.rows[0]!.id
      const node = await pool.query<{ id: string }>(`INSERT INTO harness.compute_nodes(
        organization_id,name
      ) VALUES($1,$2) RETURNING id`, [isolatedOrganizationId, `project-path-node-${suffix}`])
      const userHome = join(root, 'users', 'creator', 'home')
      await mkdir(userHome, { recursive: true })
      const creator = await pool.query<{ public_id: string }>(`INSERT INTO harness.users(
        organization_id,username,display_name,home_path
      ) VALUES($1,$2,'Path Creator',$3) RETURNING public_id::text`,
      [isolatedOrganizationId, `project-path-creator-${suffix}`, userHome])
      const context = {
        pool,
        organizationId: isolatedOrganizationId,
        organizationSlug: `project-path-${suffix}`,
        nodeId: node.rows[0]!.id,
        nodeName: `project-path-node-${suffix}`,
      }
      const cfg = testConfig(root, {
        HGW_USERS_ROOT: join(root, 'users'),
        HGW_STATE_ROOT: join(root, 'state'),
        HGW_PROJECT_RUNTIMES_ROOT: join(root, 'project-runtimes'),
        HGW_PROJECTS_ROOT: join(root, 'projects', 'admin'),
        HGW_USER_PROJECTS_ROOT: join(root, 'projects', 'user-projects'),
        HGW_GATEWAY_DIR: join(root, 'gateway'),
        HGW_DSH_REPO_ROOT: join(root, 'release'),
        HGW_GUARD_PATCH: 'off',
        HGW_MODEL_GOVERNANCE_PACKAGE: join(root, 'model-governance'),
        HGW_ORGANIZATION_SLUG: context.organizationSlug,
        HGW_COMPUTE_NODE_NAME: context.nodeName,
      })
      const projects = new PostgresProjectService(context, cfg)
      const creatorId = Number(creator.rows[0]!.public_id)

      await expect(projects.create({ name: 'Relative', path: 'relative/project', createdBy: creatorId }))
        .rejects.toThrow('project-path-not-absolute')
      await expect(projects.create({ name: 'Reserved', path: userHome, createdBy: creatorId }))
        .rejects.toThrow('project-path-reserved')

      const existing = join(root, 'existing')
      const nested = join(existing, 'nested')
      await mkdir(nested, { recursive: true })
      await projects.create({ name: 'Existing', path: existing, createdBy: creatorId })
      await expect(projects.create({ name: 'Nested', path: nested, createdBy: creatorId }))
        .rejects.toThrow('project-path-overlap')

      const managed = await projects.createManaged({ name: 'Owned', ownerUserId: creatorId })
      expect(managed.path.startsWith(await realpath(cfg.userProjectsRoot))).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('enforces project collaboration through PostgreSQL and the authenticated runtime API', async () => {
    const suffix = randomUUID().slice(0, 8)
    const creator = await pool.query<{ public_id: string }>(
      'SELECT public_id::text FROM harness.users WHERE id=$1', [userId],
    )
    const creatorPublicId = Number(creator.rows[0]!.public_id)
    const member = await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(
      organization_id,username,display_name,home_path
    ) VALUES($1,$2,'Bob','/tmp/bob') RETURNING id,public_id::text`,
    [organizationId, `bob-${suffix}`])
    const reader = await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(
      organization_id,username,display_name,home_path
    ) VALUES($1,$2,'Reader','/tmp/reader') RETURNING id,public_id::text`,
    [organizationId, `reader-${suffix}`])
    const administrator = await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(
      organization_id,username,display_name,home_path
    ) VALUES($1,$2,'Administrator','/tmp/administrator') RETURNING id,public_id::text`,
    [organizationId, `administrator-${suffix}`])
    const memberId = member.rows[0]!.id
    const memberPublicId = Number(member.rows[0]!.public_id)
    const readerId = reader.rows[0]!.id
    const readerPublicId = Number(reader.rows[0]!.public_id)
    const administratorId = administrator.rows[0]!.id
    const administratorPublicId = Number(administrator.rows[0]!.public_id)
    await pool.query(`INSERT INTO harness.memberships(organization_id,user_id,role)
      VALUES($1,$2,'member'),($1,$3,'member'),($1,$4,'member'),($1,$5,'admin')
      ON CONFLICT(organization_id,user_id) DO UPDATE SET role=excluded.role,status='active'`,
    [organizationId, userId, memberId, readerId, administratorId])
    await pool.query(`INSERT INTO harness.password_credentials(user_id,password_hash,must_change_password)
      SELECT id,'fixture',false FROM harness.users WHERE id=ANY($1::uuid[])`, [[memberId, readerId, administratorId]])
    const node = await pool.query<{ id: string }>(`INSERT INTO harness.compute_nodes(
      organization_id,name
    ) VALUES($1,$2) RETURNING id`, [organizationId, `collaboration-${suffix}`])
    const nodeId = node.rows[0]!.id
    await pool.query(`INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled)
      SELECT $1,$2,id,true FROM harness.users WHERE id=ANY($3::uuid[])`, [organizationId, nodeId, [userId, memberId, readerId, administratorId]])
    const project = await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.projects(
      organization_id,name,created_by
    ) VALUES($1,$2,$3) RETURNING id,public_id::text`,
    [organizationId, `Collaboration ${suffix}`, userId])
    const projectId = project.rows[0]!.id
    const projectPublicId = Number(project.rows[0]!.public_id)
    await pool.query(`INSERT INTO harness.project_mounts(
      organization_id,project_id,node_id,local_path,canonical_path
    ) VALUES($1,$2,$3,$4,$4)`, [organizationId, projectId, nodeId, `/tmp/project-${suffix}`])
    await pool.query(`INSERT INTO harness.project_members(
      organization_id,project_id,user_id,access_mode
    ) VALUES($1,$2,$3,'rw'),($1,$2,$4,'rw'),($1,$2,$5,'ro')`,
    [organizationId, projectId, userId, memberId, readerId])
    await pool.query(`INSERT INTO harness.instances(
      organization_id,project_id,assigned_node_id,port
    ) VALUES($1,$2,$3,46000)`, [organizationId, projectId, nodeId])

    const context = {
      pool,
      organizationId,
      organizationSlug: 'test',
      nodeId,
      nodeName: `collaboration-${suffix}`,
    }
    const conversationRuntimeId = (await new PostgresInstanceRepository(context, 46000).resolveTarget({ kind: 'project', id: projectPublicId })).runtimeId!
    const sessions = new ConversationRepository(pool, { organizationId: organizationId, runtimeId: conversationRuntimeId })
    const collaboration = new PostgresCollaborationService(context)
    const root = await mkdtemp(join(tmpdir(), 'hgw-postgres-collaboration-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const projectService = new PostgresProjectService(context, testConfig(root, {
      HGW_USERS_ROOT: join(root, 'users'),
      HGW_ORGANIZATION_SLUG: 'test',
      HGW_COMPUTE_NODE_NAME: context.nodeName,
    }))
    const rootId = `collaboration-root-${suffix}`
    const childId = `collaboration-child-${suffix}`
    const privateId = `collaboration-private-${suffix}`
    const administratorRootId = `collaboration-administrator-root-${suffix}`
    const rejectedCreatorId = `collaboration-rejected-creator-${suffix}`
    const now = Date.now()
    await expect(sessions.create({ runtimeId: conversationRuntimeId,
      id: rejectedCreatorId,
      organizationId,
      creatorUserId: readerId,
      projectId,
      visibility: 'project',
      sessionFormatVersion: 0,
      createdAt: now - 1,
      cwd: `/tmp/project-${suffix}`,
    })).rejects.toThrow(/not an active rw project member/)
    await sessions.create({ runtimeId: conversationRuntimeId,
      id: rootId,
      organizationId,
      creatorUserId: userId,
      projectId,
      visibility: 'project',
      sessionFormatVersion: 0,
      createdAt: now,
      cwd: `/tmp/project-${suffix}`,
    })
    await sessions.create({ runtimeId: conversationRuntimeId,
      id: childId,
      organizationId,
      parentSessionId: rootId,
      sessionFormatVersion: 0,
      createdAt: now + 1,
      cwd: `/tmp/project-${suffix}`,
    })
    await sessions.create({ runtimeId: conversationRuntimeId,
      id: privateId,
      organizationId,
      creatorUserId: userId,
      projectId,
      visibility: 'private',
      sessionFormatVersion: 0,
      createdAt: now + 2,
      cwd: `/tmp/project-${suffix}`,
    })
    await sessions.create({ runtimeId: conversationRuntimeId,
      id: administratorRootId,
      organizationId,
      creatorUserId: administratorId,
      projectId,
      visibility: 'private',
      sessionFormatVersion: 0,
      createdAt: now + 3,
      cwd: `/tmp/project-${suffix}`,
    })
    await expect(projectService.removeMember(projectPublicId, creatorPublicId))
      .rejects.toMatchObject({ code: 'visibility-locked' })

    const memberMessage = {
      type: 'user/message',
      seq: 0,
      time: now + 3,
      data: {
        role: 'user',
        content: [{ type: 'text', text: 'shared contribution' }],
        source: {
          kind: 'user',
          participant: {
            userId: memberPublicId,
            username: `bob-${suffix}`,
            displayName: 'Bob',
            role: 'user',
            scope: {
              kind: 'project',
              projectId: projectPublicId,
              projectName: `Collaboration ${suffix}`,
              mode: 'rw',
            },
          },
        },
      },
      surfaceOp: 'append',
    }
    await sessions.append(rootId, randomUUID(), [memberMessage])
    const administratorMessage = {
      ...memberMessage,
      time: now + 4,
      data: {
        ...memberMessage.data,
        source: {
          ...memberMessage.data.source,
          participant: {
            ...memberMessage.data.source.participant,
            userId: administratorPublicId,
            username: `administrator-${suffix}`,
            displayName: 'Administrator',
            role: 'admin',
          },
        },
      },
    }
    await expect(sessions.append(administratorRootId, randomUUID(), [administratorMessage])).resolves.toBe('inserted')
    await pool.query('UPDATE harness.conversation_sessions SET updated_at=to_timestamp(1) WHERE id=$1', [rootId])
    await sessions.append(childId, randomUUID(), [{
      type: 'turn/start', seq: 0, time: now + 4, data: { turn: 1 },
    }])

    await expect(collaboration.access(memberPublicId, conversationRuntimeId, rootId, 'write')).resolves.toMatchObject({
      rootSessionId: rootId,
      canWrite: true,
      canManage: false,
    })
    await expect(collaboration.access(memberPublicId, conversationRuntimeId, childId, 'read')).resolves.toMatchObject({
      sessionId: childId,
      rootSessionId: rootId,
      visibility: 'project',
    })
    await expect(collaboration.access(readerPublicId, conversationRuntimeId, rootId, 'read')).resolves.toMatchObject({
      mode: 'ro',
      canWrite: false,
    })
    await expect(collaboration.access(readerPublicId, conversationRuntimeId, rootId, 'write'))
      .rejects.toMatchObject({ code: 'forbidden' })
    await projectService.removeMember(projectPublicId, readerPublicId)
    await expect(collaboration.access(readerPublicId, conversationRuntimeId, rootId, 'read'))
      .rejects.toMatchObject({ code: 'not-member' })
    await projectService.setMember(projectPublicId, readerPublicId, 'ro')
    await expect(collaboration.access(memberPublicId, conversationRuntimeId, privateId, 'read'))
      .rejects.toMatchObject({ code: 'forbidden' })
    expect((await collaboration.readableSessionIds(
      memberPublicId, conversationRuntimeId,
      projectPublicId,
      [rootId, childId, privateId],
    )).sort()).toEqual([rootId, childId].sort())
    const listed = await collaboration.listConversations(memberPublicId, conversationRuntimeId, projectPublicId)
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      sessionId: rootId,
      visibility: 'project',
      participants: [{ userId: memberPublicId, displayName: 'Bob', contributionCount: 1 }],
    })
    expect(listed[0]!.updatedAt).toBeGreaterThan(1000)

    expect(await collaboration.projectsForUser(administratorPublicId)).toContainEqual({
      projectId: projectPublicId,
      name: `Collaboration ${suffix}`,
      path: `/tmp/project-${suffix}`,
      mode: 'rw',
      kind: 'standard',
    })
    await expect(collaboration.projectForUser(projectPublicId, administratorPublicId)).resolves.toMatchObject({
      mode: 'rw',
      administrator: true,
    })
    await expect(collaboration.access(administratorPublicId, conversationRuntimeId, privateId, 'manage')).resolves.toMatchObject({
      visibility: 'private',
      mode: 'rw',
      canRead: true,
      canWrite: true,
      canManage: true,
    })
    expect((await collaboration.readableSessionIds(
      administratorPublicId, conversationRuntimeId,
      projectPublicId,
      [rootId, childId, privateId],
    )).sort()).toEqual([rootId, childId, privateId].sort())
    expect(await collaboration.listConversations(administratorPublicId, conversationRuntimeId, projectPublicId)).toHaveLength(3)
    await collaboration.setVisibility(administratorPublicId, conversationRuntimeId, privateId, 'project')
    await collaboration.setVisibility(administratorPublicId, conversationRuntimeId, privateId, 'private')
    await expect(collaboration.claimInteraction(
      administratorPublicId, conversationRuntimeId,
      privateId,
      'question',
      `administrator-question-${suffix}`,
      { answer: 'managed' },
    )).resolves.toBe(true)

    await pool.query(`UPDATE harness.memberships SET role='member'
      WHERE organization_id=$1 AND user_id=$2`, [organizationId, administratorId])
    await expect(sessions.append(privateId, randomUUID(), [{ ...administratorMessage, time: now + 7 }]))
      .rejects.toThrow(/not an active rw project member/)
    await expect(collaboration.projectForUser(projectPublicId, administratorPublicId)).resolves.toBeNull()
    await expect(collaboration.access(administratorPublicId, conversationRuntimeId, privateId, 'read'))
      .rejects.toMatchObject({ code: 'not-member' })
    await pool.query(`UPDATE harness.memberships SET role='admin'
      WHERE organization_id=$1 AND user_id=$2`, [organizationId, administratorId])

    await expect(collaboration.setVisibility(creatorPublicId, conversationRuntimeId, rootId, 'private'))
      .rejects.toMatchObject({ code: 'visibility-locked' })
    await collaboration.setVisibility(creatorPublicId, conversationRuntimeId, privateId, 'project')
    await collaboration.setVisibility(creatorPublicId, conversationRuntimeId, privateId, 'private')
    await expect(sessions.append(privateId, randomUUID(), [administratorMessage])).resolves.toBe('inserted')

    const visibilityRaceId = `collaboration-visibility-race-${suffix}`
    await sessions.create({ runtimeId: conversationRuntimeId,
      id: visibilityRaceId,
      organizationId,
      creatorUserId: userId,
      projectId,
      visibility: 'project',
      sessionFormatVersion: 0,
      createdAt: now + 5,
      cwd: `/tmp/project-${suffix}`,
    })
    const visibilityRace = await Promise.allSettled([
      collaboration.setVisibility(creatorPublicId, conversationRuntimeId, visibilityRaceId, 'private'),
      sessions.append(visibilityRaceId, randomUUID(), [{ ...memberMessage, time: now + 6 }]),
    ])
    expect(visibilityRace.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(visibilityRace.filter(result => result.status === 'rejected')).toHaveLength(1)
    const raceState = await pool.query<{ visibility: string; participants: string; event_count: string }>(`SELECT
      r.visibility,count(cp.user_id)::text participants,r.event_count::text
      FROM harness.conversation_sessions r
      LEFT JOIN harness.conversation_participants cp ON cp.organization_id=r.organization_id AND cp.runtime_namespace=r.runtime_namespace AND cp.conversation_id=r.id
      WHERE r.organization_id=$1 AND r.id=$2 AND r.runtime_id=$3 GROUP BY r.organization_id,r.runtime_namespace,r.id`, [organizationId, visibilityRaceId, conversationRuntimeId])
    expect(raceState.rows[0]).toSatisfy((row: { visibility: string; participants: string; event_count: string }) =>
      (row.visibility === 'private' && row.participants === '0' && row.event_count === '0')
      || (row.visibility === 'project' && row.participants === '1' && row.event_count === '1'))

    const claims = await Promise.all([
      collaboration.claimInteraction(creatorPublicId, conversationRuntimeId, rootId, 'approval', `approval-${suffix}`, { allow: true }),
      collaboration.claimInteraction(memberPublicId, conversationRuntimeId, childId, 'approval', `approval-${suffix}`, { allow: false }),
    ])
    expect(claims.sort()).toEqual([false, true])
    const committedClaim = await pool.query<{ count: string }>(`SELECT count(*)::text count
      FROM harness.conversation_interaction_responses WHERE organization_id=$1 AND interaction_id=$2`,
    [organizationId, `approval-${suffix}`])
    expect(committedClaim.rows[0]!.count).toBe('1')

    const instances = new PostgresInstanceRepository(context, 46000)
    const runtimeToken = `runtime-${randomUUID()}`
    const generation = await instances.beginStart(
      { kind: 'project', id: projectPublicId },
      Date.now(),
      createHash('sha256').update(runtimeToken).digest(),
    )
    const runtimeTarget = await instances.resolveTarget({ kind: 'project', id: projectPublicId })
    const { privateKey } = generateKeyPairSync('ed25519')
    const principals = new GatewayPrincipalSigner(privateKey, 'test', 60_000)
    const runtime = await serveRuntime(createRuntimeApiHandler({
      context,
      instances,
      conversations: new PostgresConversationStore(pool),
      collaboration,
      principals,
      governance: { resolveOrganizationCredential: async () => null },
    }))
    const issue = (input: {
      id: number
      username: string
      displayName: string
      mode: 'ro' | 'rw'
    }): string => principals.issue({
      user: {
        id: input.id,
        username: input.username,
        displayName: input.displayName,
        role: 'user',
        status: 'active',
        mustChangePassword: false, autoReviewEligible: false,
        homePath: `/tmp/${input.username}`,
      },
      scope: {
        kind: 'project',
        projectId: projectPublicId,
        projectName: `Collaboration ${suffix}`,
        mode: input.mode,
      },
      runtime: { ...runtimeTarget, generation },
      now: Date.now(),
    })
    const creatorAssertion = issue({
      id: creatorPublicId,
      username: 'alice',
      displayName: 'Alice',
      mode: 'rw',
    })
    const memberAssertion = issue({
      id: memberPublicId,
      username: `bob-${suffix}`,
      displayName: 'Bob',
      mode: 'rw',
    })
    const runtimeSessionId = `runtime-private-${suffix}`
    const runtimeBlankId = '__proto__'
    const appendBody = {
      sessionId: runtimeSessionId,
      batchId: randomUUID(),
      visibility: 'private',
      header: {
        id: runtimeSessionId,
        version: 0,
        createdAt: now + 5,
        cwd: `/tmp/project-${suffix}`,
      },
      events: [{
        ...memberMessage,
        seq: 0,
        time: now + 5,
        data: {
          ...memberMessage.data,
          source: {
            kind: 'user',
            participant: {
              userId: creatorPublicId,
              username: 'alice',
              displayName: 'Alice',
              role: 'user',
              scope: {
                kind: 'project',
                projectId: projectPublicId,
                projectName: `Collaboration ${suffix}`,
                mode: 'rw',
              },
            },
          },
        },
      }],
    }
    try {
      const denied = await fetch(`${runtime.base}/internal/runtime/session/append`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${runtimeToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(appendBody),
      })
      expect(denied.status).toBe(403)
      expect(await denied.json()).toEqual({ error: 'forbidden' })

      const draftId = `parallel-draft-${suffix}`
      const reservations = await Promise.all(['first', 'second'].map(async candidate => {
        const response = await fetch(`${runtime.base}/internal/runtime/session/draft/reserve`, {
          method: 'POST', headers: {
            authorization: `Bearer ${runtimeToken}`, [PRINCIPAL_HEADER]: creatorAssertion,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ draftId, sessionId: `reserved-${candidate}-${suffix}`,
            cwd: `/tmp/project-${suffix}`, visibility: 'project' }),
        })
        return { status: response.status, body: await response.json() as { sessionId: string } }
      }))
      expect(reservations.map(result => result.status)).toEqual([200, 200])
      expect(reservations[0]!.body.sessionId).toBe(reservations[1]!.body.sessionId)
      const storedReservations = await pool.query<{ n: string }>(`SELECT COUNT(*)::text n
        FROM harness.conversation_draft_reservations WHERE organization_id=$1 AND draft_id=$2`, [organizationId, draftId])
      expect(storedReservations.rows[0]!.n).toBe('1')
      await expect(['# Concurrent project draft reservation', '',
        `httpStatuses=${reservations.map(result => result.status).join(',')}`,
        `canonicalIdentityShared=${String(reservations[0]!.body.sessionId === reservations[1]!.body.sessionId)}`,
        `storedReservations=${storedReservations.rows[0]!.n}`, '',
      ].join('\n')).toMatchFileSnapshot(join(import.meta.dirname, 'snapshots/project-transactions/draft-reservation.expected.md'))

      const prepare = async (
        sessionId: string,
        visibility: 'project' | 'private',
      ): Promise<string> => {
        const response = await fetch(`${runtime.base}/internal/runtime/session/create`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${runtimeToken}`,
            [PRINCIPAL_HEADER]: creatorAssertion,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            visibility,
            header: {
              id: sessionId,
              version: 0,
              createdAt: now + 5,
              cwd: `/tmp/project-${suffix}`,
            },
          }),
        })
        expect(response.status).toBe(200)
        const value = await response.json() as { authorization: string }
        return value.authorization
      }
      const creationAuthorization = await prepare(runtimeSessionId, 'private')
      const blankAuthorization = await prepare(runtimeBlankId, 'project')
      expect(await sessions.load(runtimeBlankId)).toBeUndefined()

      const blankReadable = await fetch(`${runtime.base}/internal/runtime/collaboration/readable`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${runtimeToken}`,
          [PRINCIPAL_HEADER]: memberAssertion,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          sessionIds: [runtimeSessionId, runtimeBlankId],
          creationAuthorizations: [
            { sessionId: runtimeSessionId, authorization: creationAuthorization },
            { sessionId: runtimeBlankId, authorization: blankAuthorization },
          ],
        }),
      })
      expect(blankReadable.status).toBe(200)
      const readableDraft = { sessionIds: [runtimeBlankId], metadata: {
        [runtimeBlankId]: { visibility: 'project', projectId: projectPublicId },
      } }
      expect(await blankReadable.json()).toEqual(readableDraft)

      const blankProjectReadable = await fetch(`${runtime.base}/internal/runtime/collaboration/readable`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${runtimeToken}`,
          [PRINCIPAL_HEADER]: memberAssertion,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          sessionIds: [runtimeBlankId],
          creationAuthorizations: [{ sessionId: runtimeBlankId, authorization: blankAuthorization }],
        }),
      })
      expect(blankProjectReadable.status).toBe(200)
      expect(await blankProjectReadable.json()).toEqual(readableDraft)

      const forged = await fetch(`${runtime.base}/internal/runtime/session/append`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${runtimeToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          ...appendBody,
          batchId: randomUUID(),
          header: undefined,
          visibility: undefined,
          creationAuthorization: `${creationAuthorization.slice(0, -1)}${creationAuthorization.endsWith('A') ? 'B' : 'A'}`,
        }),
      })
      expect(forged.status).toBe(400)

      const crossGeneration = principals.issueSessionCreation({
        creatorUserId: creatorPublicId,
        runtime: { ...runtimeTarget, kind: 'project', generation: generation + 1 },
        header: appendBody.header,
        visibility: 'private',
      })
      const foreign = await fetch(`${runtime.base}/internal/runtime/session/append`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${runtimeToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          ...appendBody,
          batchId: randomUUID(),
          header: undefined,
          visibility: undefined,
          creationAuthorization: crossGeneration,
        }),
      })
      expect(foreign.status).toBe(400)

      const created = await fetch(`${runtime.base}/internal/runtime/session/append`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${runtimeToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          ...appendBody,
          batchId: randomUUID(),
          header: undefined,
          visibility: undefined,
          creationAuthorization,
        }),
      })
      expect(created.status).toBe(200)
      expect(await created.json()).toEqual({ result: 'inserted' })
      expect((await sessions.load(runtimeSessionId))?.header).toMatchObject({
        creatorUserId: userId,
        projectId,
        visibility: 'private',
      })
      await expect(collaboration.access(memberPublicId, conversationRuntimeId, runtimeSessionId, 'read'))
        .rejects.toMatchObject({ code: 'forbidden' })

      const readable = await fetch(`${runtime.base}/internal/runtime/collaboration/readable`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${runtimeToken}`,
          [PRINCIPAL_HEADER]: memberAssertion,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          sessionIds: [rootId, childId, runtimeSessionId],
          creationAuthorizations: [{ sessionId: runtimeSessionId, authorization: creationAuthorization }],
        }),
      })
      expect(readable.status).toBe(200)
      const readableBody = await readable.json() as { sessionIds: string[] }
      expect(readableBody.sessionIds.sort()).toEqual([rootId, childId].sort())
    } finally {
      await runtime.close()
    }
    expect((await projectService.remove(projectPublicId)).sort((left, right) => left - right)).toEqual(
      [creatorPublicId, memberPublicId, readerPublicId].sort((left, right) => left - right),
    )
    expect(await sessions.load(rootId)).toBeUndefined()
    expect(await instances.authenticateRuntimeToken(runtimeToken)).toBeNull()
  }, 60_000)

  it('rejects cross-organization references in organization-scoped tables', async () => {
    const otherOrganization = await pool.query<{ id: string }>(
      `INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Other') RETURNING id`, [`other-${randomUUID()}`],
    )
    const otherOrganizationId = otherOrganization.rows[0]!.id
    const node = await pool.query<{ id: string }>(
      `INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'primary') RETURNING id`, [organizationId],
    )
    const otherNode = await pool.query<{ id: string }>(
      `INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'other') RETURNING id`, [otherOrganizationId],
    )
    const otherUser = await pool.query<{ id: string }>(`INSERT INTO harness.users(
      organization_id,username,display_name,home_path
    ) VALUES($1,'other','Other','/tmp/other') RETURNING id`, [otherOrganizationId])
    await pool.query("INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'member')",
      [otherOrganizationId, otherUser.rows[0]!.id])
    const project = await pool.query<{ id: string }>(
      `INSERT INTO harness.projects(organization_id,name,created_by) VALUES($1,'Primary',$2) RETURNING id`,
      [organizationId, userId],
    )
    const otherProject = await pool.query<{ id: string }>(
      `INSERT INTO harness.projects(organization_id,name,created_by) VALUES($1,'Other',$2) RETURNING id`,
      [otherOrganizationId, otherUser.rows[0]!.id],
    )
    await pool.query(`INSERT INTO harness.project_members(organization_id,project_id,user_id,access_mode)
      VALUES($1,$2,$3,'rw')`, [otherOrganizationId, otherProject.rows[0]!.id, otherUser.rows[0]!.id])
    await pool.query('INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled) VALUES($1,$2,$3,true)',
      [otherOrganizationId, otherNode.rows[0]!.id, otherUser.rows[0]!.id])
    await pool.query('INSERT INTO harness.instances(organization_id,project_id,assigned_node_id,port) VALUES($1,$2,$3,19001)',
      [otherOrganizationId, otherProject.rows[0]!.id, otherNode.rows[0]!.id])
    const provider = await pool.query<{ id: string }>(`INSERT INTO harness.model_providers(
      organization_id,provider_key,display_name,auth_mode,status,source
    ) VALUES($1,'provider','Provider','none','draft','legacy-catalog') RETURNING id`, [organizationId])
    const otherProvider = await pool.query<{ id: string }>(`INSERT INTO harness.model_providers(
      organization_id,provider_key,display_name,auth_mode,status,source
    ) VALUES($1,'provider','Other Provider','none','draft','legacy-catalog') RETURNING id`, [otherOrganizationId])
    const model = await pool.query<{ id: string }>(`INSERT INTO harness.model_catalog(
      organization_id,provider_id,provider_key,model_key,display_name
    ) VALUES($1,$2,'provider','primary','Primary') RETURNING id`, [organizationId, provider.rows[0]!.id])
    const otherModel = await pool.query<{ id: string }>(`INSERT INTO harness.model_catalog(
      organization_id,provider_id,provider_key,model_key,display_name
    ) VALUES($1,$2,'provider','other','Other') RETURNING id`, [otherOrganizationId, otherProvider.rows[0]!.id])
    const sessions = new ConversationRepository(pool, { organizationId: otherOrganizationId, runtimeId: (await pool.query<{ runtime_id: RuntimeId }>('SELECT runtime_id FROM harness.instances WHERE organization_id=$1 AND project_id=$2', [otherOrganizationId, otherProject.rows[0]!.id])).rows[0]!.runtime_id })
    await sessions.create({ runtimeId: (await pool.query<{ runtime_id: RuntimeId }>('SELECT runtime_id FROM harness.instances WHERE organization_id=$1 AND project_id=$2', [otherOrganizationId, otherProject.rows[0]!.id])).rows[0]!.runtime_id, id: 'other-organization-session', organizationId: otherOrganizationId,
      creatorUserId: otherUser.rows[0]!.id, projectId: otherProject.rows[0]!.id,
      sessionFormatVersion: 0, createdAt: Date.now() })

    const foreignKey = async (sql: string, values: unknown[], code = '23503'): Promise<void> => {
      await expect(pool.query(sql, values)).rejects.toMatchObject({ code })
    }
    await foreignKey(`INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'member')`,
      [organizationId, otherUser.rows[0]!.id])
    await foreignKey(`INSERT INTO harness.auth_sessions(organization_id,user_id,token_hash,created_at,expires_at,
      absolute_expires_at,last_seen_at) VALUES($1,$2,decode('00','hex'),now(),now(),now(),now())`,
    [organizationId, otherUser.rows[0]!.id])
    await foreignKey(`INSERT INTO harness.projects(organization_id,name,created_by) VALUES($1,'Wrong owner',$2)`,
      [organizationId, otherUser.rows[0]!.id])
    await foreignKey(`INSERT INTO harness.project_mounts(organization_id,project_id,node_id,local_path,canonical_path)
      VALUES($1,$2,$3,'/tmp/wrong-node','/tmp/wrong-node')`, [organizationId, project.rows[0]!.id, otherNode.rows[0]!.id])
    await foreignKey(`INSERT INTO harness.project_members(organization_id,project_id,user_id,access_mode)
      VALUES($1,$2,$3,'rw')`, [organizationId, project.rows[0]!.id, otherUser.rows[0]!.id])
    await foreignKey(`INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port)
      VALUES($1,$2,$3,19002)`, [organizationId, userId, otherNode.rows[0]!.id], '23514')
    await foreignKey(`INSERT INTO harness.model_role_access(organization_id,role,model_id,allowed)
      VALUES($1,'member',$2,true)`, [organizationId, otherModel.rows[0]!.id])
    await foreignKey(`INSERT INTO harness.model_user_access(organization_id,user_id,model_id,allowed)
      VALUES($1,$2,$3,true)`, [organizationId, userId, otherModel.rows[0]!.id])
    await foreignKey(`INSERT INTO harness.model_project_access(organization_id,project_id,model_id,allowed)
      VALUES($1,$2,$3,true)`, [organizationId, otherProject.rows[0]!.id, model.rows[0]!.id])
    await foreignKey(`INSERT INTO harness.model_usage(organization_id,event_id,user_id,occurred_at,model_id,
      provider_key,model_key,purpose,credential_source,credential_class,status)
      VALUES($1,'wrong-user',$2,now(),$3,'provider','primary','chat','user-env','company','succeeded')`,
    [organizationId, otherUser.rows[0]!.id, model.rows[0]!.id])
    await foreignKey(`INSERT INTO harness.model_usage(organization_id,event_id,user_id,occurred_at,model_id,
      provider_key,model_key,purpose,credential_source,credential_class,status)
      VALUES($1,'wrong-model',$2,now(),$3,'provider','other','chat','user-env','company','succeeded')`,
    [organizationId, userId, otherModel.rows[0]!.id])
    await foreignKey(`INSERT INTO harness.audit_events(organization_id,actor_user_id,action)
      VALUES($1,$2,'wrong-actor')`, [organizationId, otherUser.rows[0]!.id])
    await foreignKey(`INSERT INTO harness.conversation_sessions(id,organization_id,creator_user_id,root_session_id,
      visibility,session_format_version,created_at,updated_at,runtime_id)
      VALUES('wrong-owner',$1,$2,'wrong-owner','personal',0,now(),now(),$3)`, [organizationId, otherUser.rows[0]!.id, baselineRuntimeId], '23514')
    await foreignKey(`INSERT INTO harness.conversation_sessions(id,organization_id,creator_user_id,parent_session_id,
      root_session_id,visibility,session_format_version,created_at,updated_at,runtime_id)
      VALUES('wrong-parent',$1,$2,'other-organization-session','other-organization-session','personal',0,now(),now(),$3)`,
    [organizationId, userId, baselineRuntimeId], '23514')
    await foreignKey(`INSERT INTO harness.conversation_sessions(id,organization_id,creator_user_id,project_id,
      root_session_id,visibility,session_format_version,created_at,updated_at,runtime_id)
      VALUES('wrong-project',$1,$2,$3,'wrong-project','project',0,now(),now(),$4)`,
    [organizationId, userId, otherProject.rows[0]!.id, baselineRuntimeId], '23514')
    await foreignKey(`INSERT INTO harness.content_files(organization_id,owner_user_id,kind,local_path,sha256,byte_length,media_type,runtime_id)
      VALUES($1,$2,'attachment','/tmp/file',$3,1,'text/plain',$4)`,
    [organizationId, otherUser.rows[0]!.id, '0'.repeat(64), baselineRuntimeId])
    await foreignKey(`INSERT INTO harness.content_files(organization_id,owner_user_id,session_id,kind,local_path,
      sha256,byte_length,media_type,runtime_id) VALUES($1,$2,'other-organization-session','attachment','/tmp/file',$3,1,'text/plain',$4)`,
    [organizationId, userId, '0'.repeat(64), baselineRuntimeId])
    await pool.query(`INSERT INTO harness.content_files(organization_id,owner_user_id,kind,local_path,sha256,byte_length,media_type,runtime_id)
      VALUES($1,$2,'attachment','/tmp/duplicate-a',$3,1,'text/plain',$4),
        ($1,$2,'attachment','/tmp/duplicate-b',$3,1,'text/plain',$4)`, [organizationId, userId, '1'.repeat(64), baselineRuntimeId])
    const duplicateFiles = await pool.query<{ count: string }>(
      `SELECT count(*)::text count FROM harness.content_files WHERE organization_id=$1 AND sha256=$2`,
      [organizationId, '1'.repeat(64)],
    )
    expect(duplicateFiles.rows[0]!.count).toBe('2')
    expect(node.rows[0]!.id).not.toBe(otherNode.rows[0]!.id)
  })

  it('imports every SQLite control-plane domain and scopes event ids by organization', async () => {
    const fixture = await sqliteFixture()
    try {
      const first = await importSqliteControlPlane(pool, { sqliteFile: fixture.file,
        organizationSlug: `fixture-${randomUUID()}`, organizationName: 'Fixture', nodeName: 'fixture-node' })
      expect(first).toMatchObject({ users: 2, projects: 1, projectMembers: 1, instances: 1,
        projectInvitations: 1,
        models: 1, prices: 1, usageEvents: 1, usageAlerts: 1, registrationEvents: 1, auditEvents: 1,
        skippedSessions: 1, skippedLoginAttempts: 1, skippedIntakeTokens: 1 })
      const imported = await pool.query<{
        password_hash: string; role: string; access_mode: string; desired_state: string; model_allowed: boolean
        input_price: string; token_mode: string; cost_mode: string; estimated_cost: string; alert_count: string
      }>(`SELECT pc.password_hash,m.role,pm.access_mode,i.desired_state,mua.allowed model_allowed,
        mp.input_per_million::text input_price,uq.token_mode,uq.company_cost_mode cost_mode,
        mu.estimated_cost::text estimated_cost,
        (SELECT count(*) FROM harness.model_usage_alerts a WHERE a.user_id=u.id)::text alert_count
        FROM harness.users u
        JOIN harness.password_credentials pc ON pc.user_id=u.id
        JOIN harness.memberships m ON m.user_id=u.id AND m.organization_id=u.organization_id
        JOIN harness.project_members pm ON pm.user_id=u.id AND pm.organization_id=u.organization_id
        JOIN harness.user_quotas uq ON uq.user_id=u.id
        JOIN harness.model_user_access mua ON mua.user_id=u.id AND mua.organization_id=u.organization_id
        JOIN harness.model_prices mp ON mp.model_id=mua.model_id
        JOIN harness.model_usage mu ON mu.user_id=u.id AND mu.organization_id=u.organization_id
        JOIN harness.instances i ON i.organization_id=u.organization_id
        WHERE u.organization_id=$1 AND u.username='member'`, [first.organizationId])
      expect(imported.rows[0]).toMatchObject({ password_hash: 'hash-member', role: 'member', access_mode: 'rw',
        desired_state: 'stopped', model_allowed: false, input_price: '1.250000000', token_mode: 'custom',
        cost_mode: 'inherit', estimated_cost: '0.123456000', alert_count: '1' })
      const importedUsageState = await pool.query<{ pricing_status: string; actor_user_id: string | null }>(`SELECT
        pricing_status,actor_user_id FROM harness.model_usage WHERE organization_id=$1 AND event_id='usage-1'`, [first.organizationId])
      expect(importedUsageState.rows[0]).toEqual({ pricing_status: 'historical-unknown', actor_user_id: null })
      const creatorMembership = await pool.query<{ access_mode: string }>(`SELECT pm.access_mode
        FROM harness.project_members pm
        JOIN harness.users u ON u.id=pm.user_id AND u.organization_id=pm.organization_id
        WHERE pm.organization_id=$1 AND u.username='admin'`, [first.organizationId])
      expect(creatorMembership.rows).toEqual([{ access_mode: 'rw' }])
      const importedInvitation = await pool.query<{ status: string; access_mode: string; invitee: string }>(
        `SELECT i.status,i.access_mode,u.username invitee
         FROM harness.project_invitations i
         JOIN harness.users u ON u.id=i.invitee_user_id
         WHERE i.organization_id=$1`, [first.organizationId],
      )
      expect(importedInvitation.rows).toEqual([{ status: 'pending', access_mode: 'ro', invitee: 'member' }])

      const second = await importSqliteControlPlane(pool, { sqliteFile: fixture.file,
        organizationSlug: `fixture-${randomUUID()}`, organizationName: 'Fixture 2', nodeName: 'fixture-node' })
      const usageCopies = await pool.query<{ count: string }>(
        `SELECT count(*)::text count FROM harness.model_usage WHERE event_id='usage-1'
          AND organization_id IN ($1,$2)`, [first.organizationId, second.organizationId],
      )
      expect(usageCopies.rows[0]!.count).toBe('2')
    } finally {
      await fixture.cleanup()
    }
  })

  it.for(['new-login', 'existing-cookie', 'during-login'] as const)(
    'refuses human %s after the organization is disabled', async (kind, { signal }) => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-organization-auth-'))
    const slug = `organization-auth-${randomUUID()}`
    let server: ReturnType<typeof createGatewayServer> | undefined
    let pendingLogin: Promise<Response> | undefined
    let restoreVerification: (() => void) | undefined
    let verified!: () => void, resumeVerification!: () => void
    const verificationFinished = new Promise<void>(resolve => { verified = resolve })
    const verificationResumed = new Promise<void>(resolve => { resumeVerification = resolve })
    try {
      await pool.query(`WITH organization AS (
        INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Organization auth') RETURNING id
      ) INSERT INTO harness.compute_nodes(organization_id,name) SELECT id,'auth-node' FROM organization`, [slug])
      const context = await resolvePostgresRuntimeContext(pool, slug, 'auth-node')
      const cfg = testConfig(root, {
        HGW_USERS_ROOT: join(root, 'users'), HGW_STATE_ROOT: join(root, 'state'),
        HGW_PROJECTS_ROOT: join(root, 'projects'), HGW_USER_PROJECTS_ROOT: join(root, 'managed-projects'),
      })
      const users = new PostgresUserService(context, cfg)
      const auth = new PostgresAuthService(context, cfg)
      const administrator = await users.create({ username: 'administrator', password: 'pw-12345678', role: 'admin' })
      await users.changeOwnPassword(administrator.id, 'pw-12345678')
      server = createGatewayServer({ cfg, users, auth,
        projects: new PostgresProjectService(context, cfg), audit: new PostgresAuditService(context),
        instances: new InstanceManager(new PostgresInstanceRepository(context, cfg.instancePortBase), cfg),
      })
      await new Promise<void>(resolveListen => server!.listen(0, '127.0.0.1', resolveListen))
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      cfg.publicOrigins.push(base)
      const login = () => fetch(`${base}/login`, { method: 'POST', redirect: 'manual', signal,
        headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: 'administrator', password: 'pw-12345678' }),
      })
      const signedIn = await login()
      expect(signedIn.status).toBe(302)
      const cookie = signedIn.headers.get('set-cookie')?.split(';')[0]
      if (cookie === undefined) throw new Error('Organization auth fixture could not sign in')
      await signedIn.arrayBuffer()
      const authorized = await fetch(`${base}/admin/api/performance`, { headers: { cookie }, signal })
      expect(authorized.status).toBe(200)
      await authorized.arrayBuffer()
      if (kind === 'during-login') {
        const verify = Password.verifyLoginPassword
        const paused = vi.spyOn(Password, 'verifyLoginPassword').mockImplementation(async (...args) => {
          const accepted = await verify(...args)
          verified()
          await verificationResumed
          return accepted
        })
        restoreVerification = () => { paused.mockRestore() }
        pendingLogin = login()
        await Promise.race([verificationFinished, pendingLogin.then(() => { throw new Error('Login skipped real password verification') })])
      }
      await pool.query("UPDATE harness.organizations SET status='disabled' WHERE id=$1", [context.organizationId])
      resumeVerification()
      const denied = kind === 'existing-cookie'
        ? await fetch(`${base}/admin/api/performance`, { headers: { cookie }, signal }) : await (pendingLogin ?? login())
      try { expect(denied.status).toBe(401) } finally { await denied.arrayBuffer() }
      const sessions = await pool.query<{ n: string }>(
        'SELECT COUNT(*)::text n FROM harness.auth_sessions WHERE organization_id=$1', [context.organizationId],
      )
      expect(sessions.rows[0]?.n).toBe('1')
      await expect(['# Disabled organization authentication', '',
        `entry=${kind}`, `initialLogin=${signedIn.status}`, `initialAuthorizedRequest=${authorized.status}`,
        `disabledOrganizationRequest=${denied.status}`, `storedSessions=${sessions.rows[0]!.n}`, '',
      ].join('\n')).toMatchFileSnapshot(join(import.meta.dirname, `snapshots/auth/disabled-organization-${kind}.expected.md`))
    } finally {
      resumeVerification()
      restoreVerification?.()
      await pendingLogin?.then(async response => {
        if (!response.bodyUsed) await response.arrayBuffer()
      }, () => { /* aborting the owned HTTP request already closes its body */ })
      if (server !== undefined) await new Promise<void>(resolveClose => server!.close(() => resolveClose()))
      await rm(root, { recursive: true, force: true })
    }
    },
  )

  it('refuses Gateway readiness after the write epoch advances or the computer drains', async () => {
    const slug = `readiness-${randomUUID()}`
    const name = 'readiness-node'
    await pool.query(`WITH organization AS (
      INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Readiness fixture') RETURNING id
    ) INSERT INTO harness.compute_nodes(organization_id,name)
      SELECT id,$2 FROM organization`, [slug, name])
    try {
      const context = await resolvePostgresRuntimeContext(pool, slug, name)
      const maintenance = new PostgresMaintenanceService(context, 30_000)
      await expect(maintenance.checkGatewayReadiness(1n)).resolves.toBeUndefined()
      await pool.query('INSERT INTO harness.cluster_control(organization_id,write_epoch) VALUES($1,2)', [context.organizationId])
      await expect(maintenance.checkGatewayReadiness(1n)).rejects.toThrow('write epoch differs')
      await expect(maintenance.checkGatewayReadiness(2n)).resolves.toBeUndefined()
      await pool.query(`UPDATE harness.compute_nodes SET status='draining' WHERE id=$1`, [context.nodeId])
      await expect(maintenance.checkGatewayReadiness(2n)).rejects.toThrow('organization or compute node is not active')
    } finally {
      await pool.query(`DELETE FROM harness.compute_nodes n USING harness.organizations o
        WHERE n.organization_id=o.id AND o.slug=$1`, [slug])
      await pool.query('DELETE FROM harness.organizations WHERE slug=$1', [slug])
    }
  })

  it('runs the complete Gateway control plane against PostgreSQL', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-postgres-runtime-'))
    const slug = `runtime-${randomUUID()}`
    try {
      await pool.query(`WITH organization AS (
        INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Runtime') RETURNING id
      ) INSERT INTO harness.compute_nodes(organization_id,name)
        SELECT id,'runtime-node' FROM organization`, [slug])
      const context = await resolvePostgresRuntimeContext(pool, slug, 'runtime-node')
      await checkPostgresReadiness(context)
      const cfg = testConfig(root, {
        HGW_USERS_ROOT: join(root, 'users'),
        HGW_STATE_ROOT: join(root, 'state'),
        HGW_USER_PROJECTS_ROOT: join(root, 'managed-projects'),
        HGW_INSTANCE_PORT_BASE: '45100',
        HGW_ORGANIZATION_SLUG: slug,
        HGW_COMPUTE_NODE_NAME: 'runtime-node',
      })
      const users = new PostgresUserService(context, cfg)
      const auth = new PostgresAuthService(context, cfg)
      const projects = new PostgresProjectService(context, cfg)
      const instances = new PostgresInstanceRepository(context, cfg.instancePortBase)
      const audit = new PostgresAuditService(context)
      const governance = new PostgresModelGovernanceService(
        context,
        new OrganizationModelCredentialCipher(Buffer.alloc(32, 7)),
        'Asia/Shanghai',
      )

      const admin = await users.create({ username: 'runtime-admin', password: 'pw-12345678', role: 'admin' })
      const member = await users.create({ username: 'runtime-user', password: 'pw-12345678' })
      expect(admin.id).not.toBe(member.id)
      expect((await users.list()).map(user => user.port)).toEqual([45100, 45101])
      expect(await users.getListedById(member.id)).toMatchObject({ id: member.id, port: 45101, instanceState: expect.any(String) })
      expect(await users.getListedById(999999)).toBeNull()
      await expect(users.setStatus(admin.id, 'disabled')).rejects.toThrow('cannot-remove-last-admin')

      const loggedIn = await auth.login('runtime-user', 'pw-12345678', '127.0.0.1', 'vitest')
      expect(loggedIn).not.toBe('invalid')
      expect(loggedIn).not.toBe('locked')
      if (typeof loggedIn === 'string') throw new Error('runtime login failed')
      expect((await auth.validate(loggedIn.token))?.id).toBe(member.id)
      await auth.revoke(loggedIn.token)
      expect(await auth.validate(loggedIn.token)).toBeNull()
      await users.changeOwnPassword(member.id, 'pw-abcdefgh')
      expect((await users.getById(member.id))?.mustChangePassword).toBe(false)

      const accountPreferences = new PostgresAccountPreferencesService(context, cfg)
      await writeFile(join(cfg.usersRoot, member.username, 'dsh', 'settings.yaml'), [
        'ui-theme:',
        '  preference: dark',
        'ui-conversation:',
        '  busyEnter: steer',
        '  transcriptView: normal',
      ].join('\n') + '\n')
      const migratedPreferences = await accountPreferences.describe(member)
      expect(migratedPreferences).toMatchObject({
        revision: 1,
        migrated: true,
        values: {
          'ui-theme': { preference: 'dark' },
          'ui-conversation': {
            busyEnter: 'steer', chatContentWidth: 748, chatFullWidth: false, chatFontSize: 14,
            transcriptView: 'detailed', performanceUsage: 'detailed', linkOpening: 'sidebar',
          },
        },
      })
      const changedPreferences = await accountPreferences.mutate(member, {
        namespace: 'ui-theme', field: 'preference', operation: 'set', value: 'light',
        expectedRevision: migratedPreferences.revision,
      })
      expect(changedPreferences).toMatchObject({ revision: 2, values: { 'ui-theme': { preference: 'light' } } })
      const changedDisplay = await accountPreferences.mutate(member, {
        namespace: 'ui-conversation', field: 'chatContentWidth', operation: 'set', value: 920,
        expectedRevision: changedPreferences.revision,
      })
      expect(changedDisplay).toMatchObject({
        revision: 3,
        values: { 'ui-conversation': { chatContentWidth: 920, chatFontSize: 14 } },
      })
      const widenedDisplay = await accountPreferences.mutate(member, {
        namespace: 'ui-conversation', field: 'chatFullWidth', operation: 'set', value: true,
        expectedRevision: changedDisplay.revision,
      })
      expect(widenedDisplay).toMatchObject({
        revision: 4,
        values: { 'ui-conversation': { chatFullWidth: true } },
      })
      const viewPreference = await accountPreferences.mutate(member, {
        namespace: 'ui-conversation', field: 'transcriptView', operation: 'set', value: 'standard',
        expectedRevision: widenedDisplay.revision,
      })
      expect(viewPreference).toMatchObject({
        revision: 5,
        values: { 'ui-conversation': { transcriptView: 'standard' } },
        overrides: { 'ui-conversation': { transcriptView: 'standard' } },
      })
      await expect(accountPreferences.mutate(member, {
        namespace: 'locale', field: 'preference', operation: 'set', value: 'en',
        expectedRevision: migratedPreferences.revision,
      })).rejects.toThrow(/stale/)

      const shared = join(root, 'shared')
      await mkdir(shared)
      const project = await projects.create({ name: 'Runtime Project', path: shared, createdBy: admin.id })
      expect(project.modelAccessDefaultAllowed).toBe(true)
      await projects.setMember(project.id, member.id, 'rw')
      expect((await projects.getById(project.id))?.members).toEqual([
        { userId: admin.id, username: 'runtime-admin', mode: 'rw' },
        { userId: member.id, username: 'runtime-user', mode: 'rw' },
      ])
      expect(await projects.effectiveGrants(member.id)).toEqual([
        { path: member.homePath, mode: 'rw', label: '主目录' },
        { path: project.path, mode: 'rw', label: 'Runtime Project' },
      ])

      await instances.initialize()
      const memberTarget = { kind: 'user' as const, id: member.id }
      expect(await instances.portOf(memberTarget)).toBe(45101)
      const runtimeToken = `member-runtime-${randomUUID()}`
      const generation = await instances.beginStart(
        memberTarget,
        Date.now(),
        createHash('sha256').update(runtimeToken).digest(),
      )
      await instances.markReady(memberTarget, generation)
      expect(await instances.stateOf(memberTarget)).toBe('ready')
      expect(await instances.authenticateRuntimeToken(runtimeToken)).toMatchObject({
        organizationId: context.organizationId,
        target: memberTarget,
        generation,
      })
      await users.setStatus(member.id, 'disabled')
      expect(await instances.authenticateRuntimeToken(runtimeToken)).toBeNull()
      for (const intent of ['passive', 'explicit'] as const) {
        await expect(instances.beginStart(memberTarget, Date.now(), Buffer.alloc(32, 2), intent))
          .rejects.toMatchObject({ code: 'INSTANCE_UNAVAILABLE', reason: 'unavailable' })
      }
      expect(await instances.generationOf(memberTarget)).toBe(generation)
      await instances.markStopping(memberTarget, generation)
      await instances.markStopped(memberTarget, generation)
      expect(await instances.stateOf(memberTarget)).toBe('stopped')
      await users.setStatus(member.id, 'active')
      const projectTarget = { kind: 'project' as const, id: project.id }
      expect(await instances.portOf(projectTarget)).toBe(45102)

      const ownedProject = await projects.createManaged({
        name: '  Runtime owned project  ', ownerUserId: member.id,
      })
      expect(ownedProject).toMatchObject({
        name: 'Runtime owned project', origin: 'user', owner: { id: member.id }, modelAccessDefaultAllowed: true,
      })
      expect(ownedProject.path.startsWith(`${await realpath(cfg.userProjectsRoot)}/`)).toBe(true)
      const invitation = await projects.createInvitation({
        projectId: ownedProject.id, inviteeUserId: admin.id, inviterUserId: member.id, mode: 'ro',
      })
      expect(invitation).toMatchObject({ projectId: ownedProject.id, status: 'pending', mode: 'ro' })
      expect((await projects.listInvitations(admin.id)).some(item => item.id === invitation.id)).toBe(true)
      await projects.acceptInvitation(invitation.id, admin.id)
      expect((await projects.getById(ownedProject.id))?.members).toContainEqual({
        userId: admin.id, username: 'runtime-admin', mode: 'ro',
      })

      await expect(governance.upsertModel({
        provider: 'org-missing',
        model: 'chat',
        displayName: 'Missing Provider Chat',
        enabled: true,
        inputMicrosPerMillion: 1_000_000,
        outputMicrosPerMillion: 0,
        cacheReadMicrosPerMillion: 0,
        cacheWriteMicrosPerMillion: 0,
      })).rejects.toThrow('unknown provider org-missing')
      await governance.upsertProvider({
        provider: 'org-runtime',
        displayName: 'Runtime Provider',
        driver: 'pi-ai',
        protocol: 'openai-completions',
        baseURL: 'https://models.example.test/v1/',
        authMode: 'none',
        status: 'draft',
      })
      await governance.upsertModel({
        provider: 'org-runtime',
        model: 'chat',
        displayName: 'Runtime Chat',
        enabled: true,
        adminAllowed: true,
        userAllowed: true,
        inputMicrosPerMillion: 1_000_000,
        outputMicrosPerMillion: 0,
        cacheReadMicrosPerMillion: 0,
        cacheWriteMicrosPerMillion: 0,
      })
      expect((await governance.policyFor(member)).models[0]?.allowed).toBe(false)
      await governance.upsertProvider({
        provider: 'org-runtime',
        displayName: 'Runtime Provider',
        driver: 'pi-ai',
        protocol: 'openai-completions',
        baseURL: 'https://models.example.test/v1',
        authMode: 'none',
        status: 'enabled',
      })
      expect((await governance.listProviders())[0]).toMatchObject({
        provider: 'org-runtime',
        baseURL: 'https://models.example.test/v1',
        status: 'enabled',
        credentialConfigured: false,
        modelCount: 1,
      })
      await pool.query(`UPDATE harness.model_providers SET profile = profile || $3::jsonb
        WHERE organization_id=$1 AND provider_key=$2`, [context.organizationId, 'org-runtime', JSON.stringify({
          apiKey: 'legacy-secret', headers: { 'x-provider-secret': 'header-secret' },
          nested: { apiKey: 'nested-secret' },
        })])
      const listedProvider = (await governance.listProviders())[0]
      expect(JSON.stringify(listedProvider)).not.toContain('legacy-secret')
      expect(JSON.stringify(listedProvider)).not.toContain('header-secret')
      expect(JSON.stringify(listedProvider)).not.toContain('nested-secret')
      expect((await governance.listModels())[0]).toMatchObject({
        provider: 'org-runtime',
        model: 'chat',
        inputMicrosPerMillion: 1_000_000,
        userAllowed: true,
      })
      await governance.upsertModel({
        provider: 'org-runtime',
        model: 'retired',
        displayName: 'Retired Model',
        enabled: false,
        adminAllowed: true,
        userAllowed: true,
        inputMicrosPerMillion: 0,
        outputMicrosPerMillion: 0,
        cacheReadMicrosPerMillion: 0,
        cacheWriteMicrosPerMillion: 0,
      })
      const runtimeProvider = (await governance.policyFor(admin)).providers.find(
        providerView => providerView.provider === 'org-runtime',
      )
      expect(runtimeProvider?.models.map(model => model.id)).toEqual(['chat'])
      await pool.query(`UPDATE harness.model_providers SET profile = profile || $3::jsonb
        WHERE organization_id=$1 AND provider_key=$2`, [context.organizationId, 'org-runtime', JSON.stringify({ baseURL: 'https://models.example.test/v1/' })])
      const normalizedRuntimeProvider = (await governance.policyForProject(project.id)).providers.find(
        providerView => providerView.provider === 'org-runtime',
      )
      expect(normalizedRuntimeProvider?.profile?.baseURL).toBe('https://models.example.test/v1')
      expect(normalizedRuntimeProvider?.profile).not.toHaveProperty('apiKey')
      await governance.setUserAccess(member.id, 'org-runtime', 'chat', false)
      expect((await governance.policyFor(member)).models[0]?.allowed).toBe(false)
      expect((await governance.policyFor(member)).defaultAllowed).toBe(false)
      expect((await governance.policyFor(admin)).defaultAllowed).toBe(false)
      await governance.setUserAccess(member.id, 'org-runtime', 'chat', null)
      await governance.setQuota('role', 'user', 10, 100)
      const intakeToken = await governance.issueIntakeToken({ kind: 'user', id: member.id })
      expect(await governance.subjectForIntakeToken(intakeToken)).toEqual({ kind: 'user', id: member.id })
      const usage = {
        eventId: randomUUID(),
        occurredAt: Date.now(),
        provider: 'org-runtime',
        model: 'chat',
        purpose: 'assistant',
        credentialSource: 'user-env',
        credentialClass: 'company' as const,
        status: 'succeeded' as const,
        usage: { inputTokens: 8, outputTokens: 0 },
      }
      expect(await governance.ingest({ kind: 'user', id: member.id }, usage)).toEqual({ inserted: true, alerts: 1 })
      expect(await governance.ingest({ kind: 'user', id: member.id }, usage)).toEqual({ inserted: false, alerts: 0 })
      const personalUsageRow = await pool.query<{ actor_user_id: string | null }>(`SELECT actor_user_id
        FROM harness.model_usage WHERE organization_id=$1 AND event_id=$2`, [context.organizationId, usage.eventId])
      expect(personalUsageRow.rows[0]).toEqual({ actor_user_id: null })
      expect(await governance.summary({ kind: 'user', id: member.id })).toMatchObject({
        totalTokens: 8,
        estimatedCostMicros: 8,
        companyCostMicros: 8,
        tokenLimit: 10,
        companyCostMicrosLimit: 100,
        alerts: [{ metric: 'tokens', threshold: 80 }],
      })
      const registration = {
        kind: 'model-registration' as const,
        eventId: randomUUID(),
        occurredAt: Date.now(),
        provider: 'personal-gateway',
        action: 'provider-created' as const,
        scope: 'personal' as const,
      }
      expect(await governance.ingestRegistration({ kind: 'user', id: member.id }, registration)).toEqual({ inserted: true })
      expect(await governance.ingestRegistration({ kind: 'user', id: member.id }, registration)).toEqual({ inserted: false })
      expect(await governance.registrationReport({ userId: member.id })).toMatchObject({
        summary: { providerCount: 1, eventCount: 1 },
        rows: [{ provider: 'personal-gateway', userId: member.id, action: 'provider-created' }],
      })

      const projectSettingsBefore = await governance.describeProjectModelSettings(project.id)
      const projectCredentialRef = `DSH_PROJECT_${String(project.id)}_RELAY_API_KEY`
      const projectSettingsAfterProfile = await governance.mutateProjectModelSettings(project.id, [{
        op: 'set',
        path: ['providers', 'relay'],
        value: {
          displayName: 'Project relay',
          api: 'anthropic-messages',
          baseURL: 'https://project-relay.example/v1/',
          apiKeyEnv: projectCredentialRef,
          headers: { 'x-project-token': 'project-header-secret' },
          models: [{ id: 'claude-sonnet', name: 'Claude Sonnet', contextWindow: 200_000 }],
        },
      }], projectSettingsBefore.revision)
      expect(projectSettingsAfterProfile.revision).toBe(projectSettingsBefore.revision + 1)
      expect(projectSettingsAfterProfile.providers).toEqual([expect.objectContaining({
        provider: 'relay',
        runtimeProvider: `project-${String(project.id)}-relay`,
        status: 'draft',
        credentialConfigured: false,
        modelCount: 1,
      })])
      expect(JSON.stringify(projectSettingsAfterProfile)).not.toContain('project-secret')
      expect(JSON.stringify(projectSettingsAfterProfile)).not.toContain('project-header-secret')
      await expect(governance.mutateProjectModelSettings(project.id, [], projectSettingsBefore.revision))
        .rejects.toThrow(/revision conflict/)
      await governance.setProjectCredential(project.id, projectCredentialRef, 'project-secret')
      const projectSettingsReady = await governance.describeProjectModelSettings(project.id)
      expect(projectSettingsReady.providers).toEqual([expect.objectContaining({
        provider: 'relay', status: 'enabled', credentialConfigured: true,
      })])
      expect(await governance.describeProjectCredentials(project.id, [projectCredentialRef])).toEqual({
        [projectCredentialRef]: { configured: true, source: 'project', writable: true },
      })
      expect(await governance.resolveManagedCredential({ kind: 'project', id: project.id }, projectCredentialRef))
        .toBe('project-secret')
      expect(await governance.resolveManagedCredential({ kind: 'user', id: member.id }, projectCredentialRef))
        .toBeNull()
      const projectPolicyWithProvider = await governance.policyForProject(project.id)
      expect(projectPolicyWithProvider.providers).toEqual(expect.arrayContaining([
        expect.objectContaining({
          provider: `project-${String(project.id)}-relay`,
          scope: 'project', projectId: project.id,
          protocol: 'anthropic-messages',
          credentialRef: projectCredentialRef,
          models: [expect.objectContaining({ id: 'claude-sonnet' })],
          profile: expect.objectContaining({ headers: { 'x-project-token': 'project-header-secret' } }),
        }),
      ]))
      const configured = projectPolicyWithProvider.providers.find(provider => provider.credentialRef === projectCredentialRef)!
      const projectUse = { provider: configured.provider, baseURL: configured.baseURL }
      const projectSubject = { kind: 'project' as const, id: project.id }
      await expect(governance.resolveManagedCredential(projectSubject, projectCredentialRef, projectUse)).resolves.toBe('project-secret')
      await expect(governance.resolveManagedCredential(projectSubject, projectCredentialRef,
        { ...projectUse, provider: 'org-relay' })).resolves.toBeNull()
      await expect(governance.resolveManagedCredential(projectSubject, projectCredentialRef,
        { ...projectUse, baseURL: 'https://replacement.example/v1' })).resolves.toBeNull()
      expect(projectPolicyWithProvider.models).toEqual(expect.arrayContaining([
        { provider: `project-${String(project.id)}-relay`, model: 'claude-sonnet', allowed: true },
      ]))
      const projectSettingsAfterCredential = await governance.describeProjectModelSettings(project.id)
      await governance.mutateProjectModelSettings(project.id, [{ op: 'unset', path: ['providers', 'relay'] }], projectSettingsAfterCredential.revision)
      expect(await governance.resolveManagedCredential({ kind: 'project', id: project.id }, projectCredentialRef)).toBeNull()
      expect((await governance.policyForProject(project.id)).providers.some(providerView =>
        providerView.provider === `project-${String(project.id)}-relay`)).toBe(false)

      expect(await governance.policyForProject(project.id)).toMatchObject({
        defaultAllowed: false,
        models: [
          { provider: 'org-runtime', model: 'chat', allowed: true },
          { provider: 'org-runtime', model: 'retired', allowed: false },
        ],
      })
      expect(await governance.projectOverrides(project.id)).toEqual([])
      await governance.setProjectAccess(project.id, 'org-runtime', 'chat', false)
      expect(await governance.projectOverrides(project.id)).toEqual([
        { provider: 'org-runtime', model: 'chat', allowed: false },
      ])
      expect((await governance.policyForProject(project.id)).models[0]?.allowed).toBe(false)
      await governance.setProjectAccess(project.id, 'org-runtime', 'chat', null)
      expect((await governance.policyForProject(project.id)).models[0]?.allowed).toBe(true)
      await governance.upsertModel({
        provider: 'org-runtime',
        model: 'reasoner',
        displayName: 'Reasoner',
        enabled: true,
        adminAllowed: true,
        userAllowed: false,
        inputMicrosPerMillion: 0,
        outputMicrosPerMillion: 0,
        cacheReadMicrosPerMillion: 0,
        cacheWriteMicrosPerMillion: 0,
      })
      expect((await governance.policyForProject(project.id)).models).toEqual([
        { provider: 'org-runtime', model: 'chat', allowed: true },
        { provider: 'org-runtime', model: 'reasoner', allowed: true },
        { provider: 'org-runtime', model: 'retired', allowed: false },
      ])
      await governance.setAllProjectAccess(project.id, true)
      expect(await governance.projectOverrides(project.id)).toEqual([])
      await governance.setAllProjectAccess(project.id, null)
      expect(await governance.projectOverrides(project.id)).toEqual([])
      await governance.setProjectAccess(project.id, 'org-runtime', 'chat', true)
      expect(await governance.policyForProject(project.id)).toMatchObject({
        defaultAllowed: false,
        models: [
          { provider: 'org-runtime', model: 'chat', allowed: true },
          { provider: 'org-runtime', model: 'reasoner', allowed: false },
          { provider: 'org-runtime', model: 'retired', allowed: false },
        ],
      })
      const projectPolicyPath = await writeProjectModelGovernanceFile(cfg, governance, {
        kind: 'project',
        id: project.id,
        name: project.name,
        path: project.path,
      })
      const projectPolicy = JSON.parse(await readFile(projectPolicyPath, 'utf8')) as {
        defaultAllowed: boolean
        userDeclaredAllowed: boolean
        intakeToken: string
        models: Array<{ allowed: boolean }>
      }
      expect(projectPolicy).toMatchObject({
        defaultAllowed: false,
        userDeclaredAllowed: false,
        models: [{ allowed: true }, { allowed: false }, { allowed: false }],
      })
      expect(await governance.subjectForIntakeToken(projectPolicy.intakeToken))
        .toEqual({ kind: 'project', id: project.id, runtimeId: (await instances.resolveTarget({ kind: 'project', id: project.id })).runtimeId })
      await governance.setQuota('project', String(project.id), 10, 100)
      expect(await governance.projectQuota(project.id)).toEqual({
        source: 'independent',
        tokenLimit: 10,
        companyCostMicrosLimit: 100,
      })
      const projectIntakeToken = await governance.issueIntakeToken({ kind: 'project', id: project.id })
      expect(await governance.subjectForIntakeToken(projectIntakeToken))
        .toEqual({ kind: 'project', id: project.id })
      const projectUsage = {
        ...usage, eventId: randomUUID(), sessionId: 'shared-runtime-session', actorUserId: member.id, actorProjectId: project.id,
      }
      expect(await governance.ingest({ kind: 'project', id: project.id }, projectUsage))
        .toEqual({ inserted: true, alerts: 1 })
      expect(await governance.summary({ kind: 'project', id: project.id })).toMatchObject({
        totalTokens: 8,
        estimatedCostMicros: 8,
        companyCostMicros: 8,
        pricing: { status: 'priced', pricedCalls: 1 },
        tokenLimit: 10,
        companyCostMicrosLimit: 100,
        alerts: [{ metric: 'tokens', threshold: 80 }],
      })
      const contributors = await governance.usageContributors()
      expect(contributors.rows).toEqual([expect.objectContaining({
        userId: member.id,
        username: 'runtime-user',
        projectCount: 1,
        totalTokens: 8,
      })])
      expect(contributors.unattributed.totalTokens).toBe(0)
      const overview = await governance.usageOverview()
      expect(overview.projects.totalTokens).toBe(8)
      expect(overview.users.find(user => user.userId === member.id)?.projectContribution.totalTokens).toBe(8)
      expect(await governance.usageHealth()).toMatchObject({
        missingUsageCalls: 0,
        unattributedProjectCalls: 0,
        unpricedCalls: 0,
        historicalUnknownCalls: 0,
      })
      await expect(governance.ingest({ kind: 'project', id: project.id }, {
        ...projectUsage, eventId: randomUUID(), actorUserId: 999999,
      })).rejects.toThrow(/unknown usage actor/)
      await expect(governance.ingest({ kind: 'project', id: project.id }, {
        ...projectUsage, eventId: randomUUID(), actorProjectId: project.id + 1,
      })).rejects.toThrow(/actorProjectId must match/)
      await governance.setQuota('project', String(project.id), 'inherit', 'inherit')
      expect(await governance.projectQuota(project.id)).toEqual({
        source: 'inherit',
        tokenLimit: 10,
        companyCostMicrosLimit: 100,
      })
      expect(await governance.summary({ kind: 'project', id: project.id })).toMatchObject({
        tokenLimit: 10,
        companyCostMicrosLimit: 100,
      })
      await governance.setQuota('project', String(project.id), null, null)
      expect(await governance.projectQuota(project.id)).toEqual({
        source: 'independent',
        tokenLimit: null,
        companyCostMicrosLimit: null,
      })
      expect(await governance.summary({ kind: 'project', id: project.id })).toMatchObject({
        tokenLimit: null,
        companyCostMicrosLimit: null,
      })
      const projectUsageOwner = await pool.query<{ user_id: string | null; project_id: string | null; actor_user_id: string | null; pricing_status: string }>(`SELECT
        user_id,project_id,actor_user_id,pricing_status FROM harness.model_usage WHERE organization_id=$1 AND event_id=$2`,
      [context.organizationId, projectUsage.eventId])
      expect(projectUsageOwner.rows[0]).toMatchObject({ user_id: null, project_id: expect.any(String), actor_user_id: expect.any(String), pricing_status: 'priced' })
      const projectInternalId = projectUsageOwner.rows[0]!.project_id!
      const projectOwner = await pool.query<{ id: string }>(
        'SELECT id FROM harness.users WHERE organization_id=$1 AND public_id=$2',
        [context.organizationId, admin.id],
      )
      const projectOwnerId = projectOwner.rows[0]?.id
      if (projectOwnerId === undefined) throw new Error('runtime project owner missing')
      await pool.query(`INSERT INTO harness.content_files(
        organization_id,owner_user_id,project_id,kind,local_path,sha256,byte_length,media_type
      ) VALUES($1,$2,$3,'artifact',$4,$5,1,'text/plain')`, [
        context.organizationId,
        projectOwnerId,
        projectInternalId,
        `/tmp/project-artifact-${randomUUID()}`,
        randomUUID().replaceAll('-', '').padEnd(64, '0'),
      ])

      await audit.write({ userId: member.id, action: 'runtime.test', methodPath: 'POST /runtime', status: 201,
        ip: '127.0.0.1', detail: JSON.stringify({ ok: true }) })
      expect((await audit.query({ userId: member.id, action: 'runtime.test' }))[0]).toMatchObject({
        userId: member.id,
        action: 'runtime.test',
        methodPath: 'POST /runtime',
        status: 201,
      })
      expect((await projects.remove(project.id)).sort((left, right) => left - right)).toEqual(
        [admin.id, member.id].sort((left, right) => left - right),
      )
      expect((await projects.remove(ownedProject.id)).sort((left, right) => left - right)).toEqual(
        [admin.id, member.id].sort((left, right) => left - right),
      )
      const projectRemnants = await pool.query<{
        instances: string
        usage: string
        content: string
      }>(`SELECT
        (SELECT count(*) FROM harness.instances WHERE project_id=$1)::text instances,
        (SELECT count(*) FROM harness.model_usage WHERE project_id=$1)::text usage,
        (SELECT count(*) FROM harness.content_files WHERE project_id=$1)::text content`,
      [projectInternalId])
      expect(projectRemnants.rows[0]).toEqual({ instances: '0', usage: '0', content: '0' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 60_000)

  it('returns explicit JSON null audit details as text and keeps absent details empty', async () => {
    const context = await resolvePostgresRuntimeContext(pool, 'test', 'baseline-storage')
    const audit = new PostgresAuditService(context)
    const action = 'audit.detail-text'
    await audit.write({ action, detail: 'null' })
    await audit.write({ action })
    await pool.query(`INSERT INTO harness.audit_events(organization_id,action,detail)
      VALUES ($1,$2,'{"legacyDetail":null}'),($1,$2,'{}')`, [context.organizationId, action])
    expect((await audit.query({ action })).map(row => row.detail)).toEqual(['', 'null', '', 'null'])
  })

  it('derives the durable outcome from the HTTP status or the action-name result', async () => {
    const slug = `audit-outcome-${randomUUID()}`
    const created = await pool.query<{ id: string }>(`INSERT INTO harness.organizations(slug,display_name)
      VALUES($1,'Audit outcome') RETURNING id`, [slug])
    await pool.query(`INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'audit-node')`, [created.rows[0]!.id])
    const context = await resolvePostgresRuntimeContext(pool, slug, 'audit-node')
    const audit = new PostgresAuditService(context)
    await audit.write({ action: 'login.failed' })
    await audit.write({ action: 'model.denied' })
    await audit.write({ action: 'admin.instances.restart-failed' })
    await audit.write({ action: 'login' })
    await audit.write({ action: 'api', status: 503 })
    await audit.write({ action: 'api', status: 200 })
    await audit.write({ action: 'control.http-failed', status: 204 })
    await audit.write({ action: 'control.DENIED' })
    await audit.write({ action: 'control.error\n' })
    const failures = (await audit.query({ outcome: 'failure' })).map(r => r.action)
    expect(failures).toEqual(expect.arrayContaining(['login.failed', 'model.denied', 'admin.instances.restart-failed', 'api']))
    expect(failures).not.toContain('login')
    const successes = (await audit.query({ outcome: 'success' })).map(r => r.action)
    expect(successes).toContain('login')
    expect(successes).not.toContain('login.failed')
    expect(successes).toEqual(expect.arrayContaining(['control.http-failed', 'control.DENIED', 'control.error\n']))
    const rows = await audit.query()
    for (const outcome of ['success', 'failure'] as const) {
      const expected = rows.filter(row => row.outcome === outcome).map(row => row.id)
      expect((await audit.query({ outcome })).map(row => row.id)).toEqual(expected)
      expect(await audit.count({ outcome })).toBe(expected.length)
    }
    const denied = (await audit.query({ action: 'model.denied' }))[0]
    expect(denied?.outcome).toBe('failure')
  })

  it('reports effective account eligibility across organization withdrawal and restoration', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hgw-pg-user-eligibility-'))
    const slug = `user-eligibility-${randomUUID()}`
    try {
      const organizationId = (await pool.query<{ id: string }>(`INSERT INTO harness.organizations(slug,display_name)
        VALUES($1,'User eligibility') RETURNING id`, [slug])).rows[0]!.id
      await pool.query("INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'eligibility-node')", [organizationId])
      const context = await resolvePostgresRuntimeContext(pool, slug, 'eligibility-node')
      const users = new PostgresUserService(context, testConfig(directory, {
        HGW_USERS_ROOT: join(directory, 'users'), HGW_STATE_ROOT: join(directory, 'state'),
      }))
      const actor = await users.create({ username: 'operator', password: 'pw-12345678', role: 'admin' })
      const read = () => Promise.all([users.getById(actor.id), users.getByUsername(actor.username),
        users.getListedById(actor.id), users.list().then(rows => rows.find(row => row.id === actor.id))])
      const organization = (status: 'active' | 'disabled') => pool.query('UPDATE harness.organizations SET status=$2 WHERE id=$1', [organizationId, status])
      const statuses = async () => (await read()).map(row => row?.status)
      expect(await statuses()).toEqual(['active', 'active', 'active', 'active'])
      await organization('disabled')
      expect(await statuses()).toEqual(['disabled', 'disabled', 'disabled', 'disabled'])
      expect((await pool.query('SELECT status FROM harness.users WHERE organization_id=$1 AND public_id=$2', [organizationId, actor.id])).rows[0]?.status).toBe('active')
      await organization('active')
      expect(await statuses()).toEqual(['active', 'active', 'active', 'active'])
      await pool.query("UPDATE harness.memberships SET status='disabled' WHERE organization_id=$1", [organizationId])
      await organization('disabled'); await organization('active')
      expect(await statuses()).toEqual(['disabled', 'disabled', 'disabled', 'disabled'])
      await pool.query("UPDATE harness.memberships SET status='active' WHERE organization_id=$1", [organizationId])
      await pool.query("UPDATE harness.users SET status='disabled' WHERE organization_id=$1", [organizationId])
      await organization('disabled'); await organization('active')
      expect(await statuses()).toEqual(['disabled', 'disabled', 'disabled', 'disabled'])
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('persists Auto eligibility and broadcasts revocation to another PostgreSQL connection', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hgw-pg-auto-'))
    const slug = `auto-eligibility-${randomUUID()}`
    const created = await pool.query<{ id: string }>(`INSERT INTO harness.organizations(slug,display_name)
      VALUES($1,'Auto eligibility') RETURNING id`, [slug])
    const ownOrganization = created.rows[0]!.id
    await pool.query(`INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'auto-node')`, [ownOrganization])
    const context = await resolvePostgresRuntimeContext(pool, slug, 'auto-node')
    const cfg = testConfig(directory, {
      HGW_USERS_ROOT: join(directory, 'users'), HGW_STATE_ROOT: join(directory, 'state'),
      HGW_PROJECTS_ROOT: join(directory, 'projects'), HGW_USER_PROJECTS_ROOT: join(directory, 'managed-projects'),
    })
    const users = new PostgresUserService(context, cfg)
    const auth = new PostgresAuthService(context, cfg)
    const observer = await pool.connect()
    const notifications: Notification[] = []
    const onNotification = (notice: Notification): void => { notifications.push(notice) }
    let server: ReturnType<typeof createGatewayServer> | undefined
    try {
      const admin = await users.create({ username: 'admin', password: 'pw-12345678', role: 'admin' })
      const member = await users.create({ username: 'member', password: 'pw-12345678' })
      expect(admin.autoReviewEligible).toBe(false)
      expect(member.autoReviewEligible).toBe(false)
      await users.changeOwnPassword(admin.id, 'pw-12345678')
      await users.changeOwnPassword(member.id, 'pw-12345678')
      const instances = new InstanceManager(new PostgresInstanceRepository(context, cfg.instancePortBase), cfg)
      await instances.stateOf(member.id)
      const projects = new PostgresProjectService(context, cfg)
      const deps: GatewayDeps = { cfg, users, auth, instances, projects, audit: new PostgresAuditService(context) }
      const invalidated: Array<{ userId?: number; projectId?: number }> = []
      server = createGatewayServer(deps, { admin: createAdminApiHandler(deps, undefined, subject => invalidated.push(subject)) })
      await new Promise<void>(resolveListen => server!.listen(0, '127.0.0.1', resolveListen))
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      cfg.publicOrigins.push(base)
      const signIn = async (username: string): Promise<string> => {
        const response = await fetch(`${base}/login`, {
          method: 'POST', redirect: 'manual',
          headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ username, password: 'pw-12345678' }),
        })
        const cookie = response.headers.get('set-cookie')?.split(';')[0]
        if (cookie === undefined) throw new Error('the HTTP fixture account could not sign in')
        return cookie
      }
      const adminCookie = await signIn('admin')
      const memberCookie = await signIn('member')
      const ownedProject = await projects.createManaged({ name: 'Auto test project', ownerUserId: member.id })
      const patch = (cookie: string, body: unknown) => fetch(`${base}/admin/api/users/${member.id}`, {
        method: 'PATCH', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      for (const cookie of [memberCookie, `${memberCookie}; hgw_scope=project:${ownedProject.id}`]) {
        expect((await patch(cookie, { autoReviewEligible: true })).status).toBe(403)
      }
      expect((await patch(adminCookie, { autoReviewEligible: 'true', displayName: 'invalid grant' })).status).toBe(400)
      expect((await users.getById(member.id))?.displayName).toBe('member')
      const loggedIn = await auth.login('member', 'pw-12345678', '127.0.0.1', 'auto-test')
      if (typeof loggedIn === 'string') throw new Error('the fixture account could not sign in')
      expect(loggedIn.user.autoReviewEligible).toBe(false)
      expect((await patch(adminCookie, { autoReviewEligible: true })).status).toBe(204)
      expect((await users.getById(member.id))?.autoReviewEligible).toBe(true)
      expect((await auth.validate(loggedIn.token))?.autoReviewEligible).toBe(true)
      await users.patch(member.id, { displayName: 'Qualified member' })
      expect(await users.getByUsername('member')).toMatchObject({ displayName: 'Qualified member', autoReviewEligible: true })

      observer.on('notification', onNotification)
      await observer.query('LISTEN harness_access_invalidation')
      const before = await pool.query<{ revision: string }>(
        'SELECT access_revision::text revision FROM harness.organizations WHERE id=$1', [ownOrganization])
      expect((await patch(adminCookie, { autoReviewEligible: false })).status).toBe(204)
      await expect.poll(() => notifications.some(notice => notice.channel === 'harness_access_invalidation'
        && notice.payload === ownOrganization)).toBe(true)
      const after = await pool.query<{ revision: string }>(
        'SELECT access_revision::text revision FROM harness.organizations WHERE id=$1', [ownOrganization])
      expect(BigInt(after.rows[0]!.revision)).toBe(BigInt(before.rows[0]!.revision) + 1n)
      const invalidation = await pool.query<{ payload: { subjects: unknown[] } }>(`SELECT payload FROM harness.outbox
        WHERE organization_id=$1 AND topic='access.invalidate' AND payload->>'revision'=$2`, [ownOrganization, after.rows[0]!.revision])
      expect(invalidation.rows[0]?.payload.subjects).toContainEqual({ userId: member.id, restartRuntime: true })
      expect((await auth.validate(loggedIn.token))?.autoReviewEligible).toBe(false)
      expect((await users.list()).find(user => user.id === member.id)?.autoReviewEligible).toBe(false)
      expect(invalidated).toEqual([{ userId: member.id }, { userId: member.id }])
      const audit = await deps.audit.query({ action: 'admin.users.auto-review-eligibility' })
      expect(audit).toHaveLength(2)
      await expect(access(join(directory, 'users/member/dsh/settings.yaml'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      if (server !== undefined) await new Promise<void>(resolveClose => server!.close(() => resolveClose()))
      observer.removeListener('notification', onNotification)
      try { await observer.query('UNLISTEN harness_access_invalidation') } finally { observer.release() }
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each([7, 8])('imports SQLite v%s Auto eligibility without writing the source', async (version) => {
    const fixture = await sqliteFixture()
    try {
      const source = new Database(fixture.file)
      try {
        if (version === 7) {
          source.exec('ALTER TABLE users DROP COLUMN auto_review_eligible; UPDATE schema_meta SET version=7')
        } else {
          source.prepare('UPDATE users SET auto_review_eligible=1 WHERE id=2').run()
        }
      } finally { source.close() }
      const original = await readFile(fixture.file)
      const imported = await importSqliteControlPlane(pool, {
        sqliteFile: fixture.file, organizationSlug: `auto-import-${version}-${randomUUID()}`,
      })
      const users = await pool.query<{ username: string; auto_review_eligible: boolean }>(
        'SELECT username::text,auto_review_eligible FROM harness.users WHERE organization_id=$1 ORDER BY username',
        [imported.organizationId])
      expect(users.rows).toEqual([
        { username: 'admin', auto_review_eligible: false },
        { username: 'member', auto_review_eligible: version === 8 },
      ])
      expect(await readFile(fixture.file)).toEqual(original)
    } finally { await fixture.cleanup() }
  })

  it('rejects a current SQLite source missing its Auto eligibility column', async () => {
    const fixture = await sqliteFixture()
    const slug = `auto-invalid-import-${randomUUID()}`
    try {
      const source = new Database(fixture.file)
      try { source.exec('ALTER TABLE users DROP COLUMN auto_review_eligible') } finally { source.close() }
      await expect(importSqliteControlPlane(pool, { sqliteFile: fixture.file, organizationSlug: slug }))
        .rejects.toThrow(/invalid auto_review_eligible/)
      expect((await pool.query('SELECT id FROM harness.organizations WHERE slug=$1', [slug])).rows).toEqual([])
    } finally { await fixture.cleanup() }
  })

  it('rejects a versioned SQLite source with a missing required table', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hgw-postgres-invalid-'))
    const file = join(directory, 'gateway.sqlite')
    const db = new Database(file)
    db.exec(`CREATE TABLE schema_meta(version INTEGER NOT NULL); INSERT INTO schema_meta VALUES(${String(SCHEMA_VERSION)});`)
    db.close()
    try {
      await expect(importSqliteControlPlane(pool, { sqliteFile: file,
        organizationSlug: `invalid-${randomUUID()}` })).rejects.toThrow(/missing required table users/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('imports a current Gateway SQLite snapshot idempotently when supplied', async () => {
    const sqlite = process.env.HGW_TEST_SQLITE_FILE
    if (sqlite === undefined) return
    await access(sqlite)
    const slug = `import-${randomUUID()}`
    const first = await importSqliteControlPlane(pool, { sqliteFile: sqlite,
      organizationSlug: slug, organizationName: 'Imported', nodeName: 'mac-mini' })
    const second = await importSqliteControlPlane(pool, { sqliteFile: sqlite,
      organizationSlug: slug, organizationName: 'Imported', nodeName: 'mac-mini' })
    expect(second).toMatchObject(first)
    const counts = await pool.query<{ users: string; audits: string; instances: string }>(`SELECT
      (SELECT count(*) FROM harness.users WHERE organization_id=$1)::text users,
      (SELECT count(*) FROM harness.audit_events WHERE organization_id=$1)::text audits,
      (SELECT count(*) FROM harness.instances WHERE organization_id=$1)::text instances`, [first.organizationId])
    expect(Number(counts.rows[0]!.users)).toBe(first.users)
    expect(Number(counts.rows[0]!.audits)).toBe(first.auditEvents)
    expect(Number(counts.rows[0]!.instances)).toBe(first.instances)

    // Legacy ids are scoped to the imported organization, so the same source
    // can be rehearsed beside a future cutover import without collisions.
    const parallel = await importSqliteControlPlane(pool, { sqliteFile: sqlite,
      organizationSlug: `${slug}-parallel`, organizationName: 'Parallel import', nodeName: 'mac-mini' })
    expect(parallel.auditEvents).toBe(first.auditEvents)
    expect(parallel.organizationId).not.toBe(first.organizationId)
  }, 60_000)

  describe('desktop coordination', () => {
    const DESKTOP_CONFIG = { grantTtlMs: 1_000, stoppingTtlMs: 2_000, queueTtlMs: 5_000, queueCapacity: 4, idleTtlMs: 1_800_000 }
    const generations = { generationOf: async (_target: RuntimeTarget) => 1 }

    function claims(over: { runtimeId?: number; userId?: number; generation?: number } = {}): GatewayPrincipalClaims {
      return {
        version: 1,
        issuer: 'harness-gateway',
        audience: 'dsh-runtime',
        organization: 'test',
        user: { id: over.userId ?? 7, username: 'alice', displayName: 'Alice', role: 'user' },
        scope: { kind: 'personal' },
        runtime: { kind: 'user', id: over.runtimeId ?? 7, generation: over.generation ?? 1 },
        issuedAt: 0,
        expiresAt: 0,
        nonce: 'n',
      }
    }

    async function desktopContext(suffix: string) {
      const slug = `desktop-${suffix}-${randomUUID()}`
      await pool.query(`WITH organization AS (
        INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Desktop') RETURNING id
      ) INSERT INTO harness.compute_nodes(organization_id,name)
        SELECT id,'desktop-node' FROM organization`, [slug])
      return resolvePostgresRuntimeContext(pool, slug, 'desktop-node')
    }

    async function desktopAdministrator(organizationId: string): Promise<number> {
      const administrator = (await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users
        (organization_id,username,display_name,home_path) VALUES($1,'desktop-admin','Desktop Admin','/unused') RETURNING id,public_id`,
      [organizationId])).rows[0]!
      await pool.query("INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'admin')", [organizationId, administrator.id])
      await pool.query("INSERT INTO harness.password_credentials(user_id,password_hash,must_change_password) VALUES($1,'fixture',false)", [administrator.id])
      return Number(administrator.public_id)
    }

    // Queue promotion locks the exact assignment on the desktop's node in the resource transaction.
    function desktopParticipants(context: PostgresRuntimeContext) {
      const { organizationId, nodeId, organizationSlug } = context
      const instances = new PostgresInstanceRepository(context, 47_000)
      async function participant(username: string): Promise<GatewayPrincipalClaims> {
        const user = (await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users
          (organization_id,username,display_name,home_path) VALUES($1,$2,$3,$4) RETURNING id,public_id`,
        [organizationId, username, username, `/fixture/${username}`])).rows[0]!
        await pool.query("INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'member')", [organizationId, user.id])
        await pool.query('INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled) VALUES($1,$2,$3,true)',
          [organizationId, nodeId, user.id])
        await instances.initialize()
        const id = Number(user.public_id)
        const target = await instances.resolveTarget({ kind: 'user', id })
        if (target.runtimeId === undefined) throw new Error('Expected an assigned desktop Runtime')
        const generation = await instances.beginStart(target, Date.now(), createHash('sha256').update(randomUUID()).digest())
        await instances.markReady(target, generation)
        return { ...claims(), organization: organizationSlug, user: { id, username, displayName: username, role: 'user' },
          runtime: { kind: 'user', id, runtimeId: target.runtimeId, generation } }
      }
      return { instances, participant }
    }

    it('pages settled desktop history and retains active work', async () => {
      const context = await desktopContext('history')
      const repository = new PostgresDesktopCoordinatorRepository(context)
      await repository.initialize()
      await checkDesktopHistory(repository)
    })

    it('serializes concurrent acquisition and promotes the FIFO head across gateway processes', async () => {
      const context = await desktopContext('race')
      const repository = new PostgresDesktopCoordinatorRepository(context)
      const { instances, participant } = desktopParticipants(context)
      const first = new DesktopCoordinator(repository, instances, DESKTOP_CONFIG)
      const second = new DesktopCoordinator(repository, instances, DESKTOP_CONFIG)
      await first.initialize()
      const resource = { node: context.nodeId, desktop: 'seat-1' }
      const holderA = await participant('alice')
      const holderB = await participant('bob')
      const [a, b] = await Promise.all([
        first.acquire(holderA, { ...resource, requestId: 'r-a' }),
        second.acquire(holderB, { ...resource, requestId: 'r-b' }),
      ])
      expect([a.status, b.status].sort()).toEqual(['granted', 'queued'])
      const granted = a.status === 'granted' ? { result: a, holder: holderA } : { result: b, holder: holderB }
      const queued = a.status === 'queued' ? { result: a, holder: holderA } : { result: b, holder: holderB }
      if (granted.result.status !== 'granted' || queued.result.status !== 'queued') throw new Error('unexpected acquire outcome')

      const retry = await first.acquire(holderA, { ...resource, requestId: 'r-a' })
      expect(retry.status).toBe(a.status === 'granted' ? 'held' : 'queued')

      await first.release(granted.holder, granted.result.grantId)
      const promoted = await second.status(queued.holder, { ...resource, requestId: queued.holder === holderA ? 'r-a' : 'r-b' })
      expect(promoted.status).toBe('granted')

      const reloaded = new DesktopCoordinator(new PostgresDesktopCoordinatorRepository(context), instances, DESKTOP_CONFIG)
      await reloaded.initialize()
      const snapshot = await reloaded.snapshot(resource)
      expect(snapshot.grants.filter(grant => grant.state === 'held')).toHaveLength(1)
      expect(await reloaded.listResources()).toHaveLength(1)
    })

    it('expires heartbeats, marks the resource unavailable, and recovers via admin clear', async () => {
      const context = await desktopContext('sweep')
      const { instances, participant } = desktopParticipants(context)
      let now = 1_000_000
      const make = () => new DesktopCoordinator(
        new PostgresDesktopCoordinatorRepository(context),
        instances, DESKTOP_CONFIG, undefined, () => now)
      const coordinator = make()
      await coordinator.initialize()
      const resource = { node: context.nodeId, desktop: 'seat-2' }
      const holder = await participant('alice')
      const waiter = await participant('bob')
      const visitor = await participant('carol')
      const grant = await coordinator.acquire(holder, { ...resource, requestId: 'r-1' })
      if (grant.status !== 'granted') throw new Error('expected grant')
      await coordinator.acquire(waiter, { ...resource, requestId: 'r-2' })

      now += 1_500
      await coordinator.sweep()
      expect((await coordinator.status(holder, { ...resource, requestId: 'r-1' })).status).toBe('stopping')

      now += 2_500
      await coordinator.sweep()
      await expect(coordinator.acquire(visitor, { ...resource, requestId: 'r-3' }))
        .rejects.toMatchObject({ code: 'unavailable' })

      await coordinator.clearUnavailable(resource, { userId: await desktopAdministrator(context.organizationId) })
      expect((await coordinator.status(waiter, { ...resource, requestId: 'r-2' })).status).toBe('granted')

      const reloaded = make()
      await reloaded.initialize()
      expect((await reloaded.snapshot(resource)).grants.filter(grant => grant.state === 'held')).toHaveLength(1)
    })

    it('scopes resources to the organization and rejects stale generations', async () => {
      const context = await desktopContext('scope')
      const coordinator = new DesktopCoordinator(
        new PostgresDesktopCoordinatorRepository(context), generations, DESKTOP_CONFIG)
      await coordinator.initialize()
      const resource = { node: 'node-c', desktop: 'seat-3' }
      await expect(coordinator.acquire(claims({ generation: 0 }), { ...resource, requestId: 'stale' }))
        .rejects.toMatchObject({ code: 'stale-generation' })
      expect((await coordinator.acquire(claims({ runtimeId: 7 }), { ...resource, requestId: 'r' })).status).toBe('granted')

      const other = new DesktopCoordinator(
        new PostgresDesktopCoordinatorRepository(await desktopContext('other')), generations, DESKTOP_CONFIG)
      await other.initialize()
      expect(await other.listResources()).toEqual([])
      expect((await other.acquire(claims({ runtimeId: 7 }), { ...resource, requestId: 'r' })).status).toBe('granted')
    })

    it('uses organization-scoped IDs for grant revocation and queue updates', async () => {
      const a = new PostgresDesktopCoordinatorRepository(await desktopContext('lookup-a'))
      const otherContext = await desktopContext('lookup-b')
      const b = new PostgresDesktopCoordinatorRepository(otherContext)
      const local = new DesktopCoordinator(a, generations, DESKTOP_CONFIG)
      const other = new DesktopCoordinator(b, generations, DESKTOP_CONFIG)
      await local.initialize()
      await other.initialize()
      const resource = { node: 'node-d', desktop: 'seat-4' }
      const holder = claims()
      const grant = await other.acquire(holder, { ...resource, requestId: 'hold' })
      if (grant.status !== 'granted') throw new Error('expected a held grant')
      await other.acquire(claims({ userId: 8, runtimeId: 8 }), { ...resource, requestId: 'wait' })
      const before = await other.snapshot(resource)
      const queued = before.queue[0]!
      expect(queued.requestId).toBe('wait')
      await expect(local.revoke(grant.grantId, { userId: 1 })).rejects.toMatchObject({ code: 'not-found' })
      await a.transactAll(async (tx) => {
        await tx.updateGrant(grant.grantId, { state: 'stopping' })
        await tx.updateQueueEntry(queued.queueId, { state: 'cancelled' })
      })
      expect(await other.snapshot(resource)).toEqual(before)
      await other.revoke(grant.grantId, { userId: await desktopAdministrator(otherContext.organizationId) })
      expect((await other.snapshot(resource)).grants[0]?.state).toBe('stopping')
    })
  })
  it('keeps an archive tree intact until its owning runtime acknowledges successful purge', async () => {
    const slug = `archive-release-${randomUUID()}`
    const org = (await pool.query<{ id: string }>(`INSERT INTO harness.organizations(slug,display_name)
      VALUES($1,'Archive release') RETURNING id`, [slug])).rows[0]!.id
    await pool.query(`INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'archive-node')`, [org])
    const context = await resolvePostgresRuntimeContext(pool, slug, 'archive-node')
    const actor = (await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(
      organization_id,username,display_name,home_path) VALUES($1,'archive-owner','Archive owner','/tmp/archive-owner') RETURNING id,public_id`, [org])).rows[0]!
    await pool.query("INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'admin')", [org, actor.id])
    await pool.query("INSERT INTO harness.password_credentials(user_id,password_hash,must_change_password) VALUES($1,'fixture',false)", [actor.id])
    await pool.query('INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port) VALUES($1,$2,$3,47500)',
      [org, actor.id, context.nodeId])
    const runtime = await new PostgresInstanceRepository(context, 47500).resolveTarget({ kind: 'user', id: Number(actor.public_id) })
    const root = randomUUID(), child = randomUUID()
    const repository = new ConversationRepository(pool, { organizationId: org, runtimeId: runtime.runtimeId! })
    await repository.create({ runtimeId: runtime.runtimeId!, id: root, organizationId: org, creatorUserId: actor.id, visibility: 'personal', sessionFormatVersion: 5, createdAt: Date.now() })
    await repository.create({ runtimeId: runtime.runtimeId!, id: child, organizationId: org, creatorUserId: actor.id, parentSessionId: root, rootSessionId: root,
      visibility: 'personal', sessionFormatVersion: 5, createdAt: Date.now() })
    const service = new ConversationArchiveService(context)
    const snapshot = { rootSessionId: root, runtime, creatorUserId: runtime.id, syncRevision: 1 }
    const archiveId = await service.syncSnapshot(snapshot)
    expect(await service.purge(archiveId, runtime.id, 'first-purge')).toBe(true)
    const count = async () => Number((await pool.query<{ count: string }>(`SELECT count(*) FROM harness.conversation_sessions
      WHERE organization_id=$1 AND root_session_id=$2`, [org, root])).rows[0]!.count)
    const command = async () => (await pool.query<{ id: string }>(`SELECT id FROM harness.conversation_archive_commands
      WHERE organization_id=$1 AND archive_id=$2 AND status='pending'`, [org, archiveId])).rows[0]!.id
    expect(await count()).toBe(2)
    expect(await service.hasPendingCommands(runtime)).toBe(true)
    expect(await service.hasPendingCommands({ kind: 'project', id: runtime.id })).toBe(false)
    expect(await service.hasPendingCommands({ kind: 'user', id: runtime.id + 1 })).toBe(false)
    await expect(service.setState(archiveId, 'archived', runtime.id)).rejects.toThrow('archive-purge-pending')
    await service.syncSnapshot({ ...snapshot, syncRevision: 100 })
    expect((await service.detail(archiveId))?.record.syncState).toBe('pending')
    const first = await command()
    await service.acknowledgeCommand(first, 100, undefined, { kind: 'user', id: runtime.id + 1 })
    expect(await count()).toBe(2)
    await service.acknowledgeCommand(first, 100, 'Stop the active task before purging', runtime)
    expect(await count()).toBe(2)
    await service.syncSnapshot({ ...snapshot, syncRevision: 101 })
    expect((await service.detail(archiveId))?.record).toMatchObject({ syncState: 'conflict', lastSyncError: 'Stop the active task before purging' })
    expect(await service.purge(archiveId, runtime.id, 'second-purge')).toBe(true)
    const second = await command()
    await service.acknowledgeCommand(first, 101, undefined, runtime)
    expect(await count()).toBe(2)
    await service.acknowledgeCommand(second, 101, undefined, runtime)
    expect(await count()).toBe(0)
    expect((await service.detail(archiveId))?.record).toMatchObject({ state: 'purged', syncState: 'synced' })
    expect(await service.hasPendingCommands(runtime)).toBe(false)
    await service.acknowledgeCommand(second, 101, undefined, runtime)
    expect(await count()).toBe(0)
  })

})
