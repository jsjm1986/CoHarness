/** Original-root progress for registered business questions; answer bodies stay in the Session log. */
import { z } from 'zod'
import { SessionLogOffset, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ExecutionScopeId } from '@deepseek-ai/dsh-execution-authority/types'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { ProjectDecisionId } from './types.ts'

const position = z.number().int().nonnegative()
const tool = z.object({ step: position, callId: z.string().transform(ToolCallId) })
const resumeSource = z.object({
  kind: z.literal('user'), gatewayExecutionInput: z.uuid(),
  participant: z.object({ scope: z.object({ kind: z.literal('project'), mode: z.literal('rw') }) }),
})
const choices = z.object({
  kind: z.string(), questionId: z.string(),
  options: z.array(z.object({ label: z.string(), name: z.string(), id: z.string(), scope: z.string() })).readonly(),
})
const singleAnswer = z.object({
  kind: z.literal('answer_to_pending_question'),
  answers: z.tuple([z.object({ id: z.string(), selected: z.tuple([z.string()]), custom: z.never().optional() })]),
})
function confirmedChoice(catalog: z.infer<typeof choices>, message: SessionEvent<'user/message'>['data']) {
  const [part] = message.content
  if (part?.type !== 'text' || message.content.length !== 1) return
  let value: unknown
  try { value = JSON.parse(part.text) } catch { return } // A legacy free-text answer cannot select a catalog entry.
  const reply = singleAnswer.safeParse(value)
  if (!reply.success || reply.data.answers[0].id !== catalog.questionId) return
  const [label] = reply.data.answers[0].selected
  return catalog.options.find(item => item.label === label)
}

const work = z.object({
  id: z.string().transform(value => value as ProjectDecisionId),
  callId: z.string().transform(ToolCallId),
  scopeId: z.string().transform(value => value as ExecutionScopeId),
  openingTurn: position.nullable(), openingStep: position.nullable(),
  choices: choices.optional(),
  reply: z.object({ seq: position.transform(SessionSeq), id: z.string().transform(MessageId), version: position }).nullable(),
  continuedTurn: position.nullable(), awaiting: z.array(tool), terminal: z.boolean(), complete: z.boolean(), needsReview: z.boolean(),
  resumption: z.enum(['automatic', 'paused', 'requested']),
})
const stateSchema = z.object({
  inherited: position.transform(SessionLogOffset), turn: position.nullable(), step: position.nullable(),
  dispatched: z.array(tool), decisions: z.array(work),
  questionCalls: z.array(tool), successorSettled: z.boolean(),
})

/** Identities and progress required to resume one registered question. */
export type ProjectQuestionWork = z.infer<typeof work>
type ProjectWorkIndex = z.infer<typeof stateSchema>
type Call = z.infer<typeof tool>

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Original Session questions, their adopted sequences, and the exact work linked to them. */
    projectQuestionWork: ProjectWorkIndex
  }
}

function withoutCall(calls: Call[], step: number, callId: ToolCallId): Call[] {
  return calls.filter(call => call.step !== step || call.callId !== callId)
}

function nextWork(current: ProjectQuestionWork, state: ProjectWorkIndex, event: SessionEvent): ProjectQuestionWork {
  if (current.complete || current.needsReview) return current
  if (event.type === 'user/message' && event.surfaceOp === 'append') {
    const source = event.data.source
    if (source.kind === 'user-question-reply' && source.projectDecision?.id === current.id && source.callId === current.callId) {
      const selected = current.choices && confirmedChoice(current.choices, event.data)
      return { ...current, reply: { id: event.data.id, seq: event.seq, version: source.projectDecision.version },
        ...(current.choices && { choices: { ...current.choices, options: selected ? [selected] : [] } }) }
    }
  } else if (event.type === 'project-question/continuation') {
    const link = event.data
    if (link.decisionId === current.id && state.turn === link.turn && current.reply?.seq === link.adoptedEventSeq
      && current.reply.version === link.version) {
      return { ...current, continuedTurn: link.turn, terminal: false, awaiting: [], resumption: 'automatic' }
    }
  } else if (event.type === 'assistant/message' && current.continuedTurn === event.data.turn) {
    const content = event.data.message.content
    const calls = content.filter(block => block.type === 'tool-call').map(block => ({ step: event.data.step, callId: block.id }))
    return { ...current, awaiting: [...current.awaiting, ...calls],
      terminal: event.surfaceOp === 'append' && event.data.interrupted !== true && content.length > 0 && calls.length === 0 }
  } else if (event.type === 'tool/call' && current.continuedTurn === event.data.turn) {
    const { step, callId } = event.data
    return { ...current, awaiting: [...current.awaiting, { step, callId }], terminal: false }
  } else if (event.type === 'tool/result' && event.surfaceOp === 'append') {
    const { turn, step, message, error } = event.data
    if (error?.code === 'TOOL_OUTCOME_UNKNOWN' && (current.continuedTurn === turn
      || current.openingTurn === turn && current.openingStep === step && current.callId !== message.toolCallId)) {
      return { ...current, needsReview: true }
    }
    if (current.continuedTurn === turn) return { ...current, awaiting: withoutCall(current.awaiting, step, message.toolCallId) }
  } else if (event.type === 'turn/end') {
    const { turn, reason } = event.data
    const paused = reason.kind === 'aborted' && reason.reason.kind === 'user'
    const resumption = paused ? 'paused' : current.resumption
    const openingSibling = current.openingTurn === turn
      && state.dispatched.some(call => call.step === current.openingStep && call.callId !== current.callId)
    if (openingSibling) {
      return { ...current, needsReview: true }
    }
    if (current.continuedTurn === turn) {
      // A policy stop retires the adopted answer. Only an unresolved external effect
      // must also hold unrelated future input for review.
      if (reason.kind === 'aborted' && reason.reason.kind === 'hook') {
        return { ...current, continuedTurn: null, complete: state.dispatched.length === 0, needsReview: true }
      }
      const complete = (current.terminal || state.successorSettled) && current.awaiting.length === 0 && (reason.kind === 'completed' || reason.kind === 'interrupted')
      const retryable = reason.kind === 'interrupted' || reason.kind === 'blocked' || reason.kind === 'aborted' || reason.kind === 'error'
      const needsReview = state.dispatched.length > 0 || (!complete && !retryable)
      return { ...current, continuedTurn: null, complete: complete && !needsReview, needsReview, resumption }
    }
    if (paused && current.openingTurn === turn) return { ...current, resumption }
  }
  return current
}

