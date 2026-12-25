/** Complete backup, registry request and standalone applier against an owned database. */
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'
import { createPostgresPool, migrationPlan, runMigrations, verifyReleaseMigrationLedger } from '../src/postgres/database.ts'
import { resolvePostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import { VerificationHosts } from '../src/postgres/verification-host-service.ts'
import { PostgresDeploymentBackups } from '../src/postgres/deployment-backups.ts'
import { PostgresMaintenanceService } from '../src/postgres/maintenance-service.ts'
import { PostgresBackupService, type BackupRecordView } from '../src/postgres/backup-service.ts'
import { createDeploymentCommands } from '../src/deployment-commands.ts'
import { NodeConfigurationStore } from '../src/node-config-store.ts'
import { nodeConfigurationAuthority } from '../src/postgres/node-configuration-authority.ts'
import { testConfig, testEnvironment } from './test-config.ts'

const gateway = resolve(import.meta.dirname, '..')
const projectMigrations = join(gateway, 'deploy/postgres/migrations')
const databaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const execute = promisify(execFile)
const scenarios = ['same-schema', 'legacy-schema', 'before-takeover', 'before-retirement',
  'previous-version', 'checksum-drift', 'name-drift', 'missing-migration', 'insert-export'] as const

function command(value: string | undefined, fallback: string): string[] {
  if (value === undefined) return [fallback]
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some(arg => typeof arg !== 'string')) {
    throw new Error('Invalid PostgreSQL fixture command')
  }
  return parsed
}

