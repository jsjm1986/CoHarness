/** Session completion from a project volume to a local recording sender. */
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { Pool } from 'pg'
import { expect, it, onTestFinished, vi } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { migrateNodeContent } from '../src/node-content-migrations.ts'
import { NodeContentStore } from '../src/node-content-store.ts'
import { PostgresConversationStore } from '../src/postgres/conversation-repository.ts'
import { createPostgresPool, runMigrations, transaction } from '../src/postgres/database.ts'
import { PostgresPushService } from '../src/push-notifications.ts'
import type { RuntimeId } from '../src/runtime-catalog.ts'
import { postgresTestDatabaseUrl, provisionPostgresTestDatabase } from './postgres-test-database.mjs'
import { sessionRuntimeHttp } from './session-runtime-http.ts'

const controlUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const contentUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_NODE_CONTENT_DATABASE_URL)
const dataDirectory = process.env.HGW_TEST_NODE_CONTENT_PGDATA

async function isolatedPool(url: string): Promise<Pool> {
  const database = await provisionPostgresTestDatabase(url)
  const pool = createPostgresPool(database.url, { max: 3 })
  onTestFinished(async () => {
    try { await pool.end() } finally { await database.drop() }
  })
  return pool
}

it.skipIf(!controlUrl || !contentUrl || !dataDirectory)(
  'delivers a committed project turn from the node content database through Gateway HTTP to the registered sender', async () => {
    const control = await isolatedPool(controlUrl!)
    const content = await isolatedPool(contentUrl!)
    await runMigrations(control, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
    const organizationSlug = randomUUID(), nodeName = 'test computer'
    const organizationId = (await control.query<{ id: string }>(
      "INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Notification fixture') RETURNING id", [organizationSlug],
    )).rows[0]!.id
    const nodeId = (await control.query<{ id: string }>(
      'INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2) RETURNING id', [organizationId, nodeName],
    )).rows[0]!.id
    const context = { pool: control, organizationId, organizationSlug, nodeId, nodeName }
    const options = { pool: content, organizationId, nodeId, volumeId: randomUUID(), dataDirectory: dataDirectory!, proofTimeoutMs: 5000 }
    await migrateNodeContent(options, resolve(import.meta.dirname, '../deploy/node-content/migrations'))
    const store = await NodeContentStore.open(options)
    const owner = (await control.query<{ id: string; public_id: string }>(
      `INSERT INTO harness.users(organization_id,username,display_name,home_path)
       VALUES($1,'owner','Owner','/fixture-owner') RETURNING id,public_id`, [organizationId],
    )).rows[0]!
    await control.query("INSERT INTO harness.password_credentials(user_id,password_hash,must_change_password) VALUES($1,'fixture',false)", [owner.id])
    await control.query("INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'member')", [organizationId, owner.id])
    await control.query("INSERT INTO harness.node_user_accounts(organization_id,node_id,user_id,home_path) VALUES($1,$2,$3,'/fixture-owner')",
      [organizationId, nodeId, owner.id])
    await control.query('INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled) VALUES($1,$2,$3,true)',
      [organizationId, nodeId, owner.id])
    const binding = await transaction(control, async tx => {
      const projectId = (await tx.query<{ id: string }>(
        'INSERT INTO harness.projects(organization_id,name,created_by,owner_user_id) VALUES($1,$2,$3,$3) RETURNING id',
        [organizationId, randomUUID(), owner.id],
      )).rows[0]!.id
      await tx.query('INSERT INTO harness.project_mounts(organization_id,project_id,node_id,local_path,canonical_path) VALUES($1,$2,$3,$4,$4)',
        [organizationId, projectId, nodeId, `/opaque/${projectId}`])
      await tx.query("INSERT INTO harness.project_members(organization_id,project_id,user_id,access_mode) VALUES($1,$2,$3,'rw')",
        [organizationId, projectId, owner.id])
      const runtimeId = (await tx.query<{ runtime_id: RuntimeId }>(
        'INSERT INTO harness.instances(organization_id,project_id,assigned_node_id,port) VALUES($1,$2,$3,47300) RETURNING runtime_id',
        [organizationId, projectId, nodeId],
      )).rows[0]!.runtime_id
      const staged = await store.stageProject(tx, { projectId, runtimeId, name: 'Fixture', rootPath: '/fixture-project' })
      // Only the Session domain is needed for this synthetic project.
      await tx.query(`INSERT INTO harness.project_content_placement(organization_id,project_id,node_id,runtime_id,volume_id,writer_epoch)
        VALUES($1,$2,$3,$4,$5,$6)`, [organizationId, projectId, nodeId, runtimeId, staged.volumeId, staged.writerEpoch])
      return staged
    })
    const { runtimeId, projectId } = binding
    const sessionId = randomUUID()
    const repository = new PostgresConversationStore(control, store).forRuntime({ organizationId, runtimeId },
      { generation: 1, contentBinding: binding })
    await repository.append(sessionId, randomUUID(), [
      { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
      { type: 'user/message', seq: 1, time: 1001, data: {
        source: { kind: 'user', participant: { userId: Number(owner.public_id) } }, content: [{ type: 'text', text: 'Hello' }],
      } },
    ], { id: sessionId, organizationId, runtimeId, projectId, creatorUserId: owner.id, visibility: 'project', sessionFormatVersion: 1, createdAt: 1000 })

    const sender = { send: vi.fn(async () => ({ messageId: 'fixture-receipt' })) }
    const service = new PostgresPushService(context, loadConfig({}), async () => {
      throw new Error('No external provider in this test')
    }, sender, store)
    const token = 'fixture-' + randomUUID()
    const device = await service.registerDevice(Number(owner.public_id), { token, platform: 'android', provider: 'fcm' })
    const completion = vi.spyOn(service, 'notifyCompleted')
    const response = await sessionRuntimeHttp(context, runtimeId, 'append', {
      content: store, push: service,
      body: { sessionId, batchId: randomUUID(), events: [
        { type: 'turn/end', seq: 2, time: 1002, data: { turn: 1, reason: { kind: 'completed' } } },
      ] },
    })
    expect(response).toEqual({ status: 200, body: { result: 'inserted' } })
    expect(completion).toHaveBeenCalledExactlyOnceWith(runtimeId, sessionId, 2)
    await expect(completion.mock.results[0]!.value).resolves.toBeUndefined()
    expect((await control.query('SELECT FROM harness.conversation_sessions WHERE id=$1', [sessionId])).rowCount).toBe(0)
    expect((await content.query(`SELECT seq::int FROM node_content.conversation_events
      WHERE runtime_id=$1 AND session_id=$2 AND event_type='turn/end'`, [runtimeId, sessionId])).rows).toEqual([{ seq: 2 }])
    expect(sender.send).toHaveBeenCalledExactlyOnceWith({ token, runtimeId, sessionId, eventSeq: 2 }, expect.any(AbortSignal), expect.any(Function))
    expect((await control.query(`SELECT status,attempts,provider_msg_id FROM harness.push_deliveries
      WHERE organization_id=$1 AND runtime_id=$2 AND session_id=$3 AND event_seq=2 AND device_id=$4`,
    [organizationId, runtimeId, sessionId, device.id])).rows).toEqual([{ status: 'sent', attempts: 1, provider_msg_id: 'fixture-receipt' }])
  },
)
