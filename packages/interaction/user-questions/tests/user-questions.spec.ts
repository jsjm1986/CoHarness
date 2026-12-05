import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentCarrier, agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import UserQuestionService, {
  TIMED_WAIT_PARAMETER,
  UserQuestionError,
  type AskUserQuestionAnswer,
  type AskUserQuestionRequest,
  type ProjectDecisionId,
} from '@deepseek-ai/dsh-user-questions'
import { createAssistantMessage, createToolResultMessage, createUserMessage, freezeMessage, ToolCallId, type ToolSchema, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ExecutionInputId, ExecutionScopeId } from '@deepseek-ai/dsh-execution-authority'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import ToolRuntime, { type ToolExecution, type ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SessionStore, { Session, SessionId, TOOL_OUTCOME_UNKNOWN } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'

interface QuestionAnswerer {
  ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer>
}

function registerAnswerer(ctx: Context, answerer: QuestionAnswerer): () => void {
  return ctx.on('user-questions/request', request => answerer.ask(request))
}

function provider(answer = 'approved'): QuestionAnswerer & { seen: AskUserQuestionRequest[] } {
  const seen: AskUserQuestionRequest[] = []
  return {
    seen,
    async ask(request) {
      seen.push(request)
      return {
        answers: request.questions.map(question => ({ id: question.id, selected: [answer] })),
      }
    },
  }
}

function stubAgent(id: string, delegationDepth = 0): Agent {
  const agentId = id as Agent['id']
  return {
    id: agentId,
    session: { id: agentId, header: { delegationDepth } },
  } as unknown as Agent
}

describe('UserQuestionService', () => {
  it('delegates ask requests to the registered provider', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const p = provider('yes')
    registerAnswerer(ctx, p)
    const questions = [{ id: 'confirm', question: 'Proceed?', options: [{ label: 'yes' }] }]

    const result = await ctx.userQuestions.ask({ questions })

    expect(result).toEqual({ answers: [{ id: 'confirm', selected: ['yes'] }] })
    expect(p.seen).toHaveLength(1)
    expect(p.seen[0]?.questions).toBe(questions)
    expect(p.seen[0]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('rejects ask requests when no provider is registered', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)

    await expect(ctx.userQuestions.ask({ questions: [{ id: 'confirm', question: 'Proceed?' }] }))
      .rejects.toMatchObject({ name: 'UserQuestionError', code: 'NO_PROVIDER' })
  })

  it('registers providers with HMR-safe disposal', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const p = provider()
    const dispose = registerAnswerer(ctx, p)

    dispose()
    dispose()

    await expect(ctx.userQuestions.ask({ questions: [{ id: 'confirm', question: 'Proceed?' }] }))
      .rejects.toMatchObject({ code: 'NO_PROVIDER' })
  })

  it('delegates through composed answerers', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const delegated = vi.fn()
    ctx.on('user-questions/request', (_request, next) => {
      delegated()
      return next()
    })
    const p = provider('second')
    registerAnswerer(ctx, p)

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?', options: [{ label: 'second' }] }],
    })).resolves.toEqual({ answers: [{ id: 'confirm', selected: ['second'] }] })
    expect(delegated).toHaveBeenCalledOnce()
  })

  it('fails before reaching the provider when the signal is already aborted', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [{ id: 'confirm', selected: ['too late'] }] })) }
    registerAnswerer(ctx, p)
    const controller = new AbortController()
    controller.abort()

    await expect(ctx.userQuestions.ask({ questions: [{ id: 'confirm', question: 'Proceed?' }], signal: controller.signal }))
      .rejects.toMatchObject({ code: 'ASK_ABORTED' })
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('normalizes an in-flight signal cancellation to ASK_ABORTED', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const pending = Promise.withResolvers<never>()
    const entered = Promise.withResolvers<undefined>()
    registerAnswerer(ctx, { ask: () => { entered.resolve(undefined); return pending.promise } })
    const controller = new AbortController()
    const abortReason = new DOMException('This operation was aborted', 'AbortError')

    const answer = ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
      signal: controller.signal,
    })
    await entered.promise
    controller.abort(abortReason)
    pending.reject(abortReason)

    await expect(answer).rejects.toMatchObject({
      name: 'UserQuestionError',
      code: 'ASK_ABORTED',
      cause: abortReason,
    })
  })

  it('preserves a domain rejection when its provider also aborts the signal', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const controller = new AbortController()
    const cancelled = new UserQuestionError('the user cancelled ask_user_question', 'ASK_CANCELLED')
    registerAnswerer(ctx, {
      ask: () => {
        controller.abort()
        return Promise.reject(cancelled)
      },
    })

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
      signal: controller.signal,
    })).rejects.toBe(cancelled)
  })

  it('restores a transported provider rejection to UserQuestionError', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const transported = Object.assign(new Error('the user cancelled ask_user_question'), {
      name: 'UserQuestionError',
      code: 'ASK_CANCELLED',
    })
    registerAnswerer(ctx, { ask: () => Promise.reject(transported) })

    const rejection = await ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
    }).then(
      () => undefined,
      (error: unknown) => error,
    )

    expect(rejection).toBeInstanceOf(UserQuestionError)
    expect(rejection).toMatchObject({
      name: 'UserQuestionError',
      code: 'ASK_CANCELLED',
      cause: transported,
    })
  })

  it.each([
    ['an ordinary Error', new Error('provider failed')],
    ['a namesake Error without a string code', Object.assign(new Error('provider failed'), {
      name: 'UserQuestionError',
    })],
    ['a non-Error rejection', { name: 'UserQuestionError', code: 'ASK_CANCELLED' }],
  ])('preserves %s from the provider', async (_label, rejection) => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    registerAnswerer(ctx, { ask: vi.fn().mockRejectedValue(rejection) })

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
    })).rejects.toBe(rejection)
  })

  it('rejects empty question batches before reaching the provider', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [] })) }
    registerAnswerer(ctx, p)

    await expect(ctx.userQuestions.ask({ questions: [] }))
      .rejects.toMatchObject({ name: 'UserQuestionError', code: 'EMPTY_QUESTIONS' })
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('rejects a live runtime-owned agent before reaching the provider', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [] })) }
    registerAnswerer(ctx, p)
    const root = stubAgent('root', 0)
    const child = stubAgent('child', 0)
    ctx.agents.enter(root, undefined)
    ctx.agents.enter(child, root)

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
      agent: child,
    })).rejects.toMatchObject({
      name: 'UserQuestionError',
      code: 'DELEGATED_CALLER',
      message: "human interaction is unavailable while the calling agent is owned by another live agent; include the unresolved question or decision in the child agent's final result",
    })
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('reaches the provider for a lineage-bearing session resumed as a runtime root', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const p = provider('yes')
    registerAnswerer(ctx, p)
    const agent = stubAgent('resumed-root', 1)
    ctx.agents.enter(agent, undefined)

    const result = await ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?', options: [{ label: 'yes' }] }],
      agent,
    })

    expect(result).toEqual({ answers: [{ id: 'confirm', selected: ['yes'] }] })
  })

  it('rejects a supplied agent when no live registry can attest it', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [] })) }
    registerAnswerer(ctx, p)

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
      agent: stubAgent('unattested'),
    })).rejects.toMatchObject({ name: 'UserQuestionError', code: 'CALLER_NOT_LIVE' })
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('rejects a stale agent object that reuses a live id', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [] })) }
    registerAnswerer(ctx, p)
    const live = stubAgent('same-id')
    ctx.agents.enter(live, undefined)

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
      agent: stubAgent('same-id'),
    })).rejects.toMatchObject({ name: 'UserQuestionError', code: 'CALLER_NOT_LIVE' })
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('restores a transported UserQuestionError to the public error class', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const transported = Object.assign(new Error('the user cancelled ask_user_question'), {
      name: 'UserQuestionError',
      code: 'ASK_CANCELLED',
    })
    registerAnswerer(ctx, { ask: () => Promise.reject(transported) })

    const failure = await ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
    }).then(() => undefined, (error: unknown) => error)

    expect(failure).toBeInstanceOf(UserQuestionError)
    expect(failure).toMatchObject({
      name: 'UserQuestionError', code: 'ASK_CANCELLED', cause: transported,
    })
  })

  it('preserves a provider rejection outside the UserQuestionError taxonomy', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const failure = new Error('provider failed')
    registerAnswerer(ctx, { ask: () => Promise.reject(failure) })

    await expect(ctx.userQuestions.ask({
      questions: [{ id: 'confirm', question: 'Proceed?' }],
    })).rejects.toBe(failure)
  })

  it('rejects an intent whose approve label names none of its own options', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [] })) }
    registerAnswerer(ctx, p)
    const question = { id: 'plan-review', question: 'Approve?', detail: '# Plan' }

    // A wrong label among offered options, and no options offered at all.
    for (const options of [[{ label: 'Approve' }], undefined]) {
      await expect(ctx.userQuestions.ask({
        questions: [{
          ...question,
          ...(options === undefined ? {} : { options }),
          intent: { kind: 'plan-review', approve: 'Ship it' },
        }],
      })).rejects.toMatchObject({ name: 'UserQuestionError', code: 'BAD_INTENT',
        message: 'question plan-review declares intent plan-review whose approve label "Ship it" names none of its options' })
    }
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('rejects a plan-review intent on a question carrying no plan to review', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const p = { ask: vi.fn(async () => ({ answers: [] })) }
    registerAnswerer(ctx, p)

    // Detail IS the plan for this intent, so a UI honouring it would ask the
    // user to approve something they cannot see.
    await expect(ctx.userQuestions.ask({
      questions: [{
        id: 'plan-review', question: 'Approve?',
        options: [{ label: 'Approve' }, { label: 'Keep planning' }],
        intent: { kind: 'plan-review', approve: 'Approve' },
      }],
    })).rejects.toMatchObject({ name: 'UserQuestionError', code: 'BAD_INTENT',
      message: 'question plan-review declares intent plan-review without the detail it reviews' })
    expect(p.ask).not.toHaveBeenCalled()
  })

  it('passes an intent through once its approve label names an offered option', async () => {
    const ctx = new Context()
    await ctx.plugin(UserQuestionService)
    const p = provider('Approve')
    registerAnswerer(ctx, p)
    const intent = { kind: 'plan-review', approve: 'Approve' } as const

    const result = await ctx.userQuestions.ask({
      questions: [
        { id: 'plain', question: 'Proceed?', options: [{ label: 'Approve' }] },
        {
          id: 'plan-review', question: 'Approve?', detail: '# Plan',
          options: [{ label: 'Approve' }, { label: 'Keep planning' }], intent,
        },
      ],
    })

    expect(result.answers).toEqual([
      { id: 'plain', selected: ['Approve'] },
      { id: 'plan-review', selected: ['Approve'] },
    ])
    expect(p.seen[0]?.questions[1]?.intent).toEqual(intent)
  })
})

