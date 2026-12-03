/** Administrator authority is sampled after queued native or desktop work reaches admission. */
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { desktopResourceKey, DesktopCoordinator } from '../src/desktop-coordinator.ts'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
import { PostgresDesktopCoordinatorRepository } from '../src/postgres/desktop-coordinator-repository.ts'
import { PostgresTunnelAccessStore, TunnelCredentialCipher } from '../src/postgres/tunnel-access-service.ts'
import { PostgresInstanceRepository } from '../src/postgres/instance-repository.ts'
import { PRINCIPAL_HEADER } from '../src/principal.ts'
import { GatewayTunnelAccess } from '../src/tunnel-access.ts'
import { createExecutionFixture } from './execution-fixture.ts'
import { postgresTestDatabaseUrl, provisionPostgresTestDatabase } from './postgres-test-database.mjs'

const baseDatabaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const isolatedDatabase = baseDatabaseUrl === undefined ? undefined : await provisionPostgresTestDatabase(baseDatabaseUrl)
const databaseUrl = isolatedDatabase?.url
afterAll(async () => { await isolatedDatabase?.drop() })
describe.skipIf(databaseUrl === undefined)('PostgreSQL control plane authority', () => {
  let pool: Pool
  beforeAll(async () => {
    pool = createPostgresPool(databaseUrl!, { max: 6 })
    await pool.query('DROP SCHEMA IF EXISTS harness CASCADE')
    await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
  })
  afterAll(async () => { await pool?.end() })

  it('does not start a queued tunnel once the administrator has been withdrawn', async () => {
    const f = await createExecutionFixture(pool)
    const store = new PostgresTunnelAccessStore(f.context)
    const authority = new PostgresInstanceRepository(f.context, 48_000)
    const installation = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const binary = { path: '/fixture/cloudflared', version: null, source: 'state-dir' as const }
    const spawn = vi.fn()
    const access = new GatewayTunnelAccess({
      store, cipher: new TunnelCredentialCipher(Buffer.alloc(32, 7)), organizationId: f.organizationId,
      nodeId: f.context.nodeId, target: 'http://127.0.0.1:8899', stateDir: '/fixture',
      startupTimeoutMs: 15_000, closeTimeoutMs: 10_000, probeIntervalMs: 25,
      authorizeAdministrator: id => authority.authorizeAdministrator(id), resolveBinary: async () => binary,
      install: async () => { installation.resolve(); await release.promise; return binary },
      spawnQuick: spawn,
    })
    let installing: Promise<unknown> | undefined, queued: Promise<unknown> | undefined
    try {
      installing = access.install(f.admin.id).catch((error: unknown) => error)
      await installation.promise
      queued = access.startQuick(f.admin.id).catch((error: unknown) => error)
      await pool.query("UPDATE harness.memberships SET role='member' WHERE user_id=$1", [f.admin.uuid])
      release.resolve()
      expect(await installing).toMatchObject({ mode: 'off', state: 'stopped' })
      expect(await queued).toMatchObject({ code: 'forbidden' })
      expect(spawn).not.toHaveBeenCalled()
      expect(await store.get()).toMatchObject({ mode: 'off', desired: 'stopped' })
    } finally { release.resolve(); await Promise.all([installing, queued]); await f.dispose() }
  })

  it.each(['revoke', 'clear'] as const)('admit desktop %s after acquiring its resource lock', async action => {
    const f = await createExecutionFixture(pool)
    const named = `desktop-administration-${randomUUID()}`
    const actorPool = createPostgresPool(databaseUrl!, { max: 1, application_name: named })
    const repository = new PostgresDesktopCoordinatorRepository(f.context)
    const adminRepository = new PostgresDesktopCoordinatorRepository({ ...f.context, pool: actorPool })
    const desktop = new DesktopCoordinator(adminRepository, f.instances)
    const key = desktopResourceKey({ node: 'fixture', desktop: 'seat' })
    const resource = { node: 'fixture', desktop: 'seat' }
    const release = Promise.withResolvers<void>(), locked = Promise.withResolvers<void>()
    let held: Promise<unknown> | undefined, pending: Promise<unknown> | undefined
    try {
      const principal = f.principals.verify(f.headers(f.personal, f.admin)[PRINCIPAL_HEADER]!)
      const grant = await f.desktops.acquire(principal, { ...resource, requestId: 'item' })
      if (grant.status !== 'granted') throw new Error('expected a held desktop grant')
      if (action === 'clear') await repository.transact(key, async tx => {
        const row = (await tx.resource(key))!
        await tx.upsertResource({ ...row, state: 'unavailable' })
      })
      held = repository.transact(key, async () => { locked.resolve(); await release.promise })
      await locked.promise
      const adm = { userId: f.admin.id }
      const run = () => action === 'revoke' ? desktop.revoke(grant.grantId, adm) : desktop.clearUnavailable(resource, adm)
      pending = run().catch((error: unknown) => error)
      await expect.poll(async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'", [named])).rowCount).toBe(1)
      await pool.query("UPDATE harness.memberships SET role='member' WHERE user_id=$1", [f.admin.uuid])
      release.resolve()
      expect(await pending).toMatchObject({ code: 'forbidden' })
      expect((await desktop.snapshot(resource)).grants).toMatchObject([{ state: 'held' }])
      await pool.query("UPDATE harness.memberships SET role='admin' WHERE user_id=$1", [f.admin.uuid])
      await run()
      expect((await desktop.snapshot(resource)).grants).toMatchObject([{ state: action === 'revoke' ? 'stopping' : 'released' }])
    } finally {
      release.resolve()
      await Promise.all([held, pending])
      await actorPool.end()
      await f.dispose()
    }
  })
})