/** Host-only projection. The committed event sequence points to the exact answer under the original writer. */
export const projectQuestionProjection = {
  key: 'projectQuestionWork', stateSchema, stateVersion: 4,
  init: (_header, inherited) => ({
    inherited, turn: null, step: null, dispatched: [], decisions: [], questionCalls: [], successorSettled: false,
  }),
  apply(state: ProjectWorkIndex, event: SessionEvent): ProjectWorkIndex {
    if (Number(event.seq) < state.inherited) return state
    if (event.type === 'agent/inbox/spliced') {
      if (!state.decisions.some(item => item.resumption === 'paused' && !item.complete && !item.needsReview)) return state
      // Only a fresh admitted project message requests resumption. Queue edits and internal wakes leave a stop in force.
      if (event.data.removedCount !== undefined || !event.data.inserted.some(({ source }) => resumeSource.safeParse(source).success)) {
        return state
      }
      return { ...state, decisions: state.decisions.map(item => item.resumption === 'paused' && !item.complete && !item.needsReview
        ? { ...item, resumption: 'requested' } : item) }
    }
    if (event.type === 'turn/start') return { ...state, turn: event.data.turn, step: null, dispatched: [], questionCalls: [], successorSettled: false }
    if (event.type === 'step/start') return { ...state, step: event.data.step }
    if (event.type === 'project-question/opened') return { ...state,
      questionCalls: state.step === null ? state.questionCalls : [...state.questionCalls, { step: state.step, callId: event.data.callId }],
      decisions: [...state.decisions, {
        id: event.data.decisionId, callId: event.data.callId, scopeId: event.data.scopeId,
        openingTurn: state.turn, openingStep: state.step, reply: null, continuedTurn: null,
        ...(event.data.choices && { choices: event.data.choices }),
        awaiting: [], terminal: false, complete: false, needsReview: false, resumption: 'automatic',
      }] }
    if (event.type === 'tool/ptc-dispatch' && event.data.name === 'ask_user_question' && !event.data.isError) {
      const call = state.questionCalls.find(item => item.callId === event.data.subCallId && item.step === state.step)
      if (call) return { ...state, questionCalls: [...state.questionCalls, { step: call.step, callId: event.data.rootCallId }] }
    }
    let next = state
    if (event.type === 'tool/call' && event.data.turn === state.turn) {
      next = { ...state, dispatched: [...state.dispatched, { step: event.data.step, callId: event.data.callId }] }
    } else if (event.type === 'tool/result' && event.surfaceOp === 'append' && event.data.turn === state.turn) {
      const { step, message, error } = event.data
      const matches = (call: Call) => call.step === step && call.callId === message.toolCallId
      const settled = !message.isError && error === undefined && state.questionCalls.some(matches) && state.dispatched.some(matches)
      next = { ...state, dispatched: withoutCall(state.dispatched, step, message.toolCallId),
        successorSettled: state.successorSettled || settled }
    } else if (event.type === 'turn/end') {
      next = { ...state, step: null, turn: null, dispatched: [], questionCalls: [], successorSettled: false }
    }
    if (state.decisions.length === 0 || (event.type !== 'user/message' && event.type !== 'project-question/continuation'
      && event.type !== 'assistant/message' && event.type !== 'tool/call' && event.type !== 'tool/result' && event.type !== 'turn/end')) return next
    const decisions = state.decisions.map(current => nextWork(current, state, event))
    return decisions.some((current, index) => current !== state.decisions[index]) ? { ...next, decisions } : next
  },
} satisfies ProjectionDefinition<'projectQuestionWork'>
