/**
 * Shared-PostgreSQL maintenance windows: writer convergence across Gateway
 * nodes, a monotonic write epoch that fences pre-restore writers, node drain
 * ordering, and the deployment operation ledger.
 *
 * The serving Gateway calls {@link PostgresMaintenanceService.heartbeat} on a
 * timer and routes every mutating HTTP request through {@link writeGate}; the
 * standalone `pg:deploy` applier drives {@link beginRestore}/{@link
 * completeRestore} while administrators drive {@link enterMaintenance},
 * {@link exitMaintenance}, and {@link setNodeStatus} from the admin API.
 */
import type { PoolClient } from 'pg'
import { transaction, type Queryable } from './database.ts'
import { publicNumber, type PostgresRuntimeContext } from './runtime-context.ts'
import { CollaborationDeniedError } from '../collaboration.ts'
import { parseManagedSnapshot } from '../managed-files.ts'
import { lockAdministrator } from './administrator-authority.ts'
import { assertRestoreMigrationVersion } from './restore-schema.ts'
import { BackupError } from './backup-service.ts'
import { coharnessReleaseSchema, type CoHarnessRelease } from '../coharness-release.ts'

/** Database-wide exclusion shared by data snapshots, restores and maintenance exit. */
export const DEPLOYMENT_DATA_LOCK = 'coharness:database-and-managed-files'
/** A restore SQL transaction retains exclusion even if its local command proxy has exited. */
export const DEPLOYMENT_SQL_LOCK = 'coharness:database-restore-sql'

export type ClusterMode = 'serving' | 'maintenance' | 'restoring'
export type DeploymentOperationKind = 'enter-maintenance' | 'exit-maintenance' | 'apply' | 'backup' | 'restore' | 'node-status'
export type DeploymentOperationStatus = 'pending' | 'running' | 'completed' | 'failed' | 'aborted'
export type DeploymentNodeStatus = 'active' | 'draining' | 'offline'

/** One compute node's maintenance convergence state as the applier sees it. */
export interface ClusterNodeView {
  nodeId: string
  name: string
  status: DeploymentNodeStatus
  /** PostgreSQL timestamp rendered by the driver. */
  lastHeartbeatAt: string | null
  heartbeatAgeMs: number | null
  maintenanceAppliedEpoch: string
  /**
   * Mutating requests and fenced background work the node reports as
   * in-flight. After the first heartbeat, `-1` means the count is unknown
   * and only physical isolation can prove quiescence without a new report.
   */
  inflightWrites: number
  /** Instances whose process lifecycle has not confirmed a stopped state. */
  activeRuntimes: number
  /** Last boot identity reported by this node and whether its heartbeat still owns that report. */
  release?: { value: CoHarnessRelease; observedAt: string; current: boolean }
  /** Recorded physical isolation plus revoked admission; process observations remain unchanged. */
  externallyFenced?: true
  /**
   * Every writer is confirmed stopped or physically isolated with its admission revoked.
   */
  quiesced: boolean
}

/** Cluster mode, epochs, and per-node writer convergence for one organization. */
export interface ClusterState {
  mode: ClusterMode
  maintenanceEpoch: string
  writeEpoch: string
  reason: string | null
  enteredAt: string | null
  updatedAt: string
  nodes: ClusterNodeView[]
  /**
   * Every writer is stopped or covered by verified physical isolation. Other active
   * or draining nodes need a fresh heartbeat and the current maintenance epoch.
   */
  writersQuiesced: boolean
}

/** HTTP write gate verdict; `stale-epoch` means the process predates a restore. */
export type WriteGateVerdict = 'open' | 'maintenance' | 'stale-epoch'

/** One ledger row describing a controlled deployment operation. */
export interface DeploymentOperationView {
  id: string
  kind: DeploymentOperationKind
  status: DeploymentOperationStatus
  nodeName: string | null
  detail: unknown
  createdBy: number | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  error: string | null
}

/** A maintenance or node lifecycle request was invalid for the current state. */
export class MaintenanceError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 503, message: string, options?: ErrorOptions) { super(message, options) }
}

/** Current organization decision observed while rejecting a superseded startup assignment. */
export class GatewayWindowError extends MaintenanceError {
  constructor(readonly verdict: 'open' | 'maintenance', readonly maintenanceEpoch: bigint) {
    super(503, 'maintenance')
  }
}

interface ControlRow {
  mode: ClusterMode
  maintenance_epoch: string
  write_epoch: string
  reason: string | null
  entered_at: string | null
  updated_at: string
}

function controlRow(row: { [key: string]: unknown } | undefined): ControlRow | undefined {
  if (row === undefined) return undefined
  return {
    mode: row.mode as ClusterMode,
    maintenance_epoch: String(row.maintenance_epoch),
    write_epoch: String(row.write_epoch),
    reason: row.reason as string | null,
    entered_at: row.entered_at as string | null,
    updated_at: String(row.updated_at),
  }
}

async function readControl(queryable: Queryable, organizationId: string): Promise<ControlRow> {
  const result = await queryable.query<Record<string, unknown>>(
    'SELECT mode,maintenance_epoch,write_epoch,reason,entered_at,updated_at FROM harness.cluster_control WHERE organization_id=$1',
    [organizationId],
  )
  return controlRow(result.rows[0]) ?? {
    mode: 'serving', maintenance_epoch: '0', write_epoch: '1',
    reason: null, entered_at: null, updated_at: '',
  }
}

async function ensureControl(queryable: Queryable, organizationId: string): Promise<void> {
  await queryable.query(
    'INSERT INTO harness.cluster_control(organization_id) VALUES($1) ON CONFLICT (organization_id) DO NOTHING',
    [organizationId],
  )
}

