/** Dedicated verification machines and per-project operator grants. */
import { z } from 'zod'
import type { PoolClient } from 'pg'
import { transaction } from './database.ts'
import { lockAdministrator } from './administrator-authority.ts'
import type { PostgresRuntimeContext } from './runtime-context.ts'
import type { RuntimeCredentialSubject } from '../runtime-api.ts'
import { SshTargetError } from './ssh-target-service.ts'

const positiveId = z.number().int().positive()
const absolute = z.string().regex(/^\/[^\0\r\n]+$/u).max(1024)
const hostName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u).max(256)
  .refine(host => !/^(?:localhost|127(?:\.|$)|0\.0\.0\.0$)/iu.test(host))
const task = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  argv: z.array(z.string().min(1).max(2048).regex(/^[^\0\r\n]+$/u)).min(1).max(128),
})
const configuration = z.strictObject({
  name: z.string().trim().min(1).max(128), node: absolute, helper: absolute,
  helperHash: z.string().regex(/^[0-9a-f]{64}$/u), workspace: absolute,
  verificationTasks: z.array(task).min(1).max(64),
}).refine(value => new Set(value.verificationTasks.map(job => job.name)).size === value.verificationTasks.length)
const grants = z.array(z.strictObject({ projectId: positiveId, userId: positiveId })).min(1).max(512)
  .refine(values => new Set(values.map(value => JSON.stringify([value.projectId, value.userId]))).size === values.length)
const identity = { targetId: positiveId, revision: z.string().regex(/^[1-9][0-9]{0,18}$/u) }
const changes = { configuration, grants }
const mutation = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('create'), host: hostName, ...changes }),
  z.strictObject({ action: z.literal('update'), ...identity, ...changes }),
  z.strictObject({ action: z.enum(['enable', 'disable', 'remove']), ...identity }),
])
const row = z.object({
  public_id: z.coerce.number().int().positive(), id: z.uuid(), revision: z.string(),
  enabled: z.boolean(), host: hostName, configuration,
})
const stale = () => new SshTargetError(409, 'verification host changed, reload it before saving')
const denied = () => new SshTargetError(403, 'dedicated verification is unavailable for this project and operator')

/** Node-scoped administration. Registration and editing always require a separate enable gesture. */
export class VerificationHosts {
  constructor(private readonly context: PostgresRuntimeContext) {}

  /**
   * List only the current node's independent verification inventory.
   * @param admin - server-authenticated administrator.
   * @returns current configuration, immutable machine identities and grant pairs.
   */
  async list(admin: number) {
    return transaction(this.context.pool, async client => {
      await lockAdministrator(client, this.context, admin)
      const rows = await client.query(`SELECT h.*,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('projectId',p.public_id,'userId',u.public_id)
            ORDER BY p.public_id,u.public_id)
          FROM harness.verification_host_grants g
          JOIN harness.users u ON u.id=g.user_id AND u.organization_id=g.organization_id
          JOIN harness.projects p ON p.id=g.project_id AND p.organization_id=g.organization_id
          WHERE g.host_id=h.id AND g.organization_id=h.organization_id),'[]'::jsonb) AS grants
        FROM harness.verification_hosts h WHERE h.organization_id=$1 AND h.node_id=$2 ORDER BY public_id`,
      [this.context.organizationId, this.context.nodeId])
      return rows.rows.map(value => {
        const entry = row.extend({ grants: z.array(z.strictObject({ projectId: positiveId, userId: positiveId })) }).parse(value)
        return { targetId: entry.public_id, verificationId: entry.id, revision: entry.revision,
          host: entry.host, enabled: entry.enabled, configuration: entry.configuration, grants: entry.grants }
      })
    })
  }

