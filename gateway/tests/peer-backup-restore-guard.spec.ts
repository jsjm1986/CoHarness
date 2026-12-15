/** Exercise the peer control statements on synthetic rows in one rollback-only transaction. */
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { PEER_BACKUP_RESTORE_PREFIX, PEER_BACKUP_RESTORE_SUFFIX } from '../src/peer-backup-restore-guard.ts'
import { createPostgresPool, runMigrations } from '../src/postgres/database.ts'
import { postgresTestDatabaseUrl, provisionPostgresTestDatabase } from './postgres-test-database.mjs'

const url = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)

it.skipIf(!url)('retains immutable recovery approvals and their destination parents during policy reconciliation', async () => {
  const db = await provisionPostgresTestDatabase(url!)
  const pool = createPostgresPool(db.url, { max: 1 })
  try {
    await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
    const tx = await pool.connect()
    try {
      await tx.query('BEGIN')
      const org = randomUUID(), source = randomUUID(), target = randomUUID(), policy = randomUUID(), point = randomUUID()
      await tx.query("INSERT INTO harness.organizations(id,slug,display_name) VALUES($1,$2,'Test')", [org, 'peer-' + org])
      await tx.query("INSERT INTO harness.compute_nodes(id,organization_id,name) VALUES($1,$2,'source'),($3,$2,'target')", [source, org, target])
      const user = (await tx.query<{ id: string }>("INSERT INTO harness.users(organization_id,username,display_name,home_path) VALUES($1,'owner','Owner','/owner') RETURNING id", [org])).rows[0]!.id
      await tx.query(`INSERT INTO harness.peer_backup_policies(id,organization_id,scope_kind,scope_id,source_node_id,target_node_id,
        tier,enabled,revision,quota_bytes,append_hash,recovery_hash)
        VALUES($1,$2,'governance',$2,$3,$4,'ordinary',false,3,4096,repeat('a',64),repeat('b',64))`, [policy,org,source,target])
      await tx.query(`INSERT INTO harness.peer_backup_points(id,organization_id,policy_id,revision,writer_epoch,watermark,
        snapshot_id,manifest_digest,covered_count,gap_count,protected_through)
        VALUES($1,$2,$3,1,1,0,repeat('c',64),repeat('d',64),1,0,now())`, [point,org,policy])
      await tx.query('SAVEPOINT no_approval')
      await tx.query(PEER_BACKUP_RESTORE_PREFIX)
      await tx.query('DELETE FROM harness.peer_backup_points')
      await tx.query(PEER_BACKUP_RESTORE_SUFFIX)
      expect((await tx.query('SELECT id FROM harness.peer_backup_points')).rows).toEqual([{ id: point }])
      await tx.query('ROLLBACK TO SAVEPOINT no_approval')
      await tx.query(`INSERT INTO harness.peer_backup_recovery_access(id,organization_id,policy_id,policy_revision,point_id,
        repository_node_id,reader_node_id,credential_hash,topology_revision,write_epoch,approved_by,expires_at,revoked_at)
        VALUES($1,$2,$3,1,$4,$5,$6,repeat('e',64),1,1,$7,now(),now())`, [randomUUID(),org,policy,point,target,source,user])
      const access = 'SELECT * FROM harness.peer_backup_recovery_access'
      const original = (await tx.query(access)).rows
      await tx.query(PEER_BACKUP_RESTORE_PREFIX)
      await tx.query(`UPDATE harness.peer_backup_policies SET enabled=true,revision=1,append_hash=repeat('f',64)`)
      await tx.query('SAVEPOINT current_history')
      for (const change of [
        'DELETE FROM hgw_peer_point_saved',
        'UPDATE hgw_peer_point_saved SET watermark=1',
        'UPDATE hgw_peer_policy_saved SET (source_node_id,target_node_id)=(target_node_id,source_node_id)',
      ]) {
        await tx.query(change)
        await expect(tx.query(PEER_BACKUP_RESTORE_SUFFIX)).rejects.toThrow('approval differs from destination history')
        await tx.query('ROLLBACK TO SAVEPOINT current_history')
      }
      await tx.query(PEER_BACKUP_RESTORE_SUFFIX)
      expect((await tx.query(access)).rows).toEqual(original)
      expect((await tx.query('SELECT id,enabled,revision,append_hash FROM harness.peer_backup_policies')).rows)
        .toEqual([{ id: policy, enabled: false, revision: 4, append_hash: 'a'.repeat(64) }])
      expect((await tx.query('SELECT id,policy_id FROM harness.peer_backup_points')).rows).toEqual([{ id: point, policy_id: policy }])
    } finally {
      await tx.query('ROLLBACK')
      tx.release()
    }
  } finally { try { await pool.end() } finally { await db.drop() } }
})