/**
 * Local cleanup may release its kernel lease on this error but must keep the original file for recovery.
 * Other database errors do not establish that the process lost its generation.
 */
export class GatewayWriteEpochError extends Error {
  constructor(message = 'PostgreSQL write epoch advanced past this process; restart onto the restored snapshot') {
    super(message)
    this.name = 'GatewayWriteEpochError'
  }
}

/**
 * Hold the organization's write epoch before locking node resources, until the caller commits.
 * @param client - Checked-out client in the writer's transaction.
 * @param organizationId - Tenant whose control row governs the write.
 * @param baseline - Write epoch read before loading process state.
 * @param purpose - Initial control setup may create the first row. Settlement can drain during maintenance.
 *   Admission requires serving mode. Restore excludes all three.
 * @param window - Require the maintenance epoch confirmed by the scheduling heartbeat for startup writes.
 * @returns The admitted mode, with the matching row locked through commit or rollback.
 * @throws If the control row is missing, restoring, from another epoch or closed for admission.
 */
export async function lockGatewayWriteEpoch(
  client: PoolClient, organizationId: string, baseline: bigint, purpose: 'initialize' | 'settle' | 'admit', window?: bigint,
): Promise<'serving' | 'maintenance'> {
  const read = async () => (await client.query<{ write_epoch: string; maintenance_epoch: string; mode: ClusterMode }>(
    'SELECT write_epoch::text,maintenance_epoch::text,mode FROM harness.cluster_control WHERE organization_id=$1 FOR SHARE', [organizationId],
  )).rows[0]
  let row = await read()
  if (!row && purpose === 'initialize' && baseline === 1n) {
    await ensureControl(client, organizationId)
    row = await read()
  }
  if (!row) throw new GatewayWriteEpochError('PostgreSQL write epoch is missing')
  if (BigInt(row.write_epoch) !== baseline) throw new GatewayWriteEpochError()
  if (row.mode === 'restoring') throw new GatewayWriteEpochError('PostgreSQL restore in progress')
  if ((purpose === 'admit' && row.mode !== 'serving') || (window !== undefined && BigInt(row.maintenance_epoch) !== window)) {
    if (window !== undefined) throw new GatewayWindowError(row.mode === 'serving' ? 'open' : 'maintenance', BigInt(row.maintenance_epoch))
    throw new MaintenanceError(503, 'maintenance')
  }
  return row.mode
}

function operationView(row: Record<string, unknown>): DeploymentOperationView {
  return {
    id: String(row.id),
    kind: row.kind as DeploymentOperationKind,
    status: row.status as DeploymentOperationStatus,
    nodeName: row.node_name as string | null,
    detail: row.detail,
    createdBy: row.created_by === null ? null : publicNumber(row.created_by as string | number, 'operation actor'),
    createdAt: String(row.created_at),
    startedAt: row.started_at as string | null,
    finishedAt: row.finished_at as string | null,
    error: row.error as string | null,
  }
}

function requireHeartbeatLimit(staleHeartbeatMs: number): void {
  if (!Number.isSafeInteger(staleHeartbeatMs) || staleHeartbeatMs < 1) {
    throw new RangeError('staleHeartbeatMs must be a positive safe integer')
  }
}

export class PostgresMaintenanceService {
  // Skip only the initial insert probe. The heartbeat statement checks the database generation on every report.
  private initialControlReady = false

  /**
   * @param context - database and organization owned by this Gateway
   * @param staleHeartbeatMs - heartbeat age at which a node stops counting as a live writer
   */
  constructor(
    private readonly context: PostgresRuntimeContext,
    private readonly staleHeartbeatMs: number,
  ) {
    requireHeartbeatLimit(staleHeartbeatMs)
  }

  /** Resolve the HTTP-facing public user number to the internal actor uuid. */
  private async actorUuid(actor: number | null): Promise<string | null> {
    if (actor === null) return null
    const result = await this.context.pool.query<{ id: string }>(
      'SELECT id FROM harness.users WHERE organization_id=$1 AND public_id=$2',
      [this.context.organizationId, String(actor)],
    )
    return result.rows[0]?.id ?? null
  }

  private async administrationTransaction<T>(actor: number | null, operation: (client: Queryable, actorUuid: string | null) => Promise<T>): Promise<T> {
    try {
      return await transaction(this.context.pool, async client => {
        let actorUuid: string | null = null
        if (actor !== null) {
          await lockAdministrator(client, this.context, actor)
          actorUuid = (await client.query<{ id: string }>('SELECT id FROM harness.users WHERE organization_id=$1 AND public_id=$2',
            [this.context.organizationId, actor])).rows[0]!.id
        }
        return operation(client, actorUuid)
      })
    } catch (error) {
      if (error instanceof MaintenanceError || error instanceof CollaborationDeniedError || error instanceof BackupError) throw error
      throw new MaintenanceError(503, 'deployment-unavailable', { cause: error })
    }
  }

  private async lockControl(client: Queryable): Promise<ControlRow> {
    await ensureControl(client, this.context.organizationId)
    const result = await client.query<Record<string, unknown>>(
      'SELECT mode,maintenance_epoch,write_epoch,reason,entered_at,updated_at FROM harness.cluster_control WHERE organization_id=$1 FOR UPDATE',
      [this.context.organizationId])
    return controlRow(result.rows[0])!
  }

