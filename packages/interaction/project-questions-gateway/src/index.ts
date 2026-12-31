/** Durable business questions for the original root in an already running standard project. */
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { Context, Service } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { agentCarrier, type Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-remotes/session-controller'
import type {} from '@deepseek-ai/dsh-execution-authority'
import { readGatewayResponseJson } from '@deepseek-ai/dsh-gateway-runtime'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionPublicationUncertainError, type SessionEvent, type SessionEventInput } from '@deepseek-ai/dsh-session'
import { SessionPersistenceReadError } from '@deepseek-ai/dsh-session-persistence'
import { GatewaySessionPersistence } from '@deepseek-ai/dsh-session-persistence-gateway'
import type { AskUserQuestionItem, ProjectDecisionId, ProjectQuestionWork, ProjectQuestionsGateway } from '@deepseek-ai/dsh-user-questions'
import { pendingDecisions, type Decision } from './wire.ts'

/** Per-runtime registration policy and interval for recovering missed notifications. */
export interface Config {
  /** Publish newly asked business questions to the owning project. */
  acceptNewQuestions: boolean
  /** Maximum interval between checks for a decision already saved by the Gateway. */
  pollIntervalMs: number
  /** Delay after a failed pending query, unconfirmed content write, or first blocked continuation. */
  retryIntervalMs: number
}

