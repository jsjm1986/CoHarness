import { startSelection, type PendingSelection, type PluginSelectionId } from '../plugin-start-guard.ts'
import type { SelectionFailure } from '../instances.ts'
import type { NodeProjectFiles } from '../node-content-files.ts'
import {getProjectContentBinding,NodeContentUnavailable} from '../node-content-store.ts'
import { RuntimeStartBlockedError, RuntimeAssignmentMissingError, RuntimeGenerationConflictError, type InstanceRepository, type RuntimeInstanceSnapshot, type RuntimeStartEligibility, type RuntimeTarget, type RuntimeStartIntent, type RuntimeStopReason,
  type RuntimeStopLease, type RuntimeStopOperationId, type RuntimeStopPurpose } from '../instances.ts'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { PersonalRuntimePolicy } from '../instances.ts'
import { RuntimeCatalogError, type RuntimeId } from '../runtime-catalog.ts'
import type { PersonalRuntimeStorageLayout } from '../runtime-layout.ts'
import type { GatewayResourceOwner } from '../node-resource-budget.ts'
import type { PoolClient } from 'pg'
import { createHash } from 'node:crypto'
import { errorCodeForDiagnostics, isDatabaseContentionError, transaction } from './database.ts'
import { lockGatewayWriteEpoch } from './maintenance-service.ts'
import { allocateInstancePorts } from './port-allocation.ts'
import { publicNumber, type PostgresRuntimeContext } from './runtime-context.ts'
import { localProjectDisplays,type NodeProjectMetadata,type ProjectContentRef } from '../node-content-projects.ts'
import type { RuntimeCredentialSubject } from '../runtime-api.ts'
import { CollaborationDeniedError } from '../collaboration.ts'
import { lockProjectManagement } from './project-management-authority.ts'
import type { Queryable } from './database.ts'
import { lockAdministrator } from './administrator-authority.ts'
import type { ProjectOrigin } from '../projects.ts'
import type { GovernanceLocalPaths } from '../governance-rebuild-local-paths.ts'

function runtimeAddress(target: RuntimeTarget, parameter: number): string {
  const owner = target.kind === 'user' ? 'user_id' : 'project_id'
  return `(($${parameter}::uuid IS NOT NULL AND i.runtime_id=$${parameter}) OR ($${parameter}::uuid IS NULL AND NOT EXISTS(
    SELECT 1 FROM harness.instances other WHERE other.organization_id=i.organization_id
      AND other.assigned_node_id=i.assigned_node_id AND other.${owner}=i.${owner} AND other.runtime_id<>i.runtime_id)))`
}

function ownerJoin(target: RuntimeTarget, runtimeParameter = 4): { join: string; predicate: string; noun: string } {
  return target.kind === 'user'
    ? {
        join: 'JOIN harness.users owner ON owner.id=i.user_id AND owner.organization_id=i.organization_id',
        predicate: `owner.public_id=$3 AND ${runtimeAddress(target, runtimeParameter)}`,
        noun: 'user',
      }
    : {
        join: 'JOIN harness.projects owner ON owner.id=i.project_id AND owner.organization_id=i.organization_id',
        predicate: `owner.public_id=$3 AND ${runtimeAddress(target, runtimeParameter)}`,
        noun: 'project',
      }
}

function activeOwnerPredicate(target: RuntimeTarget): string {
  return target.kind === 'user'
    ? `owner.status='active' AND owner.deleted_at IS NULL
      AND harness.computer_use_allowed(owner.organization_id,owner.id,i.assigned_node_id) AND EXISTS(
        SELECT 1 FROM harness.memberships membership
        WHERE membership.organization_id=owner.organization_id AND membership.user_id=owner.id
          AND membership.status='active'
      )`
    : `owner.status='active'`
}

const expiredReadyBinding = `i.observed_state='ready' AND i.desired_state='running' AND i.stop_reason IS NULL
        AND i.node_connection_id IS NOT NULL AND harness.node_execution_available(i.organization_id,i.assigned_node_id)
        AND EXISTS (SELECT 1 FROM harness.node_agents agent WHERE agent.organization_id=i.organization_id
          AND agent.node_id=i.assigned_node_id AND agent.attachment_state='managed' AND agent.execution_ready
          AND (agent.connection_id,agent.connection_epoch) IS DISTINCT FROM (i.node_connection_id,i.node_connection_epoch))`

const RUNTIME_TOKEN_CACHE_CAPACITY = 256

/**
 * Resolve the same owner and exact assignment for local reads and cross-node desktop handoff.
 * @param client - Pool for a read or the caller's resource transaction for a held generation.
 * @param organizationId - Tenant owning the resource.
 * @param nodeId - Compute node hosting the assignment.
 * @param target - Public owner and optional exact Runtime.
 * @param mode - Hold the matched instance row through the resource transaction or just read it.
 * @returns The generation and whether shutdown has begun on that node. Missing exact assignments reject with RuntimeAssignmentMissingError.
 */
export async function readInstanceGeneration(
  client: Queryable, organizationId: string, nodeId: string, target: RuntimeTarget, mode: 'read' | 'hold',
): Promise<{ generation: number; stoppingOrStopped: boolean }> {
  const owner = ownerJoin(target)
  const result = await client.query<{ generation: string; stopping_or_stopped: boolean }>(`
    SELECT i.generation::text, i.observed_state IN ('stopping','stopped') AS stopping_or_stopped
    FROM harness.instances i ${owner.join}
    WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND ${owner.predicate}${mode === 'hold' ? ' FOR SHARE OF i' : ''}`,
  [organizationId, nodeId, target.id, target.runtimeId ?? null])
  const row = result.rows[0]
  if (row === undefined) {
    if (target.runtimeId !== undefined) throw new RuntimeAssignmentMissingError(target)
    throw new Error(`no instance row for ${owner.noun} ${String(target.id)}`)
  }
  return { generation: Number(row.generation), stoppingOrStopped: row.stopping_or_stopped }
}

/** PostgreSQL instance rows scoped to one organization and compute node. */
export class PostgresInstanceRepository implements InstanceRepository {
  private readonly tokenCache = new Map<string, { subject: RuntimeCredentialSubject | null; expiresAt: number }>()
  private readonly tokenFlights = new Map<string, Promise<RuntimeCredentialSubject | null>>()
  private readonly executionWriteCandidates = new Map<string, RuntimeCredentialSubject>()

  constructor(
    private readonly context: PostgresRuntimeContext,
    private readonly instancePortBase: number,
    private readonly nodeProjects?:NodeProjectMetadata,
    private readonly nodeFiles?:NodeProjectFiles,
    private readonly runtimeTokenCacheMs = 0,
  ) {}

  /** Node-private verified data paths. Missing required evidence throws; omitted dshHome preserves a new Runtime's layout. */
  resolveLocalPaths?:(target:RuntimeTarget)=>Promise<GovernanceLocalPaths|undefined>

  /** Drop memoized authorization and in-flight lookups. Write candidates require fresh SQL qualification at admission. */
  invalidateRuntimeTokenCache(): void {
    this.tokenCache.clear()
    this.tokenFlights.clear()
  }

  private async afterStopIntent<T extends boolean | RuntimeStopLease>(work: Promise<T>): Promise<T> {
    const result = await work
    if (result !== false) this.invalidateRuntimeTokenCache()
    return result
  }

  /** Verify a placed project's files before allocating or launching a new process. */
  async checkProjectStorage(target:RuntimeTarget):Promise<void|(()=>Promise<void>)>{
    if(target.kind!=='project')return
    const id=target.runtimeId??(await this.resolveTarget(target)).runtimeId
    if(!id) throw new NodeContentUnavailable('Project launch requires an exact Runtime allocation.')
    const binding=await getProjectContentBinding(this.context.pool,this.context.organizationId,id)
    if (!binding) return
    if (!this.nodeFiles) throw new NodeContentUnavailable('The project filesystem verifier is not installed.')
    const files=this.nodeFiles
    await files.verify(binding)
    return ()=>files.verify(binding,'observed')
  }

