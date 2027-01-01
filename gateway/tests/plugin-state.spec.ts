import { postgresTestDatabaseUrl, provisionPostgresTestDatabase } from './postgres-test-database.mjs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { InstanceManager } from '../src/instances.ts'
import { PostgresPluginInventory } from '../src/plugin-inventory.ts'
import { pluginStartProtection, type PluginSelectionId } from '../src/plugin-start-guard.ts'
import { createExecutionFixture, createExecutionRows } from './execution-fixture.ts'
import { testConfig } from './test-config.ts'
import { RUNTIME_READINESS_NONCE_HEADER, runtimeReadinessResponseProof, type RuntimeReadinessIdentity } from '../src/runtime-readiness.ts'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import type { RuntimeId } from '../src/runtime-catalog.ts'
import { createPostgresPool, runMigrations, transaction } from '../src/postgres/database.ts'
import { resolvePostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import {
  PostgresPluginState, projectDesiredState, readObservedState,
  type PluginDesiredState,
} from '../src/plugin-state.ts'

const baseDatabaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const isolatedDatabase = baseDatabaseUrl === undefined ? undefined : await provisionPostgresTestDatabase(baseDatabaseUrl)
const DATABASE_URL = isolatedDatabase?.url
afterAll(async () => { await isolatedDatabase?.drop() })
const describePg = DATABASE_URL === undefined ? describe.skip : describe
const MIGRATIONS = resolve(import.meta.dirname, '../deploy/postgres/migrations')

/** A scratch profile directory with one patch file and one manifest. */
async function profileFixture(files: { patch?: string; manifest?: object }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'hgw-plugin-state-'))
  if (files.patch !== undefined) await writeFile(join(dir, 'cordis.patch.yml'), files.patch)
  if (files.manifest !== undefined) await writeFile(join(dir, 'package.json'), JSON.stringify(files.manifest, undefined, 2))
  return dir
}

