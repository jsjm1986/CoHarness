/** Archive cleanup completes its own leased tasks while retaining references and foreign-computer work. @module */
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Pool, PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RuntimeId } from '../src/runtime-catalog.ts'
import { ConversationArchiveService } from '../src/postgres/conversation-archive-service.ts'
import { ArchiveFileStaging } from '../src/archive-file-staging.ts'
import { ConversationRepository } from '../src/postgres/conversation-repository.ts'
import { createPostgresPool, runMigrations, transaction } from '../src/postgres/database.ts'
import { resolvePostgresRuntimeContext } from '../src/postgres/runtime-context.ts'
import { postgresTestDatabaseUrl } from './postgres-test-database.mjs'

const databaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const describePg = databaseUrl === undefined ? describe.skip : describe

describePg('archive file cleanup task ownership', () => {
  let administration: Pool | undefined, pool: Pool | undefined, database: string | undefined, root: string | undefined
  beforeAll(async () => {
    administration = createPostgresPool(databaseUrl!, { max: 1 })
    const name = `archive_cleanup_${randomUUID().replaceAll('-', '')}_test`
    await administration.query(`CREATE DATABASE ${name}`); database = name
    const url = new URL(databaseUrl!); url.pathname = `/${name}`
    pool = createPostgresPool(url.toString(), { max: 2 })
    root = await mkdtemp(join(tmpdir(), 'archive-file-cleanup-'))
    await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
  })
  afterAll(async () => {
    const failures: unknown[] = [], close = async (action: () => Promise<unknown>): Promise<void> => { try { await action() } catch (error) { failures.push(error) } }
    if (pool !== undefined) await close(() => pool!.end())
    if (database !== undefined) await close(() => administration!.query(`DROP DATABASE ${database}`))
    if (administration !== undefined) await close(() => administration!.end())
    if (root !== undefined) await close(() => rm(root!, { recursive: true, force: true }))
    if (failures.length > 0) throw new AggregateError(failures, 'archive cleanup fixture teardown failed')
  })

  it('deletes completed leases, retains referenced files, retries unsafe paths and leaves another computer untouched', async () => {
    const db = pool!, directory = root!, slug = randomUUID()
    const organizationId = (await db.query<{ id: string }>("INSERT INTO harness.organizations(slug,display_name) VALUES($1,'Cleanup ownership') RETURNING id", [slug])).rows[0]!.id
    const account = (await db.query<{ id: string; public_id: string }>("INSERT INTO harness.users(organization_id,username,display_name,home_path) VALUES($1,'owner','Owner',$2) RETURNING id,public_id", [organizationId, directory])).rows[0]!
    const computers = []
    for (const [index, name] of ['computer-a', 'computer-b'].entries()) {
      await db.query('INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2)', [organizationId, name])
      const context = await resolvePostgresRuntimeContext(db, slug, name)
      const home = join(directory, name); await mkdir(home)
      await db.query('INSERT INTO harness.node_user_accounts(organization_id,node_id,user_id,home_path) VALUES($1,$2,$3,$4)', [organizationId, context.nodeId, account.id, home])
      await db.query('INSERT INTO harness.computer_use_permissions(organization_id,node_id,user_id,enabled) VALUES($1,$2,$3,true)', [organizationId, context.nodeId, account.id])
      const runtimeId = (await db.query<{ runtime_id: RuntimeId }>(`INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port,storage_layout)
        VALUES($1,$2,$3,$4,'isolated') RETURNING runtime_id`, [organizationId, account.id, context.nodeId, 48000 + index])).rows[0]!.runtime_id
      const service = new ConversationArchiveService(context, 30, undefined, false, undefined, undefined, new ArchiveFileStaging(directory))
      const sessionId = `cleanup-${randomUUID()}`
      const archiveId = await service.syncSnapshot({ rootSessionId: sessionId, runtime: { kind: 'user', id: Number(account.public_id), runtimeId }, creatorUserId: Number(account.public_id), syncRevision: 1 })
      computers.push({ context, service, archiveId, runtimeId, sessionId })
    }
    const [a, b] = computers
    const paths = { completed: join(directory, 'completed.bin'), missing: join(directory, 'already-missing.bin'), referenced: join(directory, 'referenced.bin'), unsafe: join(directory, 'directory'), foreign: join(directory, 'other-computer.bin') }
    await Promise.all([writeFile(paths.completed, 'completed'), writeFile(paths.referenced, 'retained'), writeFile(paths.foreign, 'foreign'), mkdir(paths.unsafe)])
    await new ConversationRepository(db, { organizationId, runtimeId: a!.runtimeId }).create({ id: a!.sessionId, organizationId, runtimeId: a!.runtimeId, creatorUserId: account.id, sessionFormatVersion: 1, createdAt: 1000, visibility: 'personal' })
    await db.query(`INSERT INTO harness.content_files(organization_id,runtime_id,owner_user_id,session_id,kind,local_path,sha256,byte_length,media_type)
      VALUES($1,$6,$2,$3,'attachment',$4,$5,8,'text/plain')`, [organizationId, account.id, a!.sessionId, paths.referenced, 'a'.repeat(64), a!.runtimeId])
    const enqueueFile = (path: string, bytes: string, owner = a!) => db.query(`INSERT INTO harness.conversation_archive_file_cleanup
      (organization_id,archive_id,node_id,local_path,expected_sha256,expected_bytes) VALUES($1,$2,$3,$4,$5,$6)`,
    [organizationId, owner.archiveId, owner.context.nodeId, path, createHash('sha256').update(bytes).digest('hex'), Buffer.byteLength(bytes)])
    const recordedBytes = { completed: 'completed', missing: 'gone', referenced: 'retained', unsafe: 'before', foreign: 'foreign' }
    for (const [key, bytes] of Object.entries(recordedBytes)) {
      const owner = key === 'foreign' ? b! : a!
      await enqueueFile(paths[key as keyof typeof paths], bytes, owner)
    }
    const claims = await Promise.all([a!.service.cleanupDue(), a!.service.cleanupDue()])
    expect(claims[0]! + claims[1]!).toBe(3)
    await expect(stat(paths.completed)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(paths.missing)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await stat(paths.referenced)).isFile()).toBe(true)
    expect((await stat(paths.foreign)).isFile()).toBe(true)
    expect((await stat(paths.unsafe)).isDirectory()).toBe(true)
    const pending = (await db.query<{ local_path: string; attempts: number; unleased: boolean; deferred: boolean }>(`SELECT local_path,attempts,lease_until IS NULL unleased,next_attempt_at>created_at deferred
      FROM harness.conversation_archive_file_cleanup WHERE organization_id=$1 ORDER BY local_path`, [organizationId])).rows
    expect(pending).toEqual([
      { local_path: paths.unsafe, attempts: 1, unleased: true, deferred: true },
      { local_path: paths.foreign, attempts: 0, unleased: true, deferred: false },
    ].sort((left, right) => left.local_path.localeCompare(right.local_path)))
    expect(await a!.service.cleanupDue()).toBe(0)
    expect(await b!.service.cleanupDue()).toBe(1)
    await expect(stat(paths.foreign)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await db.query('SELECT local_path,lease_until FROM harness.conversation_archive_file_cleanup WHERE organization_id=$1', [organizationId])).rows).toEqual([{ local_path: paths.unsafe, lease_until: null }])

    for (const committed of [false, true]) {
      const path = join(directory, `interrupted-${String(committed)}.bin`)
      await writeFile(path, 'retired')
      await enqueueFile(path, 'retired')
      const lane = Object.create(db) as Pool
      lane.connect = (async () => {
        const client = await db.connect()
        const original = client.query.bind(client)
        const interrupted = Object.create(client) as PoolClient
        interrupted.release = client.release.bind(client)
        interrupted.query = new Proxy(original, {
          apply(target, _receiver, args: Parameters<PoolClient['query']>) {
            if (args[0] !== 'COMMIT') return target(...args)
            return (async () => {
              if (committed) await original('COMMIT')
              throw new Error('cleanup commit acknowledgement interrupted')
            })()
          },
        })
        return interrupted
      }) as Pool['connect']
      const interrupted = new ConversationArchiveService({ ...a!.context, pool: lane }, 30, undefined, false, undefined, undefined, new ArchiveFileStaging(directory))
      await expect(interrupted.cleanupDue()).rejects.toThrow('cleanup commit acknowledgement interrupted')
      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await readdir(join(directory, 'archive-file-staging'))).some(name => name.endsWith('.attachment'))).toBe(true)
      await writeFile(path, 'next attachment')
      expect(await a!.service.cleanupDue()).toBe(committed ? 0 : 1)
      await expect(readFile(path, 'utf8')).resolves.toBe('next attachment')
    }
    const staging = join(directory, 'archive-file-staging')
    expect(await readdir(staging)).toEqual([])

    for (const pendingUpload of [false, true]) {
      const file = join(directory, `restored-${String(pendingUpload)}.bin`), content = 'original attachment'
      await writeFile(file, content)
      await enqueueFile(file, content)
      const callbacks: ((current?: ConversationArchiveService) => Promise<void>)[] = []
      await transaction(db, async client => {
        const service = new ConversationArchiveService(a!.context, 30, undefined, false, undefined, client, new ArchiveFileStaging(directory))
        expect(await service.cleanupDue(1, callbacks)).toBe(1)
      })
      expect(callbacks).toHaveLength(1)
      const payload = (await readdir(staging)).find(name => name.endsWith('.attachment'))!
      expect(await readFile(join(staging, payload), 'utf8')).toBe(content)
      await transaction(db, async client => {
        await client.query(`INSERT INTO harness.content_files(organization_id,runtime_id,owner_user_id,session_id,kind,local_path,sha256,byte_length,media_type)
          VALUES($1,$2,$3,$4,'attachment',$5,$6,$7,'text/plain')`, [organizationId, a!.runtimeId, account.id, a!.sessionId,
          file, createHash('sha256').update(content).digest('hex'), Buffer.byteLength(content)])
        if (pendingUpload) await callbacks[0]!(a!.service)
      })
      if (pendingUpload) {
        expect(await readFile(join(staging, payload), 'utf8')).toBe(content)
        expect((await db.query(`UPDATE harness.conversation_archive_file_cleanup SET lease_until=NULL
          WHERE organization_id=$1 AND local_path=$2 AND lease_until>now()`, [organizationId, file])).rowCount).toBe(1)
        expect(await a!.service.cleanupDue()).toBe(0)
      } else await callbacks[0]!(a!.service)
      expect(await readFile(file, 'utf8')).toBe(content)
      expect(await readdir(staging)).toEqual([])
      expect((await db.query('SELECT FROM harness.conversation_archive_file_cleanup WHERE organization_id=$1 AND local_path=$2',
        [organizationId, file])).rowCount).toBe(0)
    }

    const predecessor = join(directory, 'predecessor.bin')
    await db.query('INSERT INTO harness.conversation_archive_file_cleanup(organization_id,archive_id,node_id,local_path) VALUES($1,$2,$3,$4)',
      [organizationId, a!.archiveId, a!.context.nodeId, predecessor])
    await writeFile(predecessor, 'current attachment')
    expect(await a!.service.cleanupDue()).toBe(0)
    expect(await a!.service.cleanupDue()).toBe(0)
    await expect(readFile(predecessor, 'utf8')).resolves.toBe('current attachment')
    expect((await db.query(`SELECT attempts, next_attempt_at='infinity' quarantined,lease_until IS NULL unleased
      FROM harness.conversation_archive_file_cleanup WHERE organization_id=$1 AND local_path=$2`, [organizationId, predecessor])).rows)
      .toEqual([{ attempts: 1, quarantined: true, unleased: true }])

    const migrated = join(directory, 'migration-attachment.bin')
    await writeFile(migrated, 'retained through migration')
    await db.query('INSERT INTO harness.conversation_archive_file_cleanup(organization_id,archive_id,node_id,local_path) VALUES($1,$2,$3,$4)',
      [organizationId, a!.archiveId, a!.context.nodeId, migrated])
    const quarantineMigration = new URL('../deploy/postgres/migrations/155_archive_cleanup_quarantine.sql', import.meta.url)
    await db.query(await readFile(quarantineMigration, 'utf8'))
    expect(await a!.service.cleanupDue()).toBe(0)
    expect((await db.query(`SELECT attempts, next_attempt_at='infinity' quarantined
      FROM harness.conversation_archive_file_cleanup WHERE organization_id=$1 AND local_path=$2`, [organizationId, migrated])).rows)
      .toEqual([{ attempts: 0, quarantined: true }])
    await expect(readFile(migrated, 'utf8')).resolves.toBe('retained through migration')
  })

  it('keeps conflicting byte proofs with the quarantined path when the archive is settled', async () => {
    const db = pool!, directory = root!, slug = randomUUID(), sessionId = randomUUID()
    const organizationId = (await db.query<{ id: string }>(`INSERT INTO harness.organizations(slug,display_name)
      VALUES($1,'Attachment proof quarantine') RETURNING id`, [slug])).rows[0]!.id
    const account = (await db.query<{ id: string; public_id: string }>(`INSERT INTO harness.users(organization_id,username,display_name,home_path)
      VALUES($1,'owner','Owner',$2) RETURNING id,public_id`, [organizationId, directory])).rows[0]!
    await db.query('INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,$2)', [organizationId, 'archive-computer'])
    const context = await resolvePostgresRuntimeContext(db, slug, 'archive-computer')
    const runtimeId = (await db.query<{ runtime_id: RuntimeId }>(`INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port,storage_layout)
      VALUES($1,$2,$3,48000,'isolated') RETURNING runtime_id`, [organizationId, account.id, context.nodeId])).rows[0]!.runtime_id
    const service = new ConversationArchiveService(context, 30, undefined, false, undefined, undefined, new ArchiveFileStaging(directory))
    await new ConversationRepository(db, { organizationId, runtimeId }).create({ id: sessionId, organizationId, runtimeId,
      creatorUserId: account.id, sessionFormatVersion: 1, createdAt: 1000, visibility: 'personal' })
    const runtime = { kind: 'user' as const, id: Number(account.public_id), runtimeId }
    const archiveId = await service.syncSnapshot({ rootSessionId: sessionId, runtime, creatorUserId: runtime.id, syncRevision: 1 })
    const conflicting = join(directory, 'conflicting.bin'), certain = join(directory, 'certain.bin'), body = 'attachment'
    const bytes = Buffer.byteLength(body), digest = createHash('sha256').update(body).digest('hex'), otherDigest = 'f'.repeat(64)
    await Promise.all([writeFile(conflicting, body), writeFile(certain, body)])
    for (const [path, sha256, size] of [[conflicting, digest, bytes], [conflicting, digest, bytes + 1],
      [conflicting, otherDigest, bytes], [conflicting, digest, bytes], [certain, digest, bytes], [certain, digest, bytes]]) {
      await db.query(`INSERT INTO harness.content_files(organization_id,runtime_id,owner_user_id,session_id,kind,local_path,sha256,byte_length,media_type)
        VALUES($1,$2,$3,$4,'attachment',$5,$6,$7,'text/plain')`, [organizationId, runtimeId, account.id, sessionId, path, sha256, size])
    }
    await db.query(`INSERT INTO harness.conversation_archive_file_cleanup(organization_id,archive_id,node_id,local_path,expected_sha256,expected_bytes,lease_until)
      VALUES($1,$2,$3,$4,$5,$6,now()+interval '1 minute')`, [organizationId, archiveId, context.nodeId, conflicting, digest, bytes])

    expect(await service.purge(archiveId)).toBe(true)
    expect(await service.settle(archiveId)).toMatchObject({ state: 'purged', syncState: 'synced' })
    expect((await db.query('SELECT FROM harness.content_files WHERE organization_id=$1 AND session_id=$2', [organizationId, sessionId])).rowCount).toBe(0)
    expect(await service.cleanupDue()).toBe(1)
    expect(await service.cleanupDue()).toBe(0)
    await expect(stat(certain)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(conflicting, 'utf8')).resolves.toBe(body)
    expect((await db.query(`SELECT local_path,expected_sha256,expected_bytes,next_attempt_at='infinity' quarantined,
      lease_until IS NULL unleased,attempts,last_error::jsonb evidence FROM harness.conversation_archive_file_cleanup
      WHERE organization_id=$1 AND archive_id=$2`, [organizationId, archiveId])).rows).toEqual([{
      local_path: conflicting, expected_sha256: null, expected_bytes: null, quarantined: true, unleased: true, attempts: 0,
      evidence: { reason: 'conflicting-attachment-proofs', proofs: [
        { sha256: digest, bytes: String(bytes) }, { sha256: digest, bytes: String(bytes + 1) }, { sha256: otherDigest, bytes: String(bytes) },
      ] },
    }])
  })
})