  async resolveTarget(target: RuntimeTarget): Promise<RuntimeTarget> {
    const owner = target.kind === 'user' ? 'users' : 'projects', column = target.kind === 'user' ? 'user_id' : 'project_id'
    const result = await this.context.pool.query<{ runtime_id: RuntimeId }>(`SELECT i.runtime_id FROM harness.instances i
      JOIN harness.${owner} owner ON owner.organization_id=i.organization_id AND owner.id=i.${column}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND owner.public_id=$3
        AND ($4::uuid IS NULL OR i.runtime_id=$4) ORDER BY i.runtime_id LIMIT 2`,
    [this.context.organizationId, this.context.nodeId, target.id, target.runtimeId ?? null])
    if (result.rows.length > 1) throw new RuntimeCatalogError(409, 'runtime-catalog/ambiguous-target')
    if (result.rows.length === 0) throw new RuntimeStartBlockedError('unavailable', 'Runtime assignment is missing.')
    return { ...target, runtimeId: result.rows[0]!.runtime_id }
  }

  async snapshotOf(target: RuntimeTarget): Promise<RuntimeInstanceSnapshot> {
    const owner = target.kind === 'user' ? 'users' : 'projects', column = target.kind === 'user' ? 'user_id' : 'project_id'
    const result = await this.context.pool.query<{ runtime_id: RuntimeId; steward: boolean; observed_state: string; port: number; generation: string; launch_stamp: string | null; started_at: number }>(
      `SELECT i.runtime_id,i.observed_state,i.port,i.generation::text,i.launch_stamp,
        ${target.kind === 'project' ? "owner.kind='steward'" : 'false'} steward,
        COALESCE(EXTRACT(EPOCH FROM i.started_at)::float8*1000,0) started_at FROM harness.instances i
      JOIN harness.${owner} owner ON owner.organization_id=i.organization_id AND owner.id=i.${column}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND owner.public_id=$3
        AND ($4::uuid IS NULL OR i.runtime_id=$4) ORDER BY i.runtime_id LIMIT 2`,
      [this.context.organizationId, this.context.nodeId, target.id, target.runtimeId ?? null],
    )
    if (result.rows.length > 1) throw new RuntimeCatalogError(409, 'runtime-catalog/ambiguous-target')
    const row = result.rows[0]
    if (row === undefined) throw new RuntimeStartBlockedError('unavailable', 'Runtime assignment is missing.')
    return { target: { ...target, runtimeId: row.runtime_id }, state: row.observed_state, port: row.port,
      ...row.steward && { steward: true },
      generation: Number(row.generation), launchStamp: row.launch_stamp, startedAt: row.started_at }
  }

  async targetsForOwner(target: RuntimeTarget): Promise<RuntimeTarget[]> {
    const column = target.kind === 'user' ? 'user_id' : 'project_id', table = target.kind === 'user' ? 'users' : 'projects'
    const result = await this.context.pool.query<{ runtime_id: RuntimeId }>(`SELECT i.runtime_id FROM harness.instances i
      JOIN harness.${table} owner ON owner.organization_id=i.organization_id AND owner.id=i.${column}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND owner.public_id=$3 ORDER BY i.runtime_id`,
    [this.context.organizationId, this.context.nodeId, target.id])
    return result.rows.map(row => ({ kind: target.kind, id: target.id, runtimeId: row.runtime_id }))
  }

