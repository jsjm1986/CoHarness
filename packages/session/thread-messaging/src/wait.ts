/** On-demand fan-in for the most recent tasks issued by this Agent. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError, ToolContextUnavailableError, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AgentRequest, AgentResult } from './protocol.ts'

type Target = { threadId: string; afterCursor?: string }
type Receipt = { address: string; followup?: string; requestId: string }
type Observe = (request: AgentRequest, agent: Agent, signal: AbortSignal) => Promise<AgentResult>
type Observation = { threadId: string; status: string; cursor?: string; changed?: boolean }
type WaitResult = {
  reason: 'snapshot' | 'input' | 'timeout' | 'turnCompleted' | 'actionableStatus' | 'inactiveStatus'
  threads: Observation[]
}
const maxTargets = 8
const maxWait = 120_000

/** A sender may only wait on its own admitted tasks. Authorizations are checked again by the transport. */
export class ThreadWaits {
  private readonly receipts = new WeakMap<Agent, Map<string, Receipt>>()
  private readonly pending = new Map<string, { session: Agent['session']; peers: Set<string>; wake: () => void }>()
  private unlisten: (() => void) | undefined

  constructor(private readonly ctx: Context, private readonly observe: Observe, private readonly checkMs: number) {}

  /**
   * Track a new task or the latest follow-up to an existing peer.
   * @param agent - task issuer.
   * @param address - original chat or queue address, or a signed follow-up.
   * @param target - resolved endpoint.
   * @param requestId - stable admission identity.
   */
  remember(agent: Agent, address: string, target: string, requestId: string): void {
    const recent = this.receipts.get(agent) ?? new Map<string, Receipt>()
    const previous = recent.get(target)
    const followup = address.startsWith('reply:') && address.length > 'reply:'.length ? address : undefined
    if (address.startsWith('reply:') && previous && !previous.address.startsWith('reply:')) address = previous.address
    for (const [id, item] of recent) if (item.address === address) recent.delete(id)
    recent.delete(target)
    recent.set(target, { address, requestId, ...followup === undefined ? {} : { followup } })
    if (recent.size > maxTargets) {
      for (const id of recent.keys()) {
        recent.delete(id)
        break
      }
    }
    this.receipts.set(agent, recent)
  }

  /**
   * Register the standard model tool with generic presentation.
   * @param scope - live tool registry scope.
   */
  install(scope: Context): void {
    scope.tools.register(defineTool({
      name: 'wait_threads',
      description: 'Wait for any of up to eight recently contacted chats to finish, stop or need approval or user input. '
        + 'Use the original chat: or queue: address or the full reply: address from your latest follow-up. Returns status only. A reply arrives separately. '
        + 'Use timeoutMs 0 for an immediate snapshot. Omit finished targets from the next wait.',
      parameters: {
        targets: {
          type: 'array', required: true,
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              threadId: { type: 'string', required: true, description: 'Original chat: or queue: address or full reply: address from your latest follow-up.' },
              afterCursor: { type: 'string', description: 'Previous status cursor for this same task.' },
            },
          },
        },
        timeoutMs: { type: 'integer', description: '0 for a snapshot, otherwise up to 120000 ms. Defaults to 120000.' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: (args, exec) => this.wait(args.targets, args.timeoutMs ?? maxWait, exec),
    }))
  }

  private reaches(start: string, source: string): boolean {
    const visit = new Set([start])
    for (const id of visit) {
      if (id === source) return true
      for (const next of this.pending.get(id)?.peers ?? []) visit.add(next)
    }
    return false
  }

