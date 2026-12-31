/** On-demand fan-in for the most recent tasks issued by this Agent. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError, ToolContextUnavailableError, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AgentRequest, AgentResult } from './protocol.ts'

type Target = { threadId: string; afterCursor?: string }
type Receipt = {
  address: string
  requestId: string
  followup?: string
  input?: string | undefined
  choice?: string | undefined
  consult?: string | undefined
}
type Observe = (request: AgentRequest, agent: Agent, signal: AbortSignal) => Promise<AgentResult>
type Observation = { threadId: string; status: string; cursor?: string; changed?: boolean }
type WaitResult = {
  reason: 'snapshot' | 'input' | 'timeout' | 'turnCompleted' | 'actionableStatus' | 'inactiveStatus'
  threads: Observation[]
}
const maxTargets = 8
const maxWait = 120_000

function chatName(address: string) {
  return address.replace(/^(?:chat|queue):/u, '').trim()
}

/**
 * Limit conversation tools to independent sessions, including user-created forks.
 * @param agent - Agent preparing or executing a tool call.
 * @returns Whether this is a top-level conversation.
 */
export function isThreadRoot(agent: Agent | undefined): agent is Agent {
  return agent !== undefined && agent.session.header.origin !== 'subagent' && (agent.session.header.delegationDepth ?? 0) === 0
}

/** A sender may only wait on its own admitted tasks. Authorizations are checked again by the transport. */
export class ThreadWaits {
  private readonly receipts = new WeakMap<Agent, Map<string, Receipt>>()
  private readonly pending = new Map<string, { session: Agent['session']; peers: Set<string>; wake: () => void }>()
  private unlisten: (() => void) | undefined

  constructor(private readonly ctx: Context, private readonly observe: Observe, private readonly checkMs: number) {}

  /**
   * Check the original spelling against the peer of an incoming result without resolving a title again.
   * @param agent - Agent that started the task.
   * @param target - incoming peer selector.
   * @param title - original unprefixed address.
   * @returns Whether this Agent still has the matching task receipt.
   */
  sentByTitle(agent: Agent, target: string, title: string): boolean {
    return this.receipts.get(agent)?.get(target)?.address === title
  }

  /**
   * Identify the peer in the human authorization question.
   * @param agent - Initiator requesting an extension.
   * @param target - Verified peer address from the latest report.
   * @returns The original chat selector when still available, otherwise the peer identifier.
   */
  peerLabel(agent: Agent, target: string): string {
    const receipt = this.receipts.get(agent)?.get(target)
    if (receipt?.choice) return receipt.choice
    const address = receipt?.address
    return address && !address.startsWith('reply:') ? chatName(address) : target
  }

  /**
   * Track a new task or the latest follow-up to an existing peer.
   * @param agent - task issuer.
   * @param address - original title or explicit address, or a signed follow-up.
   * @param target - resolved endpoint.
   * @param requestId - stable admission identity.
   * @param input - issuing message, required for an unaddressed wait.
   * @param consult - Identity of the isolated inbox for this receipt.
   * @param choice - Human-selected title for an extension question. The receipt id replaces the search term.
   */
  remember(agent: Agent, address: string, target: string, requestId: string, input?: string, choice?: string, consult?: string): void {
    const recent = this.receipts.get(agent) ?? new Map<string, Receipt>()
    const previous = recent.get(target)
    const followup = address.startsWith('reply:') && address.length > 'reply:'.length ? address : undefined
    if (choice) address = requestId
    if (address.startsWith('reply:') && previous && !previous.address.startsWith('reply:')) {
      address = previous.address
      choice = previous.choice
    }
    for (const [id, item] of recent) if (item.address === address) recent.delete(id)
    recent.delete(target)
    recent.set(target, { consult, address, requestId, input, choice, ...followup === undefined ? {} : { followup } })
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
        + 'Omit targets for the single chat contacted by this request. Otherwise reuse receipt addresses even after a rename. A reply arrives separately. '
        + 'Use timeoutMs 0 for an immediate snapshot. Omit finished targets from the next wait.',
      parameters: {
        targets: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              threadId: { type: 'string', required: true, description: 'Exact title or address used to send the task or its latest follow-up.' },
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
    }), { when: ({ agent }) => isThreadRoot(agent) })
  }

  private reaches(start: string, source: string): boolean {
    const visit = new Set([start])
    for (const id of visit) {
      if (id === source) return true
      for (const next of this.pending.get(id)?.peers ?? []) visit.add(next)
    }
    return false
  }

  private async watch(agent: Agent, task: Target & { target: string; requestId: string; consult?: string | undefined }, budget: number,
    signal: AbortSignal): Promise<Observation> {
    const { threadId, target, requestId, afterCursor } = task
    do {
      const timeoutMs = Math.min(this.checkMs, budget)
      const { progress } = await this.observe({
        action: 'wait', source: agent.session.id, target, requestId, timeoutMs,
        ...(task.consult && { consult: task.consult }),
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
   * @param targets - unique task addresses, or omit to wait for this input's sole peer.
   * @param timeoutMs - one shared deadline across targets and authority checks.
   * @param exec - tool invocation and cancellation.
   * @returns changed status, deadline expiry or a request to process incoming input.
   */
  async wait(targets: readonly Target[] | undefined, timeoutMs: number, exec: ToolRunContext): Promise<WaitResult> {
    const { agent, signal } = exec
    if (!isThreadRoot(agent)) {
      throw new ToolContextUnavailableError('Only a root agent can wait for chat tasks')
    }
    signal.throwIfAborted()
    const recent = this.receipts.get(agent)
    // Only the current request's sole receipt can resolve a picker choice or a changed dispatch prefix.
    if (targets === undefined || targets.length === 1 && targets[0]?.afterCursor === undefined) {
      const input = agent.session.deriveMessages().findLast(message => message.role === 'user' && message.source.kind === 'user')
      const matches = input && recent ? [...recent.values()].filter(item => item.input === input.id) : []
      const only = matches.length === 1 ? matches[0] : undefined
      const name = chatName(targets?.[0]?.threadId ?? '')
      if (only && (targets === undefined || name && !name.startsWith('reply:') && (only.choice || name === chatName(only.address)))) {
        targets = [{ threadId: only.address }]
      }
      if (!targets) throw new ToolArgsError(['Specify which recent chat task to wait for.'])
    }
    if (!targets.length || targets.length > maxTargets || !Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > maxWait) {
      throw new ToolArgsError(['Use 1–8 targets and a timeoutMs from 0 to 120000'])
    }
    const source = agent.session.id
    const peers = new Set<string>()
    const tasks = targets.map((item) => {
      const found = recent && [...recent].find(([id, receipt]) =>
        item.threadId === receipt.address || item.threadId === receipt.followup || id === item.threadId)
      if (!found || (item.afterCursor?.length ?? 0) > 128) throw new ToolArgsError(['Use a recent task address and its cursor'])
      const [target, { requestId, consult }] = found
      if (peers.has(target) || this.reaches(target, source)) throw new ToolArgsError(['Duplicate or circular chat wait'])
      peers.add(target)
      return { ...item, target, requestId, consult }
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
