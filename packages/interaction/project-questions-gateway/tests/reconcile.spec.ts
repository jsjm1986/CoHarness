/** The project writer adopts only replies confirmed against the original Session. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ExecutionScopeId } from '@deepseek-ai/dsh-execution-authority/types'
import { createUserMessage, MessageId, ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionPublicationUncertainError, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionPersistenceReadError } from '@deepseek-ai/dsh-session-persistence'
import gatewayPersistence, { GatewaySessionPersistence } from '@deepseek-ai/dsh-session-persistence-gateway'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import UserQuestions, { type ProjectDecisionId } from '@deepseek-ai/dsh-user-questions'
import { expect, it, onTestFinished, vi } from 'vitest'
import GatewayProjectQuestions from '../src/index.ts'

const sessionId = SessionId('fixture-root')
const callId = ToolCallId('fixture-call')
const scopeId = '00000000-0000-4000-8000-000000000001' as ExecutionScopeId
const inputId = MessageId('00000000-0000-4000-8000-000000000002')
const questions = [{ id: 'deadline', question: 'When should we ship?' }]
const activeSignal = new AbortController().signal

async function fixture(options: {
  acceptNewQuestions?: boolean
  missingWriter?: boolean
  parentSession?: ReturnType<typeof SessionId>
  runtimeKind?: 'project' | 'user'
} = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(UserQuestions)
  const session = ctx.sessions.create(
    sessionId,
    options.parentSession === undefined ? undefined : { meta: { parentSession: options.parentSession } },
  )
  const nextStep: UserMessage[] = []
  const nextTurn: UserMessage[] = []
  const remove = vi.fn((id: MessageId) => {
    let removed = false
    for (const queue of [nextStep, nextTurn]) {
      const index = queue.findIndex(message => message.id === id)
      if (index < 0) continue
      queue.splice(index, 1)
      removed = true
    }
    return removed
  })
  const steer = vi.fn((message: UserMessage) => { nextStep.push(message) })
  function unsupportedAgentOperation(): never {
    throw new Error('Unexpected operation on the fixture Agent')
  }
  const agent: Agent = {
    id: sessionId,
    ctx,
    session,
    options: {},
    status: 'idle',
    inbox: {
      nextStep, nextTurn, remove,
      clear: unsupportedAgentOperation,
      append: unsupportedAgentOperation,
      prepend: unsupportedAgentOperation,
      replace: unsupportedAgentOperation,
      splice: unsupportedAgentOperation,
    },
    steer,
    runMaintenance: task => task(activeSignal),
    cancel: unsupportedAgentOperation,
    whenIdle: unsupportedAgentOperation,
    send: unsupportedAgentOperation,
    followup: unsupportedAgentOperation,
    inject: unsupportedAgentOperation,
  }
  const runMaintenance = vi.spyOn(agent, 'runMaintenance')
  const roots = vi.fn(() => [agent])
  const resolveAgent = vi.fn<Context['sessionController']['resolveAgent']>(async () => ({ agent }))
  const capture = vi.fn<Context['executionAuthority']['capture']>(() => ({
    parentSessionId: sessionId, scopeId, inputs: [], unverifiedHistory: false,
  }))
  const enterProjectReply = vi.fn<NonNullable<Context['executionAuthority']['enterProjectReply']>>().mockResolvedValue(undefined)
  let pending: unknown = { decisions: [] }
  const request = vi.fn<Context['gatewayRuntime']['request']>(async (endpoint) => {
    if (endpoint.endsWith('/pending')) return Response.json(pending)
    if (endpoint.endsWith('/append')) return Response.json({ result: 'inserted' })
    throw new Error(`Unexpected fixture request ${endpoint}`)
  })
  ctx.provide('agents', { roots } satisfies Pick<Context['agents'], 'roots'>)
  ctx.provide('sessionController', { resolveAgent })
  ctx.provide('executionAuthority', { capture, enterProjectReply } satisfies Pick<Context['executionAuthority'], 'capture' | 'enterProjectReply'>)
  ctx.provide('gatewayRuntime', {
    identity: { kind: options.runtimeKind ?? 'project', id: 41, generation: 1 }, request,
  } satisfies Pick<Context['gatewayRuntime'], 'identity' | 'request'>)
  if (options.missingWriter === true) ctx.provide('sessionPersistence', {})
  else await ctx.plugin(gatewayPersistence)
  const confirm = options.missingWriter === true
    ? vi.fn<GatewaySessionPersistence['confirmProjectEvent']>()
    : vi.spyOn(ctx.sessionPersistence as GatewaySessionPersistence, 'confirmProjectEvent').mockResolvedValue(undefined)
  const readCommitted = options.missingWriter === true ? vi.fn<Context['sessionPersistence']['readCommittedEvent']>()
    : vi.spyOn(ctx.sessionPersistence, 'readCommittedEvent').mockResolvedValue(undefined)
  const flush = vi.spyOn(ctx.sessions, 'flush').mockResolvedValue(true)
  await ctx.plugin(GatewayProjectQuestions, {
    acceptNewQuestions: options.acceptNewQuestions ?? true, pollIntervalMs: 30_000, retryIntervalMs: 1,
  })
  const gateway = ctx.projectQuestionsGateway
  await vi.waitFor(() => { expect(request).toHaveBeenCalledWith('/internal/runtime/project-questions/pending', expect.any(Object)) })
  return {
    ctx, gateway, session, agent, roots, capture, confirm, enterProjectReply, flush, nextStep, nextTurn,
    remove, steer, request, resolveAgent, runMaintenance, readCommitted,
    setPending(rows: unknown[], notify = true): void { pending = { decisions: rows }; if (notify) ctx.emit('project-questions/changed') },
    open: () => gateway.open(agent, callId, questions, activeSignal),
    work: () => ctx.userQuestions.projectWork(session),
  }
}

function received(decisionId: ProjectDecisionId) {
  const reply = {
    id: inputId,
    role: 'user',
    source: { kind: 'user-question-reply', callId, outcome: 'answered', gatewayExecutionInput: inputId,
      projectDecision: { id: decisionId, version: 2 }, participant: { userId: 5, username: 'fixture', displayName: 'Fixture', role: 'user',
        scope: { kind: 'project', projectId: 41, projectName: 'Fixture Project', mode: 'rw' } } },
    content: [{ type: 'text', text: 'Monday' }],
  } satisfies UserMessage & { source: { gatewayExecutionInput: typeof inputId } }
  return { decisionId, sessionId, rootSessionId: sessionId, callId, scopeId, version: 2, state: 'received', continuation: 'pending', reply }
}

it('persists the catalog supplied for the original question with the confirmed opening event', async () => {
  const f = await fixture()
  const choices = { kind: 'browser-profile', questionId: 'profile', options: [
    { label: 'East', name: 'East', id: inputId, scope: 'system', description: { en: 'Available', zh: '空闲' } },
  ] }
  const batch = [{ id: choices.questionId, question: 'Which browser?', options: [{ label: 'East' }] }]
  f.ctx.on('project-questions/choices', ({ agent, questions }) => {
    expect(agent).toBe(f.agent)
    expect(questions).toEqual(batch)
    return choices
  })
  const decisionId = await f.gateway.open(f.agent, callId, batch, activeSignal)
  expect(f.confirm.mock.calls[0]?.[1]).toMatchObject({ type: 'project-question/opened', data: { decisionId, choices } })
  expect(f.work().get(decisionId)?.choices).toEqual(choices)
})

it('registers a verified root question, adopts the exact retried write, and enters the execution scope only once', async () => {
  const f = await fixture()
  const decision = await f.open()
  expect(f.session.snapshotEvents()).toMatchObject([{ type: 'project-question/opened', data: { decisionId: decision, callId, scopeId, questions } }])
  expect(f.gateway.beforeClaim(f.agent, 1, 1, f.work())).toBe('park')
  f.confirm.mockRejectedValueOnce(new SessionPersistenceReadError('dependency', 'transient failure'))
  const row = received(decision)
  f.setPending([row])
  await vi.waitFor(() => { expect(f.steer).toHaveBeenCalledOnce() })
  expect(f.confirm).toHaveBeenCalledTimes(3)
  expect(f.confirm.mock.calls[1]?.[1]).toBe(f.confirm.mock.calls[2]?.[1])
  const reply = f.session.snapshotEvents().find(event => event.type === 'user/message')
  expect(reply).toMatchObject({ surfaceOp: 'append', data: row.reply })
  const ordinary = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Separate request' }] })
  f.nextTurn.push(ordinary)
  f.session.append('turn/start', { turn: 3 })
  expect(f.gateway.beforeClaim(f.agent, 3, 2, f.work())).toBe('park')
  expect(f.gateway.beforeClaim(f.agent, 3, 1, f.work())).toBe('history')
  expect(f.nextStep).toEqual([])
  expect(f.nextTurn).toEqual([ordinary])
  expect(f.gateway.beforeClaim(f.agent, 3, 2, f.work())).toBe('history')
  expect(f.session.snapshotEvents().at(-1)).toMatchObject({ type: 'project-question/continuation', data: { decisionId: decision, turn: 3 } })
  f.setPending([row])
  await vi.waitFor(() => { expect(f.resolveAgent).toHaveBeenCalledTimes(2) })
  expect(f.runMaintenance).toHaveBeenCalledOnce()
  const next = vi.fn().mockResolvedValue({ kind: 'enter', messages: [] })
  await f.ctx.waterfall('agent/pre-step', { agent: f.agent, turn: 3, step: 2, signal: activeSignal } as never, next)
  expect(f.enterProjectReply).not.toHaveBeenCalled()
  await f.ctx.waterfall('agent/pre-step', { agent: f.agent, turn: 3, step: 1, signal: activeSignal } as never, next)
  expect(f.enterProjectReply).toHaveBeenCalledExactlyOnceWith(f.agent, reply as SessionEvent<'user/message'>, scopeId, 3, activeSignal)
  expect(next).toHaveBeenCalledTimes(2)
  await expect(f.ctx.waterfall('agent/pre-step', { agent: f.agent, turn: 3, step: 1, signal: activeSignal } as never, next))
    .rejects.toThrow('verified project decision scope')
})

it('drops answered notices while keeping ordinary messages eligible when no decision remains', async () => {
  const f = await fixture()
  const none = f.work()
  expect(f.gateway.beforeClaim(f.agent, 1, 1, none)).toBeUndefined()
  const notice = createUserMessage({ source: { kind: 'project-question-notice', decisionId: 'fixture' as ProjectDecisionId, version: 1 }, content: [] })
  f.nextStep.push(notice)
  expect(f.gateway.beforeClaim(f.agent, 1, 1, none)).toBe('park')
  expect(f.nextStep).toEqual([])
  f.nextTurn.push(notice, createUserMessage({ source: { kind: 'user' }, content: [] }))
  expect(f.gateway.beforeClaim(f.agent, 1, 1, none)).toBeUndefined()
  expect(f.nextTurn).toHaveLength(1)
})

it('refuses new questions without a current verified root and writer', async () => {
  const f = await fixture()
  f.roots.mockReturnValueOnce([])
  await expect(f.open()).rejects.toThrow('original project root')
  for (const capture of [
    { parentSessionId: SessionId('other'), scopeId, inputs: [], unverifiedHistory: false },
    { parentSessionId: sessionId, scopeId: undefined, inputs: [], unverifiedHistory: false },
    { parentSessionId: sessionId, scopeId, inputs: [], unverifiedHistory: true },
  ]) {
    f.capture.mockReturnValueOnce(capture as ReturnType<typeof f.capture>)
    await expect(f.open()).rejects.toThrow('verified execution scope')
  }
  await expect(f.gateway.open(f.agent, callId, questions, AbortSignal.abort())).rejects.toThrow()
  const disabled = await fixture({ acceptNewQuestions: false })
  await expect(disabled.open()).rejects.toThrow('original project root')
  const child = await fixture({ parentSession: SessionId('actual-root') })
  await expect(child.open()).rejects.toThrow('original project root')
  const noWriter = await fixture({ missingWriter: true })
  await expect(noWriter.open()).rejects.toThrow('writer is unavailable')
})

it('does not publish an answer after a known conflict and its original work stays parked', async () => {
  const f = await fixture()
  const decision = await f.open()
  f.confirm.mockRejectedValueOnce(Object.assign(new SessionPersistenceReadError('dependency', 'conflict'), { status: 409 }))
  const warn = vi.spyOn(f.ctx.logger, 'warn')
  f.setPending([received(decision)])
  await vi.waitFor(() => { expect(warn).toHaveBeenCalled() })
  expect(f.confirm).toHaveBeenCalledTimes(2)
  expect(f.session.snapshotEvents()).toHaveLength(1)
  expect(f.steer).not.toHaveBeenCalled()
  expect(f.gateway.beforeClaim(f.agent, 2, 1, f.work())).toBe('park')
})

it('loads only as a managed project provider', async () => {
  await expect(fixture({ runtimeKind: 'user' })).rejects.toThrow('managed project runtime')
})

it('waits while the original writer is busy and wakes when that writer becomes idle', async () => {
  const f = await fixture()
  const id = await f.open()
  Object.assign(f.agent, { status: 'running' })
  f.setPending([received(id)])
  await vi.waitFor(() => { expect(f.resolveAgent).toHaveBeenCalledOnce() })
  expect(f.runMaintenance).not.toHaveBeenCalled()
  f.ctx.emit('agent/status', { agent: f.agent, status: 'running' } as never)
  f.ctx.emit('agent/status', { agent: { ...f.agent }, status: 'idle' } as never)
  Object.assign(f.agent, { status: 'idle' })
  f.ctx.emit('agent/status', { agent: f.agent, status: 'idle' } as never)
  await vi.waitFor(() => { expect(f.steer).toHaveBeenCalledOnce() })
  expect(f.runMaintenance).toHaveBeenCalledOnce()
  expect(f.confirm).toHaveBeenCalledTimes(2)
})

it('resumes a confirmed receipt after recovery without republishing the answer', async () => {
  const f = await fixture({ acceptNewQuestions: false })
  const id = 'persisted-decision' as ProjectDecisionId
  f.session.append('project-question/opened', { decisionId: id, callId, scopeId, questions })
  const row = received(id)
  const committed = f.session.append('user/message', row.reply, { surfaceOp: 'append' })
  f.readCommitted.mockResolvedValue(committed)
  expect(f.gateway.beforeClaim(f.agent, 1, 1, f.work())).toBe('park')
  const notice = createUserMessage({ source: { kind: 'project-question-notice', decisionId: id, version: 2 }, content: [] })
  f.nextStep.push(notice)
  expect(f.gateway.beforeClaim(f.agent, 1, 1, f.work())).toBe('park')
  f.nextStep.pop()
  f.setPending([{ ...row, state: 'adopted', adoptedEventSeq: committed.seq }])
  await vi.waitFor(() => { expect(f.steer).toHaveBeenCalledOnce() })
  expect(f.readCommitted).toHaveBeenCalledWith(sessionId, committed.seq, expect.any(AbortSignal))
  expect(f.confirm).not.toHaveBeenCalled()
  expect(f.session.snapshotEvents().filter(event => event.type === 'user/message')).toEqual([committed])
})

it('waits for all original questions before adding a continuation notice', async () => {
  const f = await fixture()
  const first = await f.open()
  const second = await f.open()
  const warn = vi.spyOn(f.ctx.logger, 'warn')
  const result = received(first)
  f.setPending([result])
  await vi.waitFor(() => { expect(f.runMaintenance).toHaveBeenCalledOnce() })
  await vi.waitFor(() => { expect(f.work().get(first)?.reply).toMatchObject({ version: 2 }) })
  expect(f.work().get(second)?.reply).toBeNull()
  expect(f.steer).not.toHaveBeenCalled()
  expect(warn).not.toHaveBeenCalled()
})

it('retries an unavailable decision list after the owning Gateway becomes reachable', async () => {
  const f = await fixture()
  const warn = vi.spyOn(f.ctx.logger, 'warn')
  const id = await f.open()
  f.request.mockResolvedValueOnce(new Response('temporarily unavailable', { status: 503 }))
  f.setPending([received(id)])
  await vi.waitFor(() => { expect(f.steer).toHaveBeenCalledOnce() })
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('Project decisions are unavailable'), expect.any(Error))
  expect(f.request.mock.calls.length).toBeGreaterThanOrEqual(3)
})

it.each([
  { name: 'missing', change: (_event: SessionEvent<'user/message'>) => undefined },
  { name: 'replacement surface', change: (event: SessionEvent<'user/message'>) => ({
    ...event,
    surfaceOp: { op: 'replace' as const, startSeq: SessionSeq(0), endSeq: SessionSeq(0) },
  }) },
  { name: 'wrong sequence', change: (event: SessionEvent<'user/message'>) => ({ ...event, seq: SessionSeq(event.seq + 1) }) },
  { name: 'altered answer', change: (event: SessionEvent<'user/message'>) => ({ ...event,
    data: { ...event.data, content: [{ type: 'text' as const, text: 'Tuesday' }] } }) },
])('leaves a $name storage receipt parked', async ({ change }) => {
  const f = await fixture()
  const id = await f.open()
  const row = received(id)
  const event = f.session.append('user/message', row.reply, { surfaceOp: 'append' })
  f.readCommitted.mockResolvedValue(change(event))
  const warn = vi.spyOn(f.ctx.logger, 'warn')
  f.setPending([{ ...row, state: 'adopted', adoptedEventSeq: event.seq }])
  await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('remains waiting'), id, expect.any(Error)) })
  expect(f.steer).not.toHaveBeenCalled()
  expect(f.gateway.beforeClaim(f.agent, 1, 1, f.work())).toBe('park')
})

it('looks for a replacement writer after a busy writer is disposed', async () => {
  const f = await fixture()
  const id = await f.open()
  Object.assign(f.agent, { status: 'running' })
  f.setPending([received(id)])
  await vi.waitFor(() => { expect(f.resolveAgent).toHaveBeenCalledOnce() })
  expect(f.runMaintenance).not.toHaveBeenCalled()
  f.ctx.emit('agent/disposed', { agent: { ...f.agent } } as never)
  f.ctx.emit('agent/disposed', { agent: f.agent } as never)
  await vi.waitFor(() => { expect(f.resolveAgent).toHaveBeenCalledTimes(2) })
  expect(f.steer).not.toHaveBeenCalled()
})

it('returns a non-storage failure to the question caller without retrying', async () => {
  const f = await fixture()
  const error = new TypeError('invalid writer response')
  f.confirm.mockRejectedValueOnce(error)
  await expect(f.open()).rejects.toBe(error)
  expect(f.confirm).toHaveBeenCalledOnce()
  expect(f.session.snapshotEvents()).toEqual([])
})

it('requires a reload when a prior uncertain write receives a later refusal', async () => {
  const f = await fixture()
  const conflict = Object.assign(new SessionPersistenceReadError('dependency', 'conflict'), { status: 409 })
  f.confirm.mockRejectedValueOnce(new SessionPersistenceReadError('dependency', 'acknowledgement lost'))
  f.confirm.mockRejectedValueOnce(conflict)
  await expect(f.open()).rejects.toThrow(SessionPublicationUncertainError)
  expect(f.confirm).toHaveBeenCalledTimes(2)
  expect(f.confirm.mock.calls[0]?.[1]).toBe(f.confirm.mock.calls[1]?.[1])
  expect(f.session.snapshotEvents()).toEqual([])
})

it('requires a reload when cancellation occurs after a write has started', async () => {
  const f = await fixture()
  const controller = new AbortController()
  f.confirm.mockImplementationOnce(async () => {
    controller.abort()
    throw new Error('write response was cancelled')
  })
  await expect(f.gateway.open(f.agent, callId, questions, controller.signal)).rejects.toThrow(SessionPublicationUncertainError)
  expect(f.confirm).toHaveBeenCalledOnce()
  expect(f.session.snapshotEvents()).toEqual([])
})

it('requires a reload when cancellation interrupts the wait to confirm a write', async () => {
  const f = await fixture()
  const controller = new AbortController()
  const warning = vi.spyOn(f.ctx.logger, 'warn').mockImplementationOnce(() => { controller.abort() })
  f.confirm.mockRejectedValueOnce(new SessionPersistenceReadError('dependency', 'acknowledgement lost'))
  try {
    await expect(f.gateway.open(f.agent, callId, questions, controller.signal)).rejects.toThrow(SessionPublicationUncertainError)
    expect(warning).toHaveBeenCalled()
    expect(f.confirm).toHaveBeenCalledOnce()
    expect(f.session.snapshotEvents()).toEqual([])
  } finally { warning.mockRestore() }
})

it('closes an in-flight pending query cleanly during plugin disposal', async () => {
  const f = await fixture()
  const entered = Promise.withResolvers<undefined>()
  const aborted = Promise.withResolvers<undefined>()
  f.request.mockImplementationOnce(async (_endpoint, init) => {
    entered.resolve(undefined)
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted.resolve(undefined)
        reject(new Error('pending query cancelled'))
      }, { once: true })
    })
  })
  f.setPending([])
  await entered.promise
  await f.ctx.fiber.dispose()
  await aborted.promise
  expect(f.request.mock.calls.filter(([endpoint]) => endpoint.endsWith('/pending'))).toHaveLength(2)
})

it.each(['unavailable writer', 'wrong root', 'unregistered question', 'missing adopted answer'] as const)(
  'parks a decision with a %s', async (reason) => {
    const f = await fixture()
    const id = await f.open()
    const row = received(id)
    if (reason === 'unavailable writer') {
      f.resolveAgent.mockResolvedValue({ error: { code: 'internal', message: 'writer unavailable', details: {} } })
    }
    if (reason === 'wrong root') f.roots.mockReturnValue([])
    if (reason === 'unregistered question') row.scopeId = '00000000-0000-4000-8000-000000000003' as ExecutionScopeId
    const candidate = reason === 'missing adopted answer' ? { ...row, state: 'adopted', adoptedEventSeq: 31 } : row
    const warn = vi.spyOn(f.ctx.logger, 'warn')
    f.setPending([candidate])
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('remains waiting'), id, expect.any(Error)) })
    expect(f.confirm).toHaveBeenCalledOnce()
    expect(f.steer).not.toHaveBeenCalled()
    expect(f.gateway.beforeClaim(f.agent, 1, 1, f.work())).toBe('park')
  },
)

it('leaves work requiring a human review parked', async () => {
  const f = await fixture()
  const id = await f.open()
  const work = f.work().get(id)!
  const review = new Map([[id, { ...work, needsReview: true }]])
  const projectedWork = vi.spyOn(f.ctx.userQuestions, 'projectWork').mockReturnValue(review)
  try {
    f.setPending([received(id)])
    await vi.waitFor(() => { expect(projectedWork).toHaveBeenCalled() })
    expect(f.gateway.beforeClaim(f.agent, 1, 1, f.work())).toBe('park')
    expect(f.runMaintenance).not.toHaveBeenCalled()
    expect(f.steer).not.toHaveBeenCalled()
  } finally { projectedWork.mockRestore() }
})

it('reconciles a blocked pre-step before fallback polling or a new user message', async () => {
  const f = await fixture()
  const decision = await f.open()
  const row = received(decision)
  f.setPending([row])
  await vi.waitFor(() => { expect(f.steer).toHaveBeenCalledOnce() })
  const receipt = f.session.snapshotEvents().find(event => event.type === 'user/message')!
  f.readCommitted.mockResolvedValue(receipt)
  f.setPending([{ ...row, state: 'adopted', adoptedEventSeq: receipt.seq }], false)
  f.session.append('turn/start', { turn: 2 })
  expect(f.gateway.beforeClaim(f.agent, 2, 1, f.work())).toBe('history')
  const blockedNext = vi.fn().mockResolvedValue({ kind: 'reject' })
  await expect(f.ctx.waterfall('agent/pre-step', { agent: f.agent, turn: 2, step: 1, signal: activeSignal } as never, blockedNext))
    .resolves.toEqual({ kind: 'reject' })
  f.session.append('turn/end', { turn: 2, reason: { kind: 'blocked' } })
  expect(f.work().get(decision)).toMatchObject({ complete: false, needsReview: false, continuedTurn: null })
  await vi.waitFor(() => { expect(f.steer).toHaveBeenCalledTimes(2) })
  expect(f.readCommitted).toHaveBeenCalledOnce()
  f.session.append('turn/start', { turn: 3 })
  expect(f.gateway.beforeClaim(f.agent, 3, 1, f.work())).toBe('history')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await expect(f.ctx.waterfall('agent/pre-step', { agent: f.agent, turn: 3, step: 1, signal: activeSignal } as never, blockedNext))
      .resolves.toEqual({ kind: 'reject' })
    f.session.append('turn/end', { turn: 3, reason: { kind: 'blocked' } })
    await vi.advanceTimersByTimeAsync(1)
    expect(f.steer).toHaveBeenCalledTimes(2)
    expect(f.readCommitted).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers() }
  f.setPending([{ ...row, state: 'adopted', adoptedEventSeq: receipt.seq }])
  await vi.waitFor(() => { expect(f.steer).toHaveBeenCalledTimes(3) })
  f.session.append('turn/start', { turn: 4 })
  expect(f.gateway.beforeClaim(f.agent, 4, 1, f.work())).toBe('history')
  // A transient authorization failure keeps input parked until the receipt is checked again.
  f.enterProjectReply.mockRejectedValueOnce(new Error('gateway 503'))
  await expect(f.ctx.waterfall('agent/pre-step', { agent: f.agent, turn: 4, step: 1, signal: activeSignal } as never, blockedNext))
    .rejects.toThrow('gateway 503')
  f.session.append('turn/end', { turn: 4, reason: { kind: 'error', error: { message: 'gateway 503', code: 'UNKNOWN' } } })
  f.session.append('turn/start', { turn: 5 })
  expect(f.gateway.beforeClaim(f.agent, 5, 1, f.work())).toBe('park')
  f.nextStep.push(createUserMessage({ source: { kind: 'project-question-notice', decisionId: decision, version: 2 }, content: [] }))
  expect(f.gateway.beforeClaim(f.agent, 5, 1, f.work())).toBe('history')
  const enterNext = vi.fn().mockResolvedValue({ kind: 'enter', messages: [] })
  await f.ctx.waterfall('agent/pre-step', { agent: f.agent, turn: 5, step: 1, signal: activeSignal } as never, enterNext)
  expect(f.enterProjectReply).toHaveBeenCalledTimes(4)
  // After entering a non-rejected step, eligible is consumed and a new turn stays parked until reconciled.
  f.session.append('turn/end', { turn: 5, reason: { kind: 'error', error: { message: 'llm 503', code: 'UNKNOWN' } } })
  f.session.append('turn/start', { turn: 6 })
  expect(f.gateway.beforeClaim(f.agent, 6, 1, f.work())).toBe('park')
  expect(f.confirm).toHaveBeenCalledTimes(2)
})

it('reconciles a stopped answer only after a new admitted project message requests resumption', async () => {
  const f = await fixture()
  const id = await f.open()
  const row = received(id)
  f.setPending([row])
  await vi.waitFor(() => { expect(f.steer).toHaveBeenCalledOnce() })
  const receipt = f.session.snapshotEvents().find(event => event.type === 'user/message')!
  f.session.append('turn/start', { turn: 1 })
  expect(f.gateway.beforeClaim(f.agent, 1, 1, f.work())).toBe('history')
  f.session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  const adopted = { ...row, state: 'adopted', adoptedEventSeq: receipt.seq }
  f.readCommitted.mockResolvedValue(receipt)
  f.setPending([adopted])
  await vi.waitFor(() => { expect(f.resolveAgent).toHaveBeenCalledTimes(2) })
  expect(f.readCommitted).not.toHaveBeenCalled()
  expect(f.steer).toHaveBeenCalledOnce()
  f.nextStep.push(createUserMessage({ source: { kind: 'project-question-notice', decisionId: id, version: row.version }, content: [] }))
  expect(f.gateway.beforeClaim(f.agent, 2, 1, f.work())).toBe('park')
  expect(f.nextStep).toEqual([])
  const source = { ...row.reply.source, kind: 'user' as const }
  const message = createUserMessage({ source, content: [{ type: 'text', text: 'Please continue' }] })
  f.nextTurn.push(message)
  f.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
  f.session.append('turn/start', { turn: 2 })
  expect(f.gateway.beforeClaim(f.agent, 2, 1, f.work())).toBe('park')
  f.session.append('turn/end', { turn: 2, reason: { kind: 'blocked' } })
  f.ctx.emit('agent/status', { agent: f.agent, status: 'idle' } as never)
  await vi.waitFor(() => { expect(f.steer).toHaveBeenCalledTimes(2) })
  f.session.append('turn/start', { turn: 3 })
  expect(f.gateway.beforeClaim(f.agent, 3, 1, f.work())).toBe('history')
  expect(f.nextTurn).toEqual([message])
  expect(f.session.snapshotEvents().filter(event => event.type === 'user/message')).toEqual([receipt])
  expect(f.confirm).toHaveBeenCalledTimes(2)
})