it.skipIf(databaseUrl === undefined).each(scenarios)(
  'restores matching schemas and refuses incompatible archives before changing the fence: %s', async scenario => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-restore-schema-'))
    const database = `hgw_schema_${randomUUID().replaceAll('-', '')}_test`
    const admin = createPostgresPool(databaseUrl!, { max: 1 })
    let pool: ReturnType<typeof createPostgresPool> | undefined, created = false
    try {
      await admin.query(`CREATE DATABASE "${database}"`)
      created = true
      const url = new URL(databaseUrl!)
      url.pathname = `/${database}`
      pool = createPostgresPool(url.href, { max: 4 })
      const currentMigrations = join(root, 'migrations-current'), migrations = join(root, 'migrations-source')
      await mkdir(currentMigrations)
      await mkdir(migrations)
      const files = (await readdir(projectMigrations)).filter(name => /^[0-9]+_.+\.sql$/u.test(name))
        .sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]))
      const maximum = Number(files.at(-1)!.split('_')[0])
      const sourceMaximum = scenario === 'legacy-schema' ? 107
        : scenario === 'before-takeover' ? 114
          : scenario === 'before-retirement' ? 115
            : scenario === 'previous-version' ? maximum - 1 : maximum
      for (const file of files) {
        await copyFile(join(projectMigrations, file), join(currentMigrations, file))
        if (Number(file.split('_')[0]) <= sourceMaximum) await copyFile(join(projectMigrations, file), join(migrations, file))
      }
      await runMigrations(pool, migrations)
      const slug = `schema-${randomUUID()}`, node = 'schema-node'
      const organization = (await pool.query<{ id: string }>(
        "INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Synthetic restore') RETURNING id", [slug])).rows[0]!.id
      await pool.query('INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2)', [organization, node])
      await pool.query('INSERT INTO harness.cluster_control(organization_id) VALUES($1)', [organization])
      const context = await resolvePostgresRuntimeContext(pool, slug, node)
      const env = testEnvironment(root, {
        HGW_ORGANIZATION_SLUG: slug, HGW_COMPUTE_NODE_NAME: node, HGW_DEPLOY_MIGRATIONS_DIR: migrations,
        HGW_DATABASE_URL: url.href, HGW_DEFAULT_ENV_FILE: '', HGW_MANAGED_DATA_APPROVAL_FILE: join(root, 'approved.jsonl'),
      })
      const cfg = testConfig(root, env)
      await mkdir(cfg.stateRoot, { recursive: true, mode: 0o700 })
      await writeFile(cfg.managedDataApprovalFile!, '', { mode: 0o600 })
      await writeFile(cfg.organizationModelCredentialKeyFile, Buffer.alloc(32, 7), { mode: 0o600 })
      await new NodeConfigurationStore(context, cfg, env, nodeConfigurationAuthority(context)).initialize()
      const maintenance = new PostgresMaintenanceService(context, cfg.nodeStaleMs)
      const pgDump = command(process.env.HGW_TEST_PG_DUMP_COMMAND, 'pg_dump')
      const pgRestore = command(process.env.HGW_TEST_PG_RESTORE_COMMAND, 'pg_restore')
      const commands = createDeploymentCommands(scenario === 'insert-export' ? [...pgDump, '--inserts'] : pgDump, pgRestore)
      const backups = new PostgresDeploymentBackups(context, cfg, url.href, commands, env)
      let record: BackupRecordView
      if (sourceMaximum === maximum) {
        await maintenance.enterMaintenance(null)
        record = await backups.create(null)
      } else {
        // Capture the old schema with native PostgreSQL before running the current Gateway.
        const dump = await commands.backup(cfg.backupDir, url.href, [{
          owner: 'gateway', kind: 'file', path: cfg.organizationModelCredentialKeyFile,
        }])
        await commands.verifyDump(dump.dumpPath, undefined, dump.sha256)
        if (sourceMaximum === 160) {
          await maintenance.enterMaintenance(null)
          await execute(process.execPath, ['--import', import.meta.resolve('tsx/esm'),
            join(gateway, 'scripts/deploy-apply.ts'), 'apply', '--grace-ms', '0'], {
            env: { ...process.env, ...env, HGW_DEPLOY_MIGRATIONS_DIR: currentMigrations, TSX_TSCONFIG_PATH: join(gateway, 'tsconfig.run.json') },
            timeout: 45000,
          })
        } else {
          await runMigrations(pool, currentMigrations)
          await maintenance.enterMaintenance(null)
        }
        const state = await maintenance.state()
        const registry = new PostgresBackupService(context)
        const registered = await registry.record({
          path: dump.dumpPath, migrationVersion: sourceMaximum, writeEpoch: BigInt(state.writeEpoch),
          sizeBytes: dump.sizeBytes, sha256: dump.sha256, managedSnapshot: dump.managedSnapshot, actor: null,
        })
        record = await registry.setVerified(registered.id, true)
      }
      expect(record.status).toBe('verified')
      expect(record.managedSnapshot!.files.length).toBeGreaterThan(0)
      expect(record.migrationVersion).toBe(sourceMaximum)
      if (scenario === 'checksum-drift') {
        await pool.query("UPDATE harness.schema_migrations SET checksum=repeat('f',64) WHERE version=$1", [maximum])
      }
      if (scenario === 'name-drift') {
        await pool.query("UPDATE harness.schema_migrations SET name=name||'_different' WHERE version=$1", [maximum])
      }
      if (scenario === 'missing-migration') await pool.query('DELETE FROM harness.schema_migrations WHERE version=1')
      const requestError: unknown = await maintenance.requestRestore(null, record.id).then(() => undefined, (error: unknown) => error)
      if (sourceMaximum === maximum) expect(requestError).toBeUndefined()
      else expect(requestError).toMatchObject({ status: 409, message: 'backup-schema-version-mismatch' })
      const fullEnv = {
        ...process.env, ...env, HGW_DEPLOY_MIGRATIONS_DIR: currentMigrations,
        HGW_PGDUMP_COMMAND: pgDump.map(arg => JSON.stringify(arg)).join(' '),
        HGW_PGRESTORE_COMMAND: pgRestore.map(arg => JSON.stringify(arg)).join(' '),
        TSX_TSCONFIG_PATH: join(gateway, 'tsconfig.run.json'),
      }
      async function apply(flags: string[] = []) {
        try {
          const value = await execute(process.execPath, ['--import', import.meta.resolve('tsx/esm'),
            join(gateway, 'scripts/deploy-apply.ts'), 'restore', ...flags, '--grace-ms', '0'],
          { env: fullEnv, timeout: 45000, maxBuffer: 512 * 1024 })
          return { exit: 0, output: value.stdout, error: value.stderr }
        } catch (error) {
          const result = error as { code?: unknown; stdout?: string; stderr?: string }
          return { exit: result.code, output: result.stdout ?? '', error: result.stderr ?? '' }
        }
      }
      const result = await apply(requestError === undefined ? [] : ['--backup', record.id])
      const directDump = scenario === 'same-schema' ? undefined : await apply(['--dump', record.path])
      const state = await maintenance.state()
      const records = await new PostgresBackupService(context).list()
      const protection = records.find(item => item.id !== record.id)
      const expected = (await readFile(new URL('./expected/deployment-schema-preflight.jsonl', import.meta.url), 'utf8'))
        .trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).find(item => item.scenario === scenario)
      expect({ scenario, requestAccepted: requestError === undefined, restoreCompleted: result.exit === 0,
        backupIdRefused: result.exit !== 0, dumpPathRefused: directDump !== undefined && directDump.exit !== 0,
        mode: state.mode, protectionCreated: protection !== undefined }).toEqual(expected)
      if (scenario === 'same-schema') {
        expect(result.exit).toBe(0)
      } else {
        const code = scenario === 'insert-export' ? 'backup-schema-metadata-unreadable' : 'backup-schema-differs-from-destination'
        expect(result.error).toContain(code)
        expect(directDump?.error).toContain(code)
        expect(await maintenance.listOperations()).not.toContainEqual(expect.objectContaining({ kind: 'restore', status: 'pending' }))
      }
    } finally {
      try { await pool?.end() } finally {
        try { if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`) }
        finally { try { await admin.end() } finally { await rm(root, { recursive: true, force: true }) } }
      }
    }
  }, 120000)

it.skipIf(databaseUrl === undefined).each([130, 131])(
  'upgrades the published push-only ledger through version %s in a quiesced deployment', async legacyVersion => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-push-schema-'))
    const database = `hgw_push_${randomUUID().replaceAll('-', '')}_test`
    const admin = createPostgresPool(databaseUrl!, { max: 1 })
    let pool: ReturnType<typeof createPostgresPool> | undefined, created = false
    try {
      await admin.query(`CREATE DATABASE "${database}"`)
      created = true
      const url = new URL(databaseUrl!)
      url.pathname = `/${database}`
      pool = createPostgresPool(url.href, { max: 4 })
      const legacy = join(root, 'legacy'), candidate = join(root, 'candidate')
      await mkdir(legacy)
      await mkdir(candidate)
      const files = (await readdir(projectMigrations)).filter(name => /^\d{3}_.+\.sql$/u.test(name)).sort()
      for (const file of files) {
        await copyFile(join(projectMigrations, file), join(candidate, file))
        if (Number(file.slice(0, 3)) <= 129) await copyFile(join(projectMigrations, file), join(legacy, file))
      }
      await copyFile(join(candidate, '144_push_delivery_outcomes.sql'), join(legacy, '130_push_delivery_outcomes.sql'))
      if (legacyVersion === 131) {
        await copyFile(join(candidate, '145_unifiedpush_provider.sql'), join(legacy, '131_unifiedpush_provider.sql'))
      }
      await runMigrations(pool, legacy)
      const slug = `push-${randomUUID()}`, node = 'push-node'
      const organization = (await pool.query<{ id: string }>(
        "INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Push upgrade') RETURNING id", [slug],
      )).rows[0]!.id
      await pool.query('INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2)', [organization, node])
      await pool.query('INSERT INTO harness.cluster_control(organization_id) VALUES($1)', [organization])
      const account = (await pool.query<{ id: string }>(`INSERT INTO harness.users(organization_id,username,display_name,home_path)
        VALUES($1,'fixture','Fixture','/unused') RETURNING id`, [organization])).rows[0]!.id
      const provider = legacyVersion === 131 ? 'unifiedpush' : 'jpush'
      await pool.query(`INSERT INTO harness.push_devices(organization_id,user_id,token,provider,platform)
        VALUES($1,$2,'fixture-token',$3,'android')`, [organization, account, provider])
      const ledgerSql = 'SELECT version,name,checksum,applied_at FROM harness.schema_migrations WHERE version>=130 ORDER BY version'
      const original = (await pool.query<{ version: number; name: string; checksum: string; applied_at: Date }>(ledgerSql)).rows
      const relocations = original.map(({ version }) => ({ from: version, to: version + 14 }))
      const pending = files.slice(129).filter(file => !relocations.some(({ to }) => to === Number(file.slice(0, 3))))
      expect(await migrationPlan(pool, candidate)).toMatchObject({
        relocations, drifted: [], pending: pending.map(name => ({ version: Number(name.slice(0, 3)), name })),
      })
      expect(await verifyReleaseMigrationLedger(pool, candidate, false)).toBe(false)
      await expect(runMigrations(pool, candidate)).rejects.toThrow('requires coordinated deploy-apply')

      const env = testEnvironment(root, {
        HGW_ORGANIZATION_SLUG: slug, HGW_COMPUTE_NODE_NAME: node, HGW_DEPLOY_MIGRATIONS_DIR: candidate,
        HGW_DATABASE_URL: url.href, TSX_TSCONFIG_PATH: join(gateway, 'tsconfig.run.json'),
      })
      const deploy = (verb: 'status' | 'apply') => execute(process.execPath, [
        '--import', import.meta.resolve('tsx/esm'), join(gateway, 'scripts/deploy-apply.ts'), verb, '--grace-ms', '0',
      ], { env: { PATH: process.env.PATH, ...env }, timeout: 45000 })
      expect((await deploy('status')).stdout).toContain(`migration_relocations=${relocations.map(({ from, to }) => `${from}->${to}`).join(',')}`)
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('push-upgrade-requires-maintenance') })
      await pool.query(`UPDATE harness.cluster_control SET mode='maintenance', maintenance_epoch=1
        WHERE organization_id=$1`, [organization])
      await pool.query(`UPDATE harness.compute_nodes SET last_heartbeat_at=now(), maintenance_applied_epoch=1,inflight_writes=1
        WHERE organization_id=$1`, [organization])
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('writers-not-quiesced') })
      await pool.query(`UPDATE harness.compute_nodes SET inflight_writes=0,last_heartbeat_at=NULL
        WHERE organization_id=$1`, [organization])

      await pool.query("UPDATE harness.schema_migrations SET checksum=repeat('f',64) WHERE version=130")
      expect((await migrationPlan(pool, candidate)).drifted).toContain(130)
      await expect(runMigrations(pool, candidate, { verifyPushUpgrade: async () => {
        throw new Error('Unrecognized ledger was admitted to the push upgrade')
      } })).rejects.toThrow('differs from the applied checksum')
      await pool.query('UPDATE harness.schema_migrations SET checksum=$1 WHERE version=130', [original[0]!.checksum])

      const brokenPath = join(candidate, '143_peer_backup_repository_retirement.sql')
      await writeFile(brokenPath, "DO $$ BEGIN RAISE EXCEPTION 'fixture migration failure'; END $$;\n")
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('fixture migration failure') })
      expect((await pool.query(ledgerSql)).rows).toEqual(original)
      expect((await pool.query("SELECT to_regprocedure('harness.node_physically_isolated(uuid,uuid)') AS routine")).rows)
        .toEqual([{ routine: null }])
      await copyFile(join(projectMigrations, '143_peer_backup_repository_retirement.sql'), brokenPath)

      expect(JSON.parse((await deploy('apply')).stdout)).toEqual({
        applied: pending.map(name => Number(name.slice(0, 3))), current: files.length, relocations,
      })
      expect(await verifyReleaseMigrationLedger(pool, candidate, true)).toBe(true)
      expect(await verifyReleaseMigrationLedger(pool, legacy, true)).toBe(false)
      expect(await runMigrations(pool, candidate)).toEqual({ applied: [], current: files.length })
      expect((await pool.query(ledgerSql)).rows).toEqual(expect.arrayContaining(original.map(row => ({
        ...row, version: row.version + 14, name: `${row.version + 14}${row.name.slice(3)}`,
      }))))
      expect((await pool.query('SELECT user_id,provider,token FROM harness.push_devices WHERE organization_id=$1', [organization])).rows)
        .toEqual([{ user_id: account, provider, token: 'fixture-token' }])
    } finally {
      try { await pool?.end() } finally {
        try { if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`) }
        finally { try { await admin.end() } finally { await rm(root, { recursive: true, force: true }) } }
      }
    }
  }, 120000)

