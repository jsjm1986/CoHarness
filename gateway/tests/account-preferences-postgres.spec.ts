/** Account preferences retain current organization/account eligibility through transactional work. @module */
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RuntimeId } from '../src/runtime-catalog.ts'
import type { UserRow } from '../src/auth.ts'
import { PostgresWorkspaceCatalog } from '../src/workspace-catalog.ts'
import { PostgresAccountPreferencesService } from '../src/postgres/account-preferences-service.ts'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
import { resolvePostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'
import { removeFixtureOrganization } from './postgres-fixture-cleanup.ts'
import { testConfig } from './test-config.ts'

const databaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const describePg = databaseUrl === undefined ? describe.skip : describe

describePg('PostgreSQL account preference authority', () => {
  let pool: Pool
  beforeAll(async () => {
    pool = createPostgresPool(databaseUrl!, { max: 4 })
    await runMigrations(pool, process.env.DSH_AUDIT_ACCOUNT_MIGRATIONS ?? resolve(import.meta.dirname, '../deploy/postgres/migrations'))
  })
  afterAll(async () => { await pool?.end() })

  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'account-preference-authority-')), slug = `account-preference-${randomUUID()}`
    let organizationId: string | undefined
    const close = async () => {
      try {
        if (organizationId !== undefined) await removeFixtureOrganization(pool, organizationId)
      } finally { await rm(root, { recursive: true, force: true }) }
    }
    try {
      organizationId = (await pool.query<{ id: string }>("INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Account preference') RETURNING id", [slug])).rows[0]!.id
      await pool.query("INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'local')", [organizationId])
      const context = await resolvePostgresRuntimeContext(pool, slug, 'local'), cfg = testConfig(root)
      const row = (await pool.query<{ id: string; public_id: string }>("INSERT INTO harness.users(organization_id,username,display_name,home_path) VALUES($1,'member','Member',$2) RETURNING id,public_id", [organizationId, root])).rows[0]!
      await pool.query("INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'member')", [organizationId, row.id])
      const user: UserRow = { id: Number(row.public_id), username: 'member', displayName: 'Member', homePath: root, role: 'user', status: 'active', mustChangePassword: false, autoReviewEligible: false }
      const state = () => pool.query('SELECT to_jsonb(p) record FROM harness.user_preferences p WHERE organization_id=$1', [organizationId]).then(result => result.rows)
      return { root, cfg, context, user, internal: row.id, state, close }
    } catch (error) {
      try { await close() } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Account preference setup and cleanup failed') }
      throw error
    }
  }

  it('removes one account fixture while retaining a peer organization and its user', async () => {
    const peer = await fixture()
    try {
      const owned = await fixture()
      await owned.close()
      const remaining = await pool.query(`SELECT o.id, u.id AS member
        FROM harness.organizations o LEFT JOIN harness.users u ON u.organization_id=o.id
        WHERE o.id IN ($1, $2)`, [owned.context.organizationId, peer.context.organizationId])
      expect(remaining.rows).toEqual([{ id: peer.context.organizationId, member: peer.internal }])
    } finally { await peer.close() }
  })

  it('distinguishes workspace membership inside a single shared project Runtime', async () => {
    const f = await fixture(), { organizationId: org, nodeId } = f.context
    try {
      const row = (await pool.query<{ id: string }>(
        "INSERT INTO harness.projects(organization_id,name) VALUES($1,'groups') RETURNING id", [org])).rows[0]!
      const project = randomUUID() as RuntimeId
      await pool.query(`INSERT INTO harness.runtime_environments(id,organization_id,owner_kind,owner_id,node_id)
        VALUES ($1,$2,'project',$3,$4)`, [project, org, row.id, nodeId])
      const catalog = new PostgresWorkspaceCatalog(f.context)
      const items = [{ workspaceId: 'frontend', sessionIds: ['a', 'b', 'ambiguous'] },
        { workspaceId: 'backend', sessionIds: ['c', 'ambiguous'] }]
      await pool.query(`INSERT INTO harness.runtime_workspace_catalog(organization_id,runtime_id,generation,revision,items)
        VALUES($1,$2,1,1,$3)`, [org, project, JSON.stringify(items)])
      const candidates = ['b', 'c', 'ungrouped', 'ambiguous']
      expect(await catalog.projectThreadPeers(project, 'a', candidates)).toEqual(new Set(['b']))
      expect(await catalog.projectThreadPeers(project, 'other', candidates)).toEqual(new Set(['ungrouped']))
      expect(await catalog.projectThreadPeers(project, 'ambiguous', candidates)).toEqual(new Set())
    } finally { await f.close() }
  })

  it('keeps Runtime overrides separate and enforces manager-only project ceilings without granting consent', async () => {
    const f = await fixture(), store = new PostgresAccountPreferencesService(f.context, f.cfg)
    const { organizationId: org, nodeId } = f.context
    try {
      const row = (await pool.query<{ id: string; public_id: string }>(
        "INSERT INTO harness.projects(organization_id,name) VALUES($1,'policy') RETURNING id,public_id", [org])).rows[0]!
      const project = randomUUID() as RuntimeId, personal = randomUUID() as RuntimeId
      await pool.query(`INSERT INTO harness.runtime_environments(id,organization_id,owner_kind,owner_id,node_id)
        VALUES ($1,$2,'project',$3,$4),($5,$2,'user',$6,$4)`, [project, org, row.id, nodeId, personal, f.internal])
      const target = { kind: 'project' as const, id: Number(row.public_id), runtimeId: project }
      const restarted = new PostgresAccountPreferencesService(f.context, f.cfg)
      const ask = (generation: number) => restarted.threadReview(project, generation, '1'.repeat(64), '2'.repeat(64), 'reserve')
      expect((await Promise.all([ask(1), ask(1)])).sort()).toEqual([false, true])
      expect(await ask(2)).toBe(false)
      expect(await store.threadReview(project, 2, '1'.repeat(64), '2'.repeat(64), 'match')).toBe(false)
      expect(await store.threadReview(project, 1, '1'.repeat(64), '2'.repeat(64), 'match')).toBe(true)
      const read = async (id: RuntimeId) => (await store.threadMessagePolicies([f.user.id], id)).get(f.user.id)!
      const limit = (value: number | null) => store.setThreadMessageSettings(f.user, target, {
        action: 'configure', scope: 'project', runtimeId: project, field: 'maxRounds', value,
      })
      expect((await read(project)).canManage).toBe(false)
      await expect(limit(2)).rejects.toMatchObject({ code: 'forbidden' })
      await store.setThreadMessageSettings(f.user, target, { action: 'configure', field: 'maxRounds', value: 5 })
      await store.setThreadMessageSettings(f.user, target, {
        action: 'configure', scope: 'runtime', runtimeId: project, field: 'maxRounds', value: 8,
      })
      expect((await read(personal)).settings.maxRounds).toBe(5)
      expect((await read(project)).settings.maxRounds).toBe(8)
      await pool.query("UPDATE harness.memberships SET role='admin' WHERE user_id=$1", [f.internal])
      await expect(limit(2)).rejects.toMatchObject({ code: 'forbidden' })
      await pool.query("INSERT INTO harness.password_credentials(user_id,password_hash,must_change_password) VALUES ($1,'fixture',false)", [f.internal])
      await limit(2)
      await store.setThreadMessageSettings(f.user, target, {
        action: 'configure', scope: 'project', runtimeId: project, field: 'allowExtension', value: false,
      })
      expect(await read(project)).toMatchObject({ account: { maxRounds: 5 }, runtime: { maxRounds: 8 }, canManage: true,
        settings: { maxRounds: 2, allowExtension: false, crossWorkspace: false, crossProject: false }, project: { maxRounds: 2 } })
      await store.setThreadMessageSettings(f.user, target, { action: 'configure', field: 'crossWorkspace', value: true })
      await store.setThreadMessageSettings(f.user, target, {
        action: 'configure', scope: 'runtime', runtimeId: project, field: 'crossProject', value: true,
      })
      await store.setThreadMessageSettings(f.user, target, {
        action: 'configure', scope: 'project', runtimeId: project, field: 'crossWorkspace', value: false,
      })
      expect((await read(project)).settings).toMatchObject({ crossWorkspace: false, crossProject: true, collaborators: false })
      expect((await read(personal)).settings).toMatchObject({ crossWorkspace: true, crossProject: false, collaborators: false })
      await store.setThreadMessageSettings(f.user, target, {
        action: 'configure', scope: 'project', runtimeId: project, field: 'crossWorkspace', value: null,
      })
      expect((await read(project)).settings).toMatchObject({ crossWorkspace: true, crossProject: true, collaborators: false })
      await limit(null)
      expect((await read(project)).settings.maxRounds).toBe(8)
      await store.setThreadMessageSettings(f.user, target, {
        action: 'configure', scope: 'runtime', runtimeId: project, field: 'maxRounds', value: null,
      })
      expect((await read(project)).settings).toMatchObject({ maxRounds: 5, allowExtension: false })
      expect((await read(personal)).settings.allowExtension).toBe(true)
      await pool.query("UPDATE harness.memberships SET role='member' WHERE user_id=$1", [f.internal])
      await expect(limit(null)).rejects.toMatchObject({ code: 'forbidden' })
    } finally { await f.close() }
  })

  it('reads eligible thread message defaults without writes and imports display settings on first change', async () => {
    const f = await fixture(), store = new PostgresAccountPreferencesService(f.context, f.cfg)
    try {
      const directory = join(f.cfg.usersRoot, f.user.username, 'dsh')
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'settings.yaml'), 'ui-settings:\n  enabled: false\n')
      const target = { kind: 'user' as const, id: f.user.id }
      const read = async () => (await store.threadMessagePolicies([f.user.id, f.user.id + 1], null)).get(f.user.id)?.settings
      const defaults = { enabled: true, crossWorkspace: false, crossProject: false, collaborators: false, maxRounds: 3, allowExtension: true }
      expect(await read()).toEqual(defaults)
      expect(await f.state()).toEqual([])
      const settings = { ...defaults, enabled: false, crossProject: true, collaborators: true }
      await Promise.all([
        store.setThreadMessageSettings(f.user, target, { action: 'configure', field: 'enabled', value: false }),
        store.setThreadMessageSettings(f.user, target, { action: 'configure', field: 'collaborators', value: true }),
      ])
      const edit = () => store.setThreadMessageSettings(f.user, target, { action: 'configure', field: 'crossProject', value: true })
      await edit()
      expect(await read()).toEqual(settings)
      expect(await f.state()).toMatchObject([{ record: { coding_view_enabled: false, coding_view_migrated_at: expect.any(String) } }])
      await store.mutate(f.user, { namespace: 'ui-settings', field: 'enabled', operation: 'set', value: true })
      expect(await read()).toEqual(settings)
      await pool.query("UPDATE harness.memberships SET status='disabled' WHERE user_id=$1", [f.internal])
      expect(await read()).toBeUndefined()
      await expect(edit()).rejects.toMatchObject({ code: 'forbidden' })
    } finally { await f.close() }
  })

  for (const operation of ['describe', 'mutate'] as const) {
    it.each(['disabled-account', 'deleted-account', 'disabled-membership', 'missing-membership', 'disabled-organization', 'current'] as const)(`${operation} checks current authority after checkout: %s`, async change => {
      const f = await fixture(), reader = createPostgresPool(databaseUrl!, { max: 1 })
      const service = new PostgresAccountPreferencesService({ ...f.context, pool: reader }, f.cfg)
      const held = await reader.connect()
      let pending: Promise<unknown> | undefined, released = false
      try {
        pending = (operation === 'describe' ? service.describe(f.user) : service.mutate(f.user, { namespace: 'ui-theme', field: 'preference', operation: 'set', value: 'dark' })).catch((error: unknown) => error)
        await expect.poll(() => reader.waitingCount).toBe(1)
        if (change === 'disabled-account') await pool.query("UPDATE harness.users SET status='disabled' WHERE id=$1", [f.internal])
        else if (change === 'deleted-account') await pool.query('UPDATE harness.users SET deleted_at=now() WHERE id=$1', [f.internal])
        else if (change === 'disabled-membership') await pool.query("UPDATE harness.memberships SET status='disabled' WHERE user_id=$1", [f.internal])
        else if (change === 'missing-membership') await pool.query('DELETE FROM harness.memberships WHERE user_id=$1', [f.internal])
        else if (change === 'disabled-organization') await pool.query("UPDATE harness.organizations SET status='disabled' WHERE id=$1", [f.context.organizationId])
        held.release(); released = true
        const result = await pending
        if (change === 'current') { expect(result).toMatchObject({ revision: operation === 'describe' ? 0 : 1 }); expect(await f.state()).toHaveLength(1) }
        else { expect(result).toMatchObject({ code: 'forbidden' }); expect(await f.state()).toEqual([]) }
      } finally {
        if (!released) held.release()
        await pending; await reader.end(); await f.close()
      }
    })
  }

  it.skipIf(process.platform === 'win32')('does not initialize preferences after a POSIX legacy read failure, and retries the repaired source', async () => {
    const f = await fixture(), service = new PostgresAccountPreferencesService(f.context, f.cfg)
    const directory = join(f.cfg.usersRoot, f.user.username, 'dsh'), file = join(directory, 'settings.yaml')
    try {
      await mkdir(directory, { recursive: true }); await symlink('settings.yaml', file)
      await expect(service.describe(f.user)).rejects.toMatchObject({ code: 'account-preferences-unavailable' })
      expect(await f.state()).toEqual([])
      await rm(file); await writeFile(file, 'ui-theme:\n  preference: dark\n')
      expect(await service.describe(f.user)).toMatchObject({ revision: 1, migrated: true, values: { 'ui-theme': { preference: 'dark' } } })
    } finally { await f.close() }
  })

  it.each(['describe', 'mutate'] as const)('retains the accepted account until %s commits after a preference-row wait', async operation => {
    const f = await fixture(), readerName = `preference-reader-${randomUUID()}`, revokeName = `preference-revoke-${randomUUID()}`
    const reader = createPostgresPool(databaseUrl!, { max: 1, application_name: readerName })
    const revoker = createPostgresPool(databaseUrl!, { max: 1, application_name: revokeName })
    const service = new PostgresAccountPreferencesService({ ...f.context, pool: reader }, f.cfg), blocker = await pool.connect()
    let pending: Promise<unknown> | undefined, revoked: Promise<unknown> | undefined, revokeSettled = false
    try {
      await pool.query('INSERT INTO harness.user_preferences(organization_id,user_id) VALUES($1,$2)', [f.context.organizationId, f.internal])
      await blocker.query('BEGIN')
      await blocker.query('SELECT user_id FROM harness.user_preferences WHERE user_id=$1 FOR UPDATE', [f.internal])
      pending = (operation === 'describe' ? service.describe(f.user) : service.mutate(f.user, { namespace: 'ui-theme', field: 'preference', operation: 'set', value: 'dark' })).catch((error: unknown) => error)
      await expect.poll(async () => (await pool.query<{ waiting: boolean }>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock') waiting", [readerName])).rows[0]!.waiting).toBe(true)
      revoked = revoker.query("UPDATE harness.users SET status='disabled' WHERE id=$1", [f.internal]).then(value => { revokeSettled = true; return value }, (error: unknown) => { revokeSettled = true; return error })
      await expect.poll(async () => revokeSettled || (await pool.query<{ blocked: boolean }>(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity r JOIN pg_stat_activity p ON p.application_name=$1
        WHERE r.application_name=$2 AND p.pid=ANY(pg_blocking_pids(r.pid))) blocked`, [readerName, revokeName])).rows[0]!.blocked).toBe(true)
      expect(revokeSettled).toBe(false)
      await blocker.query('COMMIT')
      expect(await pending).toMatchObject({ revision: operation === 'describe' ? 0 : 1 })
      expect(await revoked).not.toBeInstanceOf(Error)
      expect((await pool.query('SELECT status FROM harness.users WHERE id=$1', [f.internal])).rows[0]?.status).toBe('disabled')
    } finally {
      try { await blocker.query('ROLLBACK') } finally { blocker.release() }
      await Promise.all([pending, revoked]); await reader.end(); await revoker.end(); await f.close()
    }
  })

  it('keeps independent account data and fences concurrent first writes with the same revision', async () => {
    const f = await fixture(), other = await fixture(), service = new PostgresAccountPreferencesService(f.context, f.cfg)
    try {
      await expect(service.describe(other.user)).rejects.toMatchObject({ code: 'forbidden' })
      const changes = await Promise.allSettled(['dark', 'light'].map(value => service.mutate(f.user, { namespace: 'ui-theme', field: 'preference', operation: 'set', value, expectedRevision: 0 })))
      expect(changes.filter(row => row.status === 'fulfilled')).toHaveLength(1)
      expect(changes.filter(row => row.status === 'rejected').map(row => row.reason)).toEqual([expect.objectContaining({ code: 'account-preferences-conflict' })])
      expect(await service.describe(f.user)).toMatchObject({ revision: 1 })
      expect(await other.state()).toEqual([])
    } finally { await f.close(); await other.close() }
  })

  it.each(['missing', 'malformed'] as const)('initializes defaults for an intentionally %s legacy document', async kind => {
    const f = await fixture(), service = new PostgresAccountPreferencesService(f.context, f.cfg)
    try {
      if (kind === 'malformed') {
        const directory = join(f.cfg.usersRoot, f.user.username, 'dsh')
        await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'settings.yaml'), 'ui-theme: [broken')
      }
      expect(await service.describe(f.user)).toMatchObject({ revision: 0, migrated: false, values: { 'ui-theme': { preference: 'system' } } })
    } finally { await f.close() }
  })

  const fontCases = [
    ['fontSize', 18, 14], ['codeFontSize', 15, 11], ['terminalFontSize', 16, 13],
    ['textFontFamily', '"Noto Sans", sans-serif', ''], ['codeFontFamily', '"Fira Code", monospace', ''],
    ['terminalFontFamily', '"JetBrains Mono", monospace', ''],
  ] as const

  it('omits malformed legacy font values while committing default account fonts once', async () => {
    const f = await fixture(), service = new PostgresAccountPreferencesService(f.context, f.cfg)
    const directory = join(f.cfg.usersRoot, f.user.username, 'dsh')
    try {
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'settings.yaml'), 'ui-theme:\n  fontSize: 23\n  codeFontSize: 10.5\n  terminalFontSize: "18"\n  textFontFamily: false\n  codeFontFamily: []\n  terminalFontFamily: null\n')
      expect(await service.describe(f.user)).toMatchObject({ revision: 0, migrated: false,
        values: { 'ui-theme': { fontSize: 14, codeFontSize: 11, terminalFontSize: 13, textFontFamily: '', codeFontFamily: '', terminalFontFamily: '' } }, overrides: { 'ui-theme': {} } })
      expect((await f.state())[0].record.theme_fonts_migrated_at).not.toBeNull()
    } finally { await f.close() }
  })

  it.each(fontCases)('persists and resets %s across service instances without sharing another account', async (field, value, fallback) => {
    const f = await fixture(), service = new PostgresAccountPreferencesService(f.context, f.cfg)
    try {
      const second = (await pool.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(organization_id,username,display_name,home_path)
        VALUES($1,'second','Second',$2) RETURNING id,public_id`, [f.context.organizationId, join(f.root, 'second')])).rows[0]!
      await pool.query("INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'member')", [f.context.organizationId, second.id])
      const other = { ...f.user, id: Number(second.public_id), username: 'second' }
      const set = await service.mutate(f.user, { namespace: 'ui-theme', field, operation: 'set', value, expectedRevision: 0 })
      expect(set).toMatchObject({ revision: 1, values: { 'ui-theme': { [field]: value } }, overrides: { 'ui-theme': { [field]: value } } })
      const anotherGateway = new PostgresAccountPreferencesService(f.context, f.cfg)
      expect((await anotherGateway.describe(f.user)).values['ui-theme'][field]).toBe(value)
      expect((await anotherGateway.describe(other)).values['ui-theme'][field]).toBe(fallback)
      const reset = await anotherGateway.mutate(f.user, { namespace: 'ui-theme', field, operation: 'unset', expectedRevision: 1 })
      expect(reset.values['ui-theme'][field]).toBe(fallback)
      expect(reset.overrides['ui-theme']).not.toHaveProperty(field)
      expect(reset.revision).toBe(2)
    } finally { await f.close() }
  })

  it('imports six personal fonts once and retains their reset after the old file changes', async () => {
    const f = await fixture(), service = new PostgresAccountPreferencesService(f.context, f.cfg)
    const directory = join(f.cfg.usersRoot, f.user.username, 'dsh'), file = join(directory, 'settings.yaml')
    const raw = 'ui-theme:\n  preference: dark\n  fontSize: 18\n  codeFontSize: 15\n  terminalFontSize: 16\n  textFontFamily: Noto Sans\n  codeFontFamily: Fira Code\n  terminalFontFamily: JetBrains Mono\n'
    try {
      await mkdir(directory, { recursive: true }); await writeFile(file, raw)
      const first = await service.describe(f.user)
      expect(first).toMatchObject({ revision: 1, migrated: true, overrides: { 'ui-theme': {
        preference: 'dark', fontSize: 18, codeFontSize: 15, terminalFontSize: 16,
        textFontFamily: 'Noto Sans', codeFontFamily: 'Fira Code', terminalFontFamily: 'JetBrains Mono',
      } } })
      expect(await readFile(file, 'utf8')).toBe(raw)
      await service.mutate(f.user, { namespace: 'ui-theme', field: 'fontSize', operation: 'unset', expectedRevision: 1 })
      await writeFile(file, raw.replace('fontSize: 18', 'fontSize: 22'))
      const next = await new PostgresAccountPreferencesService(f.context, f.cfg).describe(f.user)
      expect(next).toMatchObject({ revision: 2, values: { 'ui-theme': { fontSize: 14, codeFontSize: 15, preference: 'dark' } } })
      expect(next.overrides['ui-theme']).not.toHaveProperty('fontSize')
    } finally { await f.close() }
  })

  it.each([false, true])('imports a disabled coding view once and preserves later choices (existing account: %s)', async existing => {
    const f = await fixture(), service = new PostgresAccountPreferencesService(f.context, f.cfg)
    const directory = join(f.cfg.usersRoot, f.user.username, 'dsh'), file = join(directory, 'settings.yaml')
    try {
      if (existing) {
        await pool.query(`INSERT INTO harness.user_preferences(organization_id,user_id,theme_fonts_migrated_at)
          VALUES($1,$2,now())`, [f.context.organizationId, f.internal])
      }
      await mkdir(directory, { recursive: true })
      const source = 'ui-settings:\n  enabled: false\nui-theme:\n  fontSize: 17\n'
      await writeFile(file, source)
      const first = await service.describe(f.user)
      expect(first).toMatchObject({ revision: 1, migrated: true, values: { 'ui-settings': { enabled: false } } })
      expect(first.values['ui-theme'].fontSize).toBe(existing ? 14 : 17)
      const field = { namespace: 'ui-settings', field: 'enabled' } as const
      await expect(service.mutate(f.user, { ...field, operation: 'set', value: true, expectedRevision: 0 }))
        .rejects.toMatchObject({ code: 'account-preferences-conflict' })
      const saved = await service.mutate(f.user, { ...field, operation: 'set', value: true, expectedRevision: 1 })
      expect(saved.overrides['ui-settings']).toEqual({ enabled: true })
      await service.mutate(f.user, { ...field, operation: 'set', value: false, expectedRevision: 2 })
      const reopened = new PostgresAccountPreferencesService(f.context, f.cfg)
      expect((await reopened.describe(f.user)).values['ui-settings'].enabled).toBe(false)
      await reopened.mutate(f.user, { ...field, operation: 'unset', expectedRevision: 3 })
      const reset = await reopened.describe(f.user)
      expect(reset.revision).toBe(4)
      expect(reset.values['ui-settings']).toEqual({ enabled: true })
      expect(reset.overrides['ui-settings']).toEqual({})
      expect(await readFile(file, 'utf8')).toBe(source)
    } finally { await f.close() }
  })

  it('imports absent fonts for an existing account without replacing explicit appearance or built-in fonts', async () => {
    const f = await fixture(), service = new PostgresAccountPreferencesService(f.context, f.cfg)
    const directory = join(f.cfg.usersRoot, f.user.username, 'dsh'), file = join(directory, 'settings.yaml')
    try {
      await pool.query(`INSERT INTO harness.user_preferences(organization_id,user_id,theme_preference,font_size,text_font_family,revision)
        VALUES($1,$2,'dark',19,'',5)`, [f.context.organizationId, f.internal])
      await mkdir(directory, { recursive: true }); await writeFile(file, 'ui-theme:\n  preference: light\n  fontSize: 17\n  codeFontSize: 15\n  terminalFontSize: 16\n  textFontFamily: Old Text\n  codeFontFamily: Old Code\n  terminalFontFamily: Old Terminal\n')
      const view = await service.describe(f.user)
      expect(view).toMatchObject({ revision: 6, values: { 'ui-theme': {
        preference: 'dark', fontSize: 19, codeFontSize: 15, terminalFontSize: 16,
        textFontFamily: '', codeFontFamily: 'Old Code', terminalFontFamily: 'Old Terminal',
      } } })
      expect(view.overrides['ui-theme']).toHaveProperty('textFontFamily', '')
      expect(await service.describe(f.user)).toMatchObject({ revision: 6 })
    } finally { await f.close() }
  })

  it.skipIf(process.platform === 'win32')('keeps explicit account fonts and coding view without reading an unavailable legacy file', async () => {
    const f = await fixture(), service = new PostgresAccountPreferencesService(f.context, f.cfg)
    const directory = join(f.cfg.usersRoot, f.user.username, 'dsh'), file = join(directory, 'settings.yaml')
    try {
      await pool.query(`INSERT INTO harness.user_preferences(organization_id,user_id,font_size,code_font_size,terminal_font_size,
        text_font_family,code_font_family,terminal_font_family,coding_view_enabled,revision)
        VALUES($1,$2,19,14,17,'','','',false,5)`, [f.context.organizationId, f.internal])
      await mkdir(directory, { recursive: true }); await symlink('settings.yaml', file)
      expect(await service.describe(f.user)).toMatchObject({ revision: 5, values: {
        'ui-theme': { fontSize: 19, codeFontSize: 14, terminalFontSize: 17 }, 'ui-settings': { enabled: false },
      } })
      expect((await f.state())[0].record.theme_fonts_migrated_at).not.toBeNull()
    } finally { await f.close() }
  })

  it.skipIf(process.platform === 'win32')('does not mark existing fonts imported after a legacy read failure, and retries the repaired file', async () => {
    const f = await fixture(), service = new PostgresAccountPreferencesService(f.context, f.cfg)
    const directory = join(f.cfg.usersRoot, f.user.username, 'dsh'), file = join(directory, 'settings.yaml')
    try {
      await pool.query("INSERT INTO harness.user_preferences(organization_id,user_id,theme_preference,revision) VALUES($1,$2,'dark',4)", [f.context.organizationId, f.internal])
      await mkdir(directory, { recursive: true }); await symlink('settings.yaml', file)
      await expect(service.describe(f.user)).rejects.toMatchObject({ code: 'account-preferences-unavailable' })
      expect((await f.state())[0].record).toMatchObject({ revision: 4, theme_fonts_migrated_at: null, font_size: null })
      await rm(file); await writeFile(file, 'ui-theme:\n  fontSize: 20\n')
      expect(await service.describe(f.user)).toMatchObject({ revision: 5, values: { 'ui-theme': { preference: 'dark', fontSize: 20 } } })
    } finally { await f.close() }
  })
})