/** Rejection as the Client runtime ships it across the wire: a plain Error carrying the typed name and code. */
function wireRejection(code: string): Error {
  const error = new Error(`client rejected with ${code}`) as Error & { code: string }
  error.name = 'UserQuestionError'
  error.code = code
  return error
}

interface LiveAgent extends Agent {
  steer: ReturnType<typeof vi.fn<(message: UserMessage) => void>>
  inject: ReturnType<typeof vi.fn<(message: UserMessage) => void>>
  queuedTurns: UserMessage[]
  queuedMessages: UserMessage[]
}

function liveAgent(id: string): LiveAgent {
  const queuedTurns: UserMessage[] = []
  const queuedMessages: UserMessage[] = []
  const steer = vi.fn<(message: UserMessage) => void>((message) => { queuedMessages.push(message) })
  const inject = vi.fn<(message: UserMessage) => void>()
  return Object.assign(stubAgent(id), {
    session: Session.create(SessionId(id)),
    inbox: { nextTurn: queuedTurns, nextStep: queuedMessages },
    steer,
    inject,
    queuedTurns,
    queuedMessages,
  })
}

async function timedContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(UserQuestionService)
  return ctx
}

const timedQuestions = [{ id: 'scope', question: 'Which scope?', options: [{ label: 'Tool only' }] }]
const timedCallId = ToolCallId('ask-timed')

