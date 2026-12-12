/** Durable claims for project approvals and questions on either conversation store. */
import type { RuntimeId } from '../runtime-catalog.ts'
import type { Queryable } from './database.ts'

interface InteractionResponse {
  organizationId: string
  runtimeId: RuntimeId
  rootId: string
  responderId: string
  kind: 'approval' | 'question'
  interactionId: string
  callId: string | undefined
  outcome: unknown
}

/**
 * Insert the winning response once. A lost acknowledgment can be recovered only for the same approval decision.
 * @param tx - transaction that has checked the responding member's current access to the root.
 * @param schema - store that owns this Runtime.
 * @param response - authorized responder, interaction and result.
 * @returns whether the response won or exactly repeats the winning approval.
 */
export async function claimInteractionResponse(
  tx: Queryable, schema: 'harness' | 'node_content', response: InteractionResponse,
): Promise<boolean> {
  const { organizationId, runtimeId, rootId, responderId, kind, interactionId, callId, outcome } = response
  const local = schema === 'node_content'
  const table = local ? 'node_content.conversation_interaction_responses' : 'harness.conversation_interaction_responses'
  const values: unknown[] = [organizationId, runtimeId, kind, interactionId, rootId, responderId, JSON.stringify(outcome), callId ?? null]
  if (local) values.push(typeof outcome === 'object' && outcome !== null && 'answers' in outcome && Array.isArray(outcome.answers))
  const inserted = await tx.query(`INSERT INTO ${table}
    (organization_id,runtime_id,interaction_kind,interaction_id,conversation_id,responder_user_id,outcome,call_id${local ? ',has_answers' : ''})
    VALUES($1,$2,$3,$4,$5,$6,$7::${local ? 'json' : 'jsonb'},$8${local ? ',$9' : ''})
    ON CONFLICT(organization_id,runtime_namespace,interaction_kind,interaction_id) DO NOTHING`, values)
  if (inserted.rowCount === 1) return true
  if (kind !== 'approval' || typeof outcome !== 'string') return false

  // A competing insert may have committed while the unique check waited. A new statement can see it.
  const receipt = await tx.query(`SELECT 1 FROM ${table}
    WHERE organization_id=$1 AND runtime_id=$2 AND interaction_kind=$3 AND interaction_id=$4
      AND conversation_id=$5 AND responder_user_id=$6 AND outcome::text=$7 AND call_id IS NOT DISTINCT FROM $8`,
  values.slice(0, 8))
  return receipt.rowCount === 1
}
