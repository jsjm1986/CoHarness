/** Durable continuation progress follows only the Session turn associated with an adopted answer. */
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { ConversationEvent, ConversationRuntimeScope } from './postgres/conversation-repository.ts'

type Schema = 'harness' | 'node_content'
type Scope = ConversationRuntimeScope & { projectId: string }
const position = z.number().int().nonnegative()
const location = z.object({ turn: position, step: position })
const linkage = z.strictObject({
  decisionId: z.string().min(1),
  version: z.number().int().positive(),
  adoptedEventSeq: position,
  turn: position,
})
const result = location.extend({
  message: z.object({ toolCallId: z.string(), isError: z.boolean().optional() }),
  error: z.object({ code: z.string() }).optional(),
})
const end = z.object({ turn: position, reason: z.object({ kind: z.string(), reason: z.unknown().optional() }) })
const hookStop = z.object({ kind: z.literal('hook') })
const coords = 'organization_id=$1 AND runtime_id=$2 AND project_id=$3 AND session_id=$4'
const events = 'organization_id=$1 AND runtime_namespace=$2::uuid::text AND session_id=$3'

/** @param tx - append transaction. @param schema - owning database. @param scope - writer scope. @param sessionId - originating Session.
 * @param event - explicitly linked continuation start. @returns whether the live turn was bound to the requested adopted version.
 */
export async function linkDecisionTurn(
  tx: PoolClient,
  schema: Schema,
  scope: Scope,
  sessionId: string,
  event: ConversationEvent,
): Promise<boolean> {
  const parsed = linkage.safeParse(event.data)
  if (!parsed.success) return false
  const data = parsed.data
  // The marker precedes all other work in its dedicated turn. A turn number from another Session or an old turn is insufficient.
  const start = (
    await tx.query<{ event_type: string; query_fields: { turn?: string } }>(
      `SELECT event_type,query_fields FROM ${schema}.conversation_events
    WHERE ${events} AND seq<$4 AND event_type IN ('turn/start','turn/end','step/start','user/message','assistant/message','tool/call','tool/result') ORDER BY seq DESC LIMIT 1`,
      [scope.organizationId, scope.runtimeId, sessionId, event.seq],
    )
  ).rows[0]
  if (start?.event_type !== 'turn/start' || start.query_fields.turn !== String(data.turn)) return false
  const linked = await tx.query(
    `UPDATE ${schema}.project_decisions SET continuation_turn=$8,continuation_seq=$9 WHERE ${coords}
    AND decision_id=$5 AND version=$6 AND adopted_event_seq=$7 AND state='adopted' AND NOT historical AND continuation='pending'
    AND (continuation_turn IS NULL OR continuation_turn<$8)`,
    [
      scope.organizationId,
      scope.runtimeId,
      scope.projectId,
      sessionId,
      data.decisionId,
      data.version,
      data.adoptedEventSeq,
      data.turn,
      event.seq,
    ],
  )
  return linked.rowCount === 1
}

const assistant = z.object({
  turn: position,
  step: position,
  interrupted: z.boolean().optional(),
  message: z.object({ content: z.array(z.object({ type: z.string(), id: z.string().optional() })) }),
})
const call = location.extend({ callId: z.string() })
const opened = z.object({ decisionId: z.string(), callId: z.string() })
const questionDispatch = z.object({ name: z.literal('ask_user_question'), isError: z.literal(false), subCallId: z.string(), rootCallId: z.string() })
function turnEvidence(records: ConversationEvent[], turn: number, linked: LinkedQuestion[]) {
  const missing = new Set<string>()
  const dispatched = new Map<number, Set<string>>()
  const questionCalls = new Map<string, number>()
  let successorSettled = false
  let terminalAnswer = false
  for (const event of records) {
    if (event.type === 'assistant/message') {
      const data = assistant.safeParse(event.data)
      if (!data.success || data.data.turn !== turn) continue
      const tools = data.data.message.content.filter(block => block.type === 'tool-call')
      terminalAnswer =
        event.surfaceOp === 'append' &&
        !data.data.interrupted &&
        tools.length === 0 &&
        data.data.message.content.length > 0
      for (const tool of tools) if (tool.id) missing.add(JSON.stringify([data.data.step, tool.id]))
    } else if (event.type === 'tool/call') {
      const data = call.safeParse(event.data)
      if (!data.success || data.data.turn !== turn) continue
      const { step, callId } = data.data
      terminalAnswer = false
      missing.add(JSON.stringify([step, callId]))
      const calls = dispatched.get(step) ?? new Set<string>()
      calls.add(callId)
      dispatched.set(step, calls)
    } else if (event.type === 'project-question/opened') {
      const data = opened.safeParse(event.data)
      if (!data.success) continue
      const question = linked.find(row => row.opening_turn === turn && row.decision_id === data.data.decisionId && row.call_id === data.data.callId)
      if (question) questionCalls.set(question.call_id, question.opening_step)
    } else if (event.type === 'tool/ptc-dispatch') {
      const data = questionDispatch.safeParse(event.data)
      if (!data.success) continue
      const step = questionCalls.get(data.data.subCallId)
      if (step !== undefined) questionCalls.set(data.data.rootCallId, step)
    } else if (event.type === 'tool/result') {
      const data = result.safeParse(event.data)
      if (!data.success || data.data.turn !== turn || event.surfaceOp !== 'append') continue
      const { step, message } = data.data
      missing.delete(JSON.stringify([step, message.toolCallId]))
      if (message.isError === false && data.data.error === undefined && questionCalls.get(message.toolCallId) === step
        && dispatched.get(step)?.has(message.toolCallId)) successorSettled = true
      dispatched.get(step)?.delete(message.toolCallId)
    }
  }
  return { complete: (terminalAnswer || successorSettled) && missing.size === 0, dispatched }
}