describe('profile desired-state files', () => {
  it('keeps anchored switches and their aliases out of the managed selection', async test => {
    const dir = await profileFixture({
      patch: '- &defaultSwitch\n  id: external\n  disabled: true\n- *defaultSwitch\n- id: configurable\n  disabled: &off false\n',
      manifest: {},
    })
    test.onTestFinished(() => rm(dir, { recursive: true, force: true }))
    expect(await readObservedState(dir, 'diagnosis')).toEqual({ entries: [], bundles: [] })
    await projectDesiredState(dir, { entries: [{ id: 'report', disabled: false }], bundles: [] })
    const patch = await readFile(join(dir, 'cordis.patch.yml'), 'utf8')
    for (const token of ['&defaultSwitch', '*defaultSwitch', '&off']) expect(patch).toContain(token)
    expect(await readObservedState(dir, 'diagnosis')).toEqual({ entries: [{ id: 'report', disabled: false }], bundles: [] })
  })

  it('replaces managed rows, preserves hand-authored rows, and rewrites only the bundle selection', async () => {
    const dir = await profileFixture({
      patch: `# comment\n- id: keep-me\n  insert: before\n  name: x\n- id: managed\n  name: '@deepseek-ai/dsh-web'\n  disabled: true\n- id: js-row\n  name: y\n  disabled: !!js 'process.env.X'\n`,
      manifest: { name: 'dsh-profile-web', private: true, dependencies: { '@deepseek-ai/dsh-a': '1.0.0' }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-a'] }, other: 1 } },
    })
    try {
      await projectDesiredState(dir, {
        entries: [{ id: 'managed', name: '@deepseek-ai/dsh-web', disabled: false }, { id: 'new-row', disabled: true }],
        bundles: ['@deepseek-ai/dsh-b'],
      })
      const patch = await readFile(join(dir, 'cordis.patch.yml'), 'utf8')
      expect(patch).toContain('keep-me')
      expect(patch).toContain('!!js')
      expect(patch).toContain('new-row')
      const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>; dsh: { profile: { bundles: string[] }; other: number }
      }
      expect(manifest.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-b'])
      expect(manifest.dsh.other).toBe(1)
      expect(manifest.dependencies['@deepseek-ai/dsh-a']).toBe('1.0.0')
      const observed = await readObservedState(dir)
      expect(observed).toEqual({
        entries: [{ id: 'managed', name: '@deepseek-ai/dsh-web', disabled: false }, { id: 'new-row', disabled: true }],
        bundles: ['@deepseek-ai/dsh-b'],
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps damaged projections unknown in diagnostics without losing storage references', async () => {
    const dir = await profileFixture({ patch: '[broken', manifest: { dsh: { profile: { bundles: ['reports'] } } } })
    try {
      expect(await readObservedState(dir, 'diagnosis')).toBeNull()
      expect(await readObservedState(dir)).toEqual({ entries: [], bundles: ['reports'] })
      expect(await readFile(join(dir, 'cordis.patch.yml'), 'utf8')).toBe('[broken')
      await writeFile(join(dir, 'cordis.patch.yml'), '[]')
      await writeFile(join(dir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: [null, 'reports'] } } }))
      expect(await readObservedState(dir, 'diagnosis')).toBeNull()
      expect(await readObservedState(dir)).toEqual({ entries: [], bundles: ['reports'] })
      for (const damaged of [null, [], { dsh: 1 }, { dsh: { profile: 'broken' } }]) {
        await writeFile(join(dir, 'package.json'), JSON.stringify(damaged))
        expect(await readObservedState(dir, 'diagnosis')).toBeNull()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('observes no composition before the first launch materializes the manifest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hgw-plugin-state-empty-'))
    try {
      expect(await readObservedState(dir)).toBeNull()
      await projectDesiredState(dir, { entries: [], bundles: ['@deepseek-ai/dsh-a'] })
      expect(await readObservedState(dir)).toEqual({ entries: [], bundles: ['@deepseek-ai/dsh-a'] })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps rows whose keys leave the managed set, including enablement written without disabled', async () => {
    const dir = await profileFixture({
      patch: `- id: bare-enable\n  name: z\n`,
      manifest: { name: 'p', private: true, dsh: { profile: { bundles: [] } } },
    })
    try {
      await projectDesiredState(dir, { entries: [], bundles: [] })
      const patch = await readFile(join(dir, 'cordis.patch.yml'), 'utf8')
      expect(patch).toContain('bare-enable')
      const observed = await readObservedState(dir)
      expect(observed?.entries).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describePg('PostgreSQL plugin_states', () => {
  let pool: Pool
  let state: PostgresPluginState
  let organizationId: string
  let userPublicId: number
  let projectPublicId: number
  let userInternalId: string
  let projectInternalId: string

  beforeAll(async () => {
    pool = createPostgresPool(DATABASE_URL!, { max: 4 })
    await pool.query('DROP SCHEMA IF EXISTS harness CASCADE')
    await runMigrations(pool, MIGRATIONS)
    const slug = `plugin-state-${randomUUID()}`, nodeName = randomUUID()
    const org = (await pool.query<{ id: string }>(
      `INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Plugin state') RETURNING id`, [slug])).rows[0]!.id
    organizationId = org
    await pool.query('INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2)', [org, nodeName])
    const user = (await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(
      organization_id,username,display_name,home_path) VALUES($1,'owner','Owner','/tmp/owner') RETURNING id,public_id`, [org])).rows[0]!
    userInternalId = user.id
    userPublicId = Number(user.public_id)
    const project = (await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.projects(
      organization_id,name,created_by) VALUES($1,'State project',$2) RETURNING id,public_id`, [org, userInternalId])).rows[0]!
    projectInternalId = project.id
    projectPublicId = Number(project.public_id)
    const nodeId = (await pool.query<{ id: string }>(`SELECT id FROM harness.compute_nodes WHERE organization_id=$1 AND name=$2`, [org, nodeName])).rows[0]!.id
    await pool.query(`INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port) VALUES($1,$2,$3,41001)`, [org, userInternalId, nodeId])
    await pool.query(`INSERT INTO harness.instances(organization_id,project_id,assigned_node_id,port) VALUES($1,$2,$3,41002)`, [org, projectInternalId, nodeId])
    const context = await resolvePostgresRuntimeContext(pool, slug, nodeName)
    state = new PostgresPluginState(context)
  }, 60_000)

  afterAll(async () => { await pool?.end() })

  it('holds a new selection on early exit across Gateway recreation and consumes an exact retry once', async test => {
    const root = await mkdtemp(join(tmpdir(), 'guard-cold-'))
    test.onTestFinished(() => rm(root, { recursive: true, force: true }))
    const f = await createExecutionRows(pool)
    const cfg = testConfig(root, { HGW_PERFORMANCE_ENABLED: 'false' })
    const runtime = { ...f.admin, runtimeId: f.personal.runtimeId }
    const target = { kind: 'user' as const, id: runtime.id, runtimeId: runtime.runtimeId }
    const store = new PostgresPluginState(f.context)
    const inventory = new PostgresPluginInventory(f.context)
    const current = async () => (await inventory.list()).find(r => r.target.runtimeId === runtime.runtimeId)!
    const original: PluginDesiredState = { entries: [], bundles: ['base'] }
    const changed: PluginDesiredState = { entries: [{ id: 'report', disabled: false }], bundles: ['base'] }
    const home = join(cfg.usersRoot, runtime.username, 'dsh')
    await store.project(home, original)
    let launches = 0
    let loseAllocationResult = false
    const gateway = async () => {
      const ctx = new Context()
      const manager = new InstanceManager(f.instances, cfg, { instancesOutliveGateway: false, start: async input => {
        await input.beforeAllocation?.()
        launches++
        if (loseAllocationResult) throw new Error('allocation acknowledgement lost')
        return { hasExited: () => true, terminate: async () => {} }
      } })
      await ctx.plugin(pluginStartProtection(store, manager))
      test.onTestFinished(async () => { manager.beginShutdown(); await ctx.fiber.dispose() })
      manager.beforeStart = async launch => {
        const revision = await store.projection(launch.target)
        if (!revision || revision === 'current') return
        await store.project(launch.dshHome, revision.state)
        await store.markApplied(launch.target, revision.revision, launch.generation)
      }
      return { ctx, manager }
    }
    await f.instances.markStopped(target, f.personal.generation, 'shutdown')
    const first = await gateway()
    const saved = await store.set(target, changed, '0', runtime.id, { home })
    expect((await current()).diagnosis.protection?.phase).toBe('pending')
    await expect(first.manager.ensureRunning(runtime, 'explicit')).rejects.toThrow('failed to become ready')
    const held = await current()
    expect(held.diagnosis.protection).toEqual({ phase: 'paused', reason: 'process-exited' })
    expect(held.retry).toBeTruthy()
    expect(await store.observed(home)).toEqual(changed)
    await first.ctx.fiber.dispose()
    await expect(store.set(target, changed, saved.revision, runtime.id)).rejects.toMatchObject({ status: 409 })
    const { manager } = await gateway()
    await manager.generationOf(target)
    const capacity = manager.capacitySnapshot()
    const results = await Promise.allSettled([manager.ensureRunning(runtime, 'explicit'), manager.ensureRunning(runtime)])
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(launches).toBe(1)
    expect(await f.instances.generationOf(target)).toBe(held.generation)
    expect(manager.capacitySnapshot()).toEqual(capacity)
    await expect(store.set(target, changed, saved.revision, runtime.id, { home })).rejects.toMatchObject({ status: 409 })
    await store.project(home, original)
    await expect(store.set(target, changed, saved.revision, runtime.id, { home, retry: held.retry }))
      .rejects.toMatchObject({ status: 409 })
    await expect(store.set(target, original, saved.revision, runtime.id, { home, retry: held.retry }))
      .rejects.toMatchObject({ status: 409 })
    await store.project(home, changed)
    await expect(store.set(target, changed, saved.revision, f.member.id, { home, retry: held.retry })).rejects.toThrow()
    await expect(store.set({ kind: 'user', id: target.id }, changed, saved.revision, runtime.id, { home, retry: held.retry }))
      .rejects.toMatchObject({ status: 409 })
    await expect(store.set(target, changed, saved.revision, undefined, { home, retry: held.retry }))
      .rejects.toMatchObject({ status: 409 })
    const retry = () => store.set(target, changed, saved.revision, runtime.id, { home, retry: held.retry })
    expect((await Promise.allSettled([retry(), retry()])).filter(result => result.status === 'fulfilled')).toHaveLength(1)
    await expect(manager.ensureRunning(runtime, 'explicit')).rejects.toThrow('failed to become ready')
    await expect(manager.ensureRunning(runtime, 'explicit')).rejects.toThrow('Plugin changes require review')
    expect(launches).toBe(2)
    const paused = await current()
    expect(paused.retry).not.toBe(held.retry)
    await f.instances.markStopped(target, paused.generation!, 'manual')
    await expect(store.set(target, changed, paused.diagnosis.savedRevision, runtime.id, { home, retry: held.retry }))
      .rejects.toMatchObject({ status: 409 })
    await store.set(target, changed, paused.diagnosis.savedRevision, runtime.id, { home, retry: paused.retry })
    expect(await f.instances.stopReasonOf(target)).toBe('manual')
    await expect(manager.ensureRunning(runtime)).rejects.toMatchObject({ reason: 'manual' })
    expect(launches).toBe(2)
    loseAllocationResult = true
    await expect(manager.ensureRunning(runtime, 'explicit')).rejects.toThrow('allocation acknowledgement lost')
    expect((await current()).diagnosis.protection).toEqual({ phase: 'paused', reason: 'interrupted' })
    await expect(manager.ensureRunning(runtime, 'explicit')).rejects.toThrow('Plugin changes require review')
    expect(launches).toBe(3)
    const lost = await current()
    const replacement = await store.set(target, original, lost.diagnosis.savedRevision, runtime.id, { home })
    await expect(store.set(target, null, replacement.revision, runtime.id, { home })).rejects.toMatchObject({ status: 409 })
    const restored = await store.set(target, changed, replacement.revision, runtime.id, { home })
    const restoredHold = await current()
    expect(restoredHold.diagnosis.protection).toEqual({ phase: 'paused', reason: 'interrupted' })
    expect(restoredHold.retry).not.toBe(lost.retry)
    await expect(manager.ensureRunning(runtime, 'explicit')).rejects.toThrow('Plugin changes require review')
    await expect(store.set(target, changed, restored.revision, runtime.id, { home, retry: lost.retry }))
      .rejects.toMatchObject({ status: 409 })
    expect(launches).toBe(3)
    const once = await store.set(target, changed, restored.revision, runtime.id, { home, retry: restoredHold.retry })
    const unused = await store.set(target, original, once.revision, runtime.id, { home })
    await expect(store.set(target, null, unused.revision, runtime.id, { home })).rejects.toMatchObject({ status: 409 })
    await store.set(target, changed, unused.revision, runtime.id, { home })
    expect((await current()).diagnosis.protection?.phase).toBe('pending')
  }, 60_000)

  it.for(['failed', 'shutdown'] as const)('checks both managed files, preserves admission and protects late readiness on %s',
    { timeout: 30_000 }, async (stop, test) => {
    const f = await createExecutionRows(pool)
    const root = await mkdtemp(join(tmpdir(), 'guard-admission-'))
    test.onTestFinished(() => rm(root, { recursive: true, force: true }))
    const cfg = testConfig(root)
    const target = { kind: 'user' as const, id: f.admin.id, runtimeId: f.personal.runtimeId }
    const home = join(cfg.usersRoot, f.admin.username, 'dsh')
    const dir = join(home, 'profiles', 'web')
    await mkdir(dir, { recursive: true })
    await f.instances.markStopped(target, f.personal.generation, 'shutdown')
    const store = new PostgresPluginState(f.context)
    const ctx = new Context()
    const manager = new InstanceManager(f.instances, cfg, { instancesOutliveGateway: false,
      start: async () => { throw new Error('an incomplete profile must not reach the launcher') } })
    await ctx.plugin(pluginStartProtection(store, manager))
    test.onTestFinished(async () => { manager.beginShutdown(); await ctx.fiber.dispose() })
    const selection = async () => {
      const current = (await f.instances.startEligibility(target))?.selection
      if (!current || current === 'held') throw new Error('expected pending selection')
      return current
    }
    const begin = (id: PluginSelectionId) => f.instances.beginStart(target, Date.now(), Buffer.alloc(32), 'explicit',
      undefined, true, undefined, null, id)
    const desired = { entries: [{ id: 'report', disabled: false }], bundles: ['base'] }
    const saved = await store.set(target, desired, '0', target.id, { home })
    const pending = await selection()
    expect(await store.startGuard!.matches(home, pending, false)).toBe(true)
    expect(await store.startGuard!.matches(home, pending, true)).toBe(false)
    await writeFile(join(dir, 'cordis.patch.yml'), '- id: report\n  disabled: false\n')
    await expect(manager.ensureRunning({ ...f.admin, runtimeId: target.runtimeId }, 'explicit')).rejects.toThrow('Plugin files require review')
    expect((await f.instances.startEligibility(target))?.selection).toBe('held')
    expect(await readFile(join(dir, 'cordis.patch.yml'), 'utf8')).toBe('- id: report\n  disabled: false\n')
    const repaired = { ...desired, bundles: ['base', 'ui'] }
    const changed = await store.set(target, repaired, saved.revision, target.id, { home })
    await store.project(home, repaired)
    const replacement = await selection()
    expect(await store.startGuard!.matches(home, replacement, true)).toBe(true)
    await store.set(target, repaired, changed.revision, target.id, { home })
    await expect(begin(replacement.id)).rejects.toThrow()
    const next = await selection()
    const interrupted = await begin(next.id)
    await expect(f.instances.markPluginAttempt(target, interrupted, replacement.id)).rejects.toThrow()
    await expect(f.instances.markReady(target, interrupted)).rejects.toThrow()
    await f.instances.markStopped(target, interrupted, 'failed')
    expect(await selection()).toEqual(next)
    const draining = await begin(next.id)
    await f.instances.markPluginAttempt(target, draining, next.id)
    await f.instances.markStopped(target, draining, 'shutdown', 'ignore')
    expect(await selection()).toEqual(next)
    const cancelled = await begin(next.id)
    await f.instances.markPluginAttempt(target, cancelled, next.id)
    await f.instances.markStopped(target, cancelled, 'manual')
    expect(await selection()).toEqual(next)
    await expect(manager.ensureRunning({ ...f.admin, runtimeId: target.runtimeId })).rejects.toThrow()
    const generation = await begin(next.id)
    await f.instances.markPluginAttempt(target, generation, next.id)
    expect((await f.instances.startEligibility(target))?.selection).toBe('held')
    await f.instances.markReady(target, generation)
    expect((await f.instances.startEligibility(target))?.selection).toBe('held')
    await expect(f.instances.finishPluginAttempt(target, generation, replacement.id)).rejects.toThrow()
    await f.instances.finishPluginAttempt(target, generation, next.id)
    expect((await f.instances.startEligibility(target))?.selection).toBeUndefined()
    expect(await f.instances.markStopped(target, cancelled, 'failed', 'readiness-timeout')).toBe(false)
    expect(await f.instances.stateOf(target)).toBe('ready')
    await f.instances.markStopping(target, generation, stop)
    await f.instances.markStopped(target, generation, stop, 'process-exited', next)
    const held = (await new PostgresPluginInventory(f.context).list()).find(row => row.target.runtimeId === target.runtimeId)!
    expect(held.diagnosis.protection).toEqual({ phase: 'paused', reason: 'process-exited' })
    const revision = (await store.get(target)).revision
    await store.set(target, desired, revision, target.id, { home })
    const timeout = await selection()
    const timedOut = await begin(timeout.id)
    await f.instances.markPluginAttempt(target, timedOut, timeout.id)
    // A delayed readiness UPDATE may commit after the caller's deadline.
    await f.instances.markReady(target, timedOut)
    if (stop === 'shutdown') {
      await f.instances.retainPluginAttempt(target, timedOut, timeout, 'readiness-timeout')
      // A replacement Gateway sees only the database evidence during shutdown.
      await f.instances.markStopping(target, timedOut, 'shutdown')
      await f.instances.markStopped(target, timedOut, 'shutdown')
    } else await f.instances.markStopped(target, timedOut, 'failed', 'readiness-timeout')
    await expect(f.instances.finishPluginAttempt(target, timedOut, timeout.id)).rejects.toThrow()
    const row = (await new PostgresPluginInventory(f.context).list()).find(row => row.target.runtimeId === target.runtimeId)
    expect(row?.diagnosis.protection).toEqual({ phase: 'paused', reason: 'readiness-timeout' })
  })

  it.for(['callback', 'reopen', 'shutdown'] as const)('keeps the selection when the first cleanup fails and %s confirms exit', { timeout: 30_000 }, async (mode, test) => {
    const f = await createExecutionRows(pool)
    const root = await mkdtemp(join(tmpdir(), 'guard-exit-'))
    test.onTestFinished(() => rm(root, { recursive: true, force: true }))
    const cfg = testConfig(root, { HGW_PERFORMANCE_ENABLED: 'false' })
    const runtime = { ...f.admin, runtimeId: f.personal.runtimeId }
    const target = { kind: 'user' as const, id: runtime.id, runtimeId: runtime.runtimeId }
    await f.instances.markStopped(target, f.personal.generation, 'shutdown')
    const home = join(cfg.usersRoot, runtime.username, 'dsh')
    const store = new PostgresPluginState(f.context)
    const exit = Promise.withResolvers<void>()
    let exited = false
    let cleanups = 0
    let persistedAtStop: unknown
    const finish = f.instances.finishPluginAttempt.bind(f.instances)
    f.instances.finishPluginAttempt = async (...args) => {
      await finish(...args)
      exited = true
      exit.resolve()
    }
    const manager = new InstanceManager(f.instances, cfg, { instancesOutliveGateway: false, start: async input => {
      await input.beforeAllocation?.()
      const credential = JSON.parse(input.gatewayCredential) as { token: string; runtime: RuntimeReadinessIdentity }
      const server = createServer((request, response) => {
        const nonce = request.headers[RUNTIME_READINESS_NONCE_HEADER]
        if (typeof nonce !== 'string') { response.writeHead(403).end(); return }
        const proof = runtimeReadinessResponseProof(credential.token, nonce, credential.runtime)
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ version: 1, runtime: credential.runtime, proof }))
      })
      test.onTestFinished(() => { server.closeAllConnections(); server.close() })
      server.listen(input.port, '127.0.0.1')
      await once(server, 'listening')
      return { hasExited: () => exited, exited: mode === 'callback' ? exit.promise : undefined, terminate: async () => {
        if (++cleanups === 1) {
          persistedAtStop = (await f.instances.startEligibility(target))?.selection
          throw new Error('first stop could not confirm exit')
        }
        server.closeAllConnections()
        server.close()
      } }
    } })
    const ctx = new Context()
    await ctx.plugin(pluginStartProtection(store, manager))
    test.onTestFinished(async () => { manager.beginShutdown(); await ctx.fiber.dispose() })
    const state = { entries: [], bundles: ['base'] }
    await store.set(target, state, '0', runtime.id, { home })
    manager.beforeStart = async () => store.project(home, state)
    await expect(manager.ensureRunning(runtime, 'explicit')).rejects.toThrow('failed to become ready')
    if (mode === 'shutdown') {
      const report = await manager.drainForShutdown().completion
      expect(report.runtimes.find(item => item.target.runtimeId === target.runtimeId)?.state).toBe('stopped')
    }
    if (mode === 'reopen') {
      await expect(manager.ensureRunning(runtime, 'explicit')).rejects.toThrow('Plugin changes require review')
    }
    await vi.waitFor(async () => {
      expect(await f.instances.stateOf(target)).toBe('stopped')
    }, { timeout: 5000 })
    expect(persistedAtStop).toBe('held')
    expect(cleanups).toBe(2)
    const inventory = await new PostgresPluginInventory(f.context).list()
    const row = inventory.find(item => item.target.runtimeId === target.runtimeId)
    expect(row?.diagnosis.protection).toEqual({ phase: 'paused', reason: 'process-exited' })
    expect((await f.instances.warmTargets(0)).some(item => item.runtimeId === target.runtimeId)).toBe(false)
    const replacement = mode === 'shutdown' ? new InstanceManager(f.instances, cfg) : manager
    if (replacement !== manager) test.onTestFinished(() => replacement.beginShutdown())
    await expect(replacement.ensureRunning(runtime, 'explicit')).rejects.toThrow('Plugin changes require review')
  })

  it('binds a node-only committed revision to its claimed generation before projecting it', async test => {
    const f = await createExecutionRows(pool)
    const home = await mkdtemp(join(tmpdir(), 'guard-node-'))
    test.onTestFinished(() => rm(home, { recursive: true, force: true }))
    const { organizationId, nodeId } = f.context
    const target = await transaction(pool, async client => {
      const row = (await client.query<{ id: string; public_id: string }>(
        'INSERT INTO harness.projects(organization_id,name,created_by,owner_user_id) VALUES($1,$2,$3,$3) RETURNING id,public_id',
        [organizationId, randomUUID(), f.admin.uuid])).rows[0]!
      await client.query('INSERT INTO harness.project_mounts(organization_id,project_id,node_id,local_path,canonical_path) VALUES($1,$2,$3,$4,$4)',
        [organizationId, row.id, nodeId, home])
      const runtimeId = (await client.query<{ runtime_id: RuntimeId }>(
        'INSERT INTO harness.instances(organization_id,project_id,assigned_node_id,port) VALUES($1,$2,$3,47122) RETURNING runtime_id',
        [organizationId, row.id, nodeId])).rows[0]!.runtime_id
      const volume = randomUUID()
      await client.query("INSERT INTO harness.node_content_volumes VALUES($1,$2,$3,'123456789',555)", [organizationId, nodeId, volume])
      await client.query('INSERT INTO harness.project_content_placement(organization_id,project_id,node_id,runtime_id,volume_id,writer_epoch) VALUES($1,$2,$3,$4,$5,1)',
        [organizationId, row.id, nodeId, runtimeId, volume])
      return { kind: 'project' as const, id: Number(row.public_id), runtimeId, projectId: row.id }
    })
    const desired = { entries: [{ id: 'memory', disabled: true }], bundles: [] }
    const nodeDatabase = await provisionPostgresTestDatabase(baseDatabaseUrl!)
    const nodePool = createPostgresPool(nodeDatabase.url, { max: 1 })
    test.onTestFinished(async () => { await nodePool.end(); await nodeDatabase.drop() })
    await nodePool.query(`CREATE SCHEMA node_content;
      CREATE TABLE node_content.plugin_states(organization_id uuid, project_id uuid, runtime_id uuid,
        entries jsonb, bundles jsonb, revision bigint, PRIMARY KEY (organization_id, runtime_id))`)
    await nodePool.query('INSERT INTO node_content.plugin_states VALUES ($1,$2,$3,$4,$5,7)',
      [organizationId, target.projectId, target.runtimeId, JSON.stringify(desired.entries), JSON.stringify(desired.bundles)])
    const store = new PostgresPluginState(f.context, {
      read: async (binding, work) => {
        expect(binding.runtimeId).toBe(target.runtimeId)
        return transaction(nodePool, work)
      },
      readVolume: async () => { throw new Error('unexpected volume read') },
      write: async () => { throw new Error('a launch cannot change the node selection') },
    })
    const ctx = new Context()
    const manager = new InstanceManager(f.instances, testConfig(home))
    await ctx.plugin(pluginStartProtection(store, manager))
    test.onTestFinished(async () => { manager.beginShutdown(); await ctx.fiber.dispose() })
    const projection = await store.projection(target)
    if (!projection || projection === 'current') throw new Error('expected pending projection')
    expect((await f.instances.startEligibility(target))?.selection).toBeUndefined()
    const bind = (generation: number, version = projection) =>
      store.bindNodeProjection(target, generation, home, version, undefined)
    await expect(bind(await f.instances.generationOf(target))).rejects.toMatchObject({ status: 409 })
    const generation = await f.instances.beginStart(target, Date.now(), Buffer.alloc(32))
    await expect(bind(generation - 1)).rejects.toMatchObject({ status: 409 })
    await expect(bind(generation, { ...projection, revision: '6' })).rejects.toMatchObject({ status: 409 })
    const pending = await bind(generation)
    if (pending === 'held') throw new Error('expected a new candidate')
    expect(pending).toMatchObject({ phase: 'pending', revision: '7' })
    await expect(bind(generation)).rejects.toMatchObject({ status: 409 })
    expect(await store.bindNodeProjection(target, generation, home, projection, pending)).toEqual(pending)
    expect(await store.bindNodeProjection(target, generation, home, { ...projection, revision: '8' }, pending)).toBe('held')
    expect(await store.bindNodeProjection(target, generation, home,
      { ...projection, state: { ...desired, bundles: ['different'] } }, pending)).toBe('held')
    await store.project(home, desired)
    await f.instances.markPluginAttempt(target, generation, pending.id)
    await f.instances.markStopped(target, generation, 'failed')
    expect((await f.instances.startEligibility(target))?.selection).toBe('held')
    await expect(bind(generation)).rejects.toMatchObject({ status: 409 })
  }, 30_000)

  it('records a live switch under its own generation and keeps a failed hot change out of the next start', async test => {
    let store!: PostgresPluginState
    const f = await createExecutionFixture(pool, { steward: context => ({ pluginState: store = new PostgresPluginState(context) }) })
    test.onTestFinished(f.dispose)
    const root = await mkdtemp(join(tmpdir(), 'guard-hot-'))
    test.onTestFinished(() => rm(root, { recursive: true, force: true }))
    const manager = new InstanceManager(f.instances, testConfig(root), { instancesOutliveGateway: false,
      start: async () => { throw new Error('unexpected launch') } })
    const ctx = new Context()
    await ctx.plugin(pluginStartProtection(store, manager))
    test.onTestFinished(async () => { manager.beginShutdown(); await ctx.fiber.dispose() })
    const target = { kind: 'project' as const, id: f.other.id, runtimeId: f.other.runtimeId }
    const send = async (selection: object) => {
      const result = await f.call('/internal/runtime/plugin-state', { selection }, undefined, f.other)
      if (result.status === 200) expect(result.body).toEqual({ recorded: true })
      return result.status
    }
    const state = { entries: [], bundles: ['base'] }
    const first = randomUUID()
    expect(await send({ step: 'begin', id: first, state, extra: true })).toBe(400)
    expect((await f.call('/internal/runtime/plugin-state', {
      selection: { step: 'begin', id: first, state }, state, baseRevision: '0',
    }, undefined, f.other)).status).toBe(400)
    await expect(store.observeSelection({
      target, generation: f.other.generation - 1, organizationId: f.organizationId, projectInternalId: f.other.uuid,
    }, { step: 'begin', id: first, state })).rejects.toMatchObject({ status: 409 })
    expect(await send({ step: 'begin', id: first, state })).toBe(200)
    expect((await f.instances.startEligibility(target))?.selection).toBe('held')
    expect((await f.instances.startEligibility(f.project))?.selection).toBeUndefined()
    const foreign = new PostgresPluginState({ ...f.context, nodeId: randomUUID() })
    foreign.startGuard = store.startGuard
    await expect(foreign.set(target, state, '0', f.admin.id)).rejects.toMatchObject({ status: 404 })
    expect(await send({ step: 'finish', id: first, state, outcome: 'failed' })).toBe(200)
    expect((await f.instances.startEligibility(target))?.selection).toBeUndefined()
    const next = randomUUID()
    expect(await send({ step: 'begin', id: next, state })).toBe(200)
    expect(await send({ step: 'finish', id: first, state, outcome: 'applied' })).toBe(409)
    expect(await send({ step: 'finish', id: next, state: { entries: [], bundles: ['base', 'broken'] }, outcome: 'failed' })).toBe(200)
    expect((await f.instances.startEligibility(target))?.selection).toBe('held')
    expect(await f.instances.stateOf(target)).toBe('ready')
    expect(await f.instances.stateOf(f.project)).toBe('ready')
    expect(await f.instances.stateOf(f.personal)).toBe('ready')
    expect(await send({ step: 'begin', id: randomUUID(), state })).toBe(409)
    expect(await send({ step: 'begin', id: next, state: { entries: [], bundles: ['base', 'broken'] } })).toBe(409)
    const repair = randomUUID()
    expect(await send({ step: 'begin', id: repair, state: { entries: [], bundles: ['base', 'broken'] } })).toBe(200)
    expect(await send({ step: 'finish', id: repair, state, outcome: 'applied' })).toBe(200)
    expect((await f.instances.startEligibility(target))?.selection).toMatchObject({ phase: 'pending', id: repair })
    const publish = await f.call('/internal/runtime/plugin-state', { state, baseRevision: '0' }, undefined, f.other)
    expect(publish.status).toBe(200)
    expect((await f.instances.startEligibility(target))?.selection).toMatchObject({ phase: 'pending', revision: publish.body.revision })
    await store.project(root, state)
    const replacement = { entries: [], bundles: ['new'] }
    const updated = await store.set(target, replacement, publish.body.revision, f.admin.id, { home: root })
    const reverting = randomUUID()
    expect(await send({ step: 'begin', id: reverting, state, replacing: publish.body.revision })).toBe(409)
    expect(await send({ step: 'begin', id: reverting, state, replacing: updated.revision })).toBe(200)
    expect(await send({ step: 'finish', id: reverting, state: replacement, outcome: 'failed' })).toBe(200)
    const row = (await new PostgresPluginInventory(f.context).list()).find(row => row.target.runtimeId === target.runtimeId)
    expect(row?.diagnosis.protection).toEqual({ phase: 'paused', reason: 'failed' })
    const correction = randomUUID()
    expect(await send({ step: 'begin', id: correction, state: replacement })).toBe(200)
    expect(await send({ step: 'finish', id: correction, state, outcome: 'applied' })).toBe(200)
    const unresolved = randomUUID()
    expect(await send({ step: 'begin', id: unresolved, state })).toBe(200)
    await f.instances.markStopped(target, f.other.generation, 'manual')
    expect((await f.instances.startEligibility(target))?.selection).toBe('held')
    await expect(store.observeSelection({
      target, generation: f.other.generation, organizationId: f.organizationId, projectInternalId: f.other.uuid,
    }, { step: 'finish', id: unresolved, state, outcome: 'applied' })).rejects.toMatchObject({ status: 409 })
  }, 30_000)

  const desired: PluginDesiredState = {
    entries: [{ id: 'row-one', name: '@deepseek-ai/dsh-web', disabled: false }],
    bundles: ['@deepseek-ai/dsh-base'],
  }

  it('reads the revision-zero default, writes, updates under CAS, and clears', async () => {
    const owner = { kind: 'user' as const, id: userPublicId }
    expect(await state.get(owner)).toEqual({ revision: '0', state: null })
    const first = await state.set(owner, desired, '0')
    expect(first.revision).toBe('1')
    expect(first.state).toEqual(desired)
    await expect(state.set(owner, desired, '0')).rejects.toMatchObject({ status: 409 })
    const second = await state.set(owner, { entries: [], bundles: ['x'] }, '1')
    expect(second.revision).toBe('2')
    expect((await state.get(owner)).state).toEqual({ entries: [], bundles: ['x'] })
    expect((await state.set(owner, null, '2')).state).toBeNull()
    expect(await state.get(owner)).toEqual({ revision: '0', state: null })
    await expect(state.get({ kind: 'user', id: 999999 })).rejects.toMatchObject({ status: 404 })
    await expect(state.set(owner, desired, 'not-a-revision')).rejects.toMatchObject({ status: 400 })
  })

  it('publishes the runtime composition, reports conflicts, and marks the generation applied', async () => {
    const owner = { kind: 'user' as const, id: userPublicId }
    const subject = { organizationId, target: owner, generation: 1, userInternalId }
    const saved = await state.set(owner, desired, '0')
    const revision = String(BigInt(saved.revision) + 1n)
    const publish = await state.publishForSubject(subject, desired, saved.revision)
    expect(publish).toEqual({ status: 'applied', revision })
    const applied = await pool.query<{ applied: string }>(
      `SELECT applied_policy_revision::text AS applied FROM harness.instances WHERE organization_id=$1 AND user_id=$2`,
      [organizationId, userInternalId])
    expect(applied.rows[0]?.applied).toBe(revision)
    const conflict = await state.publishForSubject(subject, { entries: [], bundles: [] }, saved.revision)
    expect(conflict.status).toBe('conflict')
    if (conflict.status === 'conflict') expect(conflict.current).toEqual({ revision, state: desired })
    expect(await state.readForSubject({ organizationId, userInternalId })).toEqual({ revision, state: desired, appliedRevision: revision })
  })

  it('projects only revisions newer than the instance applied marker', async () => {
    const owner = { kind: 'project' as const, id: projectPublicId }
    expect(await state.projection(owner)).toBeNull()
    await state.set(owner, desired, '0')
    const pending = await state.projection(owner)
    expect(pending).not.toBe('current')
    if (pending === null || pending === 'current') throw new Error('expected a pending projection')
    expect(pending.state).toEqual(desired)
    await expect(state.markApplied(owner, pending.revision, 0)).rejects.toMatchObject({ status: 409 })
    expect(await state.applied(owner)).toBe('0')
    await state.markApplied(owner, pending.revision, 1)
    expect(await state.projection(owner)).toBe('current')
    expect(await state.applied(owner)).toBe(pending.revision)
    await state.set(owner, { entries: [], bundles: ['next'] }, pending.revision)
    const next = await state.projection(owner)
    if (next === null || next === 'current') throw new Error('expected the newer revision to project')
    expect(next.state).toEqual({ entries: [], bundles: ['next'] })
  })

  it.each(['user', 'project'] as const)('projects a fresh %s composition after clearing an applied revision', async (kind) => {
    const owner = kind === 'user' ? { kind, id: userPublicId } : { kind, id: projectPublicId }
    const subject = { organizationId, target: owner, generation: 1,
      ...kind === 'user' ? { userInternalId } : { projectInternalId } }
    const initial = await state.get(owner)
    const saved = await state.set(owner, desired, initial.revision)
    await state.markApplied(owner, saved.revision, 1)
    await state.set(owner, null, saved.revision)
    expect(await state.projection(owner)).toBeNull()
    const changed = { entries: [], bundles: ['replacement'] }
    const next = await state.set(owner, changed, '0')
    const pending = await state.projection(owner)
    expect(pending).toEqual(next)
    expect(BigInt(next.revision)).toBeGreaterThan(BigInt(saved.revision))
    expect(await state.publishForSubject(subject, desired, saved.revision)).toEqual({ status: 'conflict', current: next })
    await state.markApplied(owner, next.revision, 1)
    expect(await state.projection(owner)).toBe('current')
    await state.set(owner, null, next.revision)
    const published = await state.publishForSubject(subject, desired, '0')
    expect(published.status).toBe('applied')
    expect(BigInt(await state.applied(owner))).toBeGreaterThan(BigInt(next.revision))
    expect(await state.projection(owner)).toBe('current')
  })

  it.each(['current', 'legacy'])('keeps a replacement pending after a late %s projection', async (mode) => {
    const owner = { kind: 'user' as const, id: userPublicId }
    const pending = await state.set(owner, desired, (await state.get(owner)).revision)
    if (mode === 'legacy') {
      await pool.query('UPDATE harness.instances SET policy_revision=0 WHERE organization_id=$1 AND user_id=$2',
        [organizationId, userInternalId])
    }
    await state.set(owner, null, pending.revision)
    const replacement = await state.set(owner, { entries: [], bundles: ['new'] }, '0')
    await state.markApplied(owner, pending.revision, 1)
    expect(await state.projection(owner)).toEqual(replacement)
    expect(BigInt(replacement.revision)).toBeGreaterThan(BigInt(pending.revision))
    await expect(state.set(owner, desired, pending.revision)).rejects.toMatchObject({ status: 409 })
  })

  it('keeps retired Runtime configuration separate and refuses a mismatched live publisher', async () => {
    const row = (await pool.query<{ runtime_id: RuntimeId; assigned_node_id: string }>(
      'SELECT runtime_id,assigned_node_id FROM harness.instances WHERE organization_id=$1 AND user_id=$2',
      [organizationId, userInternalId])).rows[0]!
    const retired = randomUUID() as RuntimeId
    await pool.query(`INSERT INTO harness.runtime_environments(id,organization_id,owner_kind,owner_id,node_id,retired_at)
      VALUES($1,$2,'user',$3,$4,clock_timestamp())`, [retired, organizationId, userInternalId, row.assigned_node_id])
    await pool.query(`INSERT INTO harness.plugin_states(organization_id,user_id,runtime_id,revision,entries,bundles)
      VALUES($1,$2,$3,1,'[]','["retired-only"]')`, [organizationId, userInternalId, retired])
    const target = { kind: 'user' as const, id: userPublicId, runtimeId: row.runtime_id }
    const before = await state.get(target)
    await state.set(target, { entries: [], bundles: ['current-only'] }, before.revision)
    const wrong = { ...target, runtimeId: retired }
    await expect(state.get(wrong)).rejects.toMatchObject({ status: 404 })
    await expect(state.publishForSubject({ organizationId, target: wrong, generation: 1, userInternalId }, desired, '1'))
      .rejects.toMatchObject({ status: 409 })
    expect((await state.readForSubject({ organizationId, target, userInternalId })).state?.bundles).toEqual(['current-only'])
    expect((await pool.query('SELECT bundles FROM harness.plugin_states WHERE runtime_id=$1', [retired])).rows)
      .toEqual([{ bundles: ['retired-only'] }])
  })

  it('lists saved central compositions with numeric owner ids and generations', async () => {
    const owner = { kind: 'user' as const, id: userPublicId }
    const current = await state.get(owner)
    await state.set(owner, desired, current.revision)
    const rows = await state.list()
    const match = rows.find(row => row.target.kind === 'user' && row.target.id === userPublicId)
    expect(match).toBeDefined()
    expect(typeof match?.target.id).toBe('number')
    expect(match?.target.id).toBe(userPublicId)
    expect(typeof match?.generation).toBe('number')
    expect(match?.generation).toBe(1)
  })

  it('materializes the projected state into the profile files under dshHome', async () => {
    const home = await mkdtemp(join(tmpdir(), 'hgw-plugin-state-home-'))
    try {
      const owner = { kind: 'user' as const, id: userPublicId }
      await state.project(home, desired)
      const observed = await state.observed(home)
      expect(observed).toEqual(desired)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})
