/** Upgrade released governance schemas in disposable databases with retained user data. */
import { randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import { createPostgresPool, runMigrations, transaction, verifyReleaseMigrationLedger } from '../src/postgres/database.ts'
import { postgresTestDatabaseUrl, provisionPostgresTestDatabase } from './postgres-test-database.mjs'

const databaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const migrations = join(import.meta.dirname, '../deploy/postgres/migrations')
const describePg = databaseUrl === undefined ? describe.skip : describe

async function fromVersion(
  version: number,
  check: (db: Pool, org: string, user: string, node: string, previous: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'hgw-retained-upgrade-'))
  const database = await provisionPostgresTestDatabase(databaseUrl!)
  const db = createPostgresPool(database.url, { max: 1 })
  try {
    const files = (await readdir(migrations)).filter(file => file.endsWith('.sql') && Number(file.slice(0, 3)) <= version)
    await Promise.all(files.map(file => copyFile(join(migrations, file), join(root, file))))
    await runMigrations(db, root)
    const org = (await db.query("INSERT INTO harness.organizations(slug,display_name) VALUES('retained','Retained') RETURNING id")).rows[0].id
    const owner = (await db.query("INSERT INTO harness.users(organization_id,username,display_name,home_path) VALUES($1,'owner','Owner','/owner') RETURNING id", [org])).rows[0].id
    const node = (await db.query("INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'first') RETURNING id", [org])).rows[0].id
    await check(db, org, owner, node, root)
  } finally {
    await db.end()
    await database.drop()
    await rm(root, { recursive: true, force: true })
  }
}

