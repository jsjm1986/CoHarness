/** Restored project work is bound to a committed answer and its own turn and step. */
import { Context } from '@deepseek-ai/cordis'
import type { ExecutionScopeId } from '@deepseek-ai/dsh-execution-authority/types'
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished } from 'vitest'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { projectQuestionProjection } from '../src/project.ts'
import type { ProjectDecisionId } from '../src/types.ts'

const decisionId = 'decision' as ProjectDecisionId
const callId = ToolCallId('ask')
const sibling = ToolCallId('sibling')
const scopeId = 'original-scope' as ExecutionScopeId

async function original() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  ctx.sessionProjections.register(projectQuestionProjection)
  const log = { read: (target: Session) => new Map(ctx.sessionProjections.stateOf(target, 'projectQuestionWork')?.decisions.map(item => [item.id, item])) }
  const session = ctx.sessions.create(SessionId('original-project'))
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('project-question/opened', { decisionId, callId, questions: [{ id: 'when', question: 'When?' }], scopeId })
  return { ctx, session, log }
}

function answer(session: Session): SessionEvent<'user/message'> {
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return session.append('user/message', createUserMessage({
    source: { kind: 'user-question-reply', callId, outcome: 'answered', projectDecision: { id: decisionId, version: 2 } },
    content: [{ type: 'text', text: 'Monday' }],
  }), { surfaceOp: 'append' })
}

function modelAnswer(session: Session, turn: number, content = 'Work finished.') {
  const message = createAssistantMessage({ source: { provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: content }] })
  session.append('assistant/message', { turn, step: 1, message, stream: [] }, { surfaceOp: 'append' })
}

function unknown(session: Session, turn: number, step: number, id = sibling) {
  session.append('tool/result', { turn, step,
    message: createToolResultMessage({ callId: id, isError: true, content: [{ type: 'text', text: 'Outcome unavailable' }] }),
    error: { code: 'TOOL_OUTCOME_UNKNOWN', name: 'ToolFailure' },
  }, { surfaceOp: 'append' })
}

it('retains an interrupted request for another attempt, excludes an ordinary turn, and completes only its bound final answer', async () => {
  const { session, log, ctx } = await original()
  const reply = answer(session)
  session.append('turn/start', { turn: 2 })
  session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  session.append('turn/end', { turn: 2, reason: { kind: 'interrupted' } })
  expect(log.read(session).get(decisionId)).toMatchObject({ complete: false, needsReview: false })
  session.append('turn/start', { turn: 3 })
  session.append('project-question/continuation', { decisionId, version: 9, adoptedEventSeq: reply.seq, turn: 3 })
  modelAnswer(session, 3)
  session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
  expect(log.read(session).get(decisionId)?.complete).toBe(false)
  session.append('turn/start', { turn: 4 })
  session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn: 4 })
  modelAnswer(session, 4)
  session.append('turn/end', { turn: 4, reason: { kind: 'interrupted' } })
  expect(log.read(session).get(decisionId)).toMatchObject({ complete: true, needsReview: false })
  const child = ctx.sessions.fork(session.id, undefined, SessionId('fork'))
  expect(log.read(child).size).toBe(0)
})

it.each([['originating-step', 1, 1, true], ['other-step', 1, 2, false], ['own-opening', 1, 1, false], ['continuation', 2, 1, true]] as const)(
  'associates an unknown tool outcome with its original step or dedicated continuation: %s', async (scenario, turn, step, expectReview) => {
    const { session, log } = await original()
    if (turn === 2) {
      const reply = answer(session)
      session.append('turn/start', { turn })
      session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn })
    }
    unknown(session, turn, step, scenario === 'own-opening' ? callId : sibling)
    expect(log.read(session).get(decisionId)).toMatchObject({ complete: false, needsReview: expectReview })
  },
)

it('requires the exact step and settlement of each external tool before recording completion', async () => {
  const { session, log } = await original()
  const reply = answer(session)
  session.append('turn/start', { turn: 2 })
  session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn: 2 })
  session.append('tool/call', { turn: 2, step: 1, name: 'fixture_record', callId: sibling, arguments: '{}' })
  session.append('tool/result', { turn: 2, step: 2, message: createToolResultMessage({ callId: sibling, isError: false,
    content: [{ type: 'text', text: 'unrelated result' }] }) }, { surfaceOp: 'append' })
  modelAnswer(session, 2)
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  expect(log.read(session).get(decisionId)).toMatchObject({ complete: false, needsReview: true })
})

it.each(['success', 'wrong-step', 'failed', 'unknown-sibling'] as const)('binds the next question to its successful call in the same turn: %s', async (scenario) => {
  const { session, log } = await original()
  const reply = answer(session), turn = 2, step = 1
  const nextId = 'next-decision' as ProjectDecisionId, nextCall = ToolCallId('ask-again')
  session.append('turn/start', { turn })
  session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn })
  session.append('step/start', { turn, step })
  session.append('tool/call', { turn, step, callId: nextCall, name: 'ask_user_question', arguments: '{}' })
  session.append('project-question/opened', { decisionId: nextId, callId: nextCall, scopeId, questions: [{ id: 'slot', question: 'Which slot?' }] })
  session.append('tool/result', { turn, step: scenario === 'wrong-step' ? 2 : step,
    message: createToolResultMessage({ callId: nextCall, isError: scenario === 'failed', content: [] }) }, { surfaceOp: 'append' })
  if (scenario === 'unknown-sibling') unknown(session, turn, step)
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  expect(log.read(session).get(decisionId)).toMatchObject({ complete: scenario === 'success', needsReview: scenario !== 'success' })
  expect(log.read(session).get(nextId)?.complete).toBe(false)
})

it.each(['opening', 'continuation'] as const)('parks an interrupted %s with a dispatched sibling whose durable result is missing', async (stage) => {
  const { session, log } = await original()
  const turn = stage === 'opening' ? 1 : 2
  if (turn === 2) {
    const reply = answer(session)
    session.append('turn/start', { turn })
    session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn })
  }
  session.append('tool/call', { turn, step: 1, name: 'fixture_effect', callId: sibling, arguments: '{}' })
  session.append('turn/end', { turn, reason: { kind: 'interrupted' } })
  expect(log.read(session).get(decisionId)).toMatchObject({ needsReview: true, complete: false })
})
