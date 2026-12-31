/** Maintenance windows, writer convergence, restore fencing, node status, and the operation ledger. @module */
import { postgresTestDatabaseUrl, provisionPostgresTestDatabase } from './postgres-test-database.mjs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Pool, PoolClient } from 'pg'
import { createPostgresPool, runMigrations, transaction } from '../src/postgres/database.ts'
import { DEPLOYMENT_DATA_LOCK, PostgresMaintenanceService } from '../src/postgres/maintenance-service.ts'
import { PostgresBackupService } from '../src/postgres/backup-service.ts'
import { acquireDeploymentDataLock } from '../src/postgres/deployment-lock.ts'
import { createExecutionRows } from './execution-fixture.ts'

const baseDatabaseUrl = postgresTestDatabaseUrl(process.env.HGW_TEST_DATABASE_URL)
const isolatedDatabase = baseDatabaseUrl === undefined ? undefined : await provisionPostgresTestDatabase(baseDatabaseUrl)
const databaseUrl = isolatedDatabase?.url
afterAll(async () => { await isolatedDatabase?.drop() })
const describePg = databaseUrl === undefined ? describe.skip : describe
let pool: Pool
async function fixture(running = false) {
  const value = await createExecutionRows(pool)
  if (!running) await pool.query("UPDATE harness.instances SET observed_state='stopped',desired_state='stopped' WHERE organization_id=$1", [value.organizationId])
  return value
}
const STALE_MS = 60_000

function switchReport() {
  return { bootId: randomUUID(), value: { releaseId: 'running', build: null, installation: null } }
}

// Observe each rejection immediately. Release the blocker's locks before draining workers, even on a failed assertion.
async function withBlocker(schedule: (client: PoolClient, start: (work: Promise<unknown>) => void) => Promise<void>) {
  const workers: Promise<PromiseSettledResult<unknown>[]>[] = []
  let results: PromiseSettledResult<unknown>[]
  try {
    await transaction(pool, client => schedule(client, work => { workers.push(Promise.allSettled([work])) }))
  } finally {
    results = (await Promise.all(workers)).flat()
  }
  return results
}

// This file owns the entire disposable database. Read waiters outside the blocker's transaction.
async function blockedWorkers(): Promise<number> {
  const result = await pool.query<{ waiting: number }>(`SELECT count(*)::integer AS waiting FROM pg_stat_activity
    WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0`)
  return result.rows[0]!.waiting
}

