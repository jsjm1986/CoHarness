/** Restored project work is bound to a committed answer and its own turn and step. */
import { Context } from '@deepseek-ai/cordis'
import type { ExecutionScopeId } from '@deepseek-ai/dsh-execution-authority/types'
import type {} from '@deepseek-ai/dsh-tool-executor-ptc/types'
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

async function original(choices?: SessionEvent<'project-question/opened'>['data']['choices']) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  ctx.sessionProjections.register(projectQuestionProjection)
  const log = { read: (target: Session) => new Map(ctx.sessionProjections.stateOf(target, 'projectQuestionWork')?.decisions.map(item => [item.id, item])) }
  const session = ctx.sessions.create(SessionId('original-project'))
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('project-question/opened', { decisionId, callId, questions: [{ id: 'when', question: 'When?' }], scopeId, ...(choices && { choices }) })
  return { ctx, session, log }
}

function answer(session: Session, content: SessionEvent<'user/message'>['data']['content'] = [{ type: 'text', text: 'Monday' }]): SessionEvent<'user/message'> {
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return session.append('user/message', createUserMessage({
    source: { kind: 'user-question-reply', callId, outcome: 'answered', projectDecision: { id: decisionId, version: 2 } },
    content,
  }), { surfaceOp: 'append' })
}

it.each([
  [{ id: 'when', selected: ['East — idle'] }, 1],
  [{ id: 'when', selected: ['East'] }, 0],
  [{ id: 'other', selected: ['East — idle'] }, 0],
  [{ id: 'when', selected: [], custom: 'East — idle' }, 0],
  [{ id: 'when', selected: ['East — idle', 'West'] }, 0],
] as const)('retains only an exact single adopted choice for %j', async (response, count) => {
  const { session, log } = await original({ kind: 'browser-profile', questionId: 'when', options: [
    { label: 'East — idle', name: 'East', scope: 'system', id: decisionId, description: { en: 'Available', zh: '空闲' } },
  ] })
  answer(session, [{ type: 'text', text: JSON.stringify({ kind: 'answer_to_pending_question', answers: [response] }) }])
  expect(log.read(session).get(decisionId)?.choices?.options).toHaveLength(count)
})

it.each(['legacy text', 'multiple parts'])('records the reply without confirming a catalog choice for %s', async (kind) => {
  const label = 'East'
  const { session, log } = await original({ kind: 'browser-profile', questionId: 'when', options: [
    { label, name: label, scope: 'system', id: decisionId, description: { en: 'Available', zh: '空闲' } },
  ] })
  const text = JSON.stringify({ kind: 'answer_to_pending_question', answers: [{ id: 'when', selected: [label] }] })
  const reply = answer(session, kind === 'legacy text' ? [{ type: 'text', text: label }]
    : [{ type: 'text', text }, { type: 'text', text: 'Cancel' }])
  expect(log.read(session).get(decisionId)).toMatchObject({ reply: { seq: reply.seq }, choices: { options: [] } })
})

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
  session.append('user/message', createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text: 'An unrelated message' }],
  }), { surfaceOp: 'append' })
  expect(log.read(session).get(decisionId)?.reply).toBeNull()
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

it.each([
  { kind: 'blocked' as const },
  { kind: 'aborted' as const, reason: { kind: 'user' as const } },
  { kind: 'error' as const, error: { message: 'transient 503', code: 'UNKNOWN' } },
])('keeps a zero-tool continuation retryable when a turn ends with $kind, and requires review if a tool was dispatched', async (reason) => {
  const { session, log } = await original()
  const reply = answer(session)
  session.append('turn/start', { turn: 2 })
  session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  session.append('turn/end', { turn: 2, reason })
  expect(log.read(session).get(decisionId)).toMatchObject({ complete: false, needsReview: false, continuedTurn: null })
  session.append('turn/start', { turn: 3 })
  session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn: 3 })
  session.append('tool/call', { turn: 3, step: 1, name: 'fixture_effect', callId: sibling, arguments: '{}' })
  session.append('turn/end', { turn: 3, reason })
  expect(log.read(session).get(decisionId)).toMatchObject({ complete: false, needsReview: true })
})

it.each([false, true])('retires a policy-stopped answer and holds only an unresolved call (pending %s)', async (pending) => {
  const { session, log } = await original()
  const reply = answer(session)
  session.append('turn/start', { turn: 2 })
  session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  session.append('tool/call', { turn: 2, step: 1, name: 'browser_profile_use', callId: sibling, arguments: '{}' })
  if (!pending) session.append('tool/result', {
    turn: 2, step: 1, message: createToolResultMessage({ callId: sibling, isError: true, content: [] }),
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'Authority withdrawn' } } })
  expect(log.read(session).get(decisionId)).toMatchObject({ complete: !pending, needsReview: true, continuedTurn: null })
})

