/** Parse the owning Gateway's pending decisions before they reach a Session writer. */
import { SessionId } from '@deepseek-ai/dsh-session'
import { MessageId, ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ExecutionScopeId } from '@deepseek-ai/dsh-execution-authority/types'
import type { ProjectDecisionId } from '@deepseek-ai/dsh-user-questions'
import { z } from 'zod'

const scope = z.object({
  kind: z.literal('project'), projectId: z.number().int().positive(), projectName: z.string(), mode: z.literal('rw'),
})
const participant = z.object({
  userId: z.number().int().positive(), username: z.string(), displayName: z.string(), role: z.enum(['user', 'admin']), scope,
})
const reply = z.strictObject({
  id: z.uuid(), role: z.literal('user'),
  source: z.strictObject({
    kind: z.literal('user-question-reply'), callId: z.string().min(1), outcome: z.literal('answered'), participant,
    gatewayExecutionInput: z.uuid(), projectDecision: z.strictObject({ id: z.string().min(1), version: z.number().int().positive() }),
  }),
  content: z.tuple([z.strictObject({ type: z.literal('text'), text: z.string() })]),
})
const pending = z.object({ decisions: z.array(z.object({
  decisionId: z.string().min(1), sessionId: z.string().min(1), rootSessionId: z.string().min(1), callId: z.string().min(1),
  version: z.number().int().positive(), scopeId: z.uuid().optional(), state: z.enum(['open','received','adopted']),
  continuation: z.enum(['pending','completed','needs-review']), reply: reply.optional(), adoptedEventSeq: z.number().int().nonnegative().optional(),
})) })

/** One eligible row retained only while this running project processes its list. */
export interface Decision {
  id: ProjectDecisionId
  sessionId: SessionId
  callId: ToolCallId
  scopeId: ExecutionScopeId
  version: number
  state: 'received' | 'adopted'
  reply: UserMessage
  adoptedEventSeq?: number
}

/**
 * Accept only original roots and replies attributed to the running project.
 * @param value - decoded response from the private pending endpoint.
 * @param projectId - running project public id from its launch credential.
 * @returns decisions still requiring work.
 */
export function pendingDecisions(value: unknown, projectId: number): Decision[] {
  return pending.parse(value).decisions.flatMap((row) => {
    if (row.state === 'open' || row.continuation !== 'pending') return []
    const candidate = row.reply
    if (row.scopeId === undefined || row.rootSessionId !== row.sessionId || candidate === undefined
      || candidate.source.gatewayExecutionInput !== candidate.id
      || candidate.source.callId !== row.callId || candidate.source.projectDecision.id !== row.decisionId
      || candidate.source.participant.scope.projectId !== projectId || candidate.source.projectDecision.version !== row.version
      || row.state === 'adopted' && row.adoptedEventSeq === undefined) throw new Error('Gateway returned an unbound project decision')
    const id = row.decisionId as ProjectDecisionId
    const callId = ToolCallId(row.callId)
    const message: UserMessage = { ...candidate, id: MessageId(candidate.id),
      source: { ...candidate.source, callId, projectDecision: { id, version: row.version } } }
    return [{ id, callId, version: row.version, scopeId: row.scopeId as ExecutionScopeId,
      sessionId: SessionId(row.sessionId), state: row.state, reply: message,
      ...(row.adoptedEventSeq === undefined ? {} : { adoptedEventSeq: row.adoptedEventSeq }) }]
  })
}