/** Existing decisions continue through their original writer after new registrations are disabled. */
export class GatewayProjectQuestions extends Service implements ProjectQuestionsGateway {
  static inject = ['gatewayRuntime', 'sessionController', 'sessionPersistence', 'userQuestions', 'agents', 'sessions', 'executionAuthority']
  static Config = Schema.object({
    acceptNewQuestions: Schema.boolean().default(false),
    pollIntervalMs: Schema.natural().min(1).max(2_147_483_647).default(300_000),
    retryIntervalMs: Schema.natural().min(1).max(2_147_483_647).default(1_000),
  })
  readonly acceptNewQuestions: boolean
  private readonly eligible = new WeakMap<Agent, Map<ProjectDecisionId, SessionEvent<'user/message'>>>()
  private readonly blockedRetries = new WeakSet<Agent>()
  private readonly owner: Context
  private readonly lifetime = new AbortController()
  private readonly writing = new Set<Promise<unknown>>()
  private readonly waitingForIdle = new WeakSet<Agent>()
  private blockedRetryTimer: NodeJS.Timeout | undefined
  private changed = Promise.withResolvers<undefined>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'projectQuestionsGateway')
    this.owner = ctx
    this.acceptNewQuestions = config.acceptNewQuestions
    if (ctx.gatewayRuntime.identity.kind !== 'project') throw new Error('project questions require a managed project runtime')
    ctx.on('project-questions/changed', () => { this.changed.resolve(undefined) })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && this.waitingForIdle.delete(agent)) this.changed.resolve(undefined)
    }, { global: true })
    ctx.on('agent/disposed', ({ agent }) => {
      if (this.waitingForIdle.delete(agent)) this.changed.resolve(undefined)
    }, { global: true })

    ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
      const entered: ProjectDecisionId[] = []
      if (step === 1) {
        const work = [...ctx.userQuestions.projectWork(agent.session).values()].filter(item => item.continuedTurn === turn)
        for (const item of work) {
          const authority = ctx.executionAuthority
          const reply = this.eligible.get(agent)?.get(item.id)
          if (reply === undefined || authority.enterProjectReply === undefined) throw new Error('verified project decision scope is unavailable')
          await ctx.sessions.flush(agent.session)
          await authority.enterProjectReply(agent, reply, item.scopeId, turn, signal)
          entered.push(item.id)
        }
      }
      const decision = await next()
      if (entered.length > 0) {
        if (decision.kind === 'reject') {
          this.retryBlocked(agent)
        } else {
          this.blockedRetries.delete(agent)
          const eligible = this.eligible.get(agent)
          for (const id of entered) eligible?.delete(id)
        }
      }
      return decision
    }, { global: true, prepend: true })

    ctx.effect(() => {
      const task = this.recover(this.lifetime.signal)
      return async () => {
        this.lifetime.abort()
        clearTimeout(this.blockedRetryTimer)
        await task
        await Promise.allSettled([...this.writing])
      }
    }, 'project decisions: recover received answers')
  }

  async open(agent: Agent, callId: ToolCallId, questions: readonly AskUserQuestionItem[], signal: AbortSignal): Promise<ProjectDecisionId> {
    signal.throwIfAborted()
    if (!this.acceptNewQuestions || !this.owner.agents.roots().includes(agent) || agent.session.header.parentSession !== undefined) {
      throw new Error('a business decision requires its original project root')
    }
    const execution = this.owner.executionAuthority.capture(agent)
    if (execution.parentSessionId !== agent.id || execution.scopeId === undefined || execution.unverifiedHistory) {
      throw new Error('business question requires the original verified execution scope')
    }
    const decisionId = randomUUID() as ProjectDecisionId
    const choices = this.owner.bail(agentCarrier(agent), 'project-questions/choices', { agent, questions })
    await this.publish(agent, ['project-question/opened', {
      decisionId, callId, questions, scopeId: execution.scopeId, ...(choices && { choices }),
    }], signal)
    return decisionId
  }

  beforeClaim(agent: Agent, turn: number, step: number, work: ReadonlyMap<ProjectDecisionId, ProjectQuestionWork>): 'park' | 'history' | undefined {
    const unfinished = [...work.values()].filter(item => !item.complete)
    const notices = [...agent.inbox.nextStep, ...agent.inbox.nextTurn].filter(message => message.source.kind === 'project-question-notice')
    if (unfinished.length === 0) {
      for (const message of notices) agent.inbox.remove(message.id)
      return notices.length === 0 || agent.inbox.nextStep.length > 0 || agent.inbox.nextTurn.length > 0 ? undefined : 'park'
    }
    if (unfinished.some(item => item.resumption === 'paused')) {
      for (const message of notices) agent.inbox.remove(message.id)
      return 'park'
    }
    if (step === 1 && notices.length === 0 && unfinished.some(item => item.resumption === 'requested')) this.waitingForIdle.add(agent)
    if (!unfinished.every((item): item is ProjectQuestionWork & { reply: NonNullable<ProjectQuestionWork['reply']> } =>
      !item.needsReview && item.reply !== null)) return 'park'
    if (unfinished.every(item => item.continuedTurn === turn)) return 'history'
    if (step !== 1 || notices.length === 0) return 'park'
    const eligible = this.eligible.get(agent)
    for (const item of unfinished) {
      if (eligible?.get(item.id)?.seq !== item.reply.seq) return 'park'
    }
    for (const message of notices) agent.inbox.remove(message.id)
    for (const item of unfinished) {
      agent.session.append('project-question/continuation', { decisionId: item.id, version: item.reply.version, adoptedEventSeq: item.reply.seq, turn })
    }
    return 'history'
  }

  private retryBlocked(agent: Agent): void {
    if (this.lifetime.signal.aborted || this.blockedRetries.has(agent)) return
    this.blockedRetries.add(agent)
    this.blockedRetryTimer ??= setTimeout(() => {
      this.blockedRetryTimer = undefined
      this.changed.resolve(undefined)
    }, this.config.retryIntervalMs).unref()
  }

  private async publish(agent: Agent, input: SessionEventInput, signal: AbortSignal): Promise<SessionEvent> {
    const persistence = this.owner.sessionPersistence
    if (!(persistence instanceof GatewaySessionPersistence)) throw new Error('the project conversation writer is unavailable')
    const operation = AbortSignal.any([signal, this.lifetime.signal])
    const writing = agent.session.appendConfirmed(input, async (event) => {
      operation.throwIfAborted()
      let uncertain = false
      for (;;) {
        try { await persistence.confirmProjectEvent(agent.session, event, operation); return }
        catch (error) {
          if (operation.aborted) {
            throw new SessionPublicationUncertainError('The write could not be confirmed. Reload the original Session.', { cause: error })
          }
          if (!(error instanceof SessionPersistenceReadError)) throw error
          const status = 'status' in error ? error.status : undefined
          if (typeof status === 'number' && status >= 400 && status < 500) {
            if (!uncertain) throw error
            throw new SessionPublicationUncertainError('The write could not be confirmed; reload the original Session.', { cause: error })
          }
          uncertain = true
          this.owner.logger.warn('A project question write is unconfirmed; its exact batch will be checked again.')
          try { await delay(this.config.retryIntervalMs, undefined, { signal: operation, ref: false }) }
          catch (cause) { throw new SessionPublicationUncertainError('The write could not be confirmed; reload the original Session.', { cause }) }
        }
      }
    })
    this.writing.add(writing)
    try { return await writing } finally { this.writing.delete(writing) }
  }

  private async recover(signal: AbortSignal): Promise<void> {
    for (;;) {
      let interval = this.config.pollIntervalMs
      try {
        signal.throwIfAborted()
        const gateway = this.owner.gatewayRuntime
        const result = await gateway.request('/internal/runtime/project-questions/pending', { signal })
        if (!result.ok) {
          await result.body?.cancel()
          throw new Error(`project decision query returned HTTP ${result.status}`)
        }
        const rows = pendingDecisions(await readGatewayResponseJson(result, undefined, signal), gateway.identity.id)
        for (const row of rows) {
          signal.throwIfAborted()
          try { await this.reconcile(row, signal) }
          catch (error) {
            const status = error instanceof SessionPersistenceReadError && 'status' in error ? error.status : undefined
            if (!(typeof status === 'number' && status >= 400 && status < 500)) interval = this.config.retryIntervalMs
            signal.throwIfAborted()
            this.owner.logger.warn('Project decision %s remains waiting: %s', row.id, error)
          }
        }
      } catch (error) {
        interval = this.config.retryIntervalMs
        if (signal.aborted) return
        this.owner.logger.warn('Project decisions are unavailable; work remains waiting: %s', error)
      }
      const timer = new AbortController()
      try {
        const timeout = delay(interval, undefined, { signal: AbortSignal.any([signal, timer.signal]), ref: false })
        await Promise.race([this.changed.promise, timeout])
      } catch (error) {
        /* v8 ignore next -- A valid polling timer rejects on disposal; its private timer is cancelled only in finally. */
        if (!signal.aborted) throw error
        return
      } finally { timer.abort() }
      this.changed = Promise.withResolvers<undefined>()
    }
  }

  private async reconcile(row: Decision, signal: AbortSignal): Promise<void> {
    const resolution = await this.owner.sessionController.resolveAgent(row.sessionId)
    if ('error' in resolution) throw new Error(resolution.error.message)
    const agent = resolution.agent
    if (!this.owner.agents.roots().includes(agent) || agent.session.header.parentSession !== undefined || agent.id !== row.sessionId) throw new Error('the original project root is unavailable')
    const work = this.owner.userQuestions.projectWork(agent.session).get(row.id)
    if (work === undefined || work.callId !== row.callId || work.scopeId !== row.scopeId) throw new Error('the original registered question is unavailable')
    if (work.complete || work.needsReview || (work.resumption === 'paused' && work.reply !== null)) return
    if (agent.status !== 'idle') {
      this.waitingForIdle.add(agent)
      return
    }
    if (work.continuedTurn !== null) return
    await agent.runMaintenance(async (maintenance) => {
      const operation = AbortSignal.any([maintenance, signal])
      operation.throwIfAborted()
      let event: SessionEvent | undefined
      if (work.reply === null) {
        if (row.state !== 'received') throw new Error('the adopted decision differs from the local Session')
        event = await this.publish(agent, ['user/message', row.reply, { surfaceOp: 'append' }], operation)
      } else {
        event = await this.owner.sessionPersistence.readCommittedEvent(agent.id, SessionLogOffset(work.reply.seq), operation)
      }
      const adopted = this.owner.userQuestions.projectWork(agent.session).get(row.id)?.reply
      if (event?.type !== 'user/message' || event.surfaceOp !== 'append' || adopted?.seq !== event.seq || adopted.id !== row.reply.id
        || adopted.version !== row.version || !isDeepStrictEqual(event.data, row.reply)
        || row.adoptedEventSeq !== undefined && event.seq !== row.adoptedEventSeq) {
        throw new Error('the adopted project message does not match its storage receipt')
      }
      operation.throwIfAborted()
      const eligible = this.eligible.get(agent) ?? new Map<ProjectDecisionId, SessionEvent<'user/message'>>()
      eligible.set(row.id, event)
      this.eligible.set(agent, eligible)
      const decisions = [...this.owner.userQuestions.projectWork(agent.session).values()].filter(item => !item.complete)
      if (decisions.some(item => item.needsReview || item.resumption === 'paused' || item.reply === null || !eligible.has(item.id))) return
      agent.steer(createUserMessage({ source: { kind: 'project-question-notice', decisionId: row.id, version: row.version }, content: [] }))
    })
  }
}

export default GatewayProjectQuestions