describePg('Gateway maintenance control', () => {
  beforeAll(async () => {
    pool = createPostgresPool(databaseUrl!, { max: 10 })
    await pool.query('DROP SCHEMA IF EXISTS harness CASCADE')
    await runMigrations(pool, resolve(import.meta.dirname, '../deploy/postgres/migrations'))
  })
  afterAll(async () => { await pool?.end() })

  it('excludes a competing data operation and maintenance exit until the applier releases its connection', async () => {
    const f = await fixture(), maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    const lease = await acquireDeploymentDataLock(pool)
    try {
      await expect(acquireDeploymentDataLock(pool)).rejects.toMatchObject({ status: 409, message: 'deployment-data-operation-already-running' })
      await expect(maintenance.exitMaintenance(null)).rejects.toMatchObject({ status: 409 })
      expect((await maintenance.state()).mode).toBe('maintenance')
    } finally { await lease[Symbol.asyncDispose]() }
    await lease[Symbol.asyncDispose]()
    expect((await maintenance.exitMaintenance(null)).mode).toBe('serving')
  })

  it('aborts the applier when its lock connection is lost and allows a new recovery owner', async () => {
    const lease = await acquireDeploymentDataLock(pool)
    try {
      const result = await pool.query<{ pid: number }>(`SELECT pid FROM pg_locks
        WHERE locktype='advisory' AND objid=hashtext($1)::oid
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND granted`, [DEPLOYMENT_DATA_LOCK])
      expect(result.rows).toHaveLength(1)
      await pool.query('SELECT pg_terminate_backend($1)', [result.rows[0]!.pid])
      await vi.waitFor(() => expect(lease.signal.aborted).toBe(true))
    } finally { await lease[Symbol.asyncDispose]() }
    await using next = await acquireDeploymentDataLock(pool)
    expect(next.signal.aborted).toBe(false)
  })

  it('opens and closes a maintenance window with an operation ledger', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const entered = await maintenance.enterMaintenance(f.admin.id, 'apply v41')
    expect(entered.mode).toBe('maintenance')
    expect(entered.maintenanceEpoch).toBe('1')
    expect(entered.reason).toBe('apply v41')
    const again = await maintenance.enterMaintenance(f.peer.id, 'other window')
    expect(again.maintenanceEpoch).toBe('1')
    expect(again.reason).toBe('apply v41')
    const exited = await maintenance.exitMaintenance(f.admin.id)
    expect(exited.mode).toBe('serving')
    const operations = await maintenance.listOperations()
    expect(operations.map(op => op.kind)).toEqual(['exit-maintenance', 'enter-maintenance'])
    expect(operations[0]!.createdBy).toBe(f.admin.id)
    await expect(maintenance.exitMaintenance(f.admin.id)).rejects.toMatchObject({ status: 409, message: 'not-in-maintenance' })
  })

  it('reports the actual release heartbeat, keeps activation history and labels an older writer', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const node = async () => (await maintenance.administration(f.admin.id)).nodes.find(value => value.nodeId === f.context.nodeId)
    const bootId = randomUUID()
    const value = { releaseId: 'candidate', build: null, installation: null }
    await maintenance.heartbeat(0n, 0, 1n, { bootId, value })
    await maintenance.heartbeat(0n, 0, 1n, { bootId, value })
    expect((await node())?.release).toMatchObject({ current: true, value })
    expect((await maintenance.listOperations()).map(operation => operation.id)).toEqual([bootId])

    await maintenance.heartbeat(0n, 0, 1n)
    expect((await node())?.release).toMatchObject({ current: false, value })

    const fallback = { ...value, releaseId: 'fallback' }
    await maintenance.heartbeat(0n, 0, 1n, { bootId: randomUUID(), value: fallback })
    expect((await node())?.release).toMatchObject({ current: true, value: fallback })
    expect((await maintenance.listOperations()).map(operation => operation.kind)).toEqual(['apply', 'apply'])

    await pool.query("UPDATE harness.compute_nodes SET last_heartbeat_at=now()-interval '2 minutes' WHERE id=$1", [f.context.nodeId])
    expect((await node())?.release).toMatchObject({ current: false, value: fallback })
  })

  it('commits both release heartbeat rows together and keeps the original startup time on refresh', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const release = { bootId: randomUUID(), value: { releaseId: 'running', build: null, installation: null } }
    const reader = await pool.connect()
    try {
      const committed = async () => (await reader.query<{
        startup: string
        observed: string
        sameTransaction: boolean
        sameTime: boolean
      }>(`SELECT o.created_at::text AS startup, n.last_heartbeat_at::text AS observed,
                 n.xmin=o.xmin AS "sameTransaction",
                 o.started_at=o.created_at AND o.finished_at=o.started_at
                   AND o.detail->'releaseObservedAt'=to_jsonb(n.last_heartbeat_at)
                   AND o.detail->'releaseHeartbeat'=to_jsonb(EXTRACT(EPOCH FROM n.last_heartbeat_at)) AS "sameTime"
            FROM harness.compute_nodes n JOIN harness.deployment_operations o ON o.organization_id=n.organization_id
           WHERE n.id=$1 AND o.id=$2 AND o.node_name=n.name AND o.detail->'releaseNodeId'=to_jsonb(n.id)`,
      [f.context.nodeId, release.bootId])).rows
      await maintenance.heartbeat(0n, 1, 1n)
      expect(await committed()).toEqual([])
      await maintenance.heartbeat(0n, 1, 1n, release)
      const first = await committed()
      expect(first).toHaveLength(1)
      expect(first[0]).toMatchObject({ sameTransaction: true, sameTime: true, startup: first[0]!.observed })
      await maintenance.heartbeat(0n, 0, 1n, release)
      const next = await committed()
      expect(next).toHaveLength(1)
      expect(next[0]).toMatchObject({ sameTransaction: true, sameTime: true, startup: first[0]!.startup })
      expect(next[0]!.observed).not.toBe(first[0]!.observed)
    } finally { reader.release() }
  })

  it.each([
    'restore', 'organization', 'node', 'name', 'status', 'operator', 'error', 'timing', 'release', 'build', 'other fields',
    'missing heartbeat', 'missing observation', 'organization only', 'kind only',
  ])('rolls back both release heartbeat rows on a conflict with %s', async (conflict) => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const value = { releaseId: 'running', build: null, installation: null }
    const bootId = conflict === 'restore'
      ? await maintenance.logOperation('restore', 'pending', f.admin.id, { backupId: randomUUID() })
      : randomUUID()
    if (conflict !== 'restore') {
      const owner = conflict === 'organization' ? (await fixture()).context : f.context
      await new PostgresMaintenanceService(owner, STALE_MS).heartbeat(0n, 3, 1n, { bootId, value })
    }
    if (conflict === 'organization only') {
      const other = await fixture()
      await pool.query('UPDATE harness.deployment_operations SET organization_id=$2 WHERE id=$1', [bootId, other.organizationId])
    }
    const changes: Record<string, string> = {
      'kind only': `kind='backup'`,
      node: `detail=jsonb_set(detail,'{releaseNodeId}',to_jsonb(gen_random_uuid()))`,
      name: `node_name='another'`,
      status: `status='failed'`,
      operator: `created_by=(SELECT id FROM harness.users WHERE organization_id=o.organization_id LIMIT 1)`,
      error: `error='existing error'`,
      timing: `finished_at=started_at+interval '1 second'`,
      release: `detail=jsonb_set(detail,'{coharnessRelease,releaseId}',to_jsonb('previous'::text))`,
      build: `detail=jsonb_set(detail,'{coharnessRelease,build}','{}'::jsonb)`,
      'other fields': `detail=detail||'{"backupId":"preserve"}'::jsonb`,
      'missing heartbeat': `detail=detail-'releaseHeartbeat'`,
      'missing observation': `detail=detail-'releaseObservedAt'`,
    }
    const change = changes[conflict]
    if (change) {
      const update = await pool.query(`UPDATE harness.deployment_operations o SET ${change} WHERE id=$1`, [bootId])
      expect(update.rowCount).toBe(1)
    }
    await pool.query("UPDATE harness.compute_nodes SET status='offline' WHERE id=$1", [f.context.nodeId])
    const reader = await pool.connect()
    try {
      const read = async () => (await reader.query(`SELECT n.xmin::text nx, o.xmin::text ox, to_jsonb(n) node, to_jsonb(o) operation
        FROM harness.compute_nodes n CROSS JOIN harness.deployment_operations o WHERE n.id=$1 AND o.id=$2`,
      [f.context.nodeId, bootId])).rows
      const prior = await read()
      expect(prior).toHaveLength(1)
      const result = maintenance.heartbeat(1n, 0, 1n, { bootId, value })
      await expect(result).rejects.toThrow('maintenance heartbeat conflicts with an existing operation')
      expect(await read()).toEqual(prior)
    } finally { reader.release() }
  })

  it('keeps the winning writer count and release together when two processes reuse a boot ID', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const bootId = randomUUID()
    await pool.query('INSERT INTO harness.cluster_control(organization_id) VALUES($1)', [f.organizationId])
    const results = await withBlocker(async (client, start) => {
      await client.query('SELECT id FROM harness.compute_nodes WHERE id=$1 FOR UPDATE', [f.context.nodeId])
      for (const [i, releaseId] of ['first', 'second'].entries()) {
        start(maintenance.heartbeat(0n, i + 1, 1n, { bootId, value: { releaseId, build: null, installation: null } }))
      }
      await vi.waitFor(async () => { expect(await blockedWorkers()).toBe(2) })
    })
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    const winner = results[0]!.status === 'fulfilled' ? 0 : 1
    expect(results[1 - winner]).toMatchObject({
      status: 'rejected', reason: { message: 'maintenance heartbeat conflicts with an existing operation' },
    })
    expect((await maintenance.state()).nodes).toMatchObject([{
      nodeId: f.context.nodeId, inflightWrites: winner + 1,
      release: { current: true, value: { releaseId: winner === 0 ? 'first' : 'second' } },
    }])
    expect((await maintenance.listOperations()).map(row => row.id)).toEqual([bootId])
  })

  it('drains queued workers after rolling back a failed observation', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const failed = new Error('observation interrupted')
    let finished = false
    await expect(withBlocker(async (client, start) => {
      await client.query('SELECT id FROM harness.compute_nodes WHERE id=$1 FOR UPDATE', [f.context.nodeId])
      start(maintenance.heartbeat(0n, 0, 2n))
      start(maintenance.heartbeat(0n, 0, 1n).then(() => { finished = true }))
      await vi.waitFor(async () => { expect(await blockedWorkers()).toBe(1) })
      throw failed
    })).rejects.toBe(failed)
    expect(finished).toBe(true)
    expect(await blockedWorkers()).toBe(0)
  })

  it.each([true, false])('orders first control creation against a waiting heartbeat with release=%s', async (registered) => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const release = registered ? { bootId: randomUUID(), value: { releaseId: 'running', build: null, installation: null } } : undefined
    const initial = await pool.query('SELECT 1 FROM harness.cluster_control WHERE organization_id=$1', [f.organizationId])
    expect(initial.rowCount).toBe(0)
    async function transition() {
      const state = await maintenance.enterMaintenance(null)
      if (state.writersQuiesced) {
        await maintenance.beginRestore(null)
        await maintenance.completeRestore(null, undefined, {})
      }
    }
    const results = await withBlocker(async (client, start) => {
      await client.query('SELECT id FROM harness.compute_nodes WHERE id=$1 FOR UPDATE', [f.context.nodeId])
      start(maintenance.heartbeat(0n, 0, 1n, release))
      await vi.waitFor(async () => { expect(await blockedWorkers()).toBe(1) })
      start(transition())
      await vi.waitFor(async () => {
        expect(await blockedWorkers() === 2 || await maintenance.currentWriteEpoch() > 1n).toBe(true)
      })
    })
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(await maintenance.currentWriteEpoch()).toBe(1n)
    expect((await maintenance.state()).writersQuiesced).toBe(false)
    expect((await maintenance.listOperations()).filter(row => row.kind === 'apply')).toHaveLength(registered ? 1 : 0)
  })

  it.each([true, false])('orders restore and a heartbeat waiting on the node with release=%s', async (registered) => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const release = registered ? { bootId: randomUUID(), value: { releaseId: 'running', build: null, installation: null } } : undefined
    await maintenance.enterMaintenance(null)
    await maintenance.beginRestore(null)
    let waiting = 0
    const [report, restore] = await withBlocker(async (client, start) => {
      await client.query('SELECT id FROM harness.compute_nodes WHERE id=$1 FOR UPDATE', [f.context.nodeId])
      start(maintenance.heartbeat(1n, 0, 1n, release))
      await vi.waitFor(async () => { expect(await blockedWorkers()).toBe(1) })
      start(maintenance.completeRestore(null, undefined, {}))
      await vi.waitFor(async () => {
        expect(await blockedWorkers() === 2 || await maintenance.currentWriteEpoch() > 1n).toBe(true)
      })
      waiting = await blockedWorkers()
    })
    expect(report?.status).toBe('fulfilled')
    expect(restore?.status).toBe('fulfilled')
    expect(waiting).toBe(2)
    expect((await maintenance.writeGate(1n)).verdict).toBe('stale-epoch')
    await expect(maintenance.heartbeat(1n, 0, 1n, release)).rejects.toThrow('maintenance heartbeat lost its compute node or write epoch')
  })

  it('rejects a heartbeat that sees the prior epoch while a restore is committing', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    await maintenance.beginRestore(null)
    let waiting = 0
    const [restore, report] = await withBlocker(async (client, start) => {
      const lock = await client.query(`SELECT id FROM harness.deployment_operations
        WHERE organization_id=$1 AND kind='restore' AND status='running' FOR UPDATE`, [f.organizationId])
      expect(lock.rowCount).toBe(1)
      start(maintenance.completeRestore(null, undefined, {}))
      await vi.waitFor(async () => { expect(await blockedWorkers()).toBe(1) })
      let reported = false
      start(maintenance.heartbeat(1n, 0, 1n, {
        bootId: randomUUID(), value: { releaseId: 'previous', build: null, installation: null },
      }).finally(() => { reported = true }))
      await vi.waitFor(async () => { expect(reported || await blockedWorkers() === 2).toBe(true) })
      waiting = await blockedWorkers()
    })
    expect(restore?.status).toBe('fulfilled')
    expect(waiting).toBe(2)
    expect(report).toMatchObject({ status: 'rejected', reason: { message: 'maintenance heartbeat lost its compute node or write epoch' } })
    expect((await maintenance.state()).nodes[0]!.lastHeartbeatAt).toBeNull()
    expect((await maintenance.listOperations()).filter(row => row.kind === 'apply')).toEqual([])
  })

  it('leaves no release observation for a stale epoch or unknown node', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const release = { bootId: randomUUID(), value: { releaseId: 'running', build: null, installation: null } }
    const missing = new PostgresMaintenanceService({ ...f.context, nodeId: randomUUID() }, STALE_MS)
    const failure = 'maintenance heartbeat lost its compute node or write epoch'
    await expect(maintenance.heartbeat(0n, 0, 2n, release)).rejects.toThrow(failure)
    await expect(missing.heartbeat(0n, 0, 1n, release)).rejects.toThrow(failure)
    const renamed = new PostgresMaintenanceService({ ...f.context, nodeName: 'stale-name' }, STALE_MS)
    await expect(renamed.heartbeat(0n, 0, 1n, release)).rejects.toThrow(failure)
    const control = await pool.query('SELECT 1 FROM harness.cluster_control WHERE organization_id=$1', [f.organizationId])
    expect(control.rowCount).toBe(0)
    expect(await maintenance.listOperations()).toEqual([])
  })

  it('gates writes by mode and fences a stale write epoch after restore', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const baseline = await maintenance.currentWriteEpoch()
    expect((await maintenance.writeGate(baseline)).verdict).toBe('open')
    await maintenance.enterMaintenance(null)
    expect((await maintenance.writeGate(baseline)).verdict).toBe('maintenance')
    await maintenance.beginRestore(null)
    const restored = await maintenance.completeRestore(null, undefined, { dumpPath: '/tmp/dump' })
    expect(BigInt(restored.writeEpoch) > baseline).toBe(true)
    expect((await maintenance.writeGate(baseline)).verdict).toBe('stale-epoch')
    const restarted = await maintenance.currentWriteEpoch()
    expect((await maintenance.writeGate(restarted)).verdict).toBe('maintenance')
    await maintenance.exitMaintenance(null)
    expect((await maintenance.writeGate(restarted)).verdict).toBe('open')
  })

  it('requires every live writer to acknowledge before a restore opens', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    // A live node that has not acknowledged the new epoch still counts as a writer.
    await maintenance.heartbeat(0n, 0)
    await maintenance.enterMaintenance(null)
    const state = await maintenance.state()
    expect(state.writersQuiesced).toBe(false)
    await expect(maintenance.beginRestore(null)).rejects.toMatchObject({ status: 409, message: 'writers-not-quiesced' })
    await maintenance.heartbeat(1n, 0)
    expect((await maintenance.state()).writersQuiesced).toBe(true)
    const restoring = await maintenance.beginRestore(null)
    expect(restoring.mode).toBe('restoring')
    await expect(maintenance.exitMaintenance(null)).rejects.toMatchObject({ status: 409, message: 'restore-in-progress' })
    const failed = await maintenance.failRestore(null, 'pg_restore failed')
    expect(failed.mode).toBe('restoring')
    await expect(maintenance.exitMaintenance(null)).rejects.toMatchObject({ status: 409, message: 'restore-in-progress' })
    expect((await maintenance.enterMaintenance(null)).mode).toBe('restoring')
    const restarted = new PostgresMaintenanceService(f.context, STALE_MS)
    await restarted.resumeRestoring()
    await expect(restarted.exitMaintenance(null)).rejects.toMatchObject({ status: 409, message: 'restore-in-progress' })
    await restarted.completeRestore(null, undefined, { filesVerified: true })
    expect((await restarted.exitMaintenance(null)).mode).toBe('serving')
  })

  it('keeps a live node unquiesced while it reports in-flight writers', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    // The gate is acknowledged but a mutating request or sweep admitted before
    // the window is still running: the node must not read as quiesced.
    await maintenance.heartbeat(1n, 2)
    const busy = await maintenance.state()
    expect(busy.writersQuiesced).toBe(false)
    expect(busy.nodes.find(node => node.nodeId === f.context.nodeId)?.inflightWrites).toBe(2)
    await expect(maintenance.beginRestore(null)).rejects.toMatchObject({ status: 409, message: 'writers-not-quiesced' })
    await maintenance.heartbeat(1n, 0)
    expect((await maintenance.state()).writersQuiesced).toBe(true)
  })

  it('refuses file snapshots while a runtime can still write, even when HTTP work is zero or its node is declared offline', async () => {
    const f = await fixture(true), maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    await maintenance.heartbeat(1n, 0)
    const state = await maintenance.state()
    expect(state.writersQuiesced).toBe(false)
    expect(state.nodes).toMatchObject([{ activeRuntimes: 4, inflightWrites: 0, quiesced: false }])
    await expect(maintenance.beginRestore(null)).rejects.toMatchObject({ message: 'writers-not-quiesced' })
    await maintenance.setNodeStatus(null, f.context.nodeId, 'offline')
    expect((await maintenance.state()).writersQuiesced).toBe(false)
    await pool.query("UPDATE harness.instances SET observed_state='stopped',desired_state='stopped' WHERE organization_id=$1", [f.organizationId])
    expect((await maintenance.state()).writersQuiesced).toBe(true)
  })

  it.each([
    'never reported', 'missing count', 'in flight', 'older epoch', 'later epoch', 'before maintenance',
    'future', 'stale', 'offline', 'offline and stale', 'draining', 'renamed', 'missing', 'running',
  ])('refuses a managed switch for a target with %s', async (condition) => {
    const f = await fixture(condition === 'running')
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    const report = switchReport()
    if (condition !== 'never reported') {
      const epoch = condition === 'later epoch' ? 2n : condition === 'older epoch' ? 0n : 1n
      const count = condition === 'missing count' ? -1 : condition === 'in flight' ? 1 : 0
      await maintenance.heartbeat(epoch, count, 1n, report)
    }
    const changes: Record<string, string> = {
      future: `last_heartbeat_at=now()+interval '1 minute'`,
      stale: `last_heartbeat_at=now()-interval '2 minutes'`,
      offline: `status='offline'`,
      'offline and stale': `status='offline', last_heartbeat_at=now()-interval '2 minutes'`,
      draining: `status='draining'`,
    }
    if (changes[condition]) {
      const changed = await pool.query(`UPDATE harness.compute_nodes SET ${changes[condition]} WHERE id=$1`, [f.context.nodeId])
      expect(changed.rowCount).toBe(1)
    }
    if (condition === 'before maintenance') {
      const updated = await pool.query(`UPDATE harness.cluster_control c
        SET updated_at=n.last_heartbeat_at+interval '1 microsecond'
        FROM harness.compute_nodes n WHERE c.organization_id=n.organization_id AND n.id=$1`, [f.context.nodeId])
      expect(updated.rowCount).toBe(1)
    }
    if (condition === 'future') {
      const updated = await pool.query(`UPDATE harness.deployment_operations o
        SET detail=o.detail || jsonb_build_object('releaseHeartbeat',EXTRACT(EPOCH FROM n.last_heartbeat_at),
          'releaseObservedAt',n.last_heartbeat_at)
        FROM harness.compute_nodes n WHERE o.organization_id=n.organization_id AND n.id=$1 AND o.id=$2`,
      [f.context.nodeId, report.bootId])
      expect(updated.rowCount).toBe(1)
    }
    const target = condition === 'renamed' ? { ...f.context, nodeName: 'previous' }
      : condition === 'missing' ? { ...f.context, nodeId: randomUUID() } : f.context
    const ordinary = await maintenance.state()
    expect(ordinary.writersQuiesced).toBe(!['missing count', 'in flight', 'older epoch', 'stale', 'running'].includes(condition))
    if (condition === 'before maintenance' || condition === 'future') {
      expect(ordinary.nodes[0]?.release?.current).toBe(true)
    }
    expect(await new PostgresMaintenanceService(target, STALE_MS).releaseSwitchEpochs(STALE_MS)).toBeUndefined()
  })

  it.each([0, -1, 0.5, Number.NaN])('rejects a second heartbeat limit of %s ms', async (other) => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    await maintenance.heartbeat(1n, 0, 1n, switchReport())
    await expect(maintenance.releaseSwitchEpochs(other)).rejects.toThrow(RangeError)
  })

  it('refuses to infer a missing heartbeat limit from the selected release', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const release = switchReport()
    await maintenance.enterMaintenance(null)
    await maintenance.heartbeat(1n, 0, 1n, release)
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toEqual({ maintenanceEpoch: '1', writeEpoch: '1' })
    // The verifier dynamically loads configuration from another compiled JavaScript release.
    const source = JSON.parse('{}') as Pick<import('../src/config.ts').GatewayConfig, 'nodeStaleMs'>
    await expect(maintenance.releaseSwitchEpochs(source.nodeStaleMs)).rejects.toThrow(RangeError)
  })

  it('requires a new report when maintenance is requested again within the same epoch', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const report = switchReport()
    const entered = await maintenance.enterMaintenance(null)
    await maintenance.heartbeat(1n, 0, 1n, report)
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toEqual({ maintenanceEpoch: '1', writeEpoch: '1' })
    expect((await maintenance.enterMaintenance(null)).maintenanceEpoch).toBe(entered.maintenanceEpoch)
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toBeUndefined()
    await maintenance.heartbeat(1n, 0, 1n, report)
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toEqual({ maintenanceEpoch: '1', writeEpoch: '1' })
  })

  it('refuses a switch when the latest heartbeat preceded a queued maintenance refresh', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const report = switchReport()
    await maintenance.enterMaintenance(null)
    await maintenance.heartbeat(1n, 0, 1n, report)
    const results = await withBlocker(async (client, start) => {
      // The control insert waits for this table lock. The heartbeat can still take its shared row lock.
      await client.query('LOCK TABLE harness.cluster_control IN SHARE MODE')
      start(maintenance.enterMaintenance(null))
      await vi.waitFor(async () => { expect(await blockedWorkers()).toBe(1) })
      await maintenance.heartbeat(1n, 0, 1n, report)
    })
    expect(results).toMatchObject([{ status: 'fulfilled', value: { maintenanceEpoch: '1' } }])
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toBeUndefined()
    await maintenance.heartbeat(1n, 0, 1n, report)
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toEqual({ maintenanceEpoch: '1', writeEpoch: '1' })
  })

  it('requires a target heartbeat strictly later than the control update', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    const report = switchReport()
    await maintenance.heartbeat(1n, 0, 1n, report)
    const aligned = await pool.query(`UPDATE harness.cluster_control c SET updated_at=n.last_heartbeat_at
      FROM harness.compute_nodes n WHERE c.organization_id=n.organization_id AND n.id=$1`, [f.context.nodeId])
    expect(aligned.rowCount).toBe(1)
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toBeUndefined()
    await maintenance.heartbeat(1n, 0, 1n, report)
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toEqual({ maintenanceEpoch: '1', writeEpoch: '1' })
  })

  it('keeps a legacy registration visible without authorizing a managed switch', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    const release = switchReport()
    await maintenance.heartbeat(1n, 0, 1n, release)
    const changed = await pool.query(`UPDATE harness.deployment_operations
      SET detail=detail-'releaseWriteEpoch'-'releaseMaintenanceEpoch'
      WHERE organization_id=$1 AND id=$2`, [f.organizationId, release.bootId])
    expect(changed.rowCount).toBe(1)
    expect((await maintenance.state()).nodes[0]?.release).toMatchObject({ current: true, value: release.value })
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toBeUndefined()
    await maintenance.heartbeat(1n, 0, 1n)
    expect((await maintenance.state()).nodes[0]?.release?.current).toBe(false)
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toBeUndefined()
    await maintenance.heartbeat(1n, 0, 1n, switchReport())
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toEqual({ maintenanceEpoch: '1', writeEpoch: '1' })
  })

  it('requires a new managed switch observation after completing a restore', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.heartbeat(0n, 0, 1n)
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toBeUndefined()
    await maintenance.enterMaintenance(null)
    await maintenance.heartbeat(1n, 0, 1n, switchReport())
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toEqual({ maintenanceEpoch: '1', writeEpoch: '1' })
    await maintenance.beginRestore(null)
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toBeUndefined()
    const restored = await maintenance.completeRestore(null, undefined, {})
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toBeUndefined()
    await maintenance.heartbeat(1n, 0, BigInt(restored.writeEpoch), switchReport())
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toEqual({ maintenanceEpoch: '1', writeEpoch: restored.writeEpoch })
  })

  it('retains the other nodes’ writer checks during a managed switch', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    await maintenance.heartbeat(1n, 0, 1n, switchReport())
    const other = await pool.query<{ id: string }>(
      `INSERT INTO harness.compute_nodes(organization_id,name,status,last_heartbeat_at,inflight_writes)
       VALUES($1,$2,'offline',now()-interval '2 minutes',1) RETURNING id`, [f.organizationId, randomUUID()])
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toBeUndefined()
    await pool.query('UPDATE harness.compute_nodes SET inflight_writes=0 WHERE id=$1', [other.rows[0]!.id])
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toEqual({ maintenanceEpoch: '1', writeEpoch: '1' })
  })

  it('refuses a managed switch when restore began before the old writer reported and committed afterward', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    await maintenance.beginRestore(null)
    const release = switchReport()
    const results = await withBlocker(async (client, start) => {
      // Hold the restore UPDATE at table admission while allowing the old heartbeat to take a row share lock.
      await client.query('LOCK TABLE harness.cluster_control IN SHARE MODE')
      start(maintenance.completeRestore(null, undefined, {}))
      await vi.waitFor(async () => { expect(await blockedWorkers()).toBe(1) })
      await maintenance.heartbeat(1n, 0, 1n, release)
    })
    expect(results).toMatchObject([{ status: 'fulfilled' }])
    const state = await maintenance.state()
    expect(state.writersQuiesced).toBe(true)
    expect(BigInt(state.writeEpoch)).toBeGreaterThan(1n)
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toBeUndefined()
    await maintenance.heartbeat(1n, 0, BigInt(state.writeEpoch), switchReport())
    expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toEqual({ maintenanceEpoch: '1', writeEpoch: state.writeEpoch })
  })

  it.each(['plain', 'missing generation', 'missing acknowledgment', 'old generation', 'old acknowledgment', 'ambiguous'])(
    'refuses a managed switch with %s release evidence', async (condition) => {
      const f = await fixture()
      const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
      const release = switchReport()
      await maintenance.enterMaintenance(null)
      await maintenance.heartbeat(1n, 0, 1n, release)
      expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toEqual({ maintenanceEpoch: '1', writeEpoch: '1' })
      if (condition === 'plain') await maintenance.heartbeat(1n, 0, 1n)
      else if (condition === 'ambiguous') {
        await pool.query(`INSERT INTO harness.deployment_operations
            (id,organization_id,kind,status,node_name,detail,created_at,started_at,finished_at)
            SELECT $2,organization_id,kind,status,node_name,detail,created_at,started_at,finished_at
            FROM harness.deployment_operations WHERE id=$1`, [release.bootId, randomUUID()])
      } else {
        const key = condition.endsWith('generation') ? 'releaseWriteEpoch' : 'releaseMaintenanceEpoch'
        const change = condition.startsWith('missing') ? 'detail-$2::text' : `jsonb_set(detail,ARRAY[$2::text],'"0"'::jsonb)`
        await pool.query(`UPDATE harness.deployment_operations SET detail=${change} WHERE id=$1`, [release.bootId, key])
      }
      expect((await maintenance.state()).writersQuiesced).toBe(true)
      expect(await maintenance.releaseSwitchEpochs(STALE_MS)).toBeUndefined()
    },
  )

  it.each([[30_000, 60_000], [60_000, 30_000]] as const)(
    'checks a managed switch with peer limits of %s and %s ms', async (selected, source) => {
      const f = await fixture()
      const maintenance = new PostgresMaintenanceService(f.context, selected)
      const report = switchReport()
      await maintenance.heartbeat(0n, 0, 1n, report)
      await maintenance.enterMaintenance(null)
      await maintenance.heartbeat(1n, 0, 1n, report)
      const other = await pool.query<{ id: string }>(
        `INSERT INTO harness.compute_nodes(organization_id,name,status,last_heartbeat_at,inflight_writes)
         VALUES($1,$2,'offline',now()-interval '45 seconds',0) RETURNING id`, [f.organizationId, randomUUID()])
      const id = other.rows[0]!.id
      const ready = { maintenanceEpoch: '1', writeEpoch: '1' }
      expect(await maintenance.releaseSwitchEpochs(source)).toBeUndefined()
      await pool.query('UPDATE harness.compute_nodes SET maintenance_applied_epoch=1 WHERE id=$1', [id])
      expect(await maintenance.releaseSwitchEpochs(source)).toEqual(ready)
      await pool.query("UPDATE harness.compute_nodes SET status='active' WHERE id=$1", [id])
      expect(await maintenance.releaseSwitchEpochs(source)).toBeUndefined()
      await pool.query(`UPDATE harness.compute_nodes SET status='offline',maintenance_applied_epoch=0,
        last_heartbeat_at=now()-interval '2 minutes' WHERE id=$1`, [id])
      expect(await maintenance.releaseSwitchEpochs(source)).toEqual(ready)
    },
  )

  it('never counts a node that predates inflight reporting as quiesced', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    // An older build heartbeats the epoch without an inflight column update;
    // the column's -1 default keeps it fenced until an operator stops it.
    await pool.query(
      `UPDATE harness.compute_nodes SET last_heartbeat_at=now(), maintenance_applied_epoch=1 WHERE id=$1`,
      [f.context.nodeId],
    )
    await maintenance.enterMaintenance(null)
    const state = await maintenance.state()
    expect(state.writersQuiesced).toBe(false)
    await expect(maintenance.beginRestore(null)).rejects.toMatchObject({ status: 409, message: 'writers-not-quiesced' })
  })

  it.each([
    [0n, 0, false],
    [1n, 2, false],
    [1n, -1, false],
    [1n, 0, true],
  ] as const)('checks a fresh heartbeat through an offline declaration (epoch %s, writes %s)', async (epoch, writes, ready) => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    await maintenance.heartbeat(epoch, writes)
    const node = await maintenance.setNodeStatus(null, f.context.nodeId, 'offline')
    expect(node).toMatchObject({ status: 'offline', quiesced: ready })
    expect((await maintenance.state()).writersQuiesced).toBe(ready)
    await maintenance.heartbeat(1n, 0)
    expect((await maintenance.state()).nodes).toMatchObject([{ status: 'active', quiesced: true }])
  })

  it('accepts an offline node with a stale zero count until it rejoins', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const otherNode = (await pool.query<{ id: string }>(
      "INSERT INTO harness.compute_nodes(organization_id,name,last_heartbeat_at,inflight_writes) VALUES($1,$2,now()-interval '2 minutes',0) RETURNING id",
      [f.organizationId, randomUUID()],
    )).rows[0]!.id
    await maintenance.enterMaintenance(null)
    await maintenance.heartbeat(1n, 0)
    expect((await maintenance.state()).writersQuiesced).toBe(false)
    const drained = await maintenance.setNodeStatus(f.admin.id, otherNode, 'offline')
    expect(drained.status).toBe('offline')
    expect((await maintenance.state()).writersQuiesced).toBe(true)
    for (const count of [1, -1]) {
      await pool.query('UPDATE harness.compute_nodes SET inflight_writes=$2 WHERE id=$1', [otherNode, count])
      expect((await maintenance.state()).writersQuiesced).toBe(false)
    }
    await pool.query(`UPDATE harness.compute_nodes SET status='active', last_heartbeat_at=now() WHERE id=$1`, [otherNode])
    expect((await maintenance.state()).writersQuiesced).toBe(false)
  })

  it('tracks pending restore requests claimed by the applier', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const backups = new PostgresBackupService(f.context)
    const migrationVersion = (await pool.query<{ version: number }>('SELECT MAX(version) version FROM harness.schema_migrations')).rows[0]!.version
    const backup = await backups.record({
      path: '/tmp/harness-1.dump', migrationVersion, writeEpoch: 1n,
      sizeBytes: 128, sha256: 'a'.repeat(64), managedSnapshot: { version: 1, roots: [], directories: [], absent: [], files: [] }, actor: f.admin.id,
    })
    await backups.setVerified(backup.id, true)
    const request = await maintenance.requestRestore(f.admin.id, backup.id)
    expect(request.status).toBe('pending')
    await expect(maintenance.requestRestore(f.admin.id, backup.id)).rejects.toMatchObject({ status: 409, message: 'restore-already-pending' })
    const claimed = await maintenance.claimRestoreRequest()
    expect(claimed?.id).toBe(request.id)
    expect(claimed?.status).toBe('running')
    expect(await maintenance.claimRestoreRequest()).toBeUndefined()
    await maintenance.finishOperation(request.id, 'completed', { backupId: backup.id })
    const operations = await maintenance.listOperations()
    const finished = operations.find(op => op.id === request.id)
    expect(finished?.status).toBe('completed')
    expect(finished?.finishedAt).not.toBeNull()
  })

  it('registers backups with verification and restore linkage', async () => {
    const f = await fixture()
    const backups = new PostgresBackupService(f.context)
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    const recorded = await backups.record({
      path: '/tmp/harness-2.dump', migrationVersion: 41, writeEpoch: 1n,
      sizeBytes: 64, sha256: 'b'.repeat(64),
      managedSnapshot: { version: 1, roots: [{ owner: 'fixture', kind: 'file', path: '/tmp/key' }], directories: [], absent: [],
        files: [{ member: '00000000.data', sourcePath: '/tmp/key', sizeBytes: 32, sha256: 'c'.repeat(64), mode: 0o600, uid: 1, gid: 1 }] },
      actor: f.admin.id,
    })
    expect(recorded.status).toBe('recording')
    expect(recorded.createdBy).toBe(f.admin.id)
    expect(recorded.managedSnapshot?.files[0]?.sourcePath).toBe('/tmp/key')
    const failed = await backups.setVerified(recorded.id, false, 'pg_restore --list failed')
    expect(failed.status).toBe('failed')
    expect(failed.error).toBe('pg_restore --list failed')
    const verified = await backups.setVerified(recorded.id, true)
    expect(verified.status).toBe('verified')
    expect(verified.verifiedAt).not.toBeNull()
    await maintenance.enterMaintenance(null)
    await maintenance.heartbeat(1n, 0)
    await maintenance.beginRestore(null, verified.id)
    const state = await maintenance.completeRestore(null, verified.id, {})
    expect(state.mode).toBe('maintenance')
    const restored = await backups.get(verified.id)
    expect(restored.status).toBe('restored')
    expect(restored.managedSnapshot?.files[0]?.sourcePath).toBe('/tmp/key')
    const { managedSnapshot: _manifest, ...metadata } = restored
    expect(await backups.list()).toEqual([{ ...metadata, hasManagedSnapshot: true }])
    await f.context.pool.query("UPDATE harness.backup_records SET managed_files='[]'::jsonb WHERE organization_id=$1 AND id=$2",
      [f.context.organizationId, verified.id])
    expect(await backups.list()).toEqual([{ ...metadata, hasManagedSnapshot: false }])
    expect((await backups.get(verified.id)).managedSnapshot).toBeNull()
    await expect(backups.get(randomUUID())).rejects.toMatchObject({ status: 404 })
    await expect(backups.setVerified(randomUUID(), false)).rejects.toMatchObject({ status: 404 })
  })

  it('invalidates stale verification without discarding restore history', async () => {
    const f = await fixture()
    const backups = new PostgresBackupService(f.context)
    const record = await backups.record({
      path: '/tmp/restored.dump', migrationVersion: 41, writeEpoch: 1n,
      sizeBytes: 64, sha256: 'b'.repeat(64), actor: null,
      managedSnapshot: { version: 1, roots: [], directories: [], files: [], absent: [] },
    })
    await pool.query("UPDATE harness.backup_records SET status='restored',restored_at=now(),verified_at=now() WHERE id=$1", [record.id])
    const restored = await backups.get(record.id)
    const attempt = await backups.verificationTarget(record.id)
    const rejected = await backups.setVerified(record.id, false, 'short read')
    expect(rejected).toMatchObject({ status: 'failed', verifiedAt: null, restoredAt: restored.restoredAt, error: 'short read' })
    await expect(backups.setVerified(record.id, true, undefined, undefined, attempt.revision)).rejects.toMatchObject({ status: 409 })
    expect(await backups.get(record.id)).toEqual(rejected)
    const recovered = await backups.setVerified(record.id, true)
    expect(recovered).toMatchObject({ status: 'restored', restoredAt: restored.restoredAt, error: null })
    expect(recovered.verifiedAt).not.toBeNull()
  })

  it('rejects restore while the window is not in maintenance', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await expect(maintenance.beginRestore(null)).rejects.toMatchObject({ status: 409, message: 'restore-requires-maintenance' })
    await expect(maintenance.completeRestore(null, undefined, {})).rejects.toMatchObject({ status: 409, message: 'restore-complete-conflict' })
    await expect(maintenance.failRestore(null, 'x')).rejects.toMatchObject({ status: 409, message: 'restore-fail-conflict' })
  })

  it('refuses a lost restore fence instead of reasserting it after exposure', async () => {
    const f = await fixture()
    const maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    await maintenance.beginRestore(null)
    await maintenance.resumeRestoring()
    await pool.query(`UPDATE harness.cluster_control SET mode='maintenance', write_epoch=1, reason='dumped', entered_at=now()
      WHERE organization_id=$1`, [f.context.organizationId])
    await expect(maintenance.resumeRestoring()).rejects.toMatchObject({ status: 409, message: 'restore-fence-lost' })
    expect((await maintenance.state()).mode).toBe('maintenance')
  })

  it('commits restore fences and their ledger transitions together or retains the prior state', async () => {
    const f = await fixture(), maintenance = new PostgresMaintenanceService(f.context, STALE_MS)
    await maintenance.enterMaintenance(null)
    const baseline = await maintenance.currentWriteEpoch()
    await pool.query(`CREATE FUNCTION harness.reject_fixture_restore_operation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture restore ledger unavailable'; END $$;
      CREATE TRIGGER fixture_restore_ledger BEFORE INSERT ON harness.deployment_operations
      FOR EACH ROW WHEN (NEW.kind='restore') EXECUTE FUNCTION harness.reject_fixture_restore_operation()`)
    try {
      await expect(maintenance.beginRestore(null)).rejects.toThrow('fixture restore ledger unavailable')
      expect((await maintenance.state()).mode).toBe('maintenance')
      await pool.query('DROP TRIGGER fixture_restore_ledger ON harness.deployment_operations')
      await maintenance.beginRestore(null)
      await pool.query(`CREATE TRIGGER fixture_restore_ledger BEFORE INSERT ON harness.deployment_operations
        FOR EACH ROW WHEN (NEW.kind='restore' AND NEW.status='completed') EXECUTE FUNCTION harness.reject_fixture_restore_operation()`)
      await expect(maintenance.completeRestore(null, undefined, {})).rejects.toThrow('fixture restore ledger unavailable')
      expect((await maintenance.state()).mode).toBe('restoring')
      expect(await maintenance.currentWriteEpoch()).toBe(baseline)
      expect((await maintenance.listOperations()).find(operation => operation.kind === 'restore')?.status).toBe('running')
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS fixture_restore_ledger ON harness.deployment_operations')
      await pool.query('DROP FUNCTION harness.reject_fixture_restore_operation()')
    }
    expect((await maintenance.completeRestore(null, undefined, {})).mode).toBe('maintenance')
  })
})