  /**
   * Open the HTTP write gate only while serving and while the process's
   * baseline write epoch still matches the database. A process that started
   * before a restore reads a higher epoch and fences itself out rather than
   * writing stale state over the restored snapshot.
   * @param baselineWriteEpoch - write epoch observed by this process at startup
   */
  async writeGate(baselineWriteEpoch: bigint): Promise<{ verdict: WriteGateVerdict; mode: ClusterMode; maintenanceEpoch: bigint; writeEpoch: bigint }> {
    const control = await readControl(this.context.pool, this.context.organizationId)
    const writeEpoch = BigInt(control.write_epoch)
    const maintenanceEpoch = BigInt(control.maintenance_epoch)
    if (writeEpoch !== baselineWriteEpoch) {
      return { verdict: 'stale-epoch', mode: control.mode, maintenanceEpoch, writeEpoch }
    }
    return {
      verdict: control.mode === 'serving' ? 'open' : 'maintenance',
      mode: control.mode, maintenanceEpoch, writeEpoch,
    }
  }

  /**
   * Publish this node's public assertion key only in the database generation that loaded it.
   * @param publicKey - Public key used by other Gateways for forwarded requests.
   * @param baseline - Write epoch read at startup.
   * @returns Completion after the exact node update commits.
   */
  async publishPrincipalKey(publicKey: string, baseline: bigint): Promise<void> {
    const { pool, organizationId, nodeId } = this.context
    await transaction(pool, async client => {
      await lockGatewayWriteEpoch(client, organizationId, baseline, 'initialize')
      const updated = await client.query('UPDATE harness.compute_nodes SET principal_public_key=$3 WHERE organization_id=$1 AND id=$2',
        [organizationId, nodeId, publicKey])
      if (updated.rowCount !== 1) throw new Error('Gateway key publication lost its compute node')
    })
  }

  /** Read the current control row without opening the gate; used by the heartbeat loop. */
  async currentWriteEpoch(): Promise<bigint> {
    const control = await readControl(this.context.pool, this.context.organizationId)
    return BigInt(control.write_epoch)
  }

  /**
   * Verify active Gateway placement and the startup write epoch in one PostgreSQL snapshot.
   * @param startupWriteEpoch - write epoch captured before loading the Gateway's cached dependencies.
   * @param signal - cancellation checked before the connection is borrowed and after the query.
   */
  async checkGatewayReadiness(startupWriteEpoch: bigint, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const { pool, organizationId, nodeId } = this.context
    const result = await pool.query<{ write_epoch: string }>(`SELECT COALESCE(c.write_epoch, 1)::text AS write_epoch
      FROM harness.organizations o
      JOIN harness.compute_nodes n ON n.organization_id=o.id
      LEFT JOIN harness.cluster_control c ON c.organization_id=o.id
      WHERE o.id=$1 AND o.status='active' AND n.id=$2 AND n.status='active'`, [organizationId, nodeId])
    signal?.throwIfAborted()
    const row = result.rows[0]
    if (row === undefined) throw new Error('PostgreSQL organization or compute node is not active')
    if (BigInt(row.write_epoch) !== startupWriteEpoch) throw new Error('PostgreSQL write epoch differs from the Gateway startup epoch')
  }

  /**
   * Acknowledge the maintenance epoch this node's write gate has already
   * observed, publish the node's in-flight writer count, and refresh
   * `last_heartbeat_at`. Acknowledging only the observed epoch keeps a
   * restarted or cached node from claiming a quiesce its gate has not
   * enforced.
   * @param observedMaintenanceEpoch - epoch last returned by {@link writeGate}
   * @param inflightWrites - mutating requests and fenced background tasks
   *   currently executing on this node
   * @param baselineWriteEpoch - startup generation for the serving Gateway. A supplied generation
   *   locks the organization's control row through commit. Generation 1 initializes a missing row
   *   in the same transaction as the first successful report.
   * @param release - running release and its process boot ID once Gateway startup completes.
   *   The heartbeat and release observation commit together. A boot ID can refresh its maintenance
   *   acknowledgment but cannot change its organization, node, release or startup write epoch.
   * @throws If the report loses its node or write epoch, or the boot ID belongs to another operation.
   */
  async heartbeat(
    observedMaintenanceEpoch: bigint, inflightWrites: number, baselineWriteEpoch?: bigint,
    release?: { bootId: string; value: CoHarnessRelease },
  ): Promise<void> {
    const heartbeat = `UPDATE harness.compute_nodes
       SET last_heartbeat_at=now(),
           status = CASE WHEN status = 'offline' THEN 'active' ELSE status END,
           maintenance_applied_epoch=GREATEST(maintenance_applied_epoch,$3),
           inflight_writes=$4
       WHERE organization_id=$1 AND id=$2
         AND ($5::bigint IS NULL OR (
           SELECT write_epoch FROM harness.cluster_control WHERE organization_id=$1 FOR SHARE
         )=$5)`
    const args = [this.context.organizationId, this.context.nodeId, observedMaintenanceEpoch.toString(), inflightWrites,
      baselineWriteEpoch?.toString() ?? null]
    const lostNode = 'maintenance heartbeat lost its compute node or write epoch'
    const initialize = baselineWriteEpoch === 1n && !this.initialControlReady
    const report = async (client: Queryable) => {
      if (initialize) {
        const missing = await client.query(
          `SELECT 1 FROM harness.compute_nodes WHERE organization_id=$1 AND id=$2
             AND NOT EXISTS (SELECT 1 FROM harness.cluster_control WHERE organization_id=$1)`,
          [this.context.organizationId, this.context.nodeId],
        )
        if (missing.rowCount === 1) await ensureControl(client, this.context.organizationId)
      }
      if (release === undefined) {
        const updated = await client.query(heartbeat, args)
        if (updated.rowCount !== 1) throw new Error(lostNode)
        return
      }

      // ON CONFLICT can skip a row without raising an error. Check both writes before committing.
      const updated = await client.query<{ registered: boolean }>(
        `WITH heartbeat AS (${heartbeat} AND name::text=$8::text RETURNING last_heartbeat_at),
          observed AS (
            INSERT INTO harness.deployment_operations AS operation
              (id,organization_id,kind,status,node_name,detail,started_at,finished_at)
            SELECT $6,$1,'apply','completed',$8,jsonb_build_object(
              'releaseNodeId',$2::uuid,'coharnessRelease',$7::jsonb,
              'releaseWriteEpoch',$5::bigint::text,'releaseMaintenanceEpoch',$3::bigint::text,
              'releaseObservedAt',last_heartbeat_at,'releaseHeartbeat',EXTRACT(EPOCH FROM last_heartbeat_at)
            ),last_heartbeat_at,last_heartbeat_at
            FROM heartbeat
            ON CONFLICT (id) DO UPDATE SET detail=EXCLUDED.detail
            WHERE operation.organization_id=EXCLUDED.organization_id AND operation.node_name=EXCLUDED.node_name
              AND operation.kind='apply' AND operation.status='completed'
              AND operation.created_by IS NULL AND operation.error IS NULL
              AND operation.started_at=operation.created_at AND operation.finished_at=operation.started_at
              AND jsonb_typeof(operation.detail->'releaseObservedAt')='string'
              AND jsonb_typeof(operation.detail->'releaseHeartbeat')='number'
              AND jsonb_typeof(operation.detail->'releaseMaintenanceEpoch')='string'
              AND operation.detail - 'releaseObservedAt' - 'releaseHeartbeat' - 'releaseMaintenanceEpoch'
                  = EXCLUDED.detail - 'releaseObservedAt' - 'releaseHeartbeat' - 'releaseMaintenanceEpoch'
            RETURNING id
          )
          SELECT EXISTS (SELECT 1 FROM observed) AS registered FROM heartbeat`,
        [...args, release.bootId, JSON.stringify(release.value), this.context.nodeName],
      )
      if (updated.rowCount !== 1) throw new Error(lostNode)
      if (!updated.rows[0]!.registered) throw new Error('maintenance heartbeat conflicts with an existing operation')
    }
    if (!initialize && release === undefined) return report(this.context.pool)
    await transaction(this.context.pool, report)
    if (initialize) this.initialControlReady = true
  }

