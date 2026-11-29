/**
 * Service Definition for the user-questions capability seam (`ctx.userQuestions`): a UI-backed service for
 * pausing an agent tool call until the human answers a question. The model-
 * facing tool lives in `@deepseek-ai/dsh-tool-ask-user`; UI packages compose
 * answerers on the Agent-scoped Cordis waterfall.
 *
 * @module @deepseek-ai/dsh-user-questions
 */

import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { createUserMessage, HarnessError, type MessageId, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-projection'
import z from '@deepseek-ai/schemastery'
import { userQuestionProjectionDefinition } from './projection.ts'
import { TimedQuestionWait } from './timed-wait.ts'
import { projectQuestionProjection, type ProjectQuestionWork } from './project.ts'
import type {} from '@deepseek-ai/dsh-tool-executor-ptc'
export type { ProjectQuestionWork } from './project.ts'
export type { ProjectDecisionId } from './types.ts'
import { executionAuthorityOf, sameExecutionAuthority } from '@deepseek-ai/dsh-execution-authority'

/** Managed project provider for recording a business question and scheduling its continuation. */
export interface ProjectQuestionsGateway {
  readonly acceptNewQuestions: boolean
  /**
   * Commit the question to its original project conversation.
   * @param agent - exact live root.
   * @param callId - original tool call.
   * @param questions - complete normalized batch.
   * @param signal - cancellation of the tool.
   * @returns the registered project decision identity.
   */
  open(agent: Agent, callId: ToolCallId, questions: readonly AskUserQuestionItem[], signal: AbortSignal): Promise<ProjectDecisionId>
  /**
   * Determine which source of input may enter the proposed step.
   * @param agent - exact live root.
   * @param turn - proposed turn.
   * @param step - proposed step.
   * @param work - original root's current durable questions.
   * @returns a parked claim, a step driven by existing history, or ordinary inbox admission.
   */
  beforeClaim(agent: Agent, turn: number, step: number, work: ReadonlyMap<ProjectDecisionId, ProjectQuestionWork>): 'park' | 'history' | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    userQuestions: UserQuestionService
    /** Storage-backed business questions available in a standard managed project. */
    projectQuestionsGateway: ProjectQuestionsGateway
  }
}

import type {
  AskUserQuestionAnswer, AskUserQuestionItem, AskUserQuestionRequestEvent, PendingUserQuestion, ProjectDecisionId,
} from './types.ts'

export type {
  AskUserQuestionAnswer, AskUserQuestionAnswerItem, AskUserQuestionIntent, AskUserQuestionItem,
  AskUserQuestionOption, PendingUserQuestion, SettledUserQuestion, UserQuestionProjectionView,
  UserQuestionState,
} from './types.ts'
export { isTimedAskUserQuestionSchema, TIMED_WAIT_PARAMETER } from './projection.ts'

/** Request for a human answer. */
export interface AskUserQuestionRequest extends AskUserQuestionRequestEvent {}

/** Timed ask result returned when the foreground answer window closes. */
export type TimedUserQuestionResult = AskUserQuestionAnswer | { pending: true; callId: ToolCallId }

/** Stable error taxonomy for user-questions failures. */
export class UserQuestionError extends HarnessError {
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'UserQuestionError'
  }
}

