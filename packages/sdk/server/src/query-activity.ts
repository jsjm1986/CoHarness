/** Track command input through claim or withdrawal and preserve a goal's first terminal outcome. */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GoalRef } from '@deepseek-ai/dsh-goal'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { CommandExecution, JsonRpcTransportPeer } from '@deepseek-ai/dsh-sdk-protocol'

/** One command's SDK completion observer; its listeners end at completion, rejection, or shutdown. */
export class QueryActivity {
  private readonly disposers: (() => void)[] = []
  private readonly unclaimed = new Set<UserMessage['id']>()
  private readonly turns = new Set<number>()
  private commandId: CommandExecution['commandId'] | undefined
  private result: CommandExecution['result'] | undefined
  private closed = false
  private inputIdle = true
  private goal: GoalRef | undefined
  private goalOutcome: 'completed' | 'aborted' | 'error' | undefined
  private goalStopped = false
  private response: string | undefined
  private turnReason = 'completed'

  /**
   * Subscribe before the native command starts so fast input and completion cannot be lost.
   * @param ctx - server-owned context; goal services remain optional for other commands.
   * @param agent - exact receiving Agent.
   * @param transport - SDK notification stream.
   * @param ownsInvocation - whether the current call belongs to this command's execution context.
   * @param signal - server lifetime; abort releases observation without cancelling unrelated work.
   * @param onClose - remove this closed observer from its owner's registry.
   */
  constructor(
    ctx: Context,
    private readonly agent: Agent,
    private readonly transport: JsonRpcTransportPeer,
    ownsInvocation: () => boolean,
    signal: AbortSignal,
    private readonly onClose: (activity: QueryActivity) => void,
  ) {
    this.disposers.push(ctx.on('session/event', (session, event) => {
      if (session !== agent.session) return
      const own = this.result === undefined && ownsInvocation()
      if (own && event.type === 'command/run' && this.commandId === undefined) {
        this.commandId = event.data.commandId
      }
      if (own && event.type === 'agent/inbox/spliced') {
        for (const message of event.data.inserted) {
          if (message.source.kind !== 'user') continue
          this.unclaimed.add(message.id)
          this.inputIdle = false
        }
      }
      if (event.type === 'goal/change') {
        const change = event.data
        if (own && (change.operation === 'create' || change.operation === 'resume')) {
          this.goal = { id: change.goal.id, revision: change.goal.revision }
        }
        if (change.operation === 'clear') {
          if (change.cleared.id === this.goal?.id) this.goalOutcome ??= 'aborted'
        } else if (change.goal.id === this.goal?.id && change.goal.phase !== 'active') {
          const goal = change.goal
          this.goalOutcome ??= goal.phase === 'complete'
            ? 'completed'
            : goal.phase === 'paused'
              ? 'aborted'
              : 'error'
        }
      }
      if (event.type === 'assistant/message' && this.turns.has(event.data.turn)) {
        this.response = event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
      }
      if (event.type === 'turn/end' && this.turns.has(event.data.turn)) {
        this.turnReason = event.data.reason.kind
      }
      this.check()
    }))
    this.disposers.push(ctx.on('agent/inbox/claimed', ({ agent: current, message, turn }) => {
      if (current !== agent) return
      const { source } = message
      const goal = this.goal
      // A resumed goal keeps its ID. Only rounds from this invocation's revision onward can join it.
      if (this.unclaimed.delete(message.id) || (
        goal !== undefined && this.goalOutcome === undefined && !this.goalStopped
        && source.kind === 'goal' && source.goalId === goal.id && source.revision >= goal.revision && source.round > 0
      )) this.turns.add(turn)
    }))
    this.disposers.push(ctx.on('goal/activation-changed', (change) => {
      if (change.sessionId !== agent.session.id || change.goal?.id !== this.goal?.id
        || change.goal?.activation !== 'disarmed') return
      // Terminal mutations also change activation before their durable event is forwarded.
      // Only a still-active goal needs a separate failure report here.
      if (ctx.get('goals')?.get(agent)?.phase === 'active') {
        this.goalStopped = true
        this.check()
      }
    }))
    this.disposers.push(ctx.on('agent/status', ({ agent: current }) => {
      if (current !== agent) return
      this.check()
    }))
    this.disposers.push(ctx.on('agent/error', ({ agent: current, turn }) => {
      if (current === agent && this.turns.has(turn)) this.turnReason = 'error'
    }))
    this.disposers.push(ctx.on('agent/disposed', ({ agent: current }) => {
      if (current === agent) this.finish('error', 'The Session Agent was disposed before the input finished.')
    }))
    const abort = (): void => { this.close() }
    signal.addEventListener('abort', abort, { once: true })
    this.disposers.push(() => { signal.removeEventListener('abort', abort) })
  }

  /**
   * Wait for queued work to settle. Unclaimed input left in the Inbox is blocked, and removed input is aborted.
   * @param execution - the already-logged native result.
   */
  accept(execution: CommandExecution): void {
    this.commandId = execution.commandId
    this.result = execution.result
    if (!this.inputIdle) {
      // A cancelled driver can publish idle before starting the command's queued input.
      void this.agent.whenIdle().then(() => {
        if (this.closed) return
        this.inputIdle = true
        this.check()
      })
    }
    this.check()
  }

  /** Report withdrawal of the optional provider needed by an active goal query. */
  goalUnavailable(): void {
    if (this.goal !== undefined) this.finish('error', 'The goal service was unloaded before the goal finished.')
  }

  /** Release all listeners when the request fails or the server shuts down. */
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const dispose of this.disposers.splice(0)) dispose()
    this.onClose(this)
  }

  private check(): void {
    if (this.closed || this.result === undefined) return
    const result = this.result
    if (result.kind === 'error') {
      this.finish('error', result.text)
      return
    }
    if (!this.inputIdle) return
    if (this.goal !== undefined) {
      const outcome = this.goalOutcome ?? (this.goalStopped ? 'error' : undefined)
      if (outcome === undefined || this.agent.status !== 'idle') return
      const reason = outcome === 'completed' ? this.turnReason : outcome
      const failure = this.goalOutcome === undefined ? 'Goal execution stopped before reaching a terminal state.' : ''
      this.finish(reason, this.response || failure)
      return
    }
    if (this.unclaimed.size > 0 && this.turnReason === 'completed') {
      // Quiescence includes parked input. Only a claim ties a turn to this command.
      const queued = (message: UserMessage): boolean => this.unclaimed.has(message.id)
      const { nextStep, nextTurn } = this.agent.inbox
      this.finish(nextStep.some(queued) || nextTurn.some(queued) ? 'blocked' : 'aborted', this.response ?? '')
      return
    }
    if (this.turns.size > 0) {
      this.finish(this.turnReason, this.response ?? '')
      return
    }
    this.finish('completed', result.text ?? '')
  }

  private finish(finishReason: string, finalResponse: string): void {
    if (this.closed) return
    try {
      if (this.commandId !== undefined) this.transport.notify('session.query.completed', {
        sessionId: this.agent.session.id, commandId: this.commandId, finishReason, finalResponse,
      })
    } finally {
      this.close()
    }
  }
}