  /**
   * Allocate missing local assignments. Recheck the Gateway's startup window after both advisory locks, before scanning accounts.
   * @param admission - Startup write epoch and maintenance epoch of the successful open heartbeat.
   * @returns Completion after eligible user and project assignments commit together.
   * @throws The current maintenance or restore refusal if advisory lock acquisition timed out in a closed window.
   */
  async initialize(admission?: { writeEpoch: bigint; maintenanceEpoch: bigint }): Promise<void> {
    const checkWindow = admission && ((client: PoolClient) =>
      lockGatewayWriteEpoch(client, this.context.organizationId, admission.writeEpoch, 'admit', admission.maintenanceEpoch))
    let awaitingLocks = false
    await transaction(this.context.pool, async (client) => {
      // Maintenance can hold the actor rows needed by an administrator waiting to finish a profile change.
      awaitingLocks = true
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`gateway-port:${this.context.nodeId}`])
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`gateway-admin:${this.context.organizationId}`])
      awaitingLocks = false
      if (checkWindow) await checkWindow(client)
      // Account share locks survive port allocation and serialize with deletion.
      const missingUsers = await client.query<{ user_id: string }>(`SELECT u.id user_id
        FROM harness.users u
        WHERE u.organization_id=$1 AND u.status='active' AND u.deleted_at IS NULL AND u.personal_runtime_allocation='automatic'
          AND (NOT EXISTS(SELECT 1 FROM harness.node_user_accounts account WHERE account.organization_id=u.organization_id AND account.user_id=u.id)
            OR EXISTS(SELECT 1 FROM harness.node_user_accounts account WHERE account.organization_id=u.organization_id AND account.user_id=u.id AND account.node_id=$2))
          AND harness.computer_use_allowed(u.organization_id,u.id,$2)
          AND EXISTS (
            SELECT 1 FROM harness.memberships membership
            WHERE membership.organization_id=u.organization_id
              AND membership.user_id=u.id AND membership.status='active'
          )
          AND NOT EXISTS(
            SELECT 1 FROM harness.instances i
            WHERE i.organization_id=u.organization_id AND i.user_id=u.id
          ) ORDER BY u.public_id FOR SHARE OF u`, [this.context.organizationId, this.context.nodeId])
      const missingProjects = await client.query<{ project_id: string }>(`SELECT p.id project_id
        FROM harness.projects p
        JOIN harness.project_mounts pm ON pm.project_id=p.id AND pm.organization_id=p.organization_id
          AND pm.node_id=$2 AND pm.status='active'
        WHERE p.organization_id=$1 AND p.status='active' AND NOT EXISTS(
          SELECT 1 FROM harness.instances i
          WHERE i.organization_id=p.organization_id AND i.project_id=p.id
        ) ORDER BY p.public_id`, [this.context.organizationId, this.context.nodeId])
      const missingCount = missingUsers.rows.length + missingProjects.rows.length
      const ports = await allocateInstancePorts(
        client,
        this.context.nodeId,
        this.instancePortBase,
        missingCount,
        this.context.nodeName,
      )
      if (missingUsers.rows.length > 0) {
        await client.query(`INSERT INTO harness.instances(organization_id,user_id,assigned_node_id,port)
          SELECT $1,item.user_id,$2,item.port
          FROM unnest($3::uuid[],$4::integer[]) AS item(user_id,port)`, [
          this.context.organizationId,
          this.context.nodeId,
          missingUsers.rows.map(row => row.user_id),
          ports.slice(0, missingUsers.rows.length),
        ])
      }
      if (missingProjects.rows.length > 0) {
        await client.query(`INSERT INTO harness.instances(organization_id,project_id,assigned_node_id,port)
          SELECT $1,item.project_id,$2,item.port
          FROM unnest($3::uuid[],$4::integer[]) AS item(project_id,port)`, [
          this.context.organizationId,
          this.context.nodeId,
          missingProjects.rows.map(row => row.project_id),
          ports.slice(missingUsers.rows.length),
        ])
      }
    }).catch(async (error: unknown) => {
      // The failed transaction has released both advisory locks. Check the window without replaying allocation.
      if (checkWindow && awaitingLocks && errorCodeForDiagnostics(error) === '55P03') {
        await transaction(this.context.pool, checkWindow)
      }
      throw error
    })
  }

  async activeTargets(): Promise<RuntimeTarget[]> {
    const result = await this.context.pool.query<{ kind: 'user' | 'project'; id: string; runtime_id: RuntimeId }>(`SELECT i.runtime_id,
      CASE WHEN i.user_id IS NOT NULL THEN 'user' ELSE 'project' END kind,
      COALESCE(u.public_id,p.public_id)::text id FROM harness.instances i
      LEFT JOIN harness.users u ON u.id=i.user_id AND u.organization_id=i.organization_id
      LEFT JOIN harness.projects p ON p.id=i.project_id AND p.organization_id=i.organization_id
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND i.observed_state IN ('ready','starting','stopping')`,
    [this.context.organizationId, this.context.nodeId])
    return result.rows.map(row => ({ kind: row.kind, id: publicNumber(row.id, 'Runtime target'), runtimeId: row.runtime_id }))
  }

  async portOf(target: RuntimeTarget): Promise<number> {
    const owner = ownerJoin(target)
    const result = await this.context.pool.query<{ port: number }>(`SELECT i.port FROM harness.instances i
      ${owner.join}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND ${owner.predicate}`,
    [this.context.organizationId, this.context.nodeId, target.id, target.runtimeId ?? null])
    const port = result.rows[0]?.port
    if (port === undefined) throw new Error(`no instance row for ${owner.noun} ${String(target.id)}`)
    return port
  }

  async reassignPort(target: RuntimeTarget): Promise<number | undefined> {
    const ownerFrom = target.kind === 'user'
      ? 'harness.users owner'
      : 'harness.projects owner'
    const ownerColumn = target.kind === 'user' ? 'i.user_id' : 'i.project_id'
    return await transaction(this.context.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`gateway-port:${this.context.nodeId}`])
      const [port] = await allocateInstancePorts(client, this.context.nodeId, this.instancePortBase, 1, this.context.nodeName)
      const result = await client.query<{ port: number }>(`UPDATE harness.instances i SET port=$4
        FROM ${ownerFrom}
        WHERE i.organization_id=$1 AND i.assigned_node_id=$2
          AND owner.id=${ownerColumn} AND owner.organization_id=i.organization_id
          AND owner.public_id=$3 AND ${runtimeAddress(target, 5)}
        RETURNING i.port`,
        [this.context.organizationId, this.context.nodeId, target.id, port, target.runtimeId ?? null])
      return result.rows[0]?.port
    })
  }

  async stateOf(target: RuntimeTarget): Promise<string> {
    const owner = ownerJoin(target)
    const result = await this.context.pool.query<{ observed_state: string }>(`SELECT i.observed_state
      FROM harness.instances i ${owner.join}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND ${owner.predicate}`,
    [this.context.organizationId, this.context.nodeId, target.id, target.runtimeId ?? null])
    return result.rows[0]?.observed_state ?? 'stopped'
  }

  async generationOf(target: RuntimeTarget): Promise<number> {
    const row = await readInstanceGeneration(this.context.pool, this.context.organizationId, this.context.nodeId, target, 'read')
    return row.generation
  }

  async credentialHashOf(target: RuntimeTarget, generation: number): Promise<string | null> {
    const owner = ownerJoin(target, 5)
    const result = await this.context.pool.query<{ credential_hash: string | null }>(`SELECT encode(i.runtime_token_hash,'hex') credential_hash
      FROM harness.instances i ${owner.join}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND ${owner.predicate} AND i.generation=$4`,
    [this.context.organizationId, this.context.nodeId, target.id, generation, target.runtimeId ?? null])
    const row = result.rows[0]
    if (row === undefined) throw new Error(`stale instance generation for ${target.kind} ${String(target.id)}`)
    return row.credential_hash
  }

  async launchStampOf(target: RuntimeTarget, generation: number): Promise<string | null> {
    const owner = ownerJoin(target, 5)
    const result = await this.context.pool.query<{ launch_stamp: string | null }>(`SELECT i.launch_stamp
      FROM harness.instances i ${owner.join}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND ${owner.predicate} AND i.generation=$4`,
    [this.context.organizationId, this.context.nodeId, target.id, generation, target.runtimeId ?? null])
    const row = result.rows[0]
    if (row === undefined) throw new Error(`stale instance generation for ${target.kind} ${String(target.id)}`)
    return row.launch_stamp
  }

  async bootIdOf(target: RuntimeTarget, generation: number): Promise<string | null> {
    const owner = ownerJoin(target, 5)
    const result = await this.context.pool.query<{ boot_id: string | null }>(`SELECT i.boot_id::text AS boot_id
      FROM harness.instances i ${owner.join}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND ${owner.predicate} AND i.generation=$4`,
    [this.context.organizationId, this.context.nodeId, target.id, generation, target.runtimeId ?? null])
    const row = result.rows[0]
    if (row === undefined) throw new Error(`stale instance generation for ${target.kind} ${String(target.id)}`)
    return row.boot_id
  }

  async stopReasonOf(target: RuntimeTarget): Promise<RuntimeStopReason | null> {
    const owner = ownerJoin(target)
    const result = await this.context.pool.query<{ stop_reason: RuntimeStopReason | null }>(`SELECT i.stop_reason
      FROM harness.instances i ${owner.join}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND ${owner.predicate}`,
    [this.context.organizationId, this.context.nodeId, target.id, target.runtimeId ?? null])
    const row = result.rows[0]
    if (row === undefined) throw new Error(`no instance row for ${owner.noun} ${String(target.id)}`)
    return row.stop_reason
  }

  async touch(target: RuntimeTarget, at: number, generation?: number): Promise<void> {
    await this.activity(target,at,false,generation)
  }

  async admitLease(target: RuntimeTarget, at: number, generation?: number): Promise<boolean> {
    return this.activity(target,at,true,generation)
  }

  private async activity(target:RuntimeTarget,at:number,acquire:boolean,generation?:number):Promise<boolean> {
    try {
      const result=await this.context.pool.query<{accepted:boolean}>(
        'SELECT harness.record_runtime_activity($1,$2,$3,$4,$5,$6,$7,$8) AS accepted',
        [this.context.organizationId,this.context.nodeId,target.kind,target.id,target.runtimeId??null,at,generation??null,acquire])
      return result.rows[0]!.accepted
    } catch (error) {
      if (!isDatabaseContentionError(error)) throw error
      throw new RuntimeStartBlockedError('unavailable', 'Runtime activity is busy. Retry after the current operation settles.', { cause: error })
    }
  }

  async markExpiredConnectionStopping(target: RuntimeTarget, generation: number, administratorUserId?: number, retainRunning = false): Promise<boolean> {
    const owner = ownerJoin(target, 5)
    const claim = async (database: Queryable): Promise<boolean> => {
      const result = await database.query(`UPDATE harness.instances i
        SET desired_state=CASE WHEN $7 THEN i.desired_state ELSE 'stopped' END,observed_state='stopping',
          stop_reason=CASE WHEN $7 THEN 'failed' WHEN i.stop_reason='manual' THEN 'manual' ELSE 'access-change' END,updated_at=now()
        FROM harness.${target.kind === 'user' ? 'users' : 'projects'} owner
        WHERE owner.id=${target.kind === 'user' ? 'i.user_id' : 'i.project_id'}
          AND owner.organization_id=i.organization_id AND i.organization_id=$1 AND i.assigned_node_id=$2
          AND ${owner.predicate} AND i.generation=$4 AND i.provisioning_state='ready'
          AND ${activeOwnerPredicate(target)} AND ${expiredReadyBinding}
          AND NOT EXISTS(SELECT 1 FROM harness.runtime_destructive_operations operation
            WHERE operation.organization_id=i.organization_id AND operation.runtime_id=i.runtime_id)
          AND NOT harness.runtime_node_execution_allowed(i.organization_id,i.assigned_node_id,i.node_connection_id,i.node_connection_epoch)
          AND NOT EXISTS(SELECT 1 FROM harness.node_resource_requests request
            WHERE request.organization_id=i.organization_id AND request.node_id=i.assigned_node_id
              AND request.runtime_kind=$6 AND request.runtime_public_id=owner.public_id AND request.generation=i.generation)
      AND NOT EXISTS (SELECT 1 FROM harness.shared_resource_queue q WHERE q.organization_id=i.organization_id
        AND q.node_id=i.assigned_node_id AND q.runtime_kind='${target.kind}' AND q.runtime_public_id=$3
        AND q.generation=i.generation AND (q.confirm_by IS NULL OR q.confirm_by>statement_timestamp()))`,
      [this.context.organizationId, this.context.nodeId, target.id, generation, target.runtimeId ?? null, target.kind, retainRunning])
      return result.rowCount === 1
    }
    return administratorUserId === undefined ? claim(this.context.pool) : this.withAdministrator(administratorUserId, claim)
  }

  async unallocatedStopping(target: RuntimeTarget, generation: number): Promise<boolean> {
    const owner = ownerJoin(target, 5)
    const result = await this.context.pool.query(`SELECT 1 FROM harness.instances i ${owner.join}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND ${owner.predicate} AND i.generation=$4
        AND i.observed_state='stopping' AND i.observed_generation IS DISTINCT FROM i.generation
        AND i.allocation_state IN ('not-started','waiting')`,
    [this.context.organizationId, this.context.nodeId, target.id, generation, target.runtimeId ?? null])
    return result.rowCount === 1
  }

  async beginStart(target: RuntimeTarget, at: number, runtimeTokenHash: Buffer, intent: RuntimeStartIntent = 'passive', administratorUserId?: number, recordActivity = true, launchStamp?: string, bootId?: string | null, selectionId?: PluginSelectionId): Promise<number> {
    const activeOwner = activeOwnerPredicate(target)
    const claim = (database: Queryable) => database.query<{ generation: string }>(`UPDATE harness.instances i
      SET desired_state='running',observed_state='starting',stop_reason=NULL,allocation_state='not-started',
      generation=generation+1,started_at=to_timestamp($4/1000.0),
      last_activity_at=CASE WHEN $8 THEN to_timestamp($4/1000.0) ELSE i.last_activity_at END,
      runtime_token_hash=$5,runtime_token_issued_at=now(),updated_at=now(),launch_stamp=$9,boot_id=$10
      FROM harness.${target.kind === 'user' ? 'users' : 'projects'} owner
      WHERE owner.id=${target.kind === 'user' ? 'i.user_id' : 'i.project_id'}
        AND owner.organization_id=i.organization_id AND i.organization_id=$1
        AND i.assigned_node_id=$2 AND owner.public_id=$3 AND ${activeOwner} AND ${runtimeAddress(target, 7)}
        AND harness.node_execution_available(i.organization_id,i.assigned_node_id)
        AND i.observed_state='stopped' AND i.provisioning_state='ready'
        AND ((i.plugin_start_guard IS NULL AND $11::text IS NULL)
          OR (i.plugin_start_guard->>'phase'='pending' AND i.plugin_start_guard->>'id'=$11))
        AND ($8 OR i.stop_reason IN ('shutdown','failed'))
        AND NOT EXISTS(SELECT 1 FROM harness.runtime_destructive_operations operation
          WHERE operation.organization_id=i.organization_id AND operation.runtime_id=i.runtime_id)
        AND ($6='explicit' OR (i.stop_reason IS DISTINCT FROM 'manual' AND ($6<>'webhook' OR i.stop_reason='idle')))
      RETURNING i.generation::text`,
    [this.context.organizationId, this.context.nodeId, target.id, at, runtimeTokenHash, intent, target.runtimeId ?? null, recordActivity, launchStamp ?? null, bootId ?? null, selectionId ?? null])
    const result = await (administratorUserId === undefined ? claim(this.context.pool)
      : this.withAdministrator(administratorUserId, claim)).catch((error: unknown) => {
      if (error instanceof Error && 'constraint' in error && error.constraint === 'runtime_recovery_review')
        throw new RuntimeStartBlockedError('unavailable','This restored Runtime is paused pending execution recovery review.')
      if (error instanceof Error && 'code' in error && error.code === '55000'
        && 'constraint' in error && (error.constraint === 'runtime_destructive_operation'
          || error.constraint === 'runtime_node_execution' || error.constraint === 'runtime_recovery_review')) throw new RuntimeStartBlockedError('unavailable')
      throw error
    })
    const generation = result.rows[0]?.generation
    if (generation === undefined) {
      const eligible = await this.startEligibility(target), reason = eligible?.stopReason
      const blockedIntent = intent !== 'explicit' && (reason === 'manual' || intent === 'webhook' && reason !== 'idle')
      throw new RuntimeStartBlockedError(eligible !== null && blockedIntent ? eligible.stopReason : 'unavailable')
    }
    this.invalidateRuntimeTokenCache()
    return Number(generation)
  }

  async startEligibility(target: RuntimeTarget): Promise<RuntimeStartEligibility | null> {
    const owner = ownerJoin(target)
    const result = await this.context.pool.query<{
      steward: boolean
      stop_reason: RuntimeStopReason | null
      port: number
      observed_state: string
      generation: string
      launch_stamp: string | null
      plugin_start_guard: unknown
    }>(`SELECT i.stop_reason,i.port,i.observed_state,i.generation::text,i.launch_stamp,i.plugin_start_guard,
        ${target.kind === 'project' ? "owner.kind='steward'" : 'false'} steward
      FROM harness.instances i ${owner.join}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND ${owner.predicate} AND ${activeOwnerPredicate(target)}
        AND i.provisioning_state='ready'
        AND harness.node_execution_available(i.organization_id,i.assigned_node_id)
        AND (i.observed_state='stopped' OR harness.runtime_node_execution_allowed(
          i.organization_id,i.assigned_node_id,i.node_connection_id,i.node_connection_epoch))`,
    [this.context.organizationId, this.context.nodeId, target.id, target.runtimeId ?? null])
    const row = result.rows[0]
    return row === undefined ? null : {
      ...row.steward && { steward: true },
      stopReason: row.stop_reason,
      selection: startSelection(row.plugin_start_guard),
      port: row.port,
      state: row.observed_state,
      generation: Number(row.generation),
      launchStamp: row.launch_stamp,
    }
  }

  async markPluginAttempt(target: RuntimeTarget, generation: number, selectionId: PluginSelectionId): Promise<void> {
    const result = await this.context.pool.query(`UPDATE harness.instances i SET
      plugin_start_guard=i.plugin_start_guard || '{"phase":"testing"}'::jsonb
      FROM harness.${target.kind === 'user' ? 'users' : 'projects'} owner
      WHERE owner.id=${target.kind === 'user' ? 'i.user_id' : 'i.project_id'}
        AND owner.organization_id=i.organization_id AND i.organization_id=$1
        AND i.assigned_node_id=$2 AND owner.public_id=$3 AND i.generation=$4
        AND i.desired_state='running' AND i.observed_state='starting' AND i.stop_reason IS NULL AND ${runtimeAddress(target, 5)}
        AND ${activeOwnerPredicate(target)}
        AND harness.runtime_node_execution_allowed(i.organization_id,i.assigned_node_id,i.node_connection_id,i.node_connection_epoch)
        AND i.plugin_start_guard->>'phase'='pending' AND i.plugin_start_guard->>'id'=$6`,
    [this.context.organizationId, this.context.nodeId, target.id, generation, target.runtimeId ?? null, selectionId])
    if (result.rowCount !== 1) throw new RuntimeStartBlockedError('unavailable')
  }

  async finishPluginAttempt(target: RuntimeTarget, generation: number, selectionId: PluginSelectionId): Promise<void> {
    const result = await this.context.pool.query(`UPDATE harness.instances i SET plugin_start_guard=NULL
      FROM harness.${target.kind === 'user' ? 'users' : 'projects'} owner
      WHERE owner.id=${target.kind === 'user' ? 'i.user_id' : 'i.project_id'}
        AND owner.organization_id=i.organization_id AND i.organization_id=$1
        AND i.assigned_node_id=$2 AND owner.public_id=$3 AND i.generation=$4 AND i.observed_generation=$4
        AND i.desired_state='running' AND i.observed_state='ready' AND i.stop_reason IS NULL AND ${runtimeAddress(target, 5)}
        AND ${activeOwnerPredicate(target)}
        AND harness.runtime_node_execution_allowed(i.organization_id,i.assigned_node_id,i.node_connection_id,i.node_connection_epoch)
        AND i.plugin_start_guard->>'phase'='testing' AND i.plugin_start_guard->>'id'=$6`,
    [this.context.organizationId, this.context.nodeId, target.id, generation, target.runtimeId ?? null, selectionId])
    if (result.rowCount !== 1) throw new RuntimeStartBlockedError('unavailable')
  }

  async retainPluginAttempt(target: RuntimeTarget, generation: number, selection: PendingSelection, failure?: SelectionFailure): Promise<void> {
    // Preserve failure evidence independently of the stop request that ultimately confirms exit.
    const interruptedBy = failure === 'ignore' ? undefined
      : failure === 'process-exited' || failure === 'readiness-timeout' ? failure : 'interrupted'
    await this.context.pool.query(`UPDATE harness.instances i SET plugin_start_guard=$6::jsonb
      FROM harness.${target.kind === 'user' ? 'users' : 'projects'} owner
      WHERE owner.id=${target.kind === 'user' ? 'i.user_id' : 'i.project_id'}
        AND owner.organization_id=i.organization_id AND i.organization_id=$1
        AND i.assigned_node_id=$2 AND owner.public_id=$3 AND i.generation=$4 AND ${runtimeAddress(target, 5)}
        AND ((i.observed_generation=$4 AND i.observed_state IN ('ready','stopping') AND i.plugin_start_guard IS NULL)
          OR (i.observed_state IN ('starting','ready','stopping') AND i.plugin_start_guard->>'phase'='testing'
             AND i.plugin_start_guard->>'id'=$6::jsonb->>'id' AND NOT (i.plugin_start_guard ? 'interruptedBy')))`,
    [this.context.organizationId, this.context.nodeId, target.id, generation, target.runtimeId ?? null, { ...selection, phase: 'testing', interruptedBy }])
  }

  async markReady(target: RuntimeTarget, generation: number): Promise<void> {
    const result = await this.context.pool.query(`UPDATE harness.instances i SET observed_state='ready',
      observed_generation=generation,last_heartbeat_at=now(),updated_at=now()
      FROM harness.${target.kind === 'user' ? 'users' : 'projects'} owner
      WHERE owner.id=${target.kind === 'user' ? 'i.user_id' : 'i.project_id'}
        AND owner.organization_id=i.organization_id AND i.organization_id=$1
        AND i.assigned_node_id=$2 AND owner.public_id=$3 AND i.generation=$4
        AND i.desired_state='running' AND i.observed_state='starting' AND i.stop_reason IS NULL AND ${runtimeAddress(target, 5)}
        AND (i.plugin_start_guard IS NULL OR i.plugin_start_guard->>'phase'='testing')`,
    [this.context.organizationId, this.context.nodeId, target.id, generation, target.runtimeId ?? null])
    if (result.rowCount !== 1) throw new Error(`stale instance generation for ${target.kind} ${String(target.id)}`)
  }

  async idleTargets(cutoff: number): Promise<RuntimeTarget[]> {
    const result = await this.context.pool.query<{ kind: 'user' | 'project'; public_id: string; runtime_id: RuntimeId }>(`SELECT i.runtime_id,
      CASE WHEN i.user_id IS NOT NULL THEN 'user' ELSE 'project' END kind,
      COALESCE(u.public_id,p.public_id)::text public_id
      FROM harness.instances i
      LEFT JOIN harness.users u ON u.id=i.user_id AND u.organization_id=i.organization_id
      LEFT JOIN harness.projects p ON p.id=i.project_id AND p.organization_id=i.organization_id
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND i.observed_state='ready'
        AND i.last_activity_at < to_timestamp($3/1000.0)
        AND (p.kind IS NULL OR p.kind<>'steward')
      ORDER BY kind,public_id`, [this.context.organizationId, this.context.nodeId, cutoff])
    return result.rows.map(row => ({ kind: row.kind, id: publicNumber(row.public_id, row.kind), runtimeId: row.runtime_id }))
  }

  async idleTarget(target: RuntimeTarget, cutoff: number): Promise<boolean> {
    const owner = ownerJoin(target, 5)
    const result = await this.context.pool.query(`SELECT 1 AS present FROM harness.instances i
      ${owner.join}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND ${owner.predicate}
        AND i.observed_state='ready' AND i.last_activity_at < to_timestamp($4/1000.0)
        ${target.kind === 'project' ? `AND owner.kind<>'steward'` : ''}
      LIMIT 1`, [this.context.organizationId, this.context.nodeId, target.id, cutoff, target.runtimeId ?? null])
    return result.rows.length > 0
  }

  /**
   * Find local assignments for reconcile after an infrastructure stop or a new managed connection.
   * @param activityCutoff - earliest activity accepted for legacy stopped assignments.
   * @returns recoverable assignments, newest activity first.
   */
  async warmTargets(activityCutoff: number): Promise<RuntimeTarget[]> {
    const result = await this.context.pool.query<{ kind: 'user' | 'project'; public_id: string; runtime_id: RuntimeId }>(`SELECT i.runtime_id,
      CASE WHEN i.user_id IS NOT NULL THEN 'user' ELSE 'project' END kind,
      COALESCE(u.public_id,p.public_id)::text public_id
      FROM harness.instances i
      LEFT JOIN harness.users u ON u.id=i.user_id AND u.organization_id=i.organization_id
      LEFT JOIN harness.projects p ON p.id=i.project_id AND p.organization_id=i.organization_id
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND i.provisioning_state='ready'
        AND ((i.observed_state='stopped' AND i.stop_reason IN ('shutdown','failed')
          AND (i.plugin_start_guard IS NULL OR i.plugin_start_guard->>'phase'='pending')
          AND (i.desired_state='running' OR i.last_activity_at > to_timestamp($3/1000.0)))
          OR (${expiredReadyBinding}))
      ORDER BY i.last_activity_at DESC`, [this.context.organizationId, this.context.nodeId, activityCutoff])
    return result.rows.map(row => ({ kind: row.kind, id: publicNumber(row.public_id, row.kind), runtimeId: row.runtime_id }))
  }

  private async writeStopping(database: Queryable, target: RuntimeTarget, generation: number, reason: RuntimeStopReason, idleCutoff?: number): Promise<boolean> {
    const idlePredicate = idleCutoff === undefined ? '' : `AND i.observed_state='ready'
      AND i.last_activity_at < to_timestamp($7/1000.0)
      ${target.kind === 'project' ? "AND owner.kind<>'steward'" : ''}
      AND EXISTS (SELECT 1 FROM harness.node_resource_runtimes runtime WHERE runtime.organization_id=i.organization_id
        AND runtime.node_id=i.assigned_node_id AND runtime.runtime_kind='${target.kind}' AND runtime.runtime_public_id=$3
        AND runtime.generation=i.generation AND runtime.runtime_id=i.runtime_id)
      AND NOT EXISTS (SELECT 1 FROM harness.node_resource_requests request WHERE request.organization_id=i.organization_id
        AND request.node_id=i.assigned_node_id AND request.runtime_kind='${target.kind}' AND request.runtime_public_id=$3
        AND request.generation=i.generation)
      AND NOT EXISTS (SELECT 1 FROM harness.shared_resource_queue q WHERE q.organization_id=i.organization_id
        AND q.node_id=i.assigned_node_id AND q.runtime_kind='${target.kind}' AND q.runtime_public_id=$3
        AND q.generation=i.generation AND (q.confirm_by IS NULL OR q.confirm_by>statement_timestamp()))`
    const result = await database.query(`UPDATE harness.instances i SET observed_state='stopping',
      desired_state=CASE WHEN $5 IN ('shutdown','failed') AND COALESCE(i.stop_reason,'') NOT IN ('manual','idle','access-change') THEN i.desired_state ELSE 'stopped' END,
      stop_reason=CASE WHEN i.stop_reason='manual' OR ($5 IN ('shutdown','failed') AND i.stop_reason IN ('idle','access-change')) THEN i.stop_reason ELSE $5 END,
      updated_at=now() FROM harness.${target.kind === 'user' ? 'users' : 'projects'} owner
      WHERE owner.id=${target.kind === 'user' ? 'i.user_id' : 'i.project_id'}
        AND owner.organization_id=i.organization_id AND i.organization_id=$1
        AND i.assigned_node_id=$2 AND owner.public_id=$3 AND i.generation=$4 AND ${runtimeAddress(target, 6)} ${idlePredicate}`,
    [this.context.organizationId, this.context.nodeId, target.id, generation, reason, target.runtimeId ?? null,
      ...idleCutoff === undefined ? [] : [idleCutoff]])
    return result.rowCount === 1
  }

  /** Atomically retain queued, running and uncertain work before claiming automatic process termination. */
  async markIdleStopping(target: RuntimeTarget, generation: number, cutoff: number): Promise<boolean> {
    return this.afterStopIntent(transaction(this.context.pool, async client => {
      const locked = await client.query(`SELECT 1 FROM harness.node_resource_state WHERE organization_id=$1 AND node_id=$2 FOR UPDATE`,
        [this.context.organizationId, this.context.nodeId])
      if (locked.rowCount !== 1) return false
      return this.writeStopping(client, target, generation, 'idle', cutoff)
    }))
  }

  async markStopping(target: RuntimeTarget, generation: number, reason: RuntimeStopReason = 'manual', actorUserId?: number): Promise<boolean> {
    if (actorUserId === undefined) return this.afterStopIntent(this.writeStopping(this.context.pool, target, generation, reason))
    return this.afterStopIntent(transaction(this.context.pool, async client => {
      await this.destructiveActor(client, target, actorUserId)
      return this.writeStopping(client, target, generation, reason)
    }))
  }

  private withAdministrator<T>(administratorUserId: number, operation: (client: PoolClient) => Promise<T>): Promise<T> {
    return transaction(this.context.pool, async client => {
      await lockAdministrator(client, this.context, administratorUserId)
      return operation(client)
    })
  }

  async authorizeAdministrator(administratorUserId: number): Promise<void> {
    await this.withAdministrator(administratorUserId, async () => {})
  }

  markControlStopping(target: RuntimeTarget, generation: number, reason: RuntimeStopReason, administratorUserId: number): Promise<boolean> {
    return this.afterStopIntent(this.withAdministrator(administratorUserId, client => this.writeStopping(client, target, generation, reason)))
  }

  async acquireStopLease(target: RuntimeTarget, operationId: RuntimeStopOperationId, owner: GatewayResourceOwner, actorUserId?: number, expectedGeneration?: number,
    purpose: RuntimeStopPurpose = 'destructive'): Promise<RuntimeStopLease> {
    if (owner.organizationId !== this.context.organizationId) throw new Error('Gateway process owner belongs to another organization')
    return this.afterStopIntent(transaction(this.context.pool, async client => {
      if (actorUserId !== undefined) {
        switch (purpose) {
          case 'restart':
          case 'control': await lockAdministrator(client, this.context, actorUserId); break
          case 'content-publication':
          case 'destructive': await this.destructiveActor(client, target, actorUserId); break
          default: return assertNever(purpose)
        }
      }
      const process = await client.query(`SELECT 1 FROM harness.node_resource_gateways
        WHERE organization_id=$1 AND node_id=$2 AND owner_id=$3 AND generation=$4 FOR SHARE`,
      [this.context.organizationId, this.context.nodeId, owner.ownerId, owner.generation])
      if (process.rowCount !== 1) throw new Error('Gateway process owner is unavailable on this node')
      const join = ownerJoin(target)
      const assignment = await client.query<{ runtime_id: RuntimeId; generation: string; observed_state: string }>(`SELECT i.runtime_id,i.generation::text,i.observed_state
        FROM harness.instances i ${join.join}
        WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND ${join.predicate}
          ${purpose==='content-publication' ? "AND i.project_id IS NOT NULL AND i.desired_state='stopped' AND i.observed_state='stopped' AND i.runtime_token_hash IS NULL AND harness.node_execution_available(i.organization_id,i.assigned_node_id)" : ''}
          FOR UPDATE OF i`,
      [this.context.organizationId, this.context.nodeId, target.id, target.runtimeId ?? null])
      const row = assignment.rows[0]
      if (row === undefined) throw new RuntimeStartBlockedError('unavailable')
      const generation = Number(row.generation)
      if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('Runtime generation exceeds the supported range')
      if (expectedGeneration !== undefined && generation !== expectedGeneration) throw new RuntimeGenerationConflictError()
      const registered = await client.query(`INSERT INTO harness.runtime_destructive_operations
        (organization_id,runtime_id,node_id,generation,operation_id,gateway_owner_id,gateway_generation)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(organization_id,runtime_id) DO NOTHING RETURNING runtime_id`,
      [this.context.organizationId, row.runtime_id, this.context.nodeId, generation, operationId, owner.ownerId, owner.generation])
      if (registered.rowCount !== 1) throw new RuntimeStartBlockedError('unavailable', 'A destructive Runtime operation is already pending.')
      await client.query(`UPDATE harness.instances SET desired_state='stopped',observed_state='stopping',stop_reason='manual',updated_at=now()
        WHERE organization_id=$1 AND runtime_id=$2 AND assigned_node_id=$3 AND generation=$4`,
      [this.context.organizationId, row.runtime_id, this.context.nodeId, generation])
      return { runtimeId: row.runtime_id, operationId, generation, wasStopped: row.observed_state === 'stopped' }
    }))
  }

  async confirmStopLease(operationId: RuntimeStopOperationId, owner: GatewayResourceOwner): Promise<void> {
    if (owner.organizationId !== this.context.organizationId) throw new Error('Gateway process owner belongs to another organization')
    const result = await this.context.pool.query(`UPDATE harness.runtime_destructive_operations operation SET quiescent_at=clock_timestamp()
      FROM harness.instances instance WHERE operation.organization_id=$1 AND operation.node_id=$2 AND operation.operation_id=$3
        AND operation.gateway_owner_id=$4 AND operation.gateway_generation=$5
        AND instance.organization_id=operation.organization_id AND instance.runtime_id=operation.runtime_id
        AND instance.assigned_node_id=operation.node_id AND instance.generation=operation.generation
        AND instance.desired_state='stopped' AND instance.observed_state='stopping'`,
    [this.context.organizationId, this.context.nodeId, operationId, owner.ownerId, owner.generation])
    if (result.rowCount !== 1) throw new RuntimeStartBlockedError('unavailable', 'Runtime quiescence no longer belongs to this destructive operation.')
  }

  async releaseStopLease(operationId: RuntimeStopOperationId, owner: GatewayResourceOwner): Promise<void> {
    if (owner.organizationId !== this.context.organizationId) throw new Error('Gateway process owner belongs to another organization')
    await this.context.pool.query(`DELETE FROM harness.runtime_destructive_operations
      WHERE organization_id=$1 AND node_id=$2 AND operation_id=$3 AND gateway_owner_id=$4 AND gateway_generation=$5`,
    [this.context.organizationId, this.context.nodeId, operationId, owner.ownerId, owner.generation])
  }

  private async destructiveActor(client: PoolClient, target: RuntimeTarget, actorUserId: number): Promise<void> {
    if (target.kind === 'user') return lockAdministrator(client, this.context, actorUserId)
    const project = await lockProjectManagement(client, this.context, target.id, actorUserId, 'administrator')
    const kind = await client.query<{ kind: 'standard' | 'steward' }>('SELECT kind FROM harness.projects WHERE organization_id=$1 AND id=$2',
      [this.context.organizationId, project])
    if (kind.rows[0]?.kind === 'steward') throw new CollaborationDeniedError('steward-reserved')
  }

  async markStopped(target: RuntimeTarget, generation: number, reason?: RuntimeStopReason, failure?: SelectionFailure,
    released?: PendingSelection): Promise<boolean> {
    const result = await this.context.pool.query(`UPDATE harness.instances i SET observed_state='stopped',
      plugin_start_guard=CASE
        WHEN i.plugin_start_guard IS NULL AND $8::jsonb IS NOT NULL AND i.observed_state='stopping'
            AND i.observed_generation=i.generation THEN
          CASE WHEN i.stop_reason IN ('failed','shutdown') AND $7::text IS DISTINCT FROM 'ignore'
            THEN $8::jsonb || jsonb_build_object('phase','paused','reason',coalesce($7,'interrupted'))
            ELSE $8::jsonb END
        WHEN i.plugin_start_guard->>'phase'='pending' AND $7::text='profile-changed'
          THEN i.plugin_start_guard || '{"phase":"paused","reason":"profile-changed"}'::jsonb
        WHEN i.plugin_start_guard->>'phase'='testing' THEN
          CASE WHEN i.plugin_start_guard ? 'interruptedBy'
            THEN (i.plugin_start_guard - 'interruptedBy')
              || jsonb_build_object('phase','paused','reason',i.plugin_start_guard->>'interruptedBy')
          WHEN (COALESCE($5,i.stop_reason)='failed' OR (COALESCE($5,i.stop_reason)='shutdown' AND $8::jsonb IS NOT NULL))
              AND COALESCE(i.stop_reason,'') NOT IN ('manual','idle','access-change') AND $7 IS DISTINCT FROM 'ignore'
            THEN i.plugin_start_guard || jsonb_build_object('phase','paused','reason',coalesce($7,'interrupted'))
            ELSE i.plugin_start_guard || '{"phase":"pending"}'::jsonb END
        ELSE i.plugin_start_guard END,
      desired_state=CASE WHEN COALESCE($5,i.stop_reason) IN ('shutdown','failed') AND COALESCE(i.stop_reason,'') NOT IN ('manual','idle','access-change') THEN i.desired_state ELSE 'stopped' END,
      stop_reason=CASE WHEN i.stop_reason='manual' OR ($5 IN ('shutdown','failed') AND i.stop_reason IN ('idle','access-change')) THEN i.stop_reason ELSE COALESCE($5,i.stop_reason) END,
      last_heartbeat_at=now(),runtime_token_hash=NULL,runtime_token_issued_at=NULL,boot_id=NULL,updated_at=now()
      FROM harness.${target.kind === 'user' ? 'users' : 'projects'} owner
      WHERE owner.id=${target.kind === 'user' ? 'i.user_id' : 'i.project_id'}
        AND owner.organization_id=i.organization_id AND i.organization_id=$1
        AND i.assigned_node_id=$2 AND owner.public_id=$3 AND i.generation=$4 AND ${runtimeAddress(target, 6)}`,
    [this.context.organizationId, this.context.nodeId, target.id, generation, reason ?? null, target.runtimeId ?? null, failure ?? null, released ?? null])
    if (result.rowCount === 1) this.invalidateRuntimeTokenCache()
    return result.rowCount === 1
  }

  async projectKindOf(target: RuntimeTarget): Promise<'standard' | 'steward' | undefined> {
    if (target.kind !== 'project') return undefined
    const owner = ownerJoin(target)
    const result = await this.context.pool.query<{ kind: 'standard' | 'steward' }>(`SELECT owner.kind
      FROM harness.instances i ${owner.join}
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND ${owner.predicate}`,
    [this.context.organizationId, this.context.nodeId, target.id, target.runtimeId ?? null])
    return result.rows[0]?.kind
  }

  async owner(target: RuntimeTarget,purpose?:'supervisor-identity'): Promise<{
    kind: 'user' | 'project'
    id: number
    username: string
    homePath: string
    dshHome?: string
    storageLayout?: PersonalRuntimeStorageLayout
    provisioning?: 'preparing' | 'ready'
    name?: string
    /** Reserved kind for project targets; absent for user targets. */
    projectKind?: 'standard' | 'steward'
    /** Stored creation source for the launch-time directory policy. */
    projectOrigin?: ProjectOrigin
  } | null> {
    const local=purpose==='supervisor-identity'?undefined:await this.resolveLocalPaths?.(target)
    if (target.kind === 'user') {
      const result = await this.context.pool.query<{
        public_id: string
        username: string
        home_path: string
        storage_layout: PersonalRuntimeStorageLayout
        provisioning_state: 'preparing' | 'ready'
      }>(`SELECT u.public_id::text,u.username::text,a.home_path,i.storage_layout,i.provisioning_state
        FROM harness.users u JOIN harness.instances i
          ON i.user_id=u.id AND i.organization_id=u.organization_id
        JOIN harness.node_user_accounts a ON a.organization_id=i.organization_id AND a.node_id=i.assigned_node_id AND a.user_id=i.user_id
        WHERE u.organization_id=$1 AND i.assigned_node_id=$2 AND u.public_id=$3 AND ${runtimeAddress(target, 4)}`,
      [this.context.organizationId, this.context.nodeId, target.id, target.runtimeId ?? null])
      const row = result.rows[0]
      return row === undefined ? null : {
        kind: 'user',
        id: publicNumber(row.public_id, 'user'),
        username: row.username,
        homePath: local?.homePath??row.home_path,
        ...(local?.dshHome===undefined?{}:{dshHome:local.dshHome}),
        storageLayout: row.storage_layout,
        provisioning: row.provisioning_state,
      }
    }
    const result = await this.context.pool.query<{
      public_id: string
      name: string
      local_path: string
      kind: 'standard' | 'steward'
      origin: ProjectOrigin
    } & ProjectContentRef>(`SELECT p.public_id::text,p.name::text,m.local_path,p.kind,p.origin,harness.project_content_key(p.organization_id,p.id) content
      FROM harness.projects p
      JOIN harness.instances i ON i.project_id=p.id AND i.organization_id=p.organization_id
      LEFT JOIN harness.project_mounts m ON m.project_id=p.id AND m.organization_id=p.organization_id
        AND m.node_id=i.assigned_node_id AND m.status='active'
      WHERE p.organization_id=$1 AND i.assigned_node_id=$2 AND p.public_id=$3 AND ${runtimeAddress(target, 4)}
        AND (m.project_id IS NOT NULL OR $5)`,
    [this.context.organizationId, this.context.nodeId, target.id, target.runtimeId ?? null,local!==undefined])
    const display=await localProjectDisplays(this.nodeProjects,result.rows)
    const row = result.rows[0]
    return row === undefined ? null : {
      kind: 'project',
      projectKind: row.kind,
      projectOrigin: row.origin,
      id: publicNumber(row.public_id, 'project'),
      username: `project-${row.public_id}`,
      name:row.content?display.get(row.content.projectId)!.name:row.name,
      homePath:local?.homePath??(row.content?display.get(row.content.projectId)!.rootPath:row.local_path),
      ...(local?.dshHome===undefined?{}:{dshHome:local.dshHome}),
    }
  }

  async personalPolicy(id: number, administratorUserId?: number, runtimeId?: RuntimeId): Promise<PersonalRuntimePolicy | null> {
    const read = (database: Queryable) => database.query<{ public_id: string; username: string; home_path: string; role: 'admin' | 'member'; runtime_id: RuntimeId; storage_layout: PersonalRuntimeStorageLayout }>(`SELECT
      u.public_id::text,u.username::text,a.home_path,m.role,i.runtime_id,i.storage_layout
      FROM harness.users u JOIN harness.memberships m ON m.organization_id=u.organization_id AND m.user_id=u.id
      JOIN harness.organizations o ON o.id=u.organization_id
      JOIN harness.instances i ON i.organization_id=u.organization_id AND i.user_id=u.id
      JOIN harness.node_user_accounts a ON a.organization_id=i.organization_id AND a.node_id=i.assigned_node_id AND a.user_id=i.user_id
      WHERE u.organization_id=$1 AND i.assigned_node_id=$2 AND u.public_id=$3
        AND ${runtimeAddress({ kind: 'user', id, runtimeId }, 4)}
        AND harness.computer_use_allowed(u.organization_id,u.id,i.assigned_node_id)
        AND i.provisioning_state='ready'
        AND u.status='active' AND u.deleted_at IS NULL AND m.status='active' AND o.status='active'
        ${administratorUserId === undefined ? '' : 'FOR SHARE OF u,m'}`,
    [this.context.organizationId, this.context.nodeId, id, runtimeId ?? null])
    const result = await (administratorUserId === undefined ? read(this.context.pool) : this.withAdministrator(administratorUserId, read))
    const row = result.rows[0]
    if(row===undefined)return null
    const local=await this.resolveLocalPaths?.({kind:'user',id,runtimeId:row.runtime_id})
    return { id: publicNumber(row.public_id, 'user'), username: row.username,
      homePath: local?.homePath??row.home_path,...(local?.dshHome===undefined?{}:{dshHome:local.dshHome}), role: row.role === 'admin' ? 'admin' : 'user', status: 'active', runtimeId: row.runtime_id, storageLayout: row.storage_layout }
  }

  /**
   * Resolve a live Runtime credential to its generation and owner.
   * @param token - private Runtime bearer.
   * @param fresh - bypass any cached authorization result.
   * @returns Runtime authority or null if it cannot be authenticated.
   */
  async authenticateRuntimeToken(token: string, fresh = false): Promise<RuntimeCredentialSubject | null> {
    return fresh ? this.authenticateTokenQuery(createHash('sha256').update(token).digest(), 'run') : this.authenticateToken(token, false)
  }

  /**
   * Recover coordinates from a verified personal bearer for a write that rechecks authority in PostgreSQL.
   * @param token - private Runtime bearer.
   * @returns Personal Runtime coordinates learned from a previous run or control authentication, or null. Only the write may authorize them.
   */
  personalExecutionCandidate(token: string): RuntimeCredentialSubject | null {
    const subject = this.modelCredentialCandidate(token)
    return subject?.target.kind === 'user' ? subject : null
  }

  /**
   * Recover coordinates for the model credential lookup that rechecks authority in PostgreSQL.
   * @param token - private Runtime bearer.
   * @returns Personal or project coordinates learned from earlier authentication, or null.
   */
  modelCredentialCandidate(token: string): RuntimeCredentialSubject | null {
    return this.executionWriteCandidates.get(createHash('sha256').update(token).digest('hex')) ?? null
  }

  private rememberExecutionWriteCandidate(hash: Buffer, subject: RuntimeCredentialSubject): void {
    const key = hash.toString('hex')
    this.executionWriteCandidates.delete(key)
    if (this.executionWriteCandidates.size >= RUNTIME_TOKEN_CACHE_CAPACITY) {
      this.executionWriteCandidates.delete(this.executionWriteCandidates.keys().next().value!)
    }
    this.executionWriteCandidates.set(key, subject)
  }

  /**
   * Recheck a live Runtime bearer and serving data generation for stream liveness.
   * @param token - private bearer retained by the exact Runtime generation.
   * @param control - reserved PostgreSQL connection source.
   * @param writeEpoch - data generation observed by this serving Gateway.
   * @returns current Runtime authority or null after revocation or restoration.
   */
  async authenticateRuntimeControlToken(token: string, control: Queryable, writeEpoch: bigint): Promise<RuntimeCredentialSubject | null> {
    return this.authenticateTokenQuery(createHash('sha256').update(token).digest(), 'run', control, writeEpoch)
  }

  /**
   * Authenticate completion reports after revocation or while the owned Runtime stops.
   * @param token - private bearer for the current node and generation.
   * @returns identity for resource cleanup only; never permits new work.
   */
  async authenticateRuntimeCleanupToken(token: string): Promise<RuntimeCredentialSubject | null> {
    return this.authenticateToken(token, true)
  }

  /**
   * Authenticate an existing project's final Session append or suffix readback during planned stop.
   * @param token - current generation's private Runtime bearer.
   * @returns exact node, generation and content scope while its planned stop still owns the write placement, including during a node drain.
   */
  async authenticateRuntimeShutdownToken(token: string): Promise<RuntimeCredentialSubject | null> {
    return this.authenticateTokenQuery(createHash('sha256').update(token).digest(), 'shutdown-storage')
  }

  private async authenticateToken(token: string, cleanup: boolean): Promise<RuntimeCredentialSubject | null> {
    const hash = createHash('sha256').update(token).digest()
    const use = cleanup ? 'cleanup' : 'run'
    if (this.runtimeTokenCacheMs <= 0) return this.authenticateTokenQuery(hash, use)
    const key = `${use}:${hash.toString('hex')}`
    const cached = this.tokenCache.get(key)
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.subject
    const flight = this.tokenFlights.get(key)
    if (flight !== undefined) return flight
    const pending: Promise<RuntimeCredentialSubject | null> = this.authenticateTokenQuery(hash, use).then(subject => {
      if (this.tokenFlights.get(key) === pending) {
        if (this.tokenCache.size >= RUNTIME_TOKEN_CACHE_CAPACITY) this.tokenCache.clear()
        this.tokenCache.set(key, { subject, expiresAt: Date.now() + this.runtimeTokenCacheMs })
      }
      return subject
    }).finally(() => { if (this.tokenFlights.get(key) === pending) this.tokenFlights.delete(key) })
    this.tokenFlights.set(key, pending)
    return pending
  }

  private async authenticateTokenQuery(hash: Buffer, use: 'run' | 'cleanup' | 'shutdown-storage',
    queryable: Queryable = this.context.pool, writeEpoch?: bigint): Promise<RuntimeCredentialSubject | null> {
    const result = await queryable.query<{
      organization_id: string
      runtime_id: RuntimeId
      generation: string
      user_internal_id: string | null
      user_public_id: string | null
      project_internal_id: string | null
      project_public_id: string | null
      volume_id: string | null
      writer_epoch: string | null
    }>(`SELECT i.organization_id,i.runtime_id,i.generation::text,
      u.id user_internal_id,u.public_id::text user_public_id,
      p.id project_internal_id,p.public_id::text project_public_id,
      cp.volume_id,cp.writer_epoch::text
      FROM harness.instances i
      JOIN harness.organizations o ON o.id=i.organization_id
      LEFT JOIN harness.users u ON u.id=i.user_id AND u.organization_id=i.organization_id
      LEFT JOIN harness.memberships m ON m.user_id=u.id AND m.organization_id=u.organization_id
      LEFT JOIN harness.projects p ON p.id=i.project_id AND p.organization_id=i.organization_id
      LEFT JOIN harness.project_content_placement cp ON cp.organization_id=i.organization_id AND cp.project_id=i.project_id
      WHERE i.organization_id=$1 AND i.assigned_node_id=$2 AND i.runtime_token_hash=$3
        AND ($5::bigint IS NULL OR COALESCE((SELECT write_epoch FROM harness.cluster_control WHERE organization_id=$1),1)=$5)
        AND (cp.project_id IS NULL OR (cp.node_id=i.assigned_node_id AND cp.runtime_id=i.runtime_id))
        AND (($4='cleanup' AND i.observed_state IN ('starting','ready','stopping'))
          OR ($4 IN ('run','shutdown-storage') AND o.status='active' AND i.provisioning_state='ready'
            AND (harness.runtime_node_execution_allowed(i.organization_id,i.assigned_node_id,i.node_connection_id,i.node_connection_epoch)
              OR ($4='shutdown-storage' AND EXISTS (
                SELECT 1 FROM harness.compute_nodes node
                LEFT JOIN harness.node_agents agent ON agent.organization_id=node.organization_id AND agent.node_id=node.id
                WHERE node.organization_id=i.organization_id AND node.id=i.assigned_node_id AND node.status='draining'
                  AND NOT EXISTS (SELECT 1 FROM harness.node_recovery_quarantines q WHERE q.organization_id=node.organization_id AND q.node_id=node.id)
                  AND ((agent.attachment_state IS DISTINCT FROM 'managed' AND i.node_connection_id IS NULL AND i.node_connection_epoch IS NULL)
                    OR (agent.attachment_state='managed' AND agent.revoked_at IS NULL AND agent.credential_hash IS NOT NULL
                      AND (agent.connection_id,agent.connection_epoch)=(i.node_connection_id,i.node_connection_epoch)
                      AND agent.lease_expires_at>clock_timestamp() AND EXISTS (SELECT 1 FROM harness.deployment_topology t
                        WHERE t.organization_id=node.organization_id AND (t.enabled OR t.legacy_initialization_required)))))))
            AND (($4='run' AND i.desired_state='running' AND i.observed_state IN ('starting','ready')
              AND ((u.id IS NOT NULL AND u.status='active' AND u.deleted_at IS NULL AND m.status='active'
                AND harness.computer_use_allowed(u.organization_id,u.id,i.assigned_node_id)) OR p.status='active'))
              OR ($4='shutdown-storage' AND p.status='active' AND i.observed_state='stopping'
                AND i.stop_reason IN ('manual','idle','shutdown')
                AND NOT EXISTS (SELECT FROM harness.runtime_destructive_operations stop
                  WHERE stop.organization_id=i.organization_id AND stop.runtime_id=i.runtime_id AND stop.node_id=i.assigned_node_id
                    AND stop.generation=i.generation AND stop.quiescent_at IS NOT NULL)))))`,
    [this.context.organizationId, this.context.nodeId, hash, use, writeEpoch?.toString() ?? null])
    const row = result.rows[0]
    if (row === undefined) return null
    if (row.user_internal_id !== null && row.user_public_id !== null) {
      const subject: RuntimeCredentialSubject = {
        organizationId: row.organization_id,
        target: { kind: 'user', id: publicNumber(row.user_public_id, 'user'), runtimeId: row.runtime_id },
        generation: Number(row.generation),
        userInternalId: row.user_internal_id,
      }
      if (use === 'run') this.rememberExecutionWriteCandidate(hash, subject)
      return subject
    }
    if (row.project_internal_id !== null && row.project_public_id !== null) {
      const subject: RuntimeCredentialSubject = {
        organizationId: row.organization_id,
        target: { kind: 'project', id: publicNumber(row.project_public_id, 'project'), runtimeId: row.runtime_id },
        generation: Number(row.generation),
        projectInternalId: row.project_internal_id,
        ...(row.volume_id === null || row.writer_epoch === null ? {} : { contentBinding: {
          organizationId: row.organization_id, projectId: row.project_internal_id,
          nodeId: this.context.nodeId, runtimeId: row.runtime_id, volumeId: row.volume_id, writerEpoch: row.writer_epoch,
        } }),
      }
      if (use === 'run') this.rememberExecutionWriteCandidate(hash, subject)
      return subject
    }
    throw new Error('runtime credential resolved an ownerless instance')
  }
}