describePg('retained account upgrades', () => {
  it('adds an empty plugin start guard to retained assignments and rejects a 176 fallback', async () => {
    await fromVersion(176, async (db, org, user, node, previous) => {
      const { rows: [assignment] } = await db.query<{ runtime_id: string }>(`
        INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port)
        VALUES($1,$2,$3,48000) RETURNING runtime_id`, [org, user, node])
      expect(await verifyReleaseMigrationLedger(db, previous, true)).toBe(true)
      expect(await verifyReleaseMigrationLedger(db, migrations, true)).toBe(false)
      expect((await runMigrations(db, migrations)).applied[0]).toBe(177)
      expect(await verifyReleaseMigrationLedger(db, migrations, true)).toBe(true)
      expect(await verifyReleaseMigrationLedger(db, previous, true)).toBe(false)
      const id = assignment!.runtime_id
      expect((await db.query('SELECT plugin_start_guard FROM harness.instances WHERE organization_id=$1 AND runtime_id=$2', [org, id])).rows)
        .toEqual([{ plugin_start_guard: null }])
      const save = (value: string | null) => db.query(
        'UPDATE harness.instances SET plugin_start_guard=$3 WHERE organization_id=$1 AND runtime_id=$2', [org, id, value])
      for (const phase of ['editing', 'pending', 'testing', 'paused']) {
        expect((await save(JSON.stringify({ phase }))).rowCount).toBe(1)
      }
      for (const invalid of [null, [], {}, { phase: null }, { phase: 'unknown' }, { phase: 'paused', data: '界'.repeat(1400) }]) {
        await expect(save(JSON.stringify(invalid))).rejects.toMatchObject({ code: '23514' })
      }
      expect((await save(null)).rowCount).toBe(1)
    })
  })

  it.each([81, 158])('recovers desktop owner generations when upgrading from v%s', async (version) => {
    await fromVersion(version, async (db, org, user, node) => {
      await db.query(`INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port,generation)
        VALUES($1,$2,$3,48000,3)`, [org, user, node])
      const account = (await db.query('SELECT public_id FROM harness.users WHERE id=$1', [user])).rows[0]
      const project = (await db.query(`INSERT INTO harness.projects(organization_id,name,created_by)
        VALUES($1,'Desk',$2) RETURNING id,public_id`, [org, user])).rows[0]
      const key = `${org}/${node}/main`
      await db.query(`INSERT INTO harness.desktop_resources(resource_key,node,desktop,updated_at)
        VALUES($1,$2,'main',0)`, [key, node])
      const holder = (kind: string, id: string, generation: number) =>
        JSON.stringify({ organization: org, runtime: { kind, id: Number(id), generation } })
      await db.query(`INSERT INTO harness.desktop_grants(grant_id,resource_key,fencing,holder_key,holder_json,request_id,state,acquired_at,heartbeat_at)
        VALUES('g1',$1,1,'owner',$2,'r1','released',0,0),('g2',$1,2,'team',$3,'r2','held',0,0)`,
      [key, holder('user', account.public_id, 11), holder('project', project.public_id, 27)])
      await db.query(`INSERT INTO harness.desktop_queue(queue_id,resource_key,position,holder_key,holder_json,request_id,state,queued_at)
        VALUES('q1',$1,1,'owner',$2,'r3','queued',0)`, [key, holder('user', account.public_id, 42)])
      await runMigrations(db, migrations)
      const observations = await db.query(`SELECT owner_kind,owner_id,last_generation::int AS generation
        FROM harness.runtime_owner_generations WHERE organization_id=$1 AND node_id=$2 ORDER BY owner_kind`, [org, node])
      expect(observations.rows).toEqual([
        { owner_kind: 'project', owner_id: project.id, generation: 27 },
        { owner_kind: 'user', owner_id: user, generation: 42 },
      ])
      const started = await db.query(`UPDATE harness.instances SET desired_state='running',observed_state='starting',
        generation=generation+1,runtime_token_hash=gen_random_bytes(32)
        WHERE user_id=$1 AND assigned_node_id=$2 RETURNING generation::int`, [user, node])
      expect(started.rows).toEqual([{ generation: 43 }])
    })
  })

  it('preserves a later generation and ignores desktops assigned to another organization', async () => {
    await fromVersion(158, async (db, org, user, node) => {
      await db.query(`INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port,generation)
        VALUES($1,$2,$3,48000,50)`, [org, user, node])
      const publicId = (await db.query('SELECT public_id FROM harness.users WHERE id=$1', [user])).rows[0].public_id
      const local = `${org}/${node}/main`
      const other = `${randomUUID()}/${node}/main`
      await db.query(`INSERT INTO harness.desktop_resources(resource_key,node,desktop,updated_at)
        VALUES($1,$3,'main',0),($2,$3,'main',0)`, [local, other, node])
      const holder = (generation: number) => JSON.stringify({ runtime: { kind: 'user', id: Number(publicId), generation } })
      await db.query(`INSERT INTO harness.desktop_queue(queue_id,resource_key,position,holder_key,holder_json,request_id,state,queued_at)
        VALUES('q1',$1,1,'owner',$3,'r1','queued',0),('q2',$2,1,'owner',$4,'r2','queued',0)`,
      [local, other, holder(35), holder(92)])
      await runMigrations(db, migrations)
      const latest = await db.query(`SELECT last_generation::int FROM harness.runtime_owner_generations
        WHERE organization_id=$1 AND node_id=$2 AND owner_kind='user' AND owner_id=$3`, [org, node, user])
      expect(latest.rows).toEqual([{ last_generation: 50 }])
      expect((await runMigrations(db, migrations)).applied).toEqual([])
    })
  })

  it.each(['plugin', 'document'])('preserves unassigned %s data only for a deleted owner', async (kind) => {
    await fromVersion(60, async (db, org, user) => {
      if (kind === 'plugin') {
        await db.query('INSERT INTO harness.plugin_states(organization_id,user_id,revision) VALUES($1,$2,42)', [org, user])
      } else {
        await db.query(`INSERT INTO harness.document_catalog(organization_id,scope_kind,scope_user_id,runtime_doc_id,
          name,bytes,media_type,modified_at_ms) VALUES($1,'personal',$2,'letter','letter',6,'text/plain',123)`, [org, user])
      }
      await expect(runMigrations(db, migrations)).rejects.toMatchObject({ code: '23514' })
      await db.query("UPDATE harness.users SET deleted_at=now(),status='disabled' WHERE id=$1", [user])
      await runMigrations(db, migrations)
      if (kind === 'plugin') {
        expect((await db.query('SELECT revision::integer,runtime_id FROM harness.plugin_states')).rows)
          .toEqual([{ revision: 42, runtime_id: null }])
        await expect(db.query('UPDATE harness.plugin_states SET revision=43')).rejects.toMatchObject({ code: '23514' })
      } else {
        expect((await db.query('SELECT runtime_doc_id,node_id FROM harness.document_catalog')).rows)
          .toEqual([{ runtime_doc_id: 'letter', node_id: null }])
        await expect(db.query("UPDATE harness.document_catalog SET name='changed'")).rejects.toMatchObject({ code: '23514' })
      }
      expect((await db.query('SELECT * FROM harness.instances WHERE user_id=$1', [user])).rows).toEqual([])
    })
  })

  it('retains a multi-node archive cleanup without assigning a computer or making it runnable', async () => {
    await fromVersion(86, async (db, org, user) => {
      await db.query("INSERT INTO harness.compute_nodes(organization_id,name) VALUES($1,'second')", [org])
      await db.query(`INSERT INTO harness.conversation_archive_records(organization_id,root_session_id,runtime_kind,runtime_public_id,creator_user_id)
        SELECT organization_id,'retained','user',public_id,id FROM harness.users WHERE id=$1`, [user])
      await db.query(`INSERT INTO harness.conversation_archive_file_cleanup(organization_id,root_session_id,local_path)
        VALUES($1,'retained','/owner/old')`, [org])
      await runMigrations(db, migrations)
      const task = await db.query(`SELECT c.node_id,c.local_path,c.next_attempt_at='infinity' paused,a.legacy_unassigned
        FROM harness.conversation_archive_file_cleanup c JOIN harness.conversation_archive_records a USING(organization_id,archive_id)`)
      expect(task.rows).toEqual([{ node_id: null, local_path: '/owner/old', paused: true, legacy_unassigned: true }])
      await expect(db.query('UPDATE harness.conversation_archive_file_cleanup SET next_attempt_at=now()'))
        .rejects.toMatchObject({ code: '23514', constraint: 'archive_cleanup_computer' })
    })
  })

  it('keeps a document source digest independent of the reader time zone', async () => {
    await fromVersion(83, async (db, org, user, node) => {
      await db.query('INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port) VALUES($1,$2,$3,48000)', [org, user, node])
      await db.query(`INSERT INTO harness.document_projection_checkpoints(organization_id,scope_kind,scope_user_id,root_id)
        VALUES($1,'personal',$2,gen_random_uuid())`, [org, user])
      await runMigrations(db, migrations)
      const digest = async () => (await db.query('SELECT harness.personal_document_source_digest($1,$2,$3) value', [org, node, user])).rows[0].value
      await db.query("SET TIME ZONE 'UTC'")
      const utc = await digest()
      await db.query("SET TIME ZONE 'Asia/Singapore'")
      expect(await digest()).toBe(utc)
      await db.query("UPDATE harness.document_projection_checkpoints SET updated_at=updated_at + interval '1 hour'")
      expect(await digest()).not.toBe(utc)
    })
  })

  it('pins a verified legacy approval zone and refuses to re-sign an unexplained digest', async () => {
    await fromVersion(157, async (db, org, user, node) => {
      await db.query('INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port) VALUES($1,$2,$3,48000)', [org, user, node])
      const root = (await db.query(`INSERT INTO harness.document_projection_checkpoints(organization_id,node_id,scope_kind,scope_user_id,root_id)
        VALUES($1,$2,'personal',$3,gen_random_uuid()) RETURNING root_id`, [org, node, user])).rows[0].root_id
      const volume = (await db.query(`INSERT INTO harness.node_content_volumes(organization_id,node_id,volume_id,cluster_id,database_oid)
        VALUES($1,$2,gen_random_uuid(),'1234',123) RETURNING volume_id`, [org, node])).rows[0].volume_id
      const values = [org, node, user, root, volume]
      await db.query("SET TIME ZONE 'Asia/Singapore'")
      await transaction(db, async (tx) => {
        await tx.query(`INSERT INTO harness.personal_document_imports(organization_id,node_id,user_id,root_id,volume_id,actor_id,catalog_digest,
          physical_digest,source_count,history_count,sequence,ordinal)
          VALUES($1,$2,$3,$4,$5,$3,harness.personal_document_source_digest($1,$2,$3),repeat('0',64),0,0,0,0)`, values)
        await tx.query(`INSERT INTO harness.document_scope_placement(organization_id,node_id,scope_kind,scope_id,root_id,volume_id,writer_epoch,publication_revision)
          VALUES($1,$2,'personal',$3,$4,$5,1,0)`, values)
      })
      await db.query("SET TIME ZONE 'UTC'")
      await expect(runMigrations(db, migrations)).rejects.toMatchObject({ code: '23514' })
      await db.query("SET TIME ZONE 'Asia/Singapore'")
      await runMigrations(db, migrations)
      await db.query("SET TIME ZONE 'UTC'")
      expect((await db.query("SELECT harness.historical_personal_document_proven($1,$2,'personal',$3,$4,$5) proven", values)).rows)
        .toEqual([{ proven: true }])
    })
  })

  it('keeps confirmed human search text and the matching archive title when a prefix resembles an injection', async () => {
    await fromVersion(24, async (db, org, user, node) => {
      await db.query('INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port) VALUES($1,$2,$3,48000)', [org, user, node])
      await db.query(`INSERT INTO harness.conversation_sessions(
        id,organization_id,creator_user_id,session_format_version,created_at,updated_at,visibility,root_session_id,cwd)
        VALUES('history',$1,$2,0,now(),now(),'personal','history','/owner')`, [org, user])
      const title = 'Current runtime context for my project'
      await db.query(`INSERT INTO harness.conversation_archive_records(organization_id,root_session_id,runtime_kind,runtime_public_id,creator_user_id,title)
        SELECT organization_id,'history','user',public_id,id,$2 FROM harness.users WHERE id=$1`, [user, title])
      for (const [seq, kind] of ['user', 'runtime-context'].entries()) {
        const content = seq === 0 ? title : 'Current runtime context injected'
        const event = JSON.stringify({ type: 'user/message', data: { source: { kind }, content: [{ type: 'text', text: content }] } })
        await db.query(`INSERT INTO harness.conversation_events(session_id,seq,event_type,occurred_at,event,payload_bytes)
          VALUES('history',$1,'user/message',now(),$2::json,octet_length($2::text))`, [seq, event])
        await db.query("INSERT INTO harness.conversation_search(session_id,event_seq,role,content,occurred_at) VALUES('history',$1,'user',$2,now())", [seq, content])
        await db.query(`INSERT INTO harness.conversation_archive_search(organization_id,root_session_id,session_id,event_seq,role,content,occurred_at)
          VALUES($1,'history','history',$2,'user',$3,now())`, [org, seq, content])
      }
      await runMigrations(db, migrations)
      expect((await db.query('SELECT content FROM harness.conversation_search')).rows).toEqual([{ content: title }])
      expect((await db.query('SELECT content FROM harness.conversation_archive_search')).rows).toEqual([{ content: title }])
      expect((await db.query('SELECT title FROM harness.conversation_archive_records')).rows).toEqual([{ title }])
    })
  })
})