function replyText(message: UserMessage): unknown {
  const block = message.content[0]
  if (block === undefined || block.type !== 'text') throw new Error('expected a text reply')
  return JSON.parse(block.text)
}

describe('askTimed', () => {
  it('keeps sibling waits independent and cancels the remaining wait when the service unloads', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const ctx = await timedContext()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const agent = liveAgent('timed-sibling-waits')
    ctx.agents.enter(agent, undefined)
    const service = ctx.userQuestions
    const laterCallId = ToolCallId('ask-later')
    const first = service.askTimed({ agent, questions: timedQuestions }, timedCallId, 1_000)
    const later = service.askTimed({ agent, questions: timedQuestions }, laterCallId, 2_000)
    const cancelled = expect(later).rejects.toMatchObject({ code: 'ASK_ABORTED' })

    await vi.advanceTimersByTimeAsync(1_000)
    await expect(first).resolves.toEqual({ pending: true, callId: timedCallId })
    const claim = service.attachWait(agent, laterCallId, new AbortController().signal)[Symbol.asyncIterator]()
    expect(await claim.next()).toEqual({ done: false, value: { remainingMs: 1_000 } })
    const end = claim.next()

    await ctx.fiber.dispose()

    await cancelled
    expect(await end).toEqual({ done: true, value: undefined })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('expires a forwarded request even when no Client ever responds or delegates', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const ctx = await timedContext()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const agent = liveAgent('timed-no-client')
    ctx.agents.enter(agent, undefined)
    const turn = new AbortController()
    let forwardedSignal: AbortSignal | undefined
    registerAnswerer(ctx, {
      ask: request => new Promise((_resolve, reject) => {
        forwardedSignal = request.signal
        request.signal?.addEventListener('abort', () => {
          const reason: unknown = request.signal?.reason
          reject(reason instanceof Error ? reason : new Error('user-questions spec: request aborted'))
        }, { once: true })
      }),
    })
    const result = ctx.userQuestions.askTimed(
      { agent, questions: timedQuestions, signal: turn.signal }, timedCallId, 5_000,
    )
    expect(forwardedSignal).not.toBe(turn.signal)
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(result).resolves.toEqual({ pending: true, callId: timedCallId })
    expect(forwardedSignal?.aborted).toBe(true)
    expect(turn.signal.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps a Client-claimed wait open and closes its stream when the answer settles', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const ctx = await timedContext()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const agent = liveAgent('timed-claimed')
    ctx.agents.enter(agent, undefined)
    const answer = Promise.withResolvers<AskUserQuestionAnswer>()
    registerAnswerer(ctx, { ask: () => answer.promise })
    let settled = false
    const result = ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 5_000)
      .finally(() => { settled = true })
    const stream = ctx.userQuestions.attachWait(agent, timedCallId, new AbortController().signal)[Symbol.asyncIterator]()
    expect(await stream.next()).toEqual({ done: false, value: { remainingMs: 5_000 } })
    const end = stream.next()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(settled).toBe(false)
    await expect(ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 5_000))
      .rejects.toMatchObject({ code: 'DUPLICATE_WAIT' })
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }
    answer.resolve(batch)
    await expect(result).resolves.toEqual(batch)
    expect(await end).toEqual({ done: true, value: undefined })
    expect(await ctx.userQuestions.attachWait(agent, timedCallId, new AbortController().signal)
      [Symbol.asyncIterator]().next()).toMatchObject({ done: true })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns the answer when a Client settles the request inside the window', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('timed-answered')
    ctx.agents.enter(agent, undefined)
    const seen: AskUserQuestionRequest[] = []
    registerAnswerer(ctx, {
      ask: async (request) => { seen.push(request); return { answers: [{ id: 'scope', selected: ['Tool only'] }] } },
    })
    const result = await ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 120_000)

    expect(result).toEqual({ answers: [{ id: 'scope', selected: ['Tool only'] }] })
    expect(seen[0]?.wait?.callId).toBe(timedCallId)
    expect(seen[0]?.wait?.timed).toBe(true)
    await ctx.fiber.dispose()
  })

  it('maps the Client deadline rejection to the pending result and rethrows any other code', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('timed-expired')
    ctx.agents.enter(agent, undefined)
    let code = 'ASK_TIMED_OUT'
    registerAnswerer(ctx, { ask: () => Promise.reject(wireRejection(code)) })

    await expect(ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 120_000))
      .resolves.toEqual({ pending: true, callId: timedCallId })
    code = 'ASK_CANCELLED'
    await expect(ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 120_000))
      .rejects.toMatchObject({ name: 'UserQuestionError', code: 'ASK_CANCELLED' })
    await ctx.fiber.dispose()
  })

  it('holds an unclaimed request until the deadline and then returns pending', async () => {
    vi.useFakeTimers()
    try {
      const ctx = await timedContext()
      const agent = liveAgent('timed-unclaimed')
      ctx.agents.enter(agent, undefined)
      let settled = false
      const result = ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 5_000)
        .finally(() => { settled = true })

      await vi.advanceTimersByTimeAsync(4_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await expect(result).resolves.toEqual({ pending: true, callId: timedCallId })
      await ctx.fiber.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts the hold with the turn signal', async () => {
    vi.useFakeTimers()
    try {
      const ctx = await timedContext()
      const agent = liveAgent('timed-aborted-hold')
      ctx.agents.enter(agent, undefined)
      const controller = new AbortController()
      const result = ctx.userQuestions.askTimed(
        { agent, questions: timedQuestions, signal: controller.signal }, timedCallId, 5_000,
      )
      const rejection = expect(result).rejects.toMatchObject({ code: 'ASK_ABORTED' })

      await vi.advanceTimersByTimeAsync(1_000)
      controller.abort()

      await rejection
      await ctx.fiber.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('rethrows a provider failure that is not a question error', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('timed-provider-crash')
    ctx.agents.enter(agent, undefined)
    registerAnswerer(ctx, { ask: () => Promise.reject(new TypeError('provider crashed')) })

    await expect(ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 120_000))
      .rejects.toThrow(TypeError)
    await ctx.fiber.dispose()
  })

  it('does not start the unclaimed hold when the turn ended while the request went unclaimed', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('timed-preaborted-hold')
    ctx.agents.enter(agent, undefined)
    const controller = new AbortController()
    registerAnswerer(ctx, {
      ask: () => {
        controller.abort(new Error('turn ended'))
        return Promise.reject(wireRejection('NO_PROVIDER'))
      },
    })

    await expect(ctx.userQuestions.askTimed(
      { agent, questions: timedQuestions, signal: controller.signal }, timedCallId, 5_000,
    )).rejects.toMatchObject({ name: 'UserQuestionError', code: 'ASK_ABORTED' })
    await ctx.fiber.dispose()
  })

  it('rejects non-positive waits before dispatching', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('timed-invalid')
    ctx.agents.enter(agent, undefined)
    const ask = vi.fn(async () => ({ answers: [] }))
    registerAnswerer(ctx, { ask })

    await expect(ctx.userQuestions.askTimed({ agent, questions: timedQuestions }, timedCallId, 0))
      .rejects.toMatchObject({ code: 'BAD_TIMEOUT' })
    expect(ask).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })
})

