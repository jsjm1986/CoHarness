/** Apply a personal directory change inside its original, ordered PostgreSQL JSONB publication. */
import type { Pool } from 'pg'
import { CollaborationDeniedError } from './collaboration.ts'
import type { RuntimeId } from './runtime-catalog.ts'
import type { PersonalCatalogDelta } from './workspace-catalog-publication.ts'

/** The authenticated organization, Runtime allocation, computer, generation and owner. */
export type CatalogPublicationScope = readonly [
  organization: string, runtime: RuntimeId, node: string, generation: number, account: number | null, project: number | null,
]

/** Qualify a catalog owner and retain its assignment and permissions through the write. */
export const catalogPublicationScopeSql = `SELECT EXISTS(SELECT 1 FROM harness.personal_directory_placement p
        WHERE p.organization_id=i.organization_id AND p.runtime_id=i.runtime_id AND p.node_id=i.assigned_node_id AND p.owner_id=i.user_id) placed
        FROM harness.instances i WHERE i.organization_id=$1 AND i.runtime_id=$2 AND i.assigned_node_id=$3 AND i.generation=$4
          AND CASE WHEN $5::bigint IS NOT NULL THEN EXISTS (
            SELECT FROM harness.users u JOIN harness.memberships m ON (m.organization_id,m.user_id)=(u.organization_id,u.id)
            JOIN harness.organizations o ON o.id=u.organization_id
            JOIN harness.computer_use_permissions g ON (g.organization_id,g.user_id,g.node_id)=(u.organization_id,u.id,i.assigned_node_id)
            WHERE (u.organization_id,u.id)=(i.organization_id,i.user_id) AND u.public_id=$5 AND u.status='active' AND u.deleted_at IS NULL
              AND m.status='active' AND o.status='active' AND g.enabled FOR SHARE OF u,m,o,g)
          ELSE EXISTS (SELECT FROM harness.projects p WHERE (p.organization_id,p.id)=(i.organization_id,i.project_id) AND p.public_id=$6) END
        FOR SHARE OF i`

function mergeRows(column: 'items' | 'conversations', key: 'workspaceId' | 'sessionId'): string {
  return `CASE WHEN NOT ($9::jsonb ? '${column}') THEN c.${column} ELSE (
    WITH previous AS (SELECT value->>'${key}' id,value,ordinality FROM jsonb_array_elements(c.${column}) WITH ORDINALITY),
         changed AS (SELECT value->>'${key}' id,value,ordinality FROM jsonb_array_elements($9->'${column}'->'put') WITH ORDINALITY),
         positioned AS (SELECT value AS id,ordinality FROM jsonb_array_elements_text($9->'${column}'->'first') WITH ORDINALITY)
    SELECT coalesce(jsonb_agg(coalesce(changed.value,previous.value)
      ORDER BY positioned.ordinality NULLS LAST,previous.ordinality NULLS LAST,changed.ordinality),'[]'::jsonb)
    FROM previous FULL JOIN changed USING(id) LEFT JOIN positioned USING(id)
    WHERE id NOT IN (SELECT value FROM jsonb_array_elements_text($9->'${column}'->'drop'))
  ) END`
}

/**
 * Apply a central delta and release its authority locks in the same implicit transaction.
 * @param pool - governance database for the current computer.
 * @param scope - authenticated publication identity.
 * @param delta - validated keyed changes and prior receiver acknowledgment.
 * @returns the new tuple version, null for a stale base, or undefined for the regular publication path.
 */
export async function patchControlCatalog(pool: Pool, scope: CatalogPublicationScope, delta: PersonalCatalogDelta): Promise<string | null | undefined> {
  const [, , baseRevision, store, token] = delta.base.split(':')
  const generation = scope[3]
  if (store !== 'control' || delta.base !== 'v1:' + generation + ':' + String(delta.revision - 1) + ':control:' + token) return undefined
  try {
    const result = await pool.query<{placed:boolean;stamp:string|null}>(`WITH publication AS MATERIALIZED (
    ${catalogPublicationScopeSql}
    ), patched AS (
      UPDATE harness.runtime_workspace_catalog c
      SET items=${mergeRows('items','workspaceId')},conversations=${mergeRows('conversations','sessionId')},
        revision=$10,updated_at=clock_timestamp()
      WHERE c.organization_id=$1 AND c.runtime_id=$2 AND c.generation=$4 AND c.revision=$7 AND c.xmin::text=$8
        AND c.conversations IS NOT NULL AND EXISTS (SELECT 1 FROM publication WHERE NOT placed)
      RETURNING c.xmin::text stamp
    )
    SELECT placed,(SELECT stamp FROM patched) stamp FROM publication`,
    [...scope,baseRevision,token,JSON.stringify(delta),delta.revision])
    const row = result.rows[0]
    if (!row) throw new CollaborationDeniedError('forbidden')
    if (row.placed) return undefined
    return row.stamp === null ? null : 'v1:' + generation + ':' + delta.revision + ':control:' + row.stamp
  } catch (error) {
    // A promotion can commit after this statement's snapshot while it waits
    // for the instance lock. The ownership trigger checks the committed placement.
    if (error instanceof Error && 'code' in error && error.code === 'P0001' &&
      error.message === 'Workspace directory is owned by its computer') return undefined
    throw error
  }
}
