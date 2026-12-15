/** Runtime model maintenance charges its project without inventing a contributor. */
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
import { resolvePostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import { PostgresModelGovernanceService } from '../src/postgres/model-governance-service.ts'
import { OrganizationModelCredentialCipher } from '../src/organization-model-credentials.ts'
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'
import { removeFixtureOrganization } from './postgres-fixture-cleanup.ts'

const databaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const describePg = databaseUrl === undefined ? describe.skip : describe
describePg('infrastructure model usage', () => {
  let pool: Pool
  beforeAll(async () => {
    pool = createPostgresPool(databaseUrl!, { max: 2 })
    await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
  })
  afterAll(async () => { await pool?.end() })

  it.each(['user', 'project'] as const)('alerts once when concurrent %s receipts together cross the monthly thresholds', async kind => {
    const slug = `concurrent-usage-${randomUUID()}`
    const organization = (await pool.query<{ id: string }>("INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Concurrent usage') RETURNING id", [slug])).rows[0]!.id
    const writers = createPostgresPool(databaseUrl!, { max: 2, application_name: slug })
    try {
      await pool.query("INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'local')", [organization])
      const context = await resolvePostgresRuntimeContext(writers, slug, 'local')
      const owner = (await pool.query<{ id: string; public_id: string }>(kind === 'user'
        ? "INSERT INTO harness.users(organization_id,username,display_name,home_path) VALUES($1,'member','Member','/unused') RETURNING id,public_id"
        : "INSERT INTO harness.projects(organization_id,name) VALUES($1,'Project') RETURNING id,public_id", [organization])).rows[0]!
      await pool.query(kind === 'user'
        ? "INSERT INTO harness.user_quotas(user_id,token_mode,token_limit) VALUES($1,'custom',100)"
        : 'INSERT INTO harness.project_quotas(project_id,token_limit) VALUES($1,100)', [owner.id])
      const service = new PostgresModelGovernanceService(context, new OrganizationModelCredentialCipher(Buffer.alloc(32, 17)))
      const subject = { kind, id: Number(owner.public_id) }
      const event = { eventId: randomUUID(), occurredAt: Date.now(), provider: 'fixture', model: 'test',
        purpose: 'session-title', sessionId: randomUUID(), credentialSource: 'organization', credentialClass: 'company' as const,
        status: 'succeeded' as const, usage: { inputTokens: 50, outputTokens: 0 } }
      // Pause the quota read after aggregation until both receipts are in progress.
      const blocker = await pool.connect()
      try {
        await blocker.query('BEGIN')
        await blocker.query(`LOCK TABLE harness.${kind}_quotas IN ACCESS EXCLUSIVE MODE`)
        const results = Promise.all([service.ingest(subject, event), service.ingest(subject, { ...event, eventId: randomUUID() })])
        try {
          await vi.waitFor(async () => {
            const blocked = await pool.query(`SELECT pid FROM pg_stat_activity
              WHERE datname=current_database() AND application_name=$1 AND wait_event_type='Lock'`, [slug])
            expect(blocked.rowCount).toBe(2)
          }, { timeout: 3000 })
        } finally {
          await blocker.query('ROLLBACK')
          await Promise.allSettled([results])
        }
        expect((await results).map(result => result.alerts).sort()).toEqual([0, 2])
      } finally { blocker.release() }
      await expect(service.ingest(subject, event)).resolves.toEqual({ inserted: false, alerts: 0 })
      expect(await service.summary(subject)).toMatchObject({ calls: 2, totalTokens: 100 })
      const alerts = await pool.query(`SELECT threshold FROM harness.${kind === 'user' ? 'model' : 'project'}_usage_alerts
        WHERE ${kind}_id=$1 AND metric='tokens' ORDER BY threshold`, [owner.id])
      expect(alerts.rows).toEqual([{ threshold: 80 }, { threshold: 100 }])
    } finally {
      await writers.end()
      await removeFixtureOrganization(pool, organization)
    }
  })

  it('accepts traced infrastructure usage and idempotent project billing without an activity actor', async () => {
    const slug = `infrastructure-usage-${randomUUID()}`
    const organization = (await pool.query<{ id: string }>("INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Infrastructure usage') RETURNING id", [slug])).rows[0]!.id
    try {
      await pool.query("INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'local')", [organization])
      const context = await resolvePostgresRuntimeContext(pool, slug, 'local')
      const project = (await pool.query<{ id: string; public_id: string }>("INSERT INTO harness.projects(organization_id,name) VALUES($1,'Project') RETURNING id,public_id", [organization])).rows[0]!
      const service = new PostgresModelGovernanceService(context, new OrganizationModelCredentialCipher(Buffer.alloc(32, 17)))
      const subject = { kind: 'project' as const, id: Number(project.public_id) }
      const event = { eventId: randomUUID(), occurredAt: Date.now(), provider: 'runtime-title-fixture', model: 'title-model',
        purpose: 'session-title', sessionId: randomUUID(), credentialSource: 'organization', credentialClass: 'company' as const,
        status: 'succeeded' as const, usage: { inputTokens: 10, outputTokens: 3 } }
      await expect(service.ingest(subject, event)).resolves.toMatchObject({ inserted: true })
      await expect(service.ingest(subject, event)).resolves.toMatchObject({ inserted: false })
      const rows = await pool.query<{ project_id: string; actor_user_id: string | null }>('SELECT project_id,actor_user_id FROM harness.model_usage WHERE organization_id=$1', [organization])
      expect(rows.rows).toEqual([{ project_id: project.id, actor_user_id: null }])
      expect(await service.summary(subject)).toMatchObject({ calls: 1, totalTokens: 13 })
      const contributors = await service.usageContributors(undefined, subject.id)
      expect(contributors.rows).toEqual([])
      expect(contributors.unattributed).toMatchObject({ calls: 1, totalTokens: 13 })
    } finally {
      await removeFixtureOrganization(pool, organization)
    }
  })
})