describe('registered project questions', () => {
  const decisionId = 'project-decision' as ProjectDecisionId
  const callId = ToolCallId('project-question')
  const scopeId = 'project-scope' as ExecutionScopeId
  const signal = new AbortController().signal
  const questions = [{ id: 'when', question: 'When?' }]

  async function fixture() {
    const ctx = await timedContext()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const agent = liveAgent('project-question-owner')
    ctx.agents.enter(agent, undefined)
    return { ctx, agent }
  }

  function recordQuestion(agent: Agent) {
    const { session } = agent
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('project-question/opened', { decisionId, callId, scopeId, questions })
  }

  function startContinuation(agent: Agent) {
    const { session } = agent
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const reply = session.append('user/message', createUserMessage({
      source: { kind: 'user-question-reply', callId, outcome: 'answered', projectDecision: { id: decisionId, version: 2 } },
      content: [{ type: 'text', text: 'Monday' }],
    }), { surfaceOp: 'append' })
    session.append('turn/start', { turn: 2 })
    session.append('project-question/continuation', { decisionId, version: 2, adoptedEventSeq: reply.seq, turn: 2 })
    session.append('step/start', { turn: 2, step: 1 })
  }

  function finishContinuation(agent: Agent) {
    agent.session.append('assistant/message', { turn: 2, step: 1, stream: [], message: createAssistantMessage({
      source: { provider: 'fixture', model: 'fixture' },
      content: [{ type: 'text', text: 'Work finished.' }],
    }) }, { surfaceOp: 'append' })
    agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  }

  function execution(name: string, agent?: Agent): ToolExecution {
    return { name, arguments: {}, callId, rootCallId: callId, token: Symbol(name) as ToolExecutionToken,
      signal, ...(agent === undefined ? {} : { agent }) }
  }

  it('validates the live owner and distinct questions before calling a managed provider', async () => {
    const { ctx, agent } = await fixture()
    const open = vi.fn(async () => decisionId)
    await expect(ctx.userQuestions.openProjectQuestion(undefined, callId, questions, signal))
      .rejects.toMatchObject({ code: 'CALLER_NOT_LIVE' })
    await expect(ctx.userQuestions.openProjectQuestion(agent, callId, questions, signal))
      .rejects.toMatchObject({ code: 'PROJECT_QUESTIONS_UNAVAILABLE' })
    ctx.provide('projectQuestionsGateway', { acceptNewQuestions: true, open, beforeClaim: () => undefined })
    await expect(ctx.userQuestions.openProjectQuestion(agent, callId, [], signal))
      .rejects.toMatchObject({ code: 'INVALID_QUESTIONS' })
    await expect(ctx.userQuestions.openProjectQuestion(agent, callId, [...questions, ...questions], signal))
      .rejects.toMatchObject({ code: 'INVALID_QUESTIONS' })
    expect(open).not.toHaveBeenCalled()
    await expect(ctx.userQuestions.openProjectQuestion(agent, callId, questions, signal))
      .resolves.toEqual({ pending: true, decisionId, callId })
    expect(open).toHaveBeenCalledExactlyOnceWith(agent, callId, questions, signal)
  })

  it('parks a pending inbox claim without a provider and delegates when its provider is mounted', async () => {
    const { ctx, agent } = await fixture()
    const claim = () => ctx.bail(agentCarrier(agent), 'agent/before-inbox-claim', { agent, turn: 2, step: 1, signal })
    expect(claim()).toBeUndefined()
    recordQuestion(agent)
    expect(claim()).toBe('park')

    const beforeClaim = vi.fn(() => 'history' as const)
    const dispose = ctx.provide('projectQuestionsGateway', { acceptNewQuestions: false, open: async () => decisionId, beforeClaim })
    expect(claim()).toBe('history')
    expect(beforeClaim).toHaveBeenCalledExactlyOnceWith(agent, 2, 1, ctx.userQuestions.projectWork(agent.session))
    dispose()
    startContinuation(agent)
    finishContinuation(agent)
    expect(claim()).toBeUndefined()
  })

  it('stops a PTC program only for its unfinished registered question', async () => {
    const { ctx, agent } = await fixture()
    const stop = (subCallId: ToolCallId) => ctx.bail(scopeTarget(ctx.tools, agent), 'tools/ptc-stop-program', { agent, subCallId })
    recordQuestion(agent)
    expect(stop(ToolCallId('unrelated'))).toBeUndefined()
    expect(stop(callId)).toBe('stop')
    startContinuation(agent)
    finishContinuation(agent)
    expect(stop(callId)).toBeUndefined()
  })

  it('prevents personal reply and countdown endpoints from serving a registered project question', async () => {
    const { ctx, agent } = await fixture()
    recordQuestion(agent)
    await expect(ctx.userQuestions.answer(agent, callId, { answers: [{ id: 'when', selected: ['Monday'] }] }, signal))
      .resolves.toBe(false)
    await expect(ctx.userQuestions.attachWait(agent, callId, signal)[Symbol.asyncIterator]().next())
      .resolves.toMatchObject({ done: true })
    expect(agent.steer).not.toHaveBeenCalled()
  })

  it('permits sibling questions in the opening step and ordinary tools in the dedicated continuation', async () => {
    const { ctx, agent } = await fixture()
    const guard = (name: string) => ctx.tools.checkGuards(execution(name, agent))
    const waits = { reason: 'This work is waiting for its project decision.' }
    recordQuestion(agent)
    await expect(ctx.tools.checkGuards(execution('fixture_effect'))).resolves.toBeUndefined()
    await expect(guard('ask_user_question')).resolves.toEqual(waits)
    ctx.provide('projectQuestionsGateway', { acceptNewQuestions: true, open: async () => decisionId, beforeClaim: () => undefined })
    await expect(guard('ask_user_question')).resolves.toBeUndefined()
    await expect(guard('fixture_effect')).resolves.toEqual(waits)
    agent.session.append('step/start', { turn: 1, step: 2 })
    await expect(guard('ask_user_question')).resolves.toEqual(waits)
    startContinuation(agent)
    await expect(guard('fixture_effect')).resolves.toBeUndefined()
    finishContinuation(agent)
    await expect(guard('fixture_effect')).resolves.toBeUndefined()
  })

  it('holds a work item needing review even if a new managed question could otherwise open', async () => {
    const { ctx, agent } = await fixture()
    ctx.provide('projectQuestionsGateway', { acceptNewQuestions: true, open: async () => decisionId, beforeClaim: () => undefined })
    recordQuestion(agent)
    agent.session.append('tool/result', { turn: 1, step: 1, error: { name: 'ToolFailure', code: TOOL_OUTCOME_UNKNOWN },
      message: createToolResultMessage({ callId: ToolCallId('sibling-effect'), isError: true, content: [] }),
    }, { surfaceOp: 'append' })
    await expect(ctx.tools.checkGuards(execution('ask_user_question', agent))).resolves.toEqual({
      reason: 'This work is waiting for its project decision.',
    })
  })

  it('lets other policies decide when the managed projection is unavailable', async () => {
    const { ctx, agent } = await fixture()
    const missing = vi.spyOn(ctx.sessionProjections, 'stateOf').mockReturnValueOnce(undefined)
    await expect(ctx.tools.checkGuards(execution('fixture_effect', agent))).resolves.toBeUndefined()
    expect(missing).toHaveBeenCalledExactlyOnceWith(agent.session, 'projectQuestionWork')
  })
})