  /**
   * Check the selected Gateway and all writers in one read-only database snapshot.
   * A stopped or isolated peer can satisfy ordinary maintenance. The switch target needs
   * its own report strictly after the latest control update, including a completed restore.
   * @param otherStaleMs - required positive heartbeat limit in milliseconds from the other release.
   * @returns Both control epochs when writers are quiescent and this target has acknowledged
   *   the exact maintenance epoch, or undefined when those observations are unavailable.
   */
  async releaseSwitchEpochs(
    otherStaleMs: number,
  ): Promise<Pick<ClusterState, 'maintenanceEpoch' | 'writeEpoch'> | undefined> {
    requireHeartbeatLimit(otherStaleMs)
    const { pool, organizationId, organizationSlug, nodeId, nodeName } = this.context
    return transaction(pool, async client => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
      const state = await this.stateWithin(client, true, organizationId, otherStaleMs)
      if (state.mode !== 'maintenance' || !state.writersQuiesced) return
      const target = state.nodes.find(node => node.nodeId === nodeId)
      if (!target?.release?.current || target.name !== nodeName || target.status !== 'active' || target.externallyFenced
        || target.maintenanceAppliedEpoch !== state.maintenanceEpoch || target.inflightWrites !== 0 || target.activeRuntimes !== 0) return

      // Compare native timestamps before any driver or millisecond rounding.
      const current = await client.query<{ matches: boolean | null }>(
        `SELECT report.status='completed' AND report.node_name=n.name AND report.created_by IS NULL
             AND report.error IS NULL AND report.started_at=report.created_at AND report.finished_at=report.started_at
             AND report.detail->'releaseWriteEpoch'=to_jsonb(c.write_epoch::text)
             AND report.detail->'releaseMaintenanceEpoch'=to_jsonb(c.maintenance_epoch::text) AS matches
           FROM harness.organizations o
           JOIN harness.compute_nodes n ON n.organization_id=o.id
           JOIN harness.cluster_control c ON c.organization_id=o.id
           JOIN harness.deployment_operations report ON report.organization_id=o.id AND report.kind='apply'
             AND report.detail->'releaseNodeId'=to_jsonb(n.id)
             AND report.detail->'releaseHeartbeat'=to_jsonb(EXTRACT(EPOCH FROM n.last_heartbeat_at))
         WHERE o.id=$1 AND o.slug::text=$2 AND o.status='active' AND n.id=$3
           AND n.last_heartbeat_at>c.updated_at
           AND n.last_heartbeat_at BETWEEN statement_timestamp()-$4::bigint*interval '1 millisecond' AND statement_timestamp()
         LIMIT 2`,
        [organizationId, organizationSlug, nodeId, Math.min(this.staleHeartbeatMs, otherStaleMs)],
      )
      if (current.rowCount !== 1 || !current.rows[0]?.matches) return
      return { maintenanceEpoch: state.maintenanceEpoch, writeEpoch: state.writeEpoch }
    })
  }

  /** Cluster mode plus per-node convergence for the admin API and the applier. */
  async state(): Promise<ClusterState> {
    return this.stateWithin(this.context.pool)
  }

  /**
   * Read writer convergence on the published push-only schema, which predates physical isolation records.
   * @returns maintenance state based on acknowledged process stops and outstanding writes.
   */
  async stateBeforePushUpgrade(): Promise<ClusterState> {
    return this.stateWithin(this.context.pool, false)
  }

  /**
   * Hold the legacy deployment in maintenance through the push ledger upgrade.
   * @param client - migration transaction that owns subsequent schema and ledger writes.
   */
  async verifyPushUpgrade(client: Queryable): Promise<void> {
    const control = await this.lockControl(client)
    if (control.mode !== 'maintenance') throw new MaintenanceError(409, 'push-upgrade-requires-maintenance')
    if (!(await this.stateWithin(client, false)).writersQuiesced) throw new MaintenanceError(409, 'writers-not-quiesced')
  }

  /**
   * Fence all organizations in the shared database while a 160 ledger advances to 161.
   * @param client - coordinated migration transaction. Locks last until commit or rollback.
   */
  async verify160Upgrade(client: Queryable): Promise<void> {
    await client.query('LOCK TABLE harness.organizations, harness.cluster_control, harness.compute_nodes, harness.instances IN SHARE MODE')
    const organizations = await client.query<{ id: string }>('SELECT id FROM harness.organizations ORDER BY id')
    if (!organizations.rows.some(row => row.id === this.context.organizationId)) {
      throw new MaintenanceError(409, 'schema-160-upgrade-requires-configured-maintenance')
    }
    for (const { id } of organizations.rows) {
      const state = await this.stateWithin(client, true, id)
      if (state.mode !== 'maintenance') throw new MaintenanceError(409, 'schema-160-upgrade-requires-maintenance')
      if (!state.writersQuiesced) throw new MaintenanceError(409, 'writers-not-quiesced')
    }
  }

  /**
   * Read maintenance state and recent operations while retaining current administrator eligibility.
   * @param actor - authenticated administrator public number.
   * @returns the organization deployment state and its twenty newest operations.
   */
  async administration(actor: number): Promise<ClusterState & { operations: DeploymentOperationView[] }> {
    return this.administrationTransaction(actor, async client => ({
      ...await this.stateWithin(client), operations: await this.operationsWithin(client, 20),
    }))
  }

  private async stateWithin(
    queryable: Queryable, physicalIsolation = true, organizationId = this.context.organizationId,
    otherStaleMs = this.staleHeartbeatMs,
  ): Promise<ClusterState> {
    const control = await readControl(queryable, organizationId)
    const nodes = await queryable.query<{
      id: string
      name: string
      status: DeploymentNodeStatus
      last_heartbeat_at: string | null
      heartbeat_age_ms: number | null
      maintenance_applied_epoch: string
      inflight_writes: string
      active_runtimes: number
      externally_fenced: boolean
      release_report: unknown
      release_observed_at: string | null
      release_current: boolean | null
    }>(
      `SELECT n.id,n.name::text,n.status,n.last_heartbeat_at,
              (EXTRACT(EPOCH FROM (now()-n.last_heartbeat_at))*1000)::bigint heartbeat_age_ms,
              n.maintenance_applied_epoch,n.inflight_writes,
              (SELECT count(*)::integer FROM harness.instances i
               WHERE i.organization_id=n.organization_id AND i.assigned_node_id=n.id
                 AND (i.observed_state<>'stopped' OR i.desired_state<>'stopped')) active_runtimes,
              ${physicalIsolation ? 'harness.node_physically_isolated(n.organization_id,n.id)' : 'false'} externally_fenced,
              observed.report AS release_report,observed.observed_at AS release_observed_at,observed.current AS release_current
       FROM harness.compute_nodes n
       LEFT JOIN LATERAL (
         SELECT o.detail->'coharnessRelease' report,o.detail->>'releaseObservedAt' observed_at,
                o.detail->'releaseHeartbeat'=to_jsonb(EXTRACT(EPOCH FROM n.last_heartbeat_at)) AS current
         FROM harness.deployment_operations o
         WHERE o.organization_id=n.organization_id AND o.kind='apply'
           AND o.detail->'releaseNodeId'=to_jsonb(n.id) AND o.detail ? 'coharnessRelease'
         ORDER BY current DESC NULLS LAST,o.detail->'releaseHeartbeat' DESC NULLS LAST,o.id DESC
         LIMIT 1
       ) observed ON true
       WHERE n.organization_id=$1 ORDER BY n.name`,
      [organizationId],
    )
    const epoch = BigInt(control.maintenance_epoch)
    let quiesced = true
    const views = nodes.rows.map((row): ClusterNodeView => {
      // An offline peer loses its acknowledgment requirement only when stale for both releases.
      // Other peers must still be fresh for both. Ordinary maintenance supplies a single limit.
      const limit = row.status === 'offline' ? Math.max(this.staleHeartbeatMs, otherStaleMs) : Math.min(this.staleHeartbeatMs, otherStaleMs)
      const fresh = row.heartbeat_age_ms !== null && row.heartbeat_age_ms <= limit
      const applied = BigInt(row.maintenance_applied_epoch) >= epoch
      const inflight = Number(row.inflight_writes)
      // Only a node that has never reported can still have the initial unknown count.
      const gatewayDrained = row.last_heartbeat_at === null
        ? inflight <= 0
        : inflight === 0 && (fresh ? applied : row.status === 'offline')
      const nodeQuiesced = row.externally_fenced || (row.active_runtimes === 0 && gatewayDrained)
      if (!nodeQuiesced) quiesced = false
      const report = coharnessReleaseSchema.safeParse(row.release_report)
      return {
        nodeId: row.id,
        name: row.name,
        status: row.status,
        lastHeartbeatAt: row.last_heartbeat_at,
        heartbeatAgeMs: row.heartbeat_age_ms === null ? null : Number(row.heartbeat_age_ms),
        maintenanceAppliedEpoch: row.maintenance_applied_epoch,
        inflightWrites: inflight,
        activeRuntimes: row.active_runtimes,
        ...(report.success && row.release_observed_at !== null ? { release: {
          value: report.data, observedAt: row.release_observed_at,
          current: fresh && row.status !== 'offline' && row.release_current === true,
        } } : {}),
        ...(row.externally_fenced ? { externallyFenced: true as const } : {}),
        quiesced: nodeQuiesced,
      }
    })
    return {
      mode: control.mode,
      maintenanceEpoch: control.maintenance_epoch,
      writeEpoch: control.write_epoch,
      reason: control.reason,
      enteredAt: control.entered_at,
      updatedAt: control.updated_at,
      nodes: views,
      writersQuiesced: quiesced,
    }
  }

  // Expire only unspent grants. Active reservations and queue positions survive maintenance.
  private async discardStartCredits(client: Queryable): Promise<void> {
    await client.query('UPDATE harness.node_resource_state SET credits=0 WHERE organization_id=$1 AND credits>0',
      [this.context.organizationId])
  }

  /**
   * Enter maintenance: bump the epoch every writer must acknowledge before a
   * restore or apply window opens. A repeated request preserves the epoch and
   * entry time but requires a fresh release report after the control update.
   * @param actor - current administrator retained through commit, or explicit null for the trusted applier
   * @param reason - operator-supplied window note recorded on the control row
   * @returns the accepted maintenance state before a subsequent transition can commit.
   */
  async enterMaintenance(actor: number | null, reason?: string): Promise<ClusterState> {
    return this.administrationTransaction(actor, async (client, actorUserId) => {
      const prior = await this.lockControl(client)
      // The next statement starts after lock acquisition. The transaction may predate a concurrent report.
      await client.query(
        `INSERT INTO harness.cluster_control(organization_id,mode,maintenance_epoch,reason,actor_user_id,entered_at,updated_at)
         VALUES($1,'maintenance',1,$2,$3,now(),statement_timestamp())
         ON CONFLICT (organization_id) DO UPDATE SET
           mode = CASE WHEN harness.cluster_control.mode = 'serving' THEN 'maintenance' ELSE harness.cluster_control.mode END,
           maintenance_epoch = CASE WHEN harness.cluster_control.mode = 'serving'
                                    THEN harness.cluster_control.maintenance_epoch + 1
                                    ELSE harness.cluster_control.maintenance_epoch END,
           reason = CASE WHEN harness.cluster_control.mode = 'serving' THEN $2 ELSE harness.cluster_control.reason END,
           actor_user_id = CASE WHEN harness.cluster_control.mode = 'serving' THEN $3 ELSE harness.cluster_control.actor_user_id END,
           entered_at = CASE WHEN harness.cluster_control.mode = 'serving' THEN now() ELSE harness.cluster_control.entered_at END,
           updated_at = EXCLUDED.updated_at`,
        [this.context.organizationId, reason ?? null, actorUserId],
      )
      if (prior.mode !== 'restoring') await this.discardStartCredits(client)
      if (prior.mode === 'serving') {
        await this.insertOperation('enter-maintenance', 'completed', actorUserId, { reason: reason ?? null }, undefined, client)
      }
      return this.stateWithin(client)
    })
  }

  /**
   * Leave maintenance and retain the transition and its operation row in one transaction.
   * @param actor - current administrator, or explicit null for the trusted applier.
   * @returns the accepted serving state; an open restore or data operation refuses exit.
   */
  async exitMaintenance(actor: number | null): Promise<ClusterState> {
    return this.administrationTransaction(actor, async (client, actorUserId) => {
      await this.lockControl(client)
      const updated = await client.query(
        `UPDATE harness.cluster_control SET mode='serving', reason=NULL, actor_user_id=NULL, entered_at=NULL, updated_at=now()
         WHERE organization_id=$1 AND mode='maintenance' AND pg_try_advisory_xact_lock(hashtext($2))
           AND pg_try_advisory_xact_lock(hashtext($3))`,
        [this.context.organizationId, DEPLOYMENT_DATA_LOCK, DEPLOYMENT_SQL_LOCK],
      )
      if (updated.rowCount !== 1) {
        const control = await readControl(client, this.context.organizationId)
        if (control.mode === 'restoring') throw new MaintenanceError(409, 'restore-in-progress')
        if (control.mode !== 'maintenance') throw new MaintenanceError(409, 'not-in-maintenance')
        throw new MaintenanceError(409, 'maintenance-exit-conflict')
      }
      await this.insertOperation('exit-maintenance', 'completed', actorUserId, {}, undefined, client)
      return this.stateWithin(client)
    })
  }

  /**
   * Open a restore window inside maintenance; every live writer must already
   * be quiesced so the restore cannot race a still-writing node.
   * @param backupId - registry row the restore will apply, or null for an operator-supplied dump
   * @param detail - immutable recovery inputs committed with the restoring fence
   */
  async beginRestore(actor: number | null, backupId?: string, detail: Record<string, unknown> = {}): Promise<ClusterState> {
    const state = await this.state()
    if (state.mode !== 'maintenance') throw new MaintenanceError(409, 'restore-requires-maintenance')
    if (!state.writersQuiesced) throw new MaintenanceError(409, 'writers-not-quiesced')
    const actorUserId = await this.actorUuid(actor)
    const updated = await this.context.pool.query(
      `WITH opened AS (
         UPDATE harness.cluster_control SET mode='restoring', updated_at=now()
         WHERE organization_id=$1 AND mode='maintenance' RETURNING organization_id
       ) INSERT INTO harness.deployment_operations(organization_id,kind,status,detail,created_by,started_at)
         SELECT organization_id,'restore','running',$2,$3,now() FROM opened`,
      [this.context.organizationId, JSON.stringify({ ...detail, backupId: backupId ?? null, maintenanceEpoch: state.maintenanceEpoch }), actorUserId],
    )
    if (updated.rowCount !== 1) throw new MaintenanceError(409, 'restore-begin-conflict')
    return this.state()
  }

  /**
   * Finish a restore: bump the write epoch so every process started before the
   * restore fences itself out, mark the backup restored, and stay in
   * maintenance for operator verification before {@link exitMaintenance}.
   * @param detail - applier-recorded outcome such as dump checksum and restored files
   */
  async completeRestore(actor: number | null, backupId: string | undefined, detail: Record<string, unknown>): Promise<ClusterState> {
    const actorUserId = await this.actorUuid(actor)
    await transaction(this.context.pool, async client => {
      const updated = await client.query<{ maintenance_epoch: string }>(
        `UPDATE harness.cluster_control SET mode='maintenance',
           write_epoch=GREATEST(write_epoch+1,(EXTRACT(EPOCH FROM now())*1000)::bigint), updated_at=now()
         WHERE organization_id=$1 AND mode='restoring' RETURNING maintenance_epoch::text`,
        [this.context.organizationId],
      )
      if (updated.rowCount !== 1) throw new MaintenanceError(409, 'restore-complete-conflict')
      await this.discardStartCredits(client)
      if (backupId !== undefined) {
        await client.query(
          `UPDATE harness.backup_records SET status='restored', restored_at=now()
           WHERE organization_id=$1 AND id=$2`,
          [this.context.organizationId, backupId],
        )
      }
      // Another pending request must not replay a snapshot after this switch.
      await client.query(
        `UPDATE harness.deployment_operations
         SET status='aborted', finished_at=now(), error='superseded-by-restore'
         WHERE organization_id=$1 AND kind='restore' AND status='pending'`,
        [this.context.organizationId],
      )
      await client.query(`UPDATE harness.deployment_operations SET status='completed',finished_at=now()
        WHERE organization_id=$1 AND kind='restore' AND status='running' AND detail->>'maintenanceEpoch'=$2`,
      [this.context.organizationId, updated.rows[0]!.maintenance_epoch])
      await this.insertOperation('restore', 'completed', actorUserId, { backupId: backupId ?? null, ...detail }, undefined, client)
    })
    return this.state()
  }

  /**
   * Require the restoring window to have survived the database transaction.
   * A missing fence is a failed restoration, not a state to repair after
   * writers may already have observed the dump-time serving state.
   */
  async resumeRestoring(): Promise<void> {
    const state = await readControl(this.context.pool, this.context.organizationId)
    if (state.mode !== 'restoring') throw new MaintenanceError(409, 'restore-fence-lost')
  }

  /** Record a failed restore without opening a path back to serving inconsistent data. */
  async failRestore(actor: number | null, error: string): Promise<ClusterState> {
    const actorUserId = await this.actorUuid(actor)
    const updated = await this.context.pool.query(
      `UPDATE harness.cluster_control SET updated_at=now()
       WHERE organization_id=$1 AND mode='restoring'`,
      [this.context.organizationId],
    )
    if (updated.rowCount !== 1) throw new MaintenanceError(409, 'restore-fail-conflict')
    await this.insertOperation('restore', 'failed', actorUserId, { error })
    return this.state()
  }

  /**
   * Drain or reactivate one compute node for rolling restarts. An offline
   * declaration can retire a stale heartbeat reporting zero writes. A fresh
   * heartbeat still needs to acknowledge the current maintenance epoch.
   * @param actor - current administrator, or explicit null for the trusted applier.
   * @param nodeId - organization-owned compute node.
   * @param status - reviewed lifecycle declaration.
   * @returns the accepted node state committed with its operation row.
   */
  async setNodeStatus(actor: number | null, nodeId: string, status: DeploymentNodeStatus): Promise<ClusterNodeView> {
    if (status !== 'active' && status !== 'draining' && status !== 'offline') {
      throw new MaintenanceError(400, 'invalid-node-status')
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(nodeId)) throw new MaintenanceError(400, 'invalid-node-id')
    return this.administrationTransaction(actor, async (client, actorUserId) => {
      await this.lockControl(client)
      const updated = await client.query<{ name: string }>(
        `UPDATE harness.compute_nodes SET status=$3 WHERE organization_id=$1 AND id=$2 RETURNING name`,
        [this.context.organizationId, nodeId, status],
      )
      const row = updated.rows[0]
      if (row === undefined) throw new MaintenanceError(404, 'node-not-found')
      await this.insertOperation('node-status', 'completed', actorUserId, { nodeId, name: row.name, status }, undefined, client)
      const state = await this.stateWithin(client)
      const view = state.nodes.find(node => node.nodeId === nodeId)
      if (view === undefined) throw new MaintenanceError(404, 'node-not-found')
      return view
    })
  }

  /** Append one ledger row while retaining a supplied administrator's current authority; null permits trusted applier work. */
  async logOperation(
    kind: DeploymentOperationKind,
    status: DeploymentOperationStatus,
    actor: number | null,
    detail: Record<string, unknown>,
    nodeName?: string,
  ): Promise<string> {
    return this.administrationTransaction(actor, (client, actorUserId) =>
      this.insertOperation(kind, status, actorUserId, detail, nodeName, client))
  }

  /** Append one ledger row under an already-resolved internal actor uuid. */
  private async insertOperation(
    kind: DeploymentOperationKind,
    status: DeploymentOperationStatus,
    actorUserId: string | null,
    detail: Record<string, unknown>,
    nodeName?: string,
    queryable: Queryable = this.context.pool,
  ): Promise<string> {
    const started = status === 'running'
    const finished = status === 'completed' || status === 'failed' || status === 'aborted'
    const inserted = await queryable.query<{ id: string }>(
      `INSERT INTO harness.deployment_operations(organization_id,kind,status,node_name,detail,created_by,started_at,finished_at,error)
       VALUES($1,$2,$3,$6,$4,$5,CASE WHEN $7 THEN now() ELSE NULL END,CASE WHEN $8 THEN now() ELSE NULL END,$9)
       RETURNING id`,
      [this.context.organizationId, kind, status, JSON.stringify(detail), actorUserId, nodeName ?? null,
        started, finished, typeof detail.error === 'string' ? detail.error : null],
    )
    return inserted.rows[0]!.id
  }

  /**
   * Claim the oldest pending restore request for the applier, marking it
   * running. Returns undefined when no administrator requested a restore.
   */
  async claimRestoreRequest(): Promise<DeploymentOperationView | undefined> {
    const claimed = await this.context.pool.query<{ id: string }>(
      `UPDATE harness.deployment_operations SET status='running', started_at=now(), node_name=$2
       WHERE id = (
         SELECT id FROM harness.deployment_operations
         WHERE organization_id=$1 AND kind='restore' AND status='pending'
         ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED
       ) RETURNING id`,
      [this.context.organizationId, this.context.nodeName],
    )
    const row = claimed.rows[0]
    if (row === undefined) return undefined
    const selected = await this.context.pool.query<Record<string, unknown>>(
      `SELECT o.id,o.kind,o.status,o.node_name,o.detail,
              (SELECT u.public_id FROM harness.users u WHERE u.id=o.created_by) created_by,
              o.created_at,o.started_at,o.finished_at,o.error
       FROM harness.deployment_operations o WHERE o.organization_id=$1 AND o.id=$2`,
      [this.context.organizationId, row.id],
    )
    return operationView(selected.rows[0]!)
  }

  /** Close out a claimed pending operation after the applier finishes or fails it. */
  async finishOperation(id: string, status: 'completed' | 'failed' | 'aborted', detail: Record<string, unknown>): Promise<void> {
    await this.context.pool.query(
      `UPDATE harness.deployment_operations SET status=$3, detail=detail||$4, finished_at=now(),
         error=CASE WHEN $3='failed' THEN $5 ELSE error END
       WHERE organization_id=$1 AND id=$2`,
      [this.context.organizationId, id, status, JSON.stringify(detail),
        typeof detail.error === 'string' ? detail.error : null],
    )
  }

  /**
   * Register a restore while retaining administrator and current-schema backup eligibility.
   * @param actor - current administrator, or explicit null for the trusted applier.
   * @param backupId - verified complete backup in this organization at the current migration version.
   * @returns the accepted pending request; the independent applier claims it after commit.
   */
  async requestRestore(actor: number | null, backupId: string): Promise<DeploymentOperationView> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(backupId)) throw new MaintenanceError(400, 'invalid-backup-id')
    return this.administrationTransaction(actor, async (client, actorUserId) => {
      const selected = await client.query<{ status: string; sha256: string | null; managed_files: unknown; migration_version: number }>(
        'SELECT status,sha256,managed_files,migration_version FROM harness.backup_records WHERE organization_id=$1 AND id=$2 FOR SHARE',
        [this.context.organizationId, backupId])
      const backup = selected.rows[0]
      if (backup === undefined) throw new MaintenanceError(404, 'backup-not-found')
      if (backup.status !== 'verified' && backup.status !== 'restored') throw new MaintenanceError(409, 'backup-not-verified')
      if (backup.sha256 === null || backup.managed_files === null || Array.isArray(backup.managed_files)) throw new MaintenanceError(409, 'backup-lacks-complete-managed-data-manifest')
      parseManagedSnapshot(backup.managed_files)
      await assertRestoreMigrationVersion(client, backup.migration_version)
      let id: string
      try {
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO harness.deployment_operations(organization_id,kind,status,detail,created_by)
           VALUES($1,'restore','pending',$3,$2) RETURNING id`,
          [this.context.organizationId, actorUserId, JSON.stringify({ backupId })],
        )
        id = inserted.rows[0]!.id
      } catch (error) {
        if (error instanceof Error && 'code' in error && (error as { code?: unknown }).code === '23505') {
          throw new MaintenanceError(409, 'restore-already-pending')
        }
        throw error
      }
      const row = await client.query<Record<string, unknown>>(
        `SELECT o.id,o.kind,o.status,o.node_name,o.detail,
                (SELECT u.public_id FROM harness.users u WHERE u.id=o.created_by) created_by,
                o.created_at,o.started_at,o.finished_at,o.error
         FROM harness.deployment_operations o WHERE o.organization_id=$1 AND o.id=$2`,
        [this.context.organizationId, id],
      )
      return operationView(row.rows[0]!)
    })
  }

  /** Recent ledger rows for the admin deployment page. */
  async listOperations(limit = 50): Promise<DeploymentOperationView[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError('operation limit out of range')
    return this.operationsWithin(this.context.pool, limit)
  }

  private async operationsWithin(queryable: Queryable, limit: number): Promise<DeploymentOperationView[]> {
    const result = await queryable.query<Record<string, unknown> & { created_by: string | null }>(
      `SELECT o.id,o.kind,o.status,o.node_name,o.detail,
              (SELECT u.public_id FROM harness.users u WHERE u.id=o.created_by) created_by,
              o.created_at,o.started_at,o.finished_at,o.error
       FROM harness.deployment_operations o
       WHERE o.organization_id=$1 ORDER BY o.created_at DESC LIMIT $2`,
      [this.context.organizationId, limit],
    )
    return result.rows.map(operationView)
  }
}

export { ensureControl }
