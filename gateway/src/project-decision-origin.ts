/** Resolve the live tool invocation that owns a business question in the original Session. */
import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { ConversationEvent, ConversationRuntimeScope } from './postgres/conversation-repository.ts'
import type { ProjectDecisionQuestion } from './project-decisions.ts'

const coordinates = 'organization_id=$1 AND runtime_namespace=$2::uuid::text AND session_id=$3'
const turnCoordinates = z.object({ turn: z.number().int().nonnegative() })
const stepCoordinates = turnCoordinates.extend({ step: z.number().int().nonnegative() })
const nativeCall = stepCoordinates.extend({ callId: z.string(), name: z.string(), arguments: z.string() })
const dispatch = z.object({ rootCallId: z.string(), parentCallId: z.string(), subCallId: z.string(), name: z.string(), arguments: z.unknown() })
const toolResult = z.object({ message: z.object({ toolCallId: z.string() }) })
const argumentsSchema = z.object({ questions: z.array(z.object({
  id: z.string(), question: z.string(), header: z.string().optional(),
  options: z.array(z.object({ label: z.string(), description: z.string().optional() })).optional(),
  multi_select: z.boolean().optional(),
})) })

function subcallAncestors(callId: string): string[] {
  const ancestors = [callId]
  let parent = callId
  for (;;) {
    const suffix = /:ptc:[1-9][0-9]*$/u.exec(parent)
    if (!suffix || suffix.index === 0) return ancestors.reverse()
    parent = parent.slice(0, suffix.index)
    ancestors.push(parent)
  }
}

function matchesQuestions(input: unknown, questions: ProjectDecisionQuestion[]): boolean {
  const parsed = argumentsSchema.safeParse(input)
  if (!parsed.success) return false
  const offered = parsed.data.questions.map(({ multi_select, ...question }) =>
    multi_select === undefined ? question : { ...question, multiSelect: multi_select })
  return isDeepStrictEqual(offered, questions)
}

/**
 * Resolve the native dispatch or registered chain of PTC subcalls for a live question.
 * @param tx - Session append transaction.
 * @param schema - owning content schema.
 * @param scope - allocated Runtime.
 * @param sessionId - original root Session.
 * @param openedSeq - candidate opening sequence.
 * @param callId - owning native or PTC call.
 * @param questions - questions presented to the project members.
 * @returns The native turn and step while the invocation remains open.
 */
export async function openQuestionOrigin(
  tx: PoolClient, schema: 'harness' | 'node_content', scope: ConversationRuntimeScope, sessionId: string,
  openedSeq: number, callId: string, questions: ProjectDecisionQuestion[],
): Promise<{ turn: number; step: number } | undefined> {
  const path = subcallAncestors(callId)
  const key = [scope.organizationId, scope.runtimeId, sessionId]
  const row = (await tx.query<{seq: string; event: ConversationEvent}>(
    `SELECT seq,event FROM ${schema}.conversation_events WHERE ${coordinates}
      AND seq<$4 AND event_type='tool/call' AND query_fields->>'callId'=ANY($5::text[]) ORDER BY seq DESC LIMIT 1`,
    [...key, openedSeq, path],
  )).rows[0]
  const root = nativeCall.safeParse(row?.event.data)
  if (!row || !root.success) return
  const { callId: rootId, name, turn, step } = root.data
  const direct = rootId === callId
  if (name !== (direct ? 'ask_user_question' : 'run_code')) return
  if (direct) {
    let args: unknown
    try { args = JSON.parse(root.data.arguments) }
    catch (error) {
      if (error instanceof SyntaxError) return
      throw error
    }
    if (!matchesQuestions(args, questions)) return
  } else {
    const position = await tx.query<{seq: string; event: ConversationEvent}>(
      `(SELECT seq,event FROM ${schema}.conversation_events WHERE ${coordinates} AND seq<$4
          AND event_type IN ('turn/start','turn/end') ORDER BY seq DESC LIMIT 1)
       UNION ALL
       (SELECT seq,event FROM ${schema}.conversation_events WHERE ${coordinates} AND seq<$4
          AND event_type IN ('step/start','step/end') ORDER BY seq DESC LIMIT 1)`, [...key, row.seq],
    )
    const turnStart = position.rows.find(entry => entry.event.type === 'turn/start')
    const stepStart = position.rows.find(entry => entry.event.type === 'step/start')
    if (!turnStart || !stepStart || Number(stepStart.seq) <= Number(turnStart.seq)) return
    const currentTurn = turnCoordinates.safeParse(turnStart.event.data)
    const currentStep = stepCoordinates.safeParse(stepStart.event.data)
    if (!currentTurn.success || currentTurn.data.turn !== turn || !currentStep.success
      || currentStep.data.turn !== turn || currentStep.data.step !== step) return
  }
  const chain = path.slice(path.indexOf(rootId))
  const active = new Set([rootId])
  const records = await tx.query<{event: ConversationEvent}>(
    `SELECT event FROM ${schema}.conversation_events WHERE ${coordinates} AND seq>$4 AND seq<$5
      AND event_type IN ('turn/start','turn/end','step/start','step/end','tool/result','tool/ptc-dispatch-start','tool/ptc-dispatch')
      ORDER BY seq`, [...key,row.seq,openedSeq],
  )
  for (const {event} of records.rows) {
    if (event.type === 'tool/result') {
      const result = toolResult.safeParse(event.data)
      if (event.surfaceOp === 'append' && result.success && result.data.message.toolCallId === rootId) return
      continue
    }
    if (event.type !== 'tool/ptc-dispatch-start' && event.type !== 'tool/ptc-dispatch') return
    const receipt = dispatch.safeParse(event.data)
    if (!receipt.success) continue
    const { subCallId, parentCallId, rootCallId } = receipt.data
    const level = chain.indexOf(subCallId)
    if (level < 1) continue
    if (event.type === 'tool/ptc-dispatch' || rootCallId !== rootId || parentCallId !== chain[level-1]
      || !active.has(parentCallId) || active.has(subCallId)) return
    if (receipt.data.name !== (subCallId === callId ? 'ask_user_question' : 'run_code')) return
    if (subCallId === callId && !matchesQuestions(receipt.data.arguments, questions)) return
    active.add(subCallId)
  }
  return active.has(callId) ? { turn, step } : undefined
}
