import { postgresTestDatabaseUrl, provisionPostgresTestDatabase } from './postgres-test-database.mjs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import type { RuntimeId } from '../src/runtime-catalog.ts'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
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
