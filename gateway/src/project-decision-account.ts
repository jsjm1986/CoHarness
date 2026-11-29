/** Shared control-plane membership checks for a standard project decision in either content layout. */
import type { PoolClient } from 'pg'
import type { RuntimeId } from './runtime-catalog.ts'
import type { Queryable } from './postgres/database.ts'
import type { ProjectDecisionParticipant } from './project-decisions.ts'

interface Account {
  id: string
  public_id: string
  username: string
  display_name: string
  administrator: boolean
  mode: 'ro' | 'rw'
  project_id: string
  project_public_id: string
  project_name: string
  name_version: string
}
interface Scope {
  organizationId: string
  runtimeId: RuntimeId
  nodeId: string
  project: number
}
/** @param db - current governance snapshot. @param scope - selected organization, Runtime and computer.
 * @param userId - public account. @param lock - protect the permission decision until the content write commits.
 * @returns current project access, or absence after revocation.
 */
export async function decisionAccount(
  db: Queryable,
  scope: Scope,
  userId: number,
  lock: boolean,
): Promise<Account | undefined> {
  const args = [scope.organizationId, scope.runtimeId, scope.nodeId, scope.project, userId]
  if (lock) {
    // Also stabilize a missing membership: grant writers hold the account and project when its membership changes.
    await db.query(
      `SELECT FROM harness.users u JOIN harness.projects p ON p.organization_id=u.organization_id
      WHERE u.organization_id=$1 AND p.public_id=$2 AND u.public_id=$3 FOR SHARE OF u,p`,
      [scope.organizationId, scope.project, userId],
    )
    await db.query(
      `SELECT FROM harness.project_members m JOIN harness.users u ON u.organization_id=m.organization_id AND u.id=m.user_id
      JOIN harness.projects p ON p.organization_id=m.organization_id AND p.id=m.project_id
      WHERE u.organization_id=$1 AND p.public_id=$2 AND u.public_id=$3 FOR SHARE OF m`,
      [scope.organizationId, scope.project, userId],
    )
  }
  return (
    await db.query<Account>(
      `SELECT u.id,u.public_id,u.username::text,u.display_name,(m.role='admin') administrator,
    CASE WHEN m.role='admin' THEN 'rw' ELSE member.access_mode END mode,p.id project_id,p.public_id project_public_id,
    p.name::text project_name,p.logical_name_id name_version FROM harness.runtime_environments e
    JOIN harness.instances i ON i.organization_id=e.organization_id AND i.runtime_id=e.id AND i.project_id=e.owner_id AND i.assigned_node_id=e.node_id
    JOIN harness.projects p ON p.id=i.project_id AND p.organization_id=e.organization_id AND p.status='active' AND p.kind='standard'
    JOIN harness.organizations o ON o.id=e.organization_id AND o.status='active'
    JOIN harness.compute_nodes n ON n.organization_id=e.organization_id AND n.id=e.node_id AND n.status='active'
    JOIN harness.users u ON u.organization_id=e.organization_id AND u.public_id=$5 AND u.status='active' AND u.deleted_at IS NULL
    JOIN harness.memberships m ON m.organization_id=u.organization_id AND m.user_id=u.id AND m.status='active'
    JOIN harness.computer_use_permissions g ON g.organization_id=u.organization_id AND g.node_id=n.id AND g.user_id=u.id AND g.enabled
    LEFT JOIN harness.project_members member ON member.organization_id=p.organization_id AND member.project_id=p.id AND member.user_id=u.id
    WHERE e.organization_id=$1 AND e.id=$2 AND e.node_id=$3 AND p.public_id=$4 AND e.owner_kind='project' AND e.retired_at IS NULL
      AND (m.role='admin' OR member.user_id IS NOT NULL) ${lock ? 'FOR SHARE OF u,p,m,g,i,e,n,o' : ''}`,
      args,
    )
  ).rows[0]
}
/** @param account - current writer. @param content - node transaction when names are physically placed there.
 * @param scope - selected project. @returns human attribution as it appeared on receipt.
 */
export async function decisionParticipant(
  account: Account,
  scope: Scope,
  content?: PoolClient,
): Promise<ProjectDecisionParticipant> {
  const name = content
    ? (
        await content.query<{ name: string }>('SELECT node_content.project_name_at($1,$2,$3,$4) name', [
          scope.organizationId,
          account.project_id,
          scope.runtimeId,
          account.name_version,
        ])
      ).rows[0]!.name
    : account.project_name
  return {
    userId: Number(account.public_id),
    username: account.username,
    displayName: account.display_name,
    role: account.administrator ? 'admin' : 'user',
    scope: { kind: 'project', projectId: scope.project, projectName: name, mode: 'rw' },
  }
}
/** @param source - governance reader. @param scope - selected live project. @param lock - protect mutation authority.
 * @returns a writer check using current membership and inherited root visibility.
 */
export function decisionWriterEligibility(source: Queryable, scope: Scope, lock: boolean) {
  const accountById = new Map<number, Promise<Account | undefined>>()
  return async (userId: number, root: { creator_user_id: string; visibility: string }): Promise<boolean> => {
    let current = accountById.get(userId)
    if (!current) {
      current = decisionAccount(source, scope, userId, lock)
      accountById.set(userId, current)
    }
    const writer = await current
    return (
      writer?.mode === 'rw' &&
      (writer.administrator || writer.id === root.creator_user_id || root.visibility === 'project')
    )
  }
}