interface LinkedQuestion {
  decision_id: string
  call_id: string
  opening_turn: number
  opening_step: number
  continuation_turn: number | null
}

/** @param tx - Session append transaction. @param schema - owning database. @param scope - verified project.
 * @param sessionId - affected Session. @param event - ordinary turn closure or ambiguous tool settlement.
 */
export async function observeDecisionTurn(
  tx: PoolClient,
  schema: Schema,
  scope: Scope,
  sessionId: string,
  event: ConversationEvent,
): Promise<void> {
  const key = [scope.organizationId, scope.runtimeId, scope.projectId, sessionId]
  if (event.type === 'tool/result') {
    const data = result.safeParse(event.data)
    if (!data.success || data.data.error?.code !== 'TOOL_OUTCOME_UNKNOWN' || event.surfaceOp !== 'append') return
    const { turn, step, message } = data.data
    await tx.query(
      `UPDATE ${schema}.project_decisions SET continuation='needs-review' WHERE ${coords} AND NOT historical AND continuation='pending'
      AND (continuation_turn=$5 OR (opening_turn=$5 AND opening_step=$6 AND call_id<>$7))`,
      [...key, turn, step, message.toolCallId],
    )
    return
  }
  if (event.type !== 'turn/end') return
  const data = end.safeParse(event.data)
  if (!data.success) return
  const { turn, reason } = data.data
  const linked = await tx.query<LinkedQuestion>(
    `SELECT decision_id,call_id,opening_turn,opening_step,continuation_turn FROM ${schema}.project_decisions
      WHERE ${coords} AND NOT historical AND continuation='pending' AND (opening_turn=$5 OR continuation_turn=$5)`,
    [...key, turn],
  )
  if (!linked.rowCount) return
  const records = await tx.query<{ event: ConversationEvent }>(
    `SELECT event FROM ${schema}.conversation_events
    WHERE ${events} AND seq<$4 AND event_type IN ('assistant/message','tool/call','tool/result','project-question/opened','tool/ptc-dispatch')
      AND seq > COALESCE((SELECT seq FROM ${schema}.conversation_events WHERE ${events} AND seq<$4 AND event_type='turn/start'
        AND query_fields->>'turn'=$5 ORDER BY seq DESC LIMIT 1),-1)
    ORDER BY seq`,
    [scope.organizationId, scope.runtimeId, sessionId, event.seq, String(turn)],
  )
  const evidence = turnEvidence(
    records.rows.map(row => row.event),
    turn,
    linked.rows,
  )
  const policyStop = reason.kind === 'aborted' && hookStop.safeParse(reason.reason).success
  const hasDispatchedCall = [...evidence.dispatched.values()].some(calls => calls.size > 0)
  const review: string[] = [],
    completed: string[] = []
  for (const row of linked.rows) {
    // A missing outcome for the original ask itself is resolved by its committed opening receipt.
    const siblingCalls = row.opening_turn === turn ? evidence.dispatched.get(row.opening_step) : undefined
    if (siblingCalls && [...siblingCalls].some(id => id !== row.call_id)) {
      review.push(row.decision_id)
    } else if (row.continuation_turn === turn) {
      const retryable = reason.kind === 'interrupted' || reason.kind === 'blocked' || reason.kind === 'aborted' || reason.kind === 'error'
      if (policyStop || hasDispatchedCall) review.push(row.decision_id)
      else if (evidence.complete && (reason.kind === 'completed' || reason.kind === 'interrupted'))
        completed.push(row.decision_id)
      else if (!retryable) review.push(row.decision_id)
    }
  }
  for (const [ids, status] of [
    [review, 'needs-review'],
    [completed, 'completed'],
  ] as const) {
    if (ids.length)
      await tx.query(
        `UPDATE ${schema}.project_decisions SET continuation=$6
      WHERE ${coords} AND decision_id=ANY($5::text[]) AND continuation='pending'`,
        [...key, ids, status],
      )
  }
}