describe('late replies', () => {
  /** The timed tool's schema as the request header records it: the wait parameter is what marks the calls that follow as timed. */
  const timedToolSchema: ToolSchema = {
    name: 'ask_user_question',
    description: 'Ask brief questions.',
    parameters: { type: 'object', properties: { questions: { type: 'array' }, [TIMED_WAIT_PARAMETER]: { type: 'integer' } } },
  }

  function askInLog(agent: Agent, callId: ToolCallId, tools: ToolSchema[] = [timedToolSchema]): void {
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('step/start', { turn: 1, step: 1 })
    agent.session.append('request/header', {
      header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, tools },
      reason: 'initial',
    })
    agent.session.append('tool/call', {
      turn: 1, step: 1, callId, name: 'ask_user_question',
      arguments: JSON.stringify({ questions: timedQuestions }),
    })
  }

  function continueInLog(agent: Agent, callId: ToolCallId): void {
    agent.session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId, content: [{ type: 'text', text: JSON.stringify({ pending: true, callId }) }], isError: false,
      }),
    }, { surfaceOp: 'append' })
  }

  async function continuedContext() {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SessionProjectionRegistry)
    const service = await ctx.plugin(UserQuestionService)
    const prepared = liveAgent('continued-authority')
    const agent = { ...prepared, session: ctx.sessions.create(prepared.id) }
    const detach = ctx.agents.register(agent)
    await detach
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    return { ctx, agent, detach, service }
  }

  const answerBatch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }

  it('refuses an already cancelled reply without starting attestation', async () => {
    const { ctx, agent } = await continuedContext()
    const stamp = vi.fn(async (_session: Session, message: UserMessage) => message)
    ctx.provide('executionAuthority', { stamp } as never)
    const controller = new AbortController()
    const reason = new Error('Reply was cancelled')
    controller.abort(reason)
    try {
      await expect(ctx.userQuestions.answer(agent, timedCallId, answerBatch, controller.signal)).rejects.toBe(reason)
      expect(stamp).not.toHaveBeenCalled()
      expect(agent.steer).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })

  it('refuses a retained reference after its service is unloaded', async () => {
    const { ctx, agent, service } = await continuedContext()
    const questions = ctx.userQuestions
    try {
      await service.dispose()
      await expect(questions.answer(agent, timedCallId, answerBatch, new AbortController().signal))
        .rejects.toMatchObject({ code: 'ASK_ABORTED' })
      expect(agent.steer).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })

  it('attests the actual queued reply before delivery', async () => {
    const { ctx, agent } = await continuedContext()
    const inputId = '00000000-0000-4000-8000-000000000001' as ExecutionInputId
    const stamp = vi.fn(async (session: Session, message: UserMessage) => {
      expect(session).toBe(agent.session)
      expect(agent.steer).not.toHaveBeenCalled()
      return freezeMessage({ ...message, source: { ...message.source, gatewayExecutionInput: inputId } })
    })
    ctx.provide('executionAuthority', { stamp } as never)
    try {
      expect(await ctx.userQuestions.answer(agent, timedCallId, answerBatch, new AbortController().signal)).toBe(true)
      expect(stamp).toHaveBeenCalledOnce()
      expect(agent.steer.mock.calls[0]?.[0].source).toMatchObject({ gatewayExecutionInput: inputId, kind: 'user-question-reply' })
    } finally { await ctx.fiber.dispose() }
  })

  it('releases a reply reservation when required attestation is unavailable', async () => {
    const { ctx, agent } = await continuedContext()
    const remove = ctx.provide('executionAuthorityRequired', true)
    try {
      await expect(ctx.userQuestions.answer(agent, timedCallId, answerBatch, new AbortController().signal))
        .rejects.toThrow('Managed execution requires its authorization provider.')
      expect(agent.steer).not.toHaveBeenCalled()
      expect(ctx.bail(agentCarrier(agent), 'agent/idle-release-check', { agent })).toBeUndefined()
      remove()
      expect(await ctx.userQuestions.answer(agent, timedCallId, answerBatch, new AbortController().signal)).toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('reserves one answer and prevents idle release while its attestation is pending', async () => {
    const { ctx, agent } = await continuedContext()
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    const stamp = vi.fn(async (_session: Session, message: UserMessage) => {
      entered.resolve(undefined)
      await proceed.promise
      return message
    })
    ctx.provide('executionAuthority', { stamp } as never)
    const first = ctx.userQuestions.answer(agent, timedCallId, answerBatch, new AbortController().signal)
    try {
      await entered.promise
      expect(ctx.bail(agentCarrier(agent), 'agent/idle-release-check', { agent })).toBe('busy')
      await expect(ctx.userQuestions.answer(agent, timedCallId, answerBatch, new AbortController().signal))
        .rejects.toMatchObject({ code: 'REPLY_QUEUED' })
      expect(stamp).toHaveBeenCalledOnce()
      proceed.resolve(undefined)
      expect(await first).toBe(true)
      const message = agent.steer.mock.calls[0]![0]
      agent.session.append('user/message', message, { surfaceOp: 'append' })
      expect(ctx.bail(agentCarrier(agent), 'agent/idle-release-check', { agent })).toBeUndefined()
    } finally {
      proceed.resolve(undefined)
      await Promise.allSettled([first])
      await ctx.fiber.dispose()
    }
  })

  it('preserves another reply queued while the current reply is being attested', async () => {
    const { ctx, agent } = await continuedContext()
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    ctx.provide('executionAuthority', { async stamp(_session: Session, message: UserMessage) {
      entered.resolve(undefined)
      await proceed.promise
      return message
    } } as never)
    const operation = ctx.userQuestions.answer(agent, timedCallId, answerBatch, new AbortController().signal)
    const outcome = operation.then(value => ({ value }), (error: unknown) => ({ error }))
    try {
      await entered.promise
      const other = createUserMessage({ source: { kind: 'user-question-reply', callId: timedCallId, outcome: 'answered' }, content: [] })
      agent.queuedMessages.push(other)
      proceed.resolve(undefined)
      expect(await outcome).toMatchObject({ error: { code: 'REPLY_QUEUED' } })
      expect(agent.queuedMessages).toEqual([other])
      expect(agent.steer).not.toHaveBeenCalled()
    } finally {
      proceed.resolve(undefined)
      await outcome
      await ctx.fiber.dispose()
    }
  })

  it.each(['cancelled', 'authority-replaced', 'agent-removed', 'service-unloaded', 'question-settled', 'question-replaced'] as const)(
    'does not deliver a reply when %s during attestation', async (change) => {
      const { ctx, agent, detach, service } = await continuedContext()
      const entered = Promise.withResolvers<undefined>()
      const proceed = Promise.withResolvers<undefined>()
      const authority = { async stamp(_session: Session, message: UserMessage) {
        entered.resolve(undefined)
        await proceed.promise
        return message
      } }
      const remove = ctx.provide('executionAuthority', authority as never)
      const controller = new AbortController()
      const cancelled = new Error('Reply submission cancelled')
      const reply = ctx.userQuestions.answer(agent, timedCallId, answerBatch, controller.signal)
      const outcome = reply.then(value => ({ value }), (error: unknown) => ({ error }))
      try {
        await entered.promise
        if (change === 'cancelled') controller.abort(cancelled)
        else if (change === 'authority-replaced') { remove(); ctx.provide('executionAuthority', { ...authority } as never) }
        else if (change === 'agent-removed') await detach()
        else if (change === 'service-unloaded') await service.dispose()
        else if (change === 'question-settled') agent.session.append('user/message', createUserMessage({
          source: { kind: 'user-question-reply', callId: timedCallId, outcome: 'answered' }, content: [],
        }), { surfaceOp: 'append' })
        else { askInLog(agent, timedCallId); continueInLog(agent, timedCallId) }
        proceed.resolve(undefined)
        const settled = await outcome
        if (change === 'question-settled' || change === 'question-replaced') expect(settled).toEqual({ value: false })
        else if (change === 'cancelled') expect(settled).toEqual({ error: cancelled })
        else expect(settled).toMatchObject({ error: { code: change === 'agent-removed' ? 'CALLER_NOT_LIVE'
          : change === 'service-unloaded' ? 'ASK_ABORTED' : 'AUTHORITY_CHANGED' } })
        expect(agent.steer).not.toHaveBeenCalled()
      } finally {
        proceed.resolve(undefined)
        await outcome
        await ctx.fiber.dispose()
      }
    })

  it('keeps a replacement Agent reply reserved when an old attestation finishes', async () => {
    const { ctx, agent, detach } = await continuedContext()
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    const stamp = vi.fn(async (_session: Session, message: UserMessage) => message)
      .mockImplementationOnce(async (_session, message) => {
        entered.resolve(undefined)
        await proceed.promise
        return message
      })
    ctx.provide('executionAuthority', { stamp } as never)
    const old = ctx.userQuestions.answer(agent, timedCallId, answerBatch, new AbortController().signal)
    const oldOutcome = old.then(value => ({ value }), (error: unknown) => ({ error }))
    try {
      await entered.promise
      await detach()
      const replacement = { ...agent, steer: vi.fn() }
      await ctx.agents.register(replacement)
      expect(await ctx.userQuestions.answer(replacement, timedCallId, answerBatch, new AbortController().signal)).toBe(true)
      proceed.resolve(undefined)
      expect(await oldOutcome).toMatchObject({ error: { code: 'CALLER_NOT_LIVE' } })
      await expect(ctx.userQuestions.answer(replacement, timedCallId, answerBatch, new AbortController().signal))
        .rejects.toMatchObject({ code: 'REPLY_QUEUED' })
      expect(replacement.steer).toHaveBeenCalledOnce()
      expect(agent.steer).not.toHaveBeenCalled()
    } finally {
      proceed.resolve(undefined)
      await oldOutcome
      await ctx.fiber.dispose()
    }
  })

  it('steers an answer into a continued question and closes it once the reply enters the inbox', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-answer')
    ctx.agents.enter(agent, undefined)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }

    expect(await ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).toBe(true)

    expect(agent.steer).toHaveBeenCalledOnce()
    const steered = agent.steer.mock.calls[0]![0]
    expect(steered.source).toEqual({ kind: 'user-question-reply', callId: timedCallId, outcome: 'answered' })
    expect(replyText(steered)).toEqual({
      kind: 'answer_to_pending_question', tool: 'ask_user_question', callId: timedCallId,
      questions: timedQuestions, answers: batch.answers,
    })
    agent.session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [steered] })
    agent.session.append('user/message', steered, { surfaceOp: 'append' })
    expect(await ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).toBe(false)
    await ctx.fiber.dispose()
  })

  it('accepts steers for different continued batches while both await the next step', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-out-of-order')
    const secondCallId = ToolCallId('another-timed-batch')
    ctx.agents.enter(agent, undefined)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    agent.session.append('tool/call', {
      turn: 1, step: 1, callId: secondCallId, name: 'ask_user_question',
      arguments: JSON.stringify({ questions: timedQuestions }),
    })
    continueInLog(agent, secondCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }

    expect(await ctx.userQuestions.answer(agent, secondCallId, batch, new AbortController().signal)).toBe(true)
    expect(await ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).toBe(true)
    expect(agent.queuedMessages.map(message => message.source)).toEqual([
      { kind: 'user-question-reply', callId: secondCallId, outcome: 'answered' },
      { kind: 'user-question-reply', callId: timedCallId, outcome: 'answered' },
    ])
    expect(agent.queuedTurns).toEqual([])
    await ctx.fiber.dispose()
  })

  it('accepts one queued reply and permits retry when it is discarded', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-duplicate')
    ctx.agents.enter(agent, undefined)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }

    expect(await ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).toBe(true)
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).rejects
      .toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))
    expect(agent.steer).toHaveBeenCalledTimes(1)

    const first = agent.steer.mock.calls[0]![0]
    agent.queuedMessages.shift()
    agentEvents(ctx, agent).emit('agent/inbox/discarded', { message: first })
    expect(await ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).toBe(true)
    expect(agent.steer).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })

  it('refuses a reply already present in the durable inbox', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-inbox')
    ctx.agents.enter(agent, undefined)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }
    const reply = createUserMessage({
      source: { kind: 'user-question-reply', callId: timedCallId, outcome: 'answered' },
      content: [{ type: 'text', text: 'queued reply' }],
    })
    agent.queuedMessages.push(reply)

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).rejects
      .toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))
    agent.queuedMessages.shift()
    agent.queuedTurns.push(reply)
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).rejects
      .toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))
    expect(agent.steer).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('reserves a restored inbox reply while it is claimed for admission', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-restored-claim')
    ctx.agents.enter(agent, undefined)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }
    const reply = createUserMessage({
      source: { kind: 'user-question-reply', callId: timedCallId, outcome: 'answered' },
      content: [{ type: 'text', text: 'restored reply' }],
    })
    agent.queuedMessages.push(reply)
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).rejects
      .toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))

    agent.queuedMessages.shift()
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: reply, turn: 1 })
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).rejects
      .toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))

    // An unexpected second claim for the same call must not replace the first reservation.
    const otherReply = createUserMessage({
      source: { kind: 'user-question-reply', callId: timedCallId, outcome: 'answered' },
      content: [{ type: 'text', text: 'another restored reply' }],
    })
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: otherReply, turn: 2 })

    const ended = agent.session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    ctx.emit('session/event', agent.session, ended)
    expect(await ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).toBe(true)
    await ctx.fiber.dispose()
  })

  it('keeps the reservation through unrelated inbox and Session events', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-unrelated')
    ctx.agents.enter(agent, undefined)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }
    const other = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'other' }] })
    const otherReply = createUserMessage({
      source: { kind: 'user-question-reply', callId: ToolCallId('other-call'), outcome: 'answered' },
      content: [{ type: 'text', text: 'other reply' }],
    })
    const events = agentEvents(ctx, agent)
    const otherSession = Session.create(SessionId('other-session'))
    const otherEnd = otherSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    ctx.emit('session/event', otherSession, otherEnd)
    events.emit('agent/inbox/claimed', { message: otherReply, turn: 1 })

    expect(await ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).toBe(true)
    events.emit('agent/inbox/claimed', { message: other, turn: 1 })
    events.emit('agent/inbox/claimed', { message: otherReply, turn: 1 })
    events.emit('agent/inbox/discarded', { message: other })
    events.emit('agent/inbox/discarded', { message: otherReply })
    for (const message of [other, otherReply]) {
      const event = agent.session.append('user/message', message, { surfaceOp: 'append' })
      ctx.emit('session/event', agent.session, event)
    }
    const stepEnd = agent.session.append('step/end', { turn: 1, step: 1 })
    ctx.emit('session/event', agent.session, stepEnd)
    const turnEnd = agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    ctx.emit('session/event', agent.session, turnEnd)

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).rejects
      .toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))
    expect(agent.steer).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })

  it('permits retry when a claimed reply ends without admission', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-claimed')
    ctx.agents.enter(agent, undefined)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }

    expect(await ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).toBe(true)
    const first = agent.steer.mock.calls[0]![0]
    agent.queuedMessages.shift()
    agentEvents(ctx, agent).emit('agent/inbox/claimed', { message: first, turn: 1 })
    await expect(ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).rejects
      .toThrow(expect.objectContaining({ code: 'REPLY_QUEUED' }))

    const ended = agent.session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    ctx.emit('session/event', agent.session, ended)
    expect(await ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).toBe(true)
    expect(agent.steer).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })

  it('permits retry when steering a reply throws before it is queued', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-steer-error')
    ctx.agents.enter(agent, undefined)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)
    const batch = { answers: [{ id: 'scope', selected: ['Tool only'] }] }
    agent.steer.mockImplementationOnce(() => { throw new Error('steer failed') })

    await expect(ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).rejects.toThrow('steer failed')
    expect(await ctx.userQuestions.answer(agent, timedCallId, batch, new AbortController().signal)).toBe(true)
    expect(agent.steer).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })

  it('answers nothing when the composition carries no Session projections', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const agent = liveAgent('late-no-projections')
    ctx.agents.enter(agent, undefined)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)

    expect(await ctx.userQuestions.answer(agent, timedCallId, { answers: [] }, new AbortController().signal)).toBe(false)
    expect(agent.steer).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('refuses an open question and an unknown call', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-open')
    ctx.agents.enter(agent, undefined)
    askInLog(agent, timedCallId)

    expect(await ctx.userQuestions.answer(agent, timedCallId, { answers: [] }, new AbortController().signal)).toBe(false)
    expect(await ctx.userQuestions.answer(agent, ToolCallId('never-asked'), { answers: [] }, new AbortController().signal)).toBe(false)
    expect(agent.steer).not.toHaveBeenCalled()
    expect(agent.inject).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('refuses a batch that does not name each question of the call exactly once', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('late-malformed')
    ctx.agents.enter(agent, undefined)
    askInLog(agent, timedCallId)
    continueInLog(agent, timedCallId)

    for (const answers of [
      [],
      [{ id: 'other', selected: ['Tool only'] }],
      [{ id: 'scope', selected: ['Tool only'] }, { id: 'scope', selected: [] }],
      [{ id: 'scope', selected: ['Tool only'] }, { id: 'other', selected: [] }],
    ]) {
      await expect(ctx.userQuestions.answer(agent, timedCallId, { answers }, new AbortController().signal)).rejects
        .toThrow(expect.objectContaining({ name: 'UserQuestionError', code: 'BAD_ANSWER' }))
    }
    expect(agent.steer).not.toHaveBeenCalled()
    // The question stays continued and takes a well-formed batch afterwards.
    expect(await ctx.userQuestions.answer(agent, timedCallId, { answers: [{ id: 'scope', selected: [] }] }, new AbortController().signal)).toBe(true)
    await ctx.fiber.dispose()
  })

  it('never lists a call the blocking legacy tool made, even one the process never finished', async () => {
    const ctx = await timedContext()
    const agent = liveAgent('legacy-interrupted')
    ctx.agents.enter(agent, undefined)
    const legacySchema: ToolSchema = { ...timedToolSchema, parameters: { type: 'object', properties: { questions: { type: 'array' } } } }
    askInLog(agent, timedCallId, [legacySchema])
    agent.session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId: timedCallId, content: [{ type: 'text', text: 'The tool call was interrupted after it was recorded.' }], isError: true,
      }),
      error: { name: 'SessionFormatError', code: TOOL_OUTCOME_UNKNOWN },
    }, { surfaceOp: 'append' })

    expect(ctx.sessionProjections.stateOf(agent.session, 'userQuestions')?.questions).toEqual({ active: [], settled: [] })
    expect(await ctx.userQuestions.answer(agent, timedCallId, { answers: [{ id: 'scope', selected: [] }] }, new AbortController().signal)).toBe(false)
    expect(agent.steer).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })
})

