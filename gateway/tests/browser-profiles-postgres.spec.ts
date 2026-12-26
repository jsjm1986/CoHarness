import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
import { resolvePostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import { PostgresUserService } from '../src/postgres/user-service.ts'
import { PostgresProjectService } from '../src/postgres/project-service.ts'
import {
  BrowserProfileService,
  browserLeaseHolderKey,
  type BrowserSessionCaller,
} from '../src/browser-profiles.ts'
import { testConfig } from './test-config.ts'
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'
import { removeFixtureOrganization } from './postgres-fixture-cleanup.ts'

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

    return { ctx, service, adminUuid, aliceUuid, bobUuid, projectUuid, aliceRuntimeId, projectRuntimeId }
  }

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
    const acqSame = await service.acquireSessionLease(sysA.id, alicePersonalCaller, 'agent')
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