it.skipIf(databaseUrl === undefined).each(['resource', 'verification'] as const)(
  'coordinates the %s 160 ledger without replaying its SQL or losing data', async source => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-160-'))
    const database = 'hgw_lineage_' + randomUUID().replaceAll('-', '') + '_test'
    const admin = createPostgresPool(databaseUrl!, { max: 1 })
    let pool: ReturnType<typeof createPostgresPool> | undefined, created = false
    try {
      await admin.query('CREATE DATABASE ' + database)
      created = true
      const url = new URL(databaseUrl!)
      url.pathname = '/' + database
      pool = createPostgresPool(url.href, { max: 4 })
      const legacy = join(root, 'legacy'), candidate = join(root, 'candidate')
      await mkdir(legacy)
      await mkdir(candidate)
      const files = (await readdir(projectMigrations)).filter(name => /^\d{3}_.+\.sql$/u.test(name)).sort()
      const verification = source === 'verification'
      for (const file of files) {
        await copyFile(join(projectMigrations, file), join(candidate, file))
        const version = Number(file.slice(0, 3))
        if (version < 160 || version === (verification ? 161 : 160)) {
          await copyFile(join(projectMigrations, file), join(legacy, version === 161 ? '160_verification_hosts.sql' : file))
        }
      }
      expect((await runMigrations(pool, legacy)).current).toBe(160)
      const id = randomUUID(), node = randomUUID(), slug = 'legacy-' + id
      await pool.query("INSERT INTO harness.organizations(id,slug,display_name) VALUES($1,$2,'Fixture')", [id, slug])
      await pool.query("INSERT INTO harness.compute_nodes(id,organization_id,name) VALUES($1,$2,'primary')", [node, id])
      await pool.query('INSERT INTO harness.cluster_control(organization_id) VALUES($1)', [id])
      if (verification) {
        const owner = randomUUID(), project = randomUUID(), host = randomUUID()
        await pool.query(`INSERT INTO harness.users(id,organization_id,username,display_name,home_path)
          VALUES($1,$2,'operator','Operator','/unused')`, [owner,id])
        await pool.query(`INSERT INTO harness.projects(id,organization_id,name,created_by,owner_user_id)
          VALUES($1,$2,'Test',$3,$3)`, [project,id,owner])
        await pool.query(`INSERT INTO harness.verification_hosts(id,organization_id,node_id,host,configuration,enabled)
          VALUES($1,$2,$3,'verifier.test','{}',true)`, [host,id,node])
        await pool.query('INSERT INTO harness.verification_host_grants VALUES($1,$2,$3,$4)', [id,host,project,owner])
      } else {
        await pool.query(`INSERT INTO harness.node_resource_state(organization_id,node_id,limits,rejections)
          VALUES($1,$2,'{}','{"capacity":7}')`, [id,node])
      }
      const dataSql = verification
        ? 'SELECT h.*,g.project_id,g.user_id FROM harness.verification_hosts h JOIN harness.verification_host_grants g ON g.host_id=h.id'
        : 'SELECT * FROM harness.node_resource_state'
      const ledger = 'SELECT version,name,checksum,applied_at::text FROM harness.schema_migrations ORDER BY version'
      const original = (await pool.query(ledger)).rows
      const data = (await pool.query(dataSql)).rows
      expect(data).toHaveLength(1)
      const missing = verification ? 160 : 161
      const relocated = verification ? { relocations: [{ from: 160, to: 161 }] } : {}
      const plan = await migrationPlan(pool, candidate)
      expect(plan).toMatchObject({ coordinationSource: source, ...relocated, drifted: [] })
      expect(plan.pending.map(file => file.version)).toEqual(files.slice(159).map((_, i) => i + 160).filter(n => n !== (verification ? 161 : 160)))
      expect(await verifyReleaseMigrationLedger(pool, candidate, false)).toBe(false)
      expect(await verifyReleaseMigrationLedger(pool, candidate, true)).toBe(false)
      await expect(runMigrations(pool, candidate)).rejects.toThrow('requires coordinated deploy-apply')
      await expect(runMigrations(pool, candidate, { verifyPushUpgrade: async () => { throw new Error('Unexpected push-only authorization') } })).rejects.toThrow('requires coordinated deploy-apply')
      const deploy = (verb: string, name = slug) => execute(process.execPath, [
        '--import', import.meta.resolve('tsx/esm'), join(gateway, 'scripts/deploy-apply.ts'), verb, '--grace-ms', '0',
      ], { env: { PATH: process.env.PATH, ...testEnvironment(root, {
        HGW_ORGANIZATION_SLUG: name, HGW_COMPUTE_NODE_NAME: 'primary', HGW_DEPLOY_MIGRATIONS_DIR: candidate,
        HGW_DATABASE_URL: url.href, TSX_TSCONFIG_PATH: join(gateway, 'tsconfig.run.json'),
      }) }, timeout: 45000 })
      expect((await deploy('status')).stdout).toContain('migration_maintenance=' + source)
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('requires-maintenance') })
      await pool.query("UPDATE harness.cluster_control SET mode='maintenance',maintenance_epoch=1")
      await pool.query('UPDATE harness.compute_nodes SET last_heartbeat_at=now(),maintenance_applied_epoch=1,inflight_writes=1')
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('writers-not-quiesced') })
      await pool.query('UPDATE harness.compute_nodes SET last_heartbeat_at=NULL,inflight_writes=0')
      await expect(deploy('apply', 'wrong-tenant')).rejects.toMatchObject({ stderr: expect.stringContaining('requires-configured-maintenance') })
      await pool.query("INSERT INTO harness.organizations(slug,display_name) VALUES('other','Other organization')")
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('requires-maintenance') })
      await pool.query("DELETE FROM harness.organizations WHERE slug='other'")
      if (verification) {
        const enabled = 'ALTER TABLE harness.verification_hosts ALTER COLUMN enabled '
        for (const drift of ['SET DEFAULT true', 'DROP DEFAULT', 'DROP NOT NULL']) {
          await pool.query(enabled + drift)
          await expect(deploy('apply')).rejects.toMatchObject({
            stderr: expect.stringContaining('verification_hosts.enabled boolean NOT NULL DEFAULT false'),
          })
          expect((await pool.query(ledger)).rows).toEqual(original)
          expect((await pool.query(dataSql)).rows).toEqual(data)
          await pool.query(enabled + (drift === 'DROP NOT NULL' ? 'SET NOT NULL' : 'SET DEFAULT false'))
        }
      }
      const trigger = verification ? 'verification_hosts' : 'node_resource_requests'
      const name = verification ? 'reserve_verification_machine' : 'mark_resource_uncertain'
      await pool.query('ALTER TABLE harness.' + trigger + ' DISABLE TRIGGER ' + name)
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('lacks required admission triggers') })
      await pool.query('ALTER TABLE harness.' + trigger + ' ENABLE TRIGGER ' + name)
      const routine = verification ? 'separate_verification_host' : 'mark_resource_uncertain'
      const originalTrigger = (await pool.query<{ sql: string }>(
        'SELECT pg_get_triggerdef(oid) AS sql FROM pg_trigger WHERE tgrelid=$1::regclass AND tgname=$2', ['harness.' + trigger, name],
      )).rows[0]!.sql
      await pool.query('CREATE OR REPLACE TRIGGER ' + name + ' AFTER INSERT ON harness.' + trigger +
        ' FOR EACH ROW EXECUTE FUNCTION harness.' + routine + '()')
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('lacks required admission triggers') })
      await pool.query(originalTrigger.replace('CREATE TRIGGER', 'CREATE OR REPLACE TRIGGER'))
      const definition = (await pool.query<{ sql: string }>('SELECT pg_get_functiondef($1::regprocedure) AS sql', ['harness.' + routine + '()'])).rows[0]!.sql
      await pool.query('CREATE OR REPLACE FUNCTION harness.' + routine + "() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'")
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('admission function mismatch') })
      await pool.query(definition)
      await pool.query('ALTER FUNCTION harness.' + routine + '() STRICT')
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('admission function mismatch') })
      await pool.query(definition)
      const index = verification ? 'verification_host_address' : 'node_resource_nested'
      await pool.query('ALTER INDEX harness.' + index + ' RENAME TO displaced_index')
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('admission index mismatch') })
      await pool.query('CREATE ' + (verification ? 'UNIQUE ' : '') + 'INDEX ' + index + ' ON harness.' + trigger + '(organization_id)')
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('admission index mismatch') })
      await pool.query('DROP INDEX harness.' + index)
      await pool.query('ALTER INDEX harness.displaced_index RENAME TO ' + index)
      const alter = 'ALTER TABLE harness.' + trigger + ' ALTER COLUMN ' + (verification ? 'revision' : 'uncertain_since') + ' TYPE '
      await pool.query(alter + (verification ? 'numeric' : 'timestamp'))
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('governance-schema-unreviewed') })
      await pool.query(alter + (verification ? 'bigint' : 'timestamptz'))
      expect((await pool.query(ledger)).rows).toEqual(original)
      for (const version of [159, 160]) {
        await pool.query("UPDATE harness.schema_migrations SET checksum=repeat('0',64) WHERE version=$1", [version])
        expect((await migrationPlan(pool, candidate)).drifted).toContain(version)
        await expect(runMigrations(pool, candidate)).rejects.toThrow('differs from the applied checksum')
        await pool.query('UPDATE harness.schema_migrations SET checksum=$1 WHERE version=$2', [original[version-1]!.checksum,version])
      }
      await pool.query("UPDATE harness.schema_migrations SET name='160_other.sql' WHERE version=160")
      await expect(runMigrations(pool, candidate)).rejects.toThrow('differs from the applied checksum')
      await pool.query('UPDATE harness.schema_migrations SET name=$1 WHERE version=160', [original[159]!.name])
      await pool.query('ALTER TABLE harness.node_resource_state ADD COLUMN unreviewed integer')
      await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('governance-schema-unreviewed') })
      await pool.query('ALTER TABLE harness.node_resource_state DROP COLUMN unreviewed')
      const path = join(candidate, files[missing-1]!)
      const sql = await readFile(path)
      await writeFile(path, Buffer.concat([sql, Buffer.from('\n-- unrelated change\n')]))
      await expect(runMigrations(pool, candidate)).rejects.toThrow('Unrecognized PostgreSQL migration pair')
      await writeFile(path, sql)
      // Fail after the relocation UPDATE to prove transactional rollback with actual DDL.
      if (verification) {
        await pool.query("CREATE FUNCTION harness.mark_resource_uncertain() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'")
        await expect(deploy('apply')).rejects.toMatchObject({ stderr: expect.stringContaining('already exists') })
        await pool.query('DROP FUNCTION harness.mark_resource_uncertain()')
      }
      expect((await pool.query(ledger)).rows).toEqual(original)
      expect((await pool.query(dataSql)).rows).toEqual(data)
      const result = JSON.parse((await deploy('apply')).stdout.trim())
      expect(result).toEqual({ applied: plan.pending.map(row => row.version), current: files.length, ...relocated })
      expect((await pool.query(dataSql)).rows).toEqual(data)
      const after = (await pool.query(ledger)).rows
      expect(after.slice(0,159)).toEqual(original.slice(0,159))
      expect(after[verification ? 160 : 159]).toEqual(verification
        ? { ...original[159], name: '161_verification_hosts.sql', version: 161 } : original[159])
      expect(await verifyReleaseMigrationLedger(pool, legacy, true)).toBe(false)
      expect(await verifyReleaseMigrationLedger(pool, candidate, true)).toBe(true)
      expect(await runMigrations(pool, candidate)).toEqual({ applied: [], current: files.length })
      expect((await pool.query(ledger)).rows).toEqual(after)
      if (verification) {
        await expect(pool.query("INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'verifier.test')", [id]))
          .rejects.toMatchObject({ code: '23505' })
        const hosts = new VerificationHosts(await resolvePostgresRuntimeContext(pool, slug, 'primary'))
        const operator = (await pool.query<{ id: string; actor: number; project: number }>(`
          SELECT u.id,u.public_id::int actor,p.public_id::int project FROM harness.users u
          JOIN harness.projects p ON p.organization_id=u.organization_id AND p.owner_user_id=u.id
          WHERE u.organization_id=$1 AND u.username='operator'`, [id])).rows[0]!
        await pool.query("INSERT INTO harness.memberships(organization_id,user_id,role) VALUES($1,$2,'admin')", [id, operator.id])
        await pool.query("INSERT INTO harness.password_credentials(user_id,password_hash,must_change_password) VALUES($1,'fixture',false)", [operator.id])
        await pool.query('ALTER TABLE harness.verification_hosts ALTER COLUMN enabled SET DEFAULT true')
        const createdHost = await hosts.change(operator.actor, {
          action: 'create', host: 'new-verifier.test', grants: [{ projectId: operator.project, userId: operator.actor }],
          configuration: { name: 'New verifier', node: '/bin/node', helper: '/bin/helper', helperHash: 'a'.repeat(64),
            workspace: '/project', verificationTasks: [{ name: 'unit', argv: ['npm', 'test'] }] },
        })
        expect((await pool.query('SELECT enabled FROM harness.verification_hosts WHERE organization_id=$1 AND public_id=$2',
          [id, createdHost.targetId])).rows).toEqual([{ enabled: false }])
      }
    } finally {
      try { await pool?.end() } finally {
        try { if (created) await admin.query('DROP DATABASE ' + database + ' WITH (FORCE)') }
        finally { try { await admin.end() } finally { await rm(root, { recursive: true, force: true }) } }
      }
    }
  }, 120000)