describe('fixed approval presentation', () => {
  const question = { id: 'access', question: 'Allow access?', detail: 'Scope of access',
    options: [{ label: 'Task' }, { label: 'Deny' }, { label: 'Always' }],
    intent: { kind: 'approval' as const, approve: 'Task', reject: 'Deny', always: 'Always' } }
  it.each([true, false])('preserves fixed choices with persistent action offered=%s', async (persistent) => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(UserQuestionService)
    const selected = persistent ? 'Always' : 'Task'
    const p = provider(selected)
    registerAnswerer(ctx, p)
    const item = persistent ? question : { ...question, options: question.options.slice(0, 2),
      intent: { kind: 'approval' as const, approve: 'Task', reject: 'Deny' } }
    expect(await ctx.userQuestions.ask({ questions: [item] })).toEqual({ answers: [{ id: 'access', selected: [selected] }] })
    expect(p.seen[0]?.questions[0]?.intent).toEqual(item.intent)
  })
  it.each([
    ['unoffered', 'question access declares intent approval whose action label "Unknown" names none of its options'],
    ['duplicate', 'approval question access requires distinct action labels; received ["Task","Deny","Task"]'],
    ['extra', 'approval question access requires 3 options matching its actions; received 4'],
    ['multiple', 'approval presentation requires one question; received 2'],
    ['multiselect', 'approval question access does not support multiSelect'],
    ['timed', 'approval question access requires a blocking request without wait'],
    ['detail', 'question access declares intent approval without the scope detail it requires'],
  ])('rejects %s approval actions before display', async (kind, message) => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(UserQuestionService)
    const p = provider()
    registerAnswerer(ctx, p)
    const item = structuredClone(question)
    if (kind === 'unoffered') item.intent.approve = 'Unknown'
    if (kind === 'duplicate') item.intent.always = 'Task'
    if (kind === 'extra') item.options.push({ label: 'Something else' })
    const { detail: _detail, ...withoutDetail } = item
    const questions = kind === 'multiple' ? [item, { ...item, id: 'other' }]
      : kind === 'detail' ? [withoutDetail] : [{ ...item, multiSelect: kind === 'multiselect' }]
    await expect(ctx.userQuestions.ask({ questions,
      ...(kind === 'timed' ? { wait: { callId: ToolCallId('call') } } : {}),
    })).rejects.toMatchObject({ code: 'BAD_INTENT', message })
    expect(p.seen).toEqual([])
  })
})