it('keeps an explicit stop through replay until the project accepts a fresh human message', async () => {
  const { session, log, ctx } = await original()
  const reply = answer(session)
  const source = { kind: 'user' as const, gatewayExecutionInput: '00000000-0000-4000-8000-000000000001',
    participant: { scope: { kind: 'project', mode: 'rw' } } }
  const ordinary = createUserMessage({ source, content: [{ type: 'text', text: 'Already queued work' }] })
  session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [ordinary] })
  session.append('turn/start', { turn: 2 })
  session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn: 2 })
  session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  const assertPaused = () => {
    expect(log.read(session).get(decisionId)).toMatchObject({ resumption: 'paused', needsReview: false, complete: false })
  }
  assertPaused()
  const checkpoint = ctx.sessionProjections.stateOf(session, 'projectQuestionWork')
  expect(projectQuestionProjection.stateSchema.parse(JSON.parse(JSON.stringify(checkpoint)))).toEqual(checkpoint)
  session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [ordinary] })
  session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [
    createUserMessage({ source: { kind: 'project-question-notice', decisionId, version: 2 }, content: [] }),
    createUserMessage({ source: { kind: 'user' }, content: [] }),
  ] })
  assertPaused()
  session.append('agent/inbox/spliced', { target: 'next-turn', start: 1, inserted: [createUserMessage({ source, content: [{ type: 'text', text: 'Please continue' }] })] })
  expect(log.read(session).get(decisionId)?.resumption).toBe('requested')
  session.append('turn/start', { turn: 3 })
  session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn: 3 })
  modelAnswer(session, 3)
  session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
  expect(log.read(session).get(decisionId)).toMatchObject({ resumption: 'automatic', complete: true, reply: { seq: reply.seq } })
})

it('holds a question opened just before a user stop even if its answer arrives later', async () => {
  const { session, log } = await original()
  const previous = answer(session)
  session.append('turn/start', { turn: 2 })
  session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: previous.seq, turn: 2 })
  modelAnswer(session, 2)
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const nextDecision = 'another-decision' as ProjectDecisionId
  const nextCall = ToolCallId('another-call')
  session.append('turn/start', { turn: 3 })
  session.append('step/start', { turn: 3, step: 1 })
  session.append('project-question/opened', { decisionId: nextDecision, callId: nextCall, scopeId, questions: [{ id: 'ship', question: 'When to ship?' }] })
  session.append('step/end', { turn: 3, step: 1 })
  session.append('turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  session.append('user/message', createUserMessage({
    source: { kind: 'user-question-reply', callId: nextCall, outcome: 'answered', projectDecision: { id: nextDecision, version: 2 } },
    content: [{ type: 'text', text: 'Monday' }],
  }), { surfaceOp: 'append' })
  expect(log.read(session).get(nextDecision)).toMatchObject({ resumption: 'paused', reply: { version: 2 }, complete: false })
  const source = { kind: 'user' as const, gatewayExecutionInput: '00000000-0000-4000-8000-000000000001',
    participant: { scope: { kind: 'project', mode: 'rw' } } }
  session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [createUserMessage({ source, content: [] })] })
  expect(log.read(session).get(nextDecision)?.resumption).toBe('requested')
  expect(log.read(session).get(decisionId)).toMatchObject({ resumption: 'automatic', complete: true, reply: { seq: previous.seq } })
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

it('restores the recorded project decision and its continuation scope from a checkpoint', async () => {
  const { ctx, session } = await original()
  const state = ctx.sessionProjections.stateOf(session, 'projectQuestionWork')
  const restored = projectQuestionProjection.stateSchema.parse(JSON.parse(JSON.stringify(state)))
  expect(restored).toEqual(state)
  expect(restored.decisions[0]).toMatchObject({ id: decisionId, scopeId, callId })
})

it('does not link a PTC call to a project question opened before any model step', async () => {
  const { ctx } = await original()
  const session = ctx.sessions.create(SessionId('restored-without-step'))
  session.append('turn/start', { turn: 1 })
  session.append('project-question/opened', { decisionId, callId, scopeId, questions: [{ id: 'when', question: 'When?' }] })
  expect(ctx.sessionProjections.stateOf(session, 'projectQuestionWork')).toMatchObject({
    decisions: [{ id: decisionId, openingStep: null }], questionCalls: [],
  })
})

it('retains declared but unwritten continuation tool work for review', async () => {
  const { session, log } = await original()
  const reply = answer(session)
  session.append('turn/start', { turn: 2 })
  session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  const message = createAssistantMessage({ source: { provider: 'fixture', model: 'fixture' },
    content: [{ type: 'tool-call', id: sibling, name: 'fixture_effect', arguments: '{}' }] })
  session.append('assistant/message', { turn: 2, step: 1, message, stream: [] }, { surfaceOp: 'append' })
  expect(log.read(session).get(decisionId)).toMatchObject({ awaiting: [{ step: 1, callId: sibling }], terminal: false })
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  expect(log.read(session).get(decisionId)).toMatchObject({ complete: false, needsReview: true })
})

it.each(['success', 'failed', 'wrong-subcall', 'different-step'] as const)(
  'recognises a PTC successor question only when its own sub-call settled in the same step: %s', async (result) => {
    const { session, log } = await original()
    const reply = answer(session), turn = 2, step = 1
    const successorId = 'next-decision' as ProjectDecisionId
    const rootCallId = ToolCallId('run_code')
    const subCallId = ToolCallId('run_code:ptc:1')
    session.append('turn/start', { turn })
    session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn })
    session.append('step/start', { turn, step })
    session.append('tool/call', { turn, step, callId: rootCallId, name: 'run_code', arguments: '{}' })
    session.append('project-question/opened', {
      decisionId: successorId, callId: subCallId, scopeId, questions: [{ id: 'slot', question: 'Which slot?' }],
    })
    if (result === 'different-step') session.append('step/start', { turn, step: 2 })
    session.append('tool/ptc-dispatch', {
      rootCallId, parentCallId: rootCallId, subCallId: result === 'wrong-subcall' ? sibling : subCallId,
      name: 'ask_user_question', arguments: {}, content: [], isError: result === 'failed',
    })
    session.append('tool/result', {
      turn, step, message: createToolResultMessage({ callId: rootCallId, isError: false, content: [] }),
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    expect(log.read(session).get(decisionId)).toMatchObject({ complete: result === 'success', needsReview: result !== 'success' })
    expect(log.read(session).get(successorId)?.complete).toBe(false)
  },
)
