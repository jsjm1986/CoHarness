/** PostgreSQL regression tests for sharing and governance. */
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RuntimeId } from '../src/runtime-catalog.ts'
import type { PostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
import { postgresTestDatabaseUrl, provisionPostgresTestDatabase } from './postgres-test-database.mjs'

const databaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const describePg = databaseUrl === undefined ? describe.skip : describe

describePg('PostgreSQL session shares', () => {
  let database: Awaited<ReturnType<typeof provisionPostgresTestDatabase>> | undefined
  let pool: Pool | undefined
  const owners: Array<{
    organizationId: string
    runtimeId: RuntimeId
    userId: string
    publicId: number
    label: string
    context: PostgresRuntimeContext
    otherId: string
    otherPublicId: number
    projectId: string
    projectPublicId: number
    projectRuntimeId: RuntimeId
  }> = []
  beforeAll(async () => {
    database = await provisionPostgresTestDatabase(databaseUrl!)
    pool = createPostgresPool(database.url, { max: 2 })
    await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
    for (const organizationIndex of [0, 1]) {
      const slug = randomUUID()
      const organizationId = (
        await pool.query<{ id: string }>(
          "INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Session ownership') RETURNING id",
          [slug],
        )
      ).rows[0]!.id
      const user = (
        await pool.query<{ id: string; public_id: string }>(
          "INSERT INTO harness.users(organization_id,username,display_name,home_path) VALUES($1,'owner','Owner','/tmp/session-owner') RETURNING id,public_id",
          [organizationId],
        )
      ).rows[0]!
      const other = (
        await pool.query<{ id: string; public_id: string }>(
          "INSERT INTO harness.users(organization_id,username,display_name,home_path) VALUES($1,'participant','Participant','/tmp/participant') RETURNING id,public_id",
          [organizationId],
        )
      ).rows[0]!
      await pool.query(
        "INSERT INTO harness.memberships(organization_id,user_id,role,status) VALUES($1,$2,'member','active'),($1,$3,'member','active')",
        [organizationId, user.id, other.id],
      )
      await pool.query(
        "INSERT INTO harness.password_credentials(user_id,password_hash,must_change_password) VALUES($1,'fixture',false),($2,'fixture',false)",
        [user.id, other.id],
      )
      for (const computerIndex of organizationIndex === 0 ? [0, 1] : [0]) {
        const label = `organization-${organizationIndex}-computer-${computerIndex}`
        const nodeId = (
          await pool.query<{ id: string }>(
            'INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2) RETURNING id',
            [organizationId, label],
          )
        ).rows[0]!.id
        await pool.query(
          "INSERT INTO harness.node_user_accounts(organization_id,node_id,user_id,home_path) VALUES($1,$2,$3,'/tmp/session-owner')",
          [organizationId, nodeId, user.id],
        )
        await pool.query(
          'INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled) VALUES($1,$2,$3,true)',
          [organizationId, nodeId, user.id],
        )
        const runtimeId = (
          await pool.query<{ runtime_id: RuntimeId }>(
            `INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port,storage_layout)
          VALUES($1,$2,$3,$4,'isolated') RETURNING runtime_id`,
            [organizationId, user.id, nodeId, 48000 + computerIndex],
          )
        ).rows[0]!.runtime_id
        await pool.query(
          "INSERT INTO harness.node_user_accounts(organization_id,node_id,user_id,home_path) VALUES($1,$2,$3,'/tmp/participant')",
          [organizationId, nodeId, other.id],
        )
        await pool.query(
          'INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled) VALUES($1,$2,$3,true)',
          [organizationId, nodeId, other.id],
        )
        const project = (
          await pool.query<{ id: string; public_id: string }>(
            'INSERT INTO harness.projects(organization_id,name,created_by,owner_user_id) VALUES($1,$2,$3,$3) RETURNING id,public_id',
            [organizationId, label, user.id],
          )
        ).rows[0]!
        await pool.query(
          'INSERT INTO harness.project_mounts(organization_id,project_id,node_id,local_path,canonical_path) VALUES($1,$2,$3,$4,$4)',
          [organizationId, project.id, nodeId, `/tmp/project-${project.id}`],
        )
        await pool.query(
          "INSERT INTO harness.project_members(organization_id,project_id,user_id,access_mode) VALUES($1,$2,$3,'rw'),($1,$2,$4,'rw')",
          [organizationId, project.id, user.id, other.id],
        )
        const projectRuntimeId = (
          await pool.query<{ runtime_id: RuntimeId }>(
            'INSERT INTO harness.instances(organization_id,project_id,assigned_node_id,port) VALUES($1,$2,$3,$4) RETURNING runtime_id',
            [organizationId, project.id, nodeId, 49000 + computerIndex],
          )
        ).rows[0]!.runtime_id
        const context = { pool, organizationId, organizationSlug: slug, nodeId, nodeName: label }
        owners.push({
          organizationId,
          runtimeId,
          userId: user.id,
          publicId: Number(user.public_id),
          label,
          context,
          otherId: other.id,
          otherPublicId: Number(other.public_id),
          projectId: project.id,
          projectPublicId: Number(project.public_id),
          projectRuntimeId,
        })
      }
    }
  })
  afterAll(async () => {
    try { await pool?.end() } finally { await database?.drop() }
  })

  async function testCase(n = 0) {
    const o = owners[n]!
    const { PostgresSessionShareService } = await import('../src/session-shares.ts')
    const service = new PostgresSessionShareService(o.context)
    const user = {
      id: o.publicId,
      username: 'owner',
      displayName: 'Owner',
      role: 'user',
      status: 'active',
      mustChangePassword: false,
      homePath: '/tmp/session-owner',
      autoReviewEligible: false,
    } as const
    const peer = { ...user, id: o.otherPublicId, username: 'participant', displayName: 'Participant' }
    const input = {
      runtimeId: o.runtimeId,
      runtimeKind: 'user',
      sessionId: randomUUID(),
      audience: 'guest',
      mode: 'rw',
      ttlSeconds: 3600,
    } as const
    return { o, service, user, peer, input }
  }
  it('personal guest and project named share, normal revocation', async () => {
    const { o, service, user, peer, input } = await testCase()
    const a = await service.createShare(user, input)
    const opened = await service.redeemGuest(a.token, { guestName: 'Test' })
    expect((await service.authenticateGuestCookie(opened.cookieToken))?.actorDisplayName).toBe('Test')
    await service.revokeShare(user, a.share.id)
    expect(await service.authenticateGuestCookie(opened.cookieToken)).toBeNull()
    const b = await service.createShare(user, {
      ...input,
      runtimeId: o.projectRuntimeId,
      projectId: o.projectPublicId,
      runtimeKind: 'project',
      audience: 'user',
      targetUserId: peer.id,
    })
    expect((await service.redeemNamedUser(b.token, peer)).shareId).toBe(b.share.id)
    expect((await service.authenticateShare({ shareId: b.share.id, loggedInUser: peer }))?.actorUserId).toBe(peer.id)
    await service.revokeShare(user, b.share.id)
    expect(await service.authenticateShare({ shareId: b.share.id, loggedInUser: peer })).toBeNull()
  })
  it.each([1, 100, 101])('revokes all %i grants without touching another session', async count => {
    const { service, user, input } = await testCase()
    const other = await service.createShare(user, { ...input, sessionId: randomUUID() })
    const first = await service.createShare(user, input)
    const visitor = await service.redeemGuest(first.token, { guestName: 'Test' })
    for (let i = 1; i < count; i++) await service.createShare(user, input)
    expect(await service.listForSession(user, input.runtimeId, input.sessionId)).toHaveLength(Math.min(100, count))
    const ids = await service.revokeAllForSession(user, input.runtimeId, input.sessionId)
    expect(ids).toHaveLength(count)
    expect(ids).toContain(first.share.id)
    expect(await service.authenticateGuestCookie(visitor.cookieToken)).toBeNull()
    expect(await service.revokeAllForSession(user, input.runtimeId, input.sessionId)).toEqual([])
    expect((await service.listActiveSessionSummary(user, input.runtimeId)).sessions[input.sessionId]).toBeUndefined()
    expect((await service.inspectToken(other.token)).status).toBe('active')
  })
  it('initial admin policy change notifies other gateways', async () => {
    const { o, service, user, input } = await testCase(2)
    await pool!.query("UPDATE harness.memberships SET role='admin' WHERE user_id=$1", [o.userId])
    const grant = await service.createShare(user, input)
    const opened = await service.redeemGuest(grant.token, { guestName: 'Test' })
    const revision = async () =>
      Number(
        (await pool!.query('SELECT access_revision FROM harness.organizations WHERE id=$1', [o.organizationId])).rows[0]
          .access_revision,
      )
    const before = await revision()
    await service.updatePolicy(user.id, { allowGuestLinks: false })
    const after = await revision()
    expect(await service.authenticateGuestCookie(opened.cookieToken)).toBeNull()
    await service.updatePolicy(user.id, { allowPersonalShares: false })
    const later = await revision()
    expect(later).toBeGreaterThan(after)
    const notifications = await pool!.query(
      `SELECT payload FROM harness.outbox WHERE organization_id=$1 AND topic='access.invalidate'
         AND (payload->>'revision')::bigint=$2`, [o.organizationId, after],
    )
    expect(notifications.rows[0]?.payload.subjects).toContainEqual({ sharePolicy: true })
    expect(after).toBeGreaterThan(before)
  })
  it('read-only project member can see the count but has no revocable items', async () => {
    const { o, service, user, input, peer } = await testCase(1)
    await service.createShare(user, {
      ...input,
      runtimeId: o.projectRuntimeId,
      runtimeKind: 'project',
      projectId: o.projectPublicId,
    })
    await pool!.query("UPDATE harness.project_members SET access_mode='ro' WHERE user_id=$1 AND project_id=$2", [
      o.otherId,
      o.projectId,
    ])
    const count = (await service.listActiveSessionSummary(peer, o.projectRuntimeId)).sessions[input.sessionId]?.count
    const items = await service.listForSession(peer, o.projectRuntimeId, input.sessionId)
    expect((await service.listActiveSessionSummary(peer, o.projectRuntimeId)).sessions[input.sessionId]?.canRevokeAll).toBe(false)
    expect(count).toBe(1)
    expect(items.length).toBe(0)
  })
  it('independent policy fields survive two concurrent partial writes', async () => {
    const { o, service, user } = await testCase(0)
    await pool!.query("UPDATE harness.memberships SET role='admin' WHERE user_id=$1", [o.userId])
    const original = await service.updatePolicy(user.id, { allowGuestLinks: true, allowRwShares: true })
    await Promise.all([
      service.updatePolicy(user.id, { allowGuestLinks: false }),
      service.updatePolicy(user.id, { allowRwShares: false }),
    ])
    const policy = await service.getPolicy()
    await expect(service.updatePolicy(user.id, {
      expectedUpdatedAt: original.updatedAt!, allowGuestLinks: true,
    })).rejects.toMatchObject({ status: 409 })
    await expect(service.updatePolicy(user.id, { expectedUpdatedAt: null, enabled: false })).rejects.toMatchObject({ status: 409 })
    expect(await service.getPolicy()).toEqual(policy)
    await service.updatePolicy(user.id, { expectedUpdatedAt: policy.updatedAt!, allowGuestLinks: true, allowRwShares: true })
    expect([policy.allowGuestLinks, policy.allowRwShares]).toEqual([false, false])
  })
  it('read-write project member sees a grant they cannot revoke', async () => {
    const { o, service, user, input, peer } = await testCase(0)
    await pool!.query("UPDATE harness.memberships SET role='member' WHERE user_id=$1", [o.userId])
    const project = {
      ...input,
      runtimeId: o.projectRuntimeId,
      runtimeKind: 'project' as const,
      projectId: o.projectPublicId,
      audience: 'user' as const,
      mode: 'ro' as const,
      targetUserId: peer.id,
    }
    const shared = await service.createShare(user, project)
    const items = await service.listForSession(peer, o.projectRuntimeId, input.sessionId)
    await expect(service.revokeShare(peer, shared.share.id)).rejects.toMatchObject({ status: 403 })
    await expect(service.revokeAllForSession(peer, o.projectRuntimeId, input.sessionId)).rejects.toMatchObject({ status: 403 })
    expect(items[0]?.canRevoke).toBe(false)
    expect((await service.listForSession(user, o.projectRuntimeId, input.sessionId))[0]?.canRevoke).toBe(true)
    expect(items).toHaveLength(1)
    const own = await service.createShare(peer, { ...project, targetUserId: user.id })
    const summary = await service.listActiveSessionSummary(peer, o.projectRuntimeId)
    expect(summary.sessions[input.sessionId]).toMatchObject({ count: 2, canRevokeAll: false })
    await expect(service.revokeAllForSession(peer, o.projectRuntimeId, input.sessionId)).rejects.toMatchObject({ status: 403 })
    expect((await service.inspectToken(own.token)).status).toBe('active')
    expect((await service.inspectToken(shared.token)).status).toBe('active')
    expect(await service.revokeAllForSession(user, o.projectRuntimeId, input.sessionId)).toHaveLength(2)
  })
})