const preferenceLedgers: { source: string; through: number; drifted: number[] }[] = [
  { source: 'before diagnostics', through: 159, drifted: [] },
  { source: 'verification', through: 161, drifted: [] },
  { source: 'coding view', through: 162, drifted: [] },
  { source: 'coding preview', through: 161, drifted: [161] },
  { source: 'coding and messages preview', through: 162, drifted: [161, 162] },
  { source: 'verification with misplaced messages', through: 162, drifted: [162] },
]
it.skipIf(databaseUrl === undefined).each(preferenceLedgers)(
  'checks the $source ledger at $through before upgrading to 163', async ({ through, drifted }) => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-preferences-'))
    const database = 'hgw_prefs_' + randomUUID().replaceAll('-', '') + '_test'
    const admin = createPostgresPool(databaseUrl!, { max: 1 })
    let pool: ReturnType<typeof createPostgresPool> | undefined, created = false
    try {
      await admin.query('CREATE DATABASE ' + database)
      created = true
      const url = new URL(databaseUrl!)
      url.pathname = '/' + database
      pool = createPostgresPool(url.href, { max: 1 })
      const legacy = join(root, 'legacy'), candidate = join(root, 'candidate')
      await mkdir(legacy)
      await mkdir(candidate)
      const files = (await readdir(projectMigrations)).filter(name => /^\d{3}_.+\.sql$/u.test(name)).sort().slice(0, 163)
      expect(files.slice(-4)).toEqual([
        '160_resource_diagnostics.sql', '161_verification_hosts.sql', '162_account_coding_view.sql', '163_account_thread_messages.sql',
      ])
      for (const [index, name] of files.entries()) {
        const version = index + 1
        await copyFile(join(projectMigrations, name), join(candidate, name))
        if (version > through) continue
        // The divergent ledger placed the coding and messaging SQL one version too early.
        const applied = drifted.includes(version) ? files[index + 1]! : name
        await copyFile(join(projectMigrations, applied), join(legacy, name.slice(0, 3) + applied.slice(3)))
      }
      expect((await runMigrations(pool, legacy)).current).toBe(through)
      const id = randomUUID(), user = randomUUID()
      await pool.query("INSERT INTO harness.organizations(id,slug,display_name) VALUES($1,$2,'Fixture')", [id, 'prefs-' + id])
      await pool.query(`INSERT INTO harness.users(id,organization_id,username,display_name,home_path)
        VALUES($1,$2,'member','Member','/unused')`, [user, id])
      await pool.query(`INSERT INTO harness.user_preferences(organization_id,user_id,locale_preference,revision,theme_fonts_migrated_at)
        VALUES($1,$2,'zh',12,now())`, [id, user])
      const coding = (through === 162 && !drifted.includes(162)) || drifted.includes(161)
      if (coding) {
        await pool.query('UPDATE harness.user_preferences SET coding_view_enabled=false,coding_view_migrated_at=now() WHERE user_id=$1', [user])
      }
      if (drifted.includes(162)) {
        await pool.query('UPDATE harness.user_preferences SET thread_messages_enabled=false,thread_messages_cross_project=true WHERE user_id=$1', [user])
      }
      const ledger = 'SELECT * FROM harness.schema_migrations ORDER BY version'
      const original = (await pool.query(ledger)).rows
      const preference = 'SELECT * FROM harness.user_preferences WHERE user_id=$1'
      const [before] = (await pool.query(preference, [user])).rows
      expect(await verifyReleaseMigrationLedger(pool, candidate, false)).toBe(drifted.length === 0)
      expect(await verifyReleaseMigrationLedger(pool, candidate, true)).toBe(false)
      const pending = files.slice(through).map(name => ({ version: Number(name.slice(0, 3)), name }))
      const plan = await migrationPlan(pool, candidate)
      expect(plan).toMatchObject({ drifted, pending })
      expect(plan.coordinationSource).toBeUndefined()
      expect(plan.relocations).toBeUndefined()
      if (drifted.length) {
        const reject = files[drifted[0]! - 1] + ' differs from the applied checksum'
        await expect(runMigrations(pool, candidate)).rejects.toThrow(reject)
        await expect(runMigrations(pool, candidate, { verify160Upgrade: async () => {
          throw new Error('The 160 repair must never run for a later ledger')
        } })).rejects.toThrow(reject)
        expect((await pool.query(ledger)).rows).toEqual(original)
        expect((await pool.query(preference, [user])).rows).toEqual([before])
        return
      }
      expect(await runMigrations(pool, candidate)).toEqual({ applied: pending.map(row => row.version), current: 163 })
      expect((await pool.query(ledger)).rows.slice(0, through)).toEqual(original)
      expect((await pool.query(preference, [user])).rows).toEqual([{
        coding_view_enabled: null, coding_view_migrated_at: null, ...before,
        thread_messages_enabled: true, thread_messages_cross_project: false, thread_messages_collaborators: false,
      }])
      await pool.query(`UPDATE harness.user_preferences SET coding_view_enabled=false,coding_view_migrated_at=now(),
        thread_messages_enabled=false,thread_messages_cross_project=true,thread_messages_collaborators=true WHERE user_id=$1`, [user])
      const saved = (await pool.query(preference, [user])).rows
      expect(await runMigrations(pool, candidate)).toEqual({ applied: [], current: 163 })
      expect((await pool.query(preference, [user])).rows).toEqual(saved)
      expect(await verifyReleaseMigrationLedger(pool, candidate, true)).toBe(true)
      expect(await verifyReleaseMigrationLedger(pool, legacy, true)).toBe(false)
    } finally {
      try { await pool?.end() } finally {
        try { if (created) await admin.query('DROP DATABASE ' + database + ' WITH (FORCE)') }
        finally { try { await admin.end() } finally { await rm(root, { recursive: true, force: true }) } }
      }
    }
  }, 120000)