  /**
   * Create, replace, switch or remove a dedicated machine. Stale changes cannot re-enable a revised configuration.
   * @param admin - authenticated public account id.
   * @param input - strict administrative request.
   * @returns public mutation metadata for the audit log.
   */
  async change(admin: number, input: unknown) {
    const parsed = mutation.safeParse(input)
    if (!parsed.success) throw new SshTargetError(400, 'invalid verification machine, commands or operator grants')
    const data = parsed.data
    const { organizationId, nodeId } = this.context
    try {
      return await transaction(this.context.pool, async client => {
        await lockAdministrator(client, this.context, admin)
        let result
        if (data.action === 'create') {
          result = await client.query(`INSERT INTO harness.verification_hosts(organization_id,node_id,host,configuration,enabled)
            VALUES($1,$2,$3,$4,false) RETURNING *`, [organizationId, nodeId, data.host, data.configuration])
        } else {
          const key = [organizationId, nodeId, data.targetId, data.revision]
          result = data.action === 'remove'
            ? await client.query(`DELETE FROM harness.verification_hosts
              WHERE organization_id=$1 AND node_id=$2 AND public_id=$3 AND revision=$4 RETURNING *`, key)
            : await client.query(`UPDATE harness.verification_hosts SET revision=revision+1,enabled=$5,
                configuration=coalesce($6::jsonb,configuration)
              WHERE organization_id=$1 AND node_id=$2 AND public_id=$3 AND revision=$4 RETURNING *`,
            [...key, data.action === 'enable', data.action === 'update' ? data.configuration : null])
        }
        if (result.rowCount !== 1) throw stale()
        const saved = row.parse(result.rows[0])
        if ('grants' in data) await this.replaceGrants(client, saved.id, data.grants)
        return { action: data.action, targetId: saved.public_id, revision: saved.revision }
      })
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === '23505') {
        throw new SshTargetError(409, 'machine already registered for verification, SSH or ordinary computing')
      }
      throw error
    }
  }

  private async replaceGrants(client: PoolClient, hostId: string, values: z.infer<typeof grants>): Promise<void> {
    await client.query('DELETE FROM harness.verification_host_grants WHERE organization_id=$1 AND host_id=$2',
      [this.context.organizationId, hostId])
    const result = await client.query(`INSERT INTO harness.verification_host_grants (organization_id,host_id,project_id,user_id)
      SELECT $1,$2,p.id,u.id FROM jsonb_to_recordset($3::jsonb) AS pair("projectId" bigint,"userId" bigint)
      JOIN harness.projects p ON p.organization_id=$1 AND p.public_id=pair."projectId" AND p.status='active' AND p.kind='standard'
      JOIN harness.users u ON u.organization_id=$1 AND u.public_id=pair."userId" AND u.status='active' AND u.deleted_at IS NULL
      JOIN harness.memberships m ON m.organization_id=u.organization_id AND m.user_id=u.id AND m.status='active'`,
    [this.context.organizationId, hostId, JSON.stringify(values)])
    if (result.rowCount !== values.length) throw new SshTargetError(400, 'unknown active verification account or project')
  }

  /**
   * Recheck project membership, current placement, machine and the separate account grant before releasing any coordinates.
   * @param subject - authenticated runtime identity.
   * @param actor - public id derived from the verified execution scope.
   * @param targetId - dedicated verification machine number.
   * @returns the pinned helper, command list and identity for one authorized project operation.
   */
  async resolve(subject: RuntimeCredentialSubject, actor: number, targetId: number) {
    if (subject.organizationId !== this.context.organizationId || subject.target.kind !== 'project' || !subject.projectInternalId) throw denied()
    const result = await this.context.pool.query(`SELECT h.* FROM harness.verification_hosts h
      JOIN harness.verification_host_grants g ON g.organization_id=h.organization_id AND g.host_id=h.id
      JOIN harness.organizations o ON o.id=h.organization_id AND o.status='active'
      JOIN harness.projects p ON p.id=g.project_id AND p.organization_id=h.organization_id AND p.kind='standard' AND p.status='active'
      JOIN harness.instances i ON i.project_id=p.id AND i.organization_id=p.organization_id AND i.assigned_node_id=h.node_id
      JOIN harness.users u ON u.id=g.user_id AND u.organization_id=h.organization_id AND u.status='active' AND u.deleted_at IS NULL
      JOIN harness.memberships m ON m.user_id=u.id AND m.organization_id=h.organization_id AND m.status='active'
      JOIN harness.computer_use_permissions c ON c.organization_id=h.organization_id AND c.user_id=u.id AND c.node_id=h.node_id AND c.enabled
      WHERE h.organization_id=$1 AND h.node_id=$2 AND h.public_id=$3 AND h.enabled AND p.id=$4 AND p.public_id=$5 AND u.public_id=$6
        AND ($7::uuid IS NULL OR i.runtime_id=$7)
        AND (m.role='admin' OR EXISTS (SELECT FROM harness.project_members pm
          WHERE pm.organization_id=h.organization_id AND pm.user_id=u.id AND pm.project_id=p.id AND pm.access_mode='rw'))`,
    [this.context.organizationId, this.context.nodeId, targetId, subject.projectInternalId, subject.target.id, actor, subject.target.runtimeId ?? null])
    if (result.rowCount !== 1) throw denied()
    const selected = row.parse(result.rows[0])
    const { verificationTasks, node, helper, helperHash, workspace } = selected.configuration
    return { userId: actor, verificationId: selected.id, revision: selected.revision, verificationTasks,
      config: { host: selected.host, node, helper, helperHash, workspace } }
  }
}