  private async watch(agent: Agent, task: Target & { target: string; requestId: string }, budget: number,
    signal: AbortSignal): Promise<Observation> {
    const { threadId, target, requestId, afterCursor } = task
    do {
      const timeoutMs = Math.min(this.checkMs, budget)
      const { progress } = await this.observe({
        action: 'wait', source: agent.session.id, target, requestId, timeoutMs,
        ...afterCursor === undefined ? {} : { afterCursor },
      }, agent, signal)
      signal.throwIfAborted()
      if (!progress) return { threadId, status: 'inactive' }
      const { status, cursor } = progress
      const changed = cursor !== afterCursor
      budget -= timeoutMs
      if (budget <= 0 || status === 'approval' || status === 'input' || changed && status !== 'queued' && status !== 'running') {
        return { threadId, status, cursor, changed }
      }
    } while (true)
  }

  /**
   * Observe the addressed tasks until one needs attention, or snapshot all of them.
   * @param targets - unique task addresses from this Agent.
   * @param timeoutMs - one shared deadline across targets and authority checks.
   * @param exec - tool invocation and cancellation.
   * @returns changed status, deadline expiry or a request to process incoming input.
   */
  async wait(targets: readonly Target[], timeoutMs: number, exec: ToolRunContext): Promise<WaitResult> {
    const { agent, signal } = exec
    if (!agent || agent.session.header.origin === 'subagent' || (agent.session.header.delegationDepth ?? 0) > 0) {
      throw new ToolContextUnavailableError('Only a root agent can wait for chat tasks')
    }
    signal.throwIfAborted()
    if (!targets.length || targets.length > maxTargets || !Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > maxWait) {
      throw new ToolArgsError(['Use 1–8 targets and a timeoutMs from 0 to 120000'])
    }
    const source = agent.session.id
    const recent = this.receipts.get(agent)
    const peers = new Set<string>()
    const tasks = targets.map((item) => {
      const found = recent && [...recent].find(([id, receipt]) =>
        item.threadId === receipt.address || item.threadId === receipt.followup || id === item.threadId)
      if (!found || (item.afterCursor?.length ?? 0) > 128) throw new ToolArgsError(['Use a recent task address and its cursor'])
      const [target, { requestId }] = found
      if (peers.has(target) || this.reaches(target, source)) throw new ToolArgsError(['Duplicate or circular chat wait'])
      peers.add(target)
      return { ...item, target, requestId }
    })
    if (this.pending.has(source)) throw new ToolContextUnavailableError('Another chat wait is already active')
    const stop = new AbortController()
    const active = AbortSignal.any([signal, stop.signal])
    const interrupted = Promise.withResolvers<'input' | 'timeout'>()
    this.unlisten ??= this.ctx.on('session/event', (session, event) => {
      if (event.type !== 'agent/inbox/spliced' || event.data.target !== 'next-step') return
      const caller = this.pending.get(session.id)
      if (caller?.session === session && event.data.inserted.some(message => message.source.kind === 'user')) caller.wake()
    })
    const timer = timeoutMs > 0 ? setTimeout(() => { interrupted.resolve('timeout') }, timeoutMs) : undefined
    const reads: Promise<Observation>[] = []
    this.pending.set(source, { session: agent.session, peers, wake: () => { interrupted.resolve('input') } })
    try {
      if (agent.inbox.nextStep.some(message => message.source.kind === 'user')) return { reason: 'input', threads: [] }
      for (const task of tasks) reads.push(this.watch(agent, task, timeoutMs, active))
      if (timeoutMs === 0) return { reason: 'snapshot', threads: await Promise.all(reads) }
      const result = await Promise.race([interrupted.promise, ...reads])
      signal.throwIfAborted()
      if (typeof result === 'string') return { reason: result, threads: [] }
      const reason = result.status === 'approval' || result.status === 'input' ? 'actionableStatus'
        : result.status === 'inactive' ? 'inactiveStatus'
          : !result.changed || result.status === 'queued' || result.status === 'running' ? 'timeout' : 'turnCompleted'
      return { reason, threads: [result] }
    } finally {
      this.pending.delete(source)
      clearTimeout(timer)
      if (!this.pending.size) {
        this.unlisten()
        this.unlisten = undefined
      }
      stop.abort()
      await Promise.allSettled(reads)
    }
  }
}