function abortedQuestion(cause?: unknown): UserQuestionError {
  return new UserQuestionError(
    'ask_user_question was aborted before the user answered',
    'ASK_ABORTED',
    cause === undefined ? undefined : { cause },
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function restoreUserQuestionError(reason: unknown): unknown {
  if (reason instanceof UserQuestionError) return reason
  if (isRecord(reason)
    && reason.name === 'UserQuestionError'
    && typeof reason.message === 'string'
    && typeof reason.code === 'string') {
    return new UserQuestionError(reason.message, reason.code, { cause: reason })
  }
  return reason
}

type QueuedReply = { messageId: MessageId; owner: Agent; claimedTurn?: number }

/** One accepted foreground question and its logical settlement, independent of a late answerer. */
interface ForegroundQuestion {
  readonly agent: Agent | undefined
  readonly controller: AbortController
  readonly done: Promise<void>
}

/** `ctx.userQuestions`: validation plus the scoped answerer waterfall. */
export class UserQuestionService extends TypertRemoteService {
  static Config = z.object({})
  private readonly waits = new Map<Agent, Map<ToolCallId, TimedQuestionWait>>()
  private readonly queuedReplies = new WeakMap<Session, Map<ToolCallId, QueuedReply>>()
  private readonly foreground = new Set<ForegroundQuestion>()
  private readonly projectMaps = new WeakMap<readonly ProjectQuestionWork[], ReadonlyMap<ProjectDecisionId, ProjectQuestionWork>>()
  private disposed = false

  constructor(ctx: Context) {
    super(ctx, 'userQuestions')
    ctx.on('tools/ptc-stop-program', ({ agent, subCallId }) => {
      for (const question of this.projectWork(agent.session).values()) {
        if (question.callId === subCallId && !question.complete) return 'stop'
      }
    }, { global: true })
    ctx.on('agent/before-inbox-claim', ({ agent, turn, step }) => {
      const work = this.projectWork(agent.session)
      if (work.size === 0) return
      const gateway = this.ctx.get('projectQuestionsGateway')
      if (gateway !== undefined) return gateway.beforeClaim(agent, turn, step, work)
      if ([...work.values()].some(decision => !decision.complete)) return 'park'
    }, { global: true })
    ctx.inject(['sessionProjections'], (projectionCtx) => {
      projectionCtx.sessionProjections.register(userQuestionProjectionDefinition)
      projectionCtx.sessionProjections.register(projectQuestionProjection)
    })
    ctx.inject(['tools', 'sessionProjections'], (scope) => {
      scope.tools.guard((exec) => {
        if (exec.agent === undefined) return
        const state = scope.sessionProjections.stateOf(exec.agent.session, 'projectQuestionWork')
        if (state === undefined) return
        const acceptNewQuestions = scope.get('projectQuestionsGateway')?.acceptNewQuestions === true
        for (const question of state.decisions) {
          if (question.complete || !question.needsReview && question.continuedTurn !== null
            && question.continuedTurn === state.turn) continue
          if (!question.needsReview && exec.name === 'ask_user_question' && acceptNewQuestions
            && question.openingTurn === state.turn && question.openingStep === state.step) continue
          return 'This work is waiting for its project decision.'
        }
      })
    })
    ctx.effect(() => async () => {
      this.disposed = true
      for (const question of this.foreground) question.controller.abort(abortedQuestion())
      for (const calls of this.waits.values()) {
        for (const wait of calls.values()) wait.close(abortedQuestion())
      }
      this.waits.clear()
      await Promise.all([...this.foreground].map(question => question.done))
    }, 'userQuestions: foreground waits')
    ctx.on('agent/idle-release-check', ({ agent }) => {
      if (this.waits.has(agent) || [...this.foreground].some(question => question.agent === agent)) return 'busy'
      const replies = this.queuedReplies.get(agent.session)
      return replies !== undefined && [...replies.values()].some(reply => reply.owner === agent) ? 'busy' : undefined
    }, { global: true })
    ctx.on('agent/disposed', ({ agent }) => {
      for (const question of this.foreground) {
        if (question.agent === agent) question.controller.abort(new UserQuestionError(
          'human interaction requires the exact live calling agent when an agent is supplied',
          'CALLER_NOT_LIVE'))
      }
      const replies = this.queuedReplies.get(agent.session)
      if (replies === undefined) return
      for (const [callId, reply] of replies) if (reply.owner === agent) replies.delete(callId)
    }, { global: true })
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      const source = message.source
      if (source.kind !== 'user-question-reply') return
      const calls = this.queuedReplies.get(agent.session) ?? new Map<ToolCallId, QueuedReply>()
      const reply = calls.get(source.callId)
      if (reply === undefined) {
        calls.set(source.callId, { messageId: message.id, owner: agent, claimedTurn: turn })
        this.queuedReplies.set(agent.session, calls)
      } else if (reply.messageId === message.id) {
        reply.claimedTurn = turn
      }
    }, { global: true })
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      const source = message.source
      if (source.kind === 'user-question-reply') this.releaseReply(agent.session, source.callId, message.id)
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'user/message') {
        const source = event.data.source
        if (source.kind === 'user-question-reply') this.releaseReply(session, source.callId, event.data.id)
      } else if (event.type === 'turn/end') {
        const calls = this.queuedReplies.get(session)
        if (calls === undefined) return
        for (const [callId, reply] of calls) {
          if (reply.claimedTurn === event.data.turn) calls.delete(callId)
        }
      }
    }, { global: true })
  }

  private releaseReply(session: Session, callId: ToolCallId, messageId: MessageId): void {
    const calls = this.queuedReplies.get(session)
    if (calls?.get(callId)?.messageId !== messageId) return
    calls.delete(callId)
  }

  /**
   * Read the original root's durable questions and any associated continuation.
   * @param session - exact Session whose own events determine progress.
   * @returns questions indexed by stable decision identity.
   */
  projectWork(session: Session): ReadonlyMap<ProjectDecisionId, ProjectQuestionWork> {
    const decisions = this.ctx.get('sessionProjections')?.stateOf(session, 'projectQuestionWork')?.decisions
    if (decisions === undefined) return new Map()
    const saved = this.projectMaps.get(decisions)
    if (saved !== undefined) return saved
    const byId = new Map(decisions.map(item => [item.id, item]))
    this.projectMaps.set(decisions, byId)
    return byId
  }

  /**
   * Register business questions for the calling live root and this individual tool call.
   * @param agent - calling Agent.
   * @param callId - original logged tool call.
   * @param questions - complete batch offered to project members.
   * @param signal - tool cancellation.
   * @returns the registered decision the original work is waiting for.
   */
  async openProjectQuestion(agent: Agent | undefined, callId: ToolCallId, questions: AskUserQuestionItem[], signal: AbortSignal): Promise<{
    pending: true
    decisionId: ProjectDecisionId
    callId: ToolCallId
  }> {
    this.assertOpen()
    if (agent === undefined) throw new UserQuestionError('a project question requires the original live root', 'CALLER_NOT_LIVE')
    this.assertLiveRoot(agent)
    if (questions.length === 0 || new Set(questions.map(question => question.id)).size !== questions.length) {
      throw new UserQuestionError('project questions require a nonempty batch with distinct ids', 'INVALID_QUESTIONS')
    }
    const gateway = this.ctx.get('projectQuestionsGateway')
    if (!gateway?.acceptNewQuestions) throw new UserQuestionError('project question registration is unavailable', 'PROJECT_QUESTIONS_UNAVAILABLE')
    const decisionId = await gateway.open(agent, callId, questions, signal)
    return { pending: true, decisionId, callId }
  }

  /** Refuse new and resumed reply delivery after service withdrawal. */
  private assertOpen(): void {
    if (this.disposed) throw abortedQuestion()
  }

  private assertLiveRoot(agent: Agent): void {
    const agents = this.ctx.get('agents')
    if (agents === undefined || agents.get(agent.id) !== agent) {
      throw new UserQuestionError(
        'human interaction requires the exact live calling agent when an agent is supplied',
        'CALLER_NOT_LIVE')
    }
    if (!agents.roots().includes(agent)) {
      throw new UserQuestionError(
        'human interaction is unavailable while the calling agent is owned by another live agent; '
        + "include the unresolved question or decision in the child agent's final result",
        'DELEGATED_CALLER')
    }
  }

  private continued(agent: Agent): readonly PendingUserQuestion[] {
    const state = this.ctx.get('sessionProjections')?.stateOf(agent.session, 'userQuestions')
    return (state?.questions.active ?? []).filter(question => question.state === 'continued')
  }

  /**
   * Answer a continued question. The reply is steered into the agent as a
   * user message whose source names the call; that message is also the
   * record that closes the question in the projection.
   * @param agent - Live root agent for the owning Session.
   * @param callId - Continued question identity.
   * @param answer - Complete structured answer batch, one item per question of the call.
   * @param signal - Answer submission cancellation, including Client disconnect.
   * @returns Whether the question is still continued after caller attestation; an accepted reply stays
   *   queued until the agent admits its user message.
   * @throws {UserQuestionError} `BAD_ANSWER` when the batch does not name each
   *   question of the call exactly once, or `REPLY_QUEUED` when a reply is
   *   already waiting for admission.
   */
  @Remote
  async answer(agent: Agent, callId: ToolCallId, answer: AskUserQuestionAnswer, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted()
    this.assertOpen()
    this.assertLiveRoot(agent)
    if ([...this.projectWork(agent.session).values()].some(work => work.callId === callId)) return false
    const question = this.continued(agent).find(item => item.callId === callId)
    if (question === undefined) return false
    const queued = this.queuedReplies.get(agent.session)
    const matches = (message: UserMessage): boolean =>
      message.source.kind === 'user-question-reply' && message.source.callId === callId
    if (queued?.has(callId) || agent.inbox.nextTurn.some(matches) || agent.inbox.nextStep.some(matches)) {
      throw new UserQuestionError('a reply is already queued for this question', 'REPLY_QUEUED')
    }
    // The gateway validated the batch's shape from the type; the model-facing
    // contract also promises one item per question, which only this owner of
    // the asked questions can check before the batch reaches the model.
    const answered = new Set(answer.answers.map(item => item.id))
    if (answered.size !== answer.answers.length
      || question.questions.length !== answer.answers.length
      || !question.questions.every(item => answered.has(item.id))) {
      throw new UserQuestionError(
        `the answer batch for ${callId} must name each of its ${String(question.questions.length)} questions exactly once`,
        'BAD_ANSWER')
    }
    const proposed = createUserMessage({
      source: { kind: 'user-question-reply', callId, outcome: 'answered' },
      content: [{
        type: 'text',
        text: JSON.stringify({
          kind: 'answer_to_pending_question', tool: 'ask_user_question', callId,
          questions: question.questions, answers: answer.answers,
        }),
      }],
    })
    const calls = queued ?? new Map<ToolCallId, QueuedReply>()
    calls.set(callId, { messageId: proposed.id, owner: agent })
    this.queuedReplies.set(agent.session, calls)
    try {
      const authority = executionAuthorityOf(this.ctx)
      const message = authority === undefined ? proposed : await authority.stamp(agent.session, proposed)
      signal.throwIfAborted()
      this.assertOpen()
      this.assertLiveRoot(agent)
      if (!sameExecutionAuthority(executionAuthorityOf(this.ctx), authority)) {
        throw new UserQuestionError('question answer authorization changed before delivery', 'AUTHORITY_CHANGED')
      }
      if (this.continued(agent).find(item => item.callId === callId) !== question
        || calls.get(callId)?.messageId !== proposed.id) {
        this.releaseReply(agent.session, callId, proposed.id)
        return false
      }
      if (agent.inbox.nextTurn.some(matches) || agent.inbox.nextStep.some(matches)) {
        throw new UserQuestionError('a reply is already queued for this question', 'REPLY_QUEUED')
      }
      agent.steer(message)
    } catch (error: unknown) {
      this.releaseReply(agent.session, callId, proposed.id)
      throw error
    }
    return true
  }

  /**
   * Let one answer UI hold a live timed wait. Closing the stream releases its claim.
   * @param agent - Live root agent owning the question.
   * @param callId - Foreground tool call to attach to.
   * @param signal - Remote stream cancellation, including Client disconnect.
   * @returns One Host-computed remaining duration, or no frames once the wait ended.
   */
  @Remote({ mode: 'stream' })
  async *attachWait(agent: Agent, callId: ToolCallId, signal: AbortSignal): AsyncIterable<{ remainingMs: number }> {
    this.assertOpen()
    this.assertLiveRoot(agent)
    if ([...this.projectWork(agent.session).values()].some(work => work.callId === callId)) return
    const wait = this.waits.get(agent)?.get(callId)
    if (wait !== undefined) yield* wait.attach(signal)
  }

  /**
   * Foreground wait whose first settlement the Client decides: the Client
   * rejects with `ASK_TIMED_OUT` when its countdown ends, and this method maps
   * that code to the pending result.
   * @param request - Questions, live owner agent, and abort signal.
   * @param callId - Tool call identity the Client card is keyed by.
   * @param timeoutMs - Positive foreground wait in milliseconds.
   * @returns The answer when it arrives inside the window, otherwise a pending
   *   result, also when no connected Client claimed the request by the deadline.
   * @throws {UserQuestionError} `BAD_TIMEOUT` for a non-integer, non-positive,
   *   or oversized wait.
   */
  async askTimed(
    request: AskUserQuestionRequest & { agent: Agent },
    callId: ToolCallId,
    timeoutMs: number,
  ): Promise<TimedUserQuestionResult> {
    this.assertOpen()
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new UserQuestionError('timeout must fit a positive platform timer', 'BAD_TIMEOUT')
    }
    this.assertLiveRoot(request.agent)
    const calls = this.waits.get(request.agent) ?? new Map<ToolCallId, TimedQuestionWait>()
    if (calls.has(callId)) throw new UserQuestionError('the question call already has a foreground wait', 'DUPLICATE_WAIT')
    const wait = new TimedQuestionWait(Date.now() + timeoutMs, request.signal,
      new UserQuestionError('ask_user_question timed out before the user answered', 'ASK_TIMED_OUT'))
    calls.set(callId, wait)
    this.waits.set(request.agent, calls)
    try {
      try {
        return await this.ask({ ...request, signal: wait.signal, wait: { callId, timed: true } })
      } catch (error) {
        if (wait.signal.aborted) throw wait.signal.reason
        if (error instanceof UserQuestionError && error.code === 'NO_PROVIDER') {
          await wait.done
          throw wait.signal.reason
        }
        throw error
      }
    } catch (error) {
      if (error instanceof UserQuestionError && error.code === 'ASK_TIMED_OUT') return { pending: true, callId }
      if (wait.signal.aborted) throw abortedQuestion(error)
      throw error
    } finally {
      wait.close(abortedQuestion())
      calls.delete(callId)
      if (calls.size === 0) this.waits.delete(request.agent)
    }
  }

  /**
   * Ask the scoped answerer waterfall and wait for the user's answer.
   *
   * When a caller supplies an agent, human interaction is valid only for the
   * exact live runtime root. Runtime ownership, not durable session lineage,
   * decides this boundary: an owned child has no human answerer and would
   * block forever, while a lineage-bearing session resumed as a new runtime
   * root may ask normally.
   * Answerers receive a signal linked to caller cancellation, service withdrawal
   * and disposal of that exact Agent. Pending questions prevent idle retirement.
   * Each continuation and accepted answer rechecks the current caller; late
   * answers cannot restore a cancelled question.
   *
   * @param request Questions, owner agent, and abort signal.
   * @returns The answer chosen or typed by the human.
   * @throws {UserQuestionError} code `ASK_ABORTED` when the supplied signal
   *   is already or becomes aborted, or the service is withdrawn; `CALLER_NOT_LIVE` when a supplied agent
   *   is not the registry's exact live instance, or `DELEGATED_CALLER` when
   *   that live agent is owned by another agent.
   */
  async ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
    this.assertOpen()
    if (request.signal?.aborted) {
      throw abortedQuestion()
    }
    if (request.questions.length === 0) {
      throw new UserQuestionError('ask_user_question requires at least one question', 'EMPTY_QUESTIONS')
    }
    const agent = request.agent
    if (agent !== undefined) this.assertLiveRoot(agent)
    // A presentation intent asserts what the types cannot: that every action
    // label is one of this question's own options, that the question carries
    // the detail it reviews (the plan, or the approval scope), and that an
    // approval is a single blocking single-select question whose options are
    // exactly its actions. A UI honouring the intent answers with one of those
    // labels and shows that detail, so a gap would put a choice the asker
    // never offered — or an approval of something invisible — in front of the
    // user. Caught at the asker, where the mistake is, rather than in each UI.
    for (const question of request.questions) {
      const intent = question.intent
      if (intent === undefined) continue
      const labels = intent.kind === 'approval'
        ? [intent.approve, intent.reject, ...intent.always === undefined ? [] : [intent.always]]
        : [intent.approve]
      const options = question.options ?? []
      const unoffered = labels.find(label => !options.some(option => option.label === label))
      if (unoffered !== undefined) {
        if (intent.kind === 'plan-review') {
          throw new UserQuestionError(
            `question ${question.id} declares intent ${intent.kind} whose approve label `
            + `${JSON.stringify(intent.approve)} names none of its options`,
            'BAD_INTENT')
        }
        throw new UserQuestionError(`question ${question.id} declares intent ${intent.kind} whose action label `
          + `${JSON.stringify(unoffered)} names none of its options`, 'BAD_INTENT')
      }
      if (question.detail === undefined) {
        const detail = intent.kind === 'approval' ? 'scope detail it requires' : 'detail it reviews'
        throw new UserQuestionError(`question ${question.id} declares intent ${intent.kind} without the ${detail}`, 'BAD_INTENT')
      }
      if (intent.kind === 'approval') {
        if (request.questions.length !== 1) {
          throw new UserQuestionError(`approval presentation requires one question; received ${request.questions.length}`, 'BAD_INTENT')
        }
        if (question.multiSelect === true) {
          throw new UserQuestionError(`approval question ${question.id} does not support multiSelect`, 'BAD_INTENT')
        }
        if (request.wait !== undefined) {
          throw new UserQuestionError(`approval question ${question.id} requires a blocking request without wait`, 'BAD_INTENT')
        }
        if (new Set(labels).size !== labels.length) {
          throw new UserQuestionError(`approval question ${question.id} requires distinct action labels; received ${JSON.stringify(labels)}`, 'BAD_INTENT')
        }
        if (options.length !== labels.length) {
          throw new UserQuestionError(`approval question ${question.id} requires ${labels.length} options matching its actions; received ${options.length}`, 'BAD_INTENT')
        }
      }
    }
    const noAnswerer = () => Promise.reject(new UserQuestionError(
      'no user-questions answerer accepted the request',
      'NO_PROVIDER',
    ))
    const done = Promise.withResolvers<void>()
    const question: ForegroundQuestion = { agent, controller: new AbortController(), done: done.promise }
    this.foreground.add(question)
    const signal = request.signal === undefined
      ? question.controller.signal
      : AbortSignal.any([request.signal, question.controller.signal])
    const forwarded = { ...request, signal }
    const result = Promise.withResolvers<AskUserQuestionAnswer>()
    let cancellation: ReturnType<typeof setImmediate> | undefined
    const onAbort = (): void => {
      // A same-turn domain rejection retains its category, including Client dismissal.
      cancellation = setImmediate(() => { result.reject(request.signal?.aborted === true
        ? abortedQuestion(request.signal.reason)
        : question.controller.signal.reason) })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const assertCurrent = (): void => {
      this.assertOpen()
      question.controller.signal.throwIfAborted()
      if (request.signal?.aborted === true) throw abortedQuestion(request.signal.reason)
      if (agent !== undefined) this.assertLiveRoot(agent)
    }
    void Promise.resolve().then(() => {
      assertCurrent()
      const listeners = this.ctx.events.dispatch('waterfall', agent === undefined
        ? ['user-questions/request', forwarded]
        : [scopeTarget(agent, agent), 'user-questions/request', forwarded]) as Array<(
        value: AskUserQuestionRequestEvent,
        next: () => Promise<AskUserQuestionAnswer>,
      ) => Promise<AskUserQuestionAnswer>>
      const next = (): Promise<AskUserQuestionAnswer> => {
        assertCurrent()
        const listener = listeners.shift()
        return listener === undefined ? noAnswerer() : listener(forwarded, next)
      }
      return next()
    }).then(result.resolve, result.reject)
    try {
      const answer = await result.promise
      assertCurrent()
      return answer
    } catch (error) {
      this.assertOpen()
      question.controller.signal.throwIfAborted()
      if (agent !== undefined) this.assertLiveRoot(agent)
      const restored = restoreUserQuestionError(error)
      if (restored instanceof UserQuestionError) throw restored
      if (request.signal?.aborted) {
        throw abortedQuestion(error)
      }
      throw restored
    } finally {
      signal.removeEventListener('abort', onAbort)
      clearImmediate(cancellation)
      this.foreground.delete(question)
      done.resolve()
    }
  }
}

export default UserQuestionService
