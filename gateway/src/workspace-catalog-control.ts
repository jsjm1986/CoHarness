/** Apply a personal directory change inside its original, ordered PostgreSQL JSONB publication. */
import type { PoolClient } from 'pg'
import type { PersonalCatalogDelta } from './workspace-catalog-publication.ts'

function mergeRows(column: 'items' | 'conversations', key: 'workspaceId' | 'sessionId'): string {
  return `CASE WHEN NOT ($6::jsonb ? '${column}') THEN c.${column} ELSE (
    WITH previous AS (SELECT value->>'${key}' id,value,ordinality FROM jsonb_array_elements(c.${column}) WITH ORDINALITY),
         changed AS (SELECT value->>'${key}' id,value,ordinality FROM jsonb_array_elements($6->'${column}'->'put') WITH ORDINALITY),
         positioned AS (SELECT value AS id,ordinality FROM jsonb_array_elements_text($6->'${column}'->'first') WITH ORDINALITY)
    SELECT coalesce(jsonb_agg(coalesce(changed.value,previous.value)
      ORDER BY positioned.ordinality NULLS LAST,previous.ordinality NULLS LAST,changed.ordinality),'[]'::jsonb)
    FROM previous FULL JOIN changed USING(id) LEFT JOIN positioned USING(id)
    WHERE id NOT IN (SELECT value FROM jsonb_array_elements_text($6->'${column}'->'drop'))
  ) END`
}

/**
 * Apply the change only to the committed tuple acknowledged by this receiver. Restoration or cutover requires a fresh full publication.
 * @param client - transaction holding the current assignment and generation.
 * @param organization - authenticated organization.
 * @param runtime - verified personal allocation.
 * @param generation - current process generation.
 * @param delta - validated keyed changes and prior receiver acknowledgment.
 * @returns the new tuple version, or null if the source changed.
 */
export async function patchControlCatalog(client: PoolClient, organization: string, runtime: string, generation: number,
  delta: PersonalCatalogDelta): Promise<string | null> {
  const [, , baseRevision, store, token] = delta.base.split(':')
  if (store !== 'control' || delta.base !== 'v1:' + generation + ':' + String(delta.revision - 1) + ':control:' + token) return null
  const result = await client.query<{stamp:string}>(`UPDATE harness.runtime_workspace_catalog c
    SET items=${mergeRows('items','workspaceId')},conversations=${mergeRows('conversations','sessionId')},
      revision=$7,updated_at=clock_timestamp()
    WHERE c.organization_id=$1 AND c.runtime_id=$2 AND c.generation=$3 AND c.revision=$4 AND c.xmin::text=$5
      AND c.conversations IS NOT NULL RETURNING c.xmin::text stamp`,
  [organization,runtime,generation,baseRevision,token,JSON.stringify(delta),delta.revision])
  const row = result.rows[0]
  return row ? 'v1:' + generation + ':' + delta.revision + ':control:' + row.stamp : null
}
