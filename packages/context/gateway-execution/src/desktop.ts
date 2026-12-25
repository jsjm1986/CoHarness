/** Root-owned desktop leases held across driver calls and released after quiescence or prolonged disuse. */
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ComputerUseAuthorization, DesktopActivity, DesktopConfirmationController } from '@deepseek-ai/dsh-computer-use'

const grant = z.object({ status: z.enum(['granted', 'held']), grantId: z.string().min(1),
  fencing: z.number().int().positive(), grantTtlMs: z.number().int().min(3) })
const admission = z.union([grant, z.object({ status: z.literal('queued'), queueId: z.string().min(1), position: z.number().int().positive() }),
  z.object({ status: z.enum(['stopping', 'released', 'cancelled', 'expired', 'unknown']) })])
const heartbeat = z.object({ status: z.enum(['held', 'stopping', 'lost']) })
type Grant = z.infer<typeof grant>

/** Lease loss applies to the shared resource even when the caller changes. */
class DesktopLeaseLostError extends Error {}

/** A participant can resolve this refusal by applying for the desktop in the conversation. */
export class DesktopApplicationRequiredError extends Error {
  constructor() {
    super('No desktop operation ran: a participant in this conversation has not applied to use the desktop, or the application expired after disuse. Ask the user to choose "Request desktop access" in this conversation, then try again.')
    this.name = 'DesktopApplicationRequiredError'
  }
}

/** Deployment-owned transport and live ownership, independent of browser request assertions. */
export interface DesktopExecutionHost {
  /** Capture caller execution, or the root projection after its driver call ends. */
  bind?(agent: Agent, source: 'caller' | 'root'): <T>(operation: () => Promise<T>) => Promise<T>
  /** Resolve the actual root; a historical Session parent is insufficient. */
  root(agent: Agent): Agent
  /** Recheck qualification, application and runtime liveness for the exact caller. */
  authorize(agent: Agent, signal: AbortSignal): Promise<void>
  /** Send a server-authenticated operation for this live caller or retained cleanup root. */
  request(agent: Agent, action: string, body: object, signal: AbortSignal): Promise<unknown>
  /** Whether the complete live root, descendants and owned jobs have settled. */
  idle(root: Agent): boolean
  /** Whether this account's input belongs to the Agent's current execution. */
  participates(agent: Agent, userId: number): boolean
  /** Announce a changed phase of one root workflow. */
  changed(root: Agent): void
  /** The root no longer requests or holds the desktop. */
  released(root: Agent): void
  /** Own cleanup that no caller awaits, including its failure report. */
  background(task: Promise<unknown>): void
}

/** Deployment intervals in milliseconds. */
export interface DesktopTiming {
  /** Queue polling and maximum lease-renewal interval. */
  readonly pollMs: number
  /** Maximum wait for lease cleanup. */
  readonly cleanupMs: number
  /** Time without a driver operation before the lease is released. */
  readonly idleMs: number
  /** Maximum time one operation waits for participants to apply. */
  readonly applicationWaitMs: number
}

/** Frames delivered to one account during a workflow. */
interface Viewer { readonly admitted: Promise<unknown>; frames: number }

interface Workflow {
  root: Agent
  actor: Agent
  binding: <T>(operation: () => Promise<T>) => Promise<T>
  actorGeneration: number
  requestId: string
  controller: AbortController
  watch: AbortController
  tail: Promise<void>
  monitor: Promise<void>
  grant?: Grant
  pending: number
  insideDriver: boolean
  uncertain: boolean
  requested: boolean
  activity?: DesktopActivity
  /** Settled when a participant applies, so a waiting operation rechecks its authority. */
  applied: PromiseWithResolvers<void>
  idleTimer?: ReturnType<typeof setTimeout>
  viewers: Map<number, Viewer>
  closing?: Promise<void>
}

/** Follow a promise until cancellation without retaining the listener. */
async function until(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const abort = () => { cancelled.reject(signal.reason) }
  signal.addEventListener('abort', abort, { once: true })
  try { await Promise.race([promise, cancelled.promise]) } finally { signal.removeEventListener('abort', abort) }
}

/** One deployment desktop; actions in one root are serialized while the whole workflow owns its lease. */
export class GatewayDesktopPolicy implements ComputerUseAuthorization {
  private readonly workflows = new Map<Agent, Workflow>()
  /** Lease failures found between operations, reported once to the next operation of that turn. */
  private readonly lost = new WeakMap<Agent, unknown>()
  private stopped = false
  readonly confirmation?: DesktopConfirmationController

  constructor(
    private readonly host: DesktopExecutionHost,
    private readonly timing: DesktopTiming,
    confirmation?: DesktopConfirmationController,
  ) {
    if (confirmation !== undefined) this.confirmation = {
      read: (agent, signal) => confirmation.read(agent, signal),
      set: async (agent, expected, confirmed, signal) => {
        const root = this.host.root(agent), pending = this.workflows.get(root)
        // Settle an ungranted request first, so revocation of the application does not also stop the conversation's turn.
        if (!confirmed && pending !== undefined && pending.grant === undefined
          && this.host.participates(pending.actor, (await confirmation.read(agent, signal)).userId)) await this.decline(pending)
        const saved = await confirmation.set(agent, expected, confirmed, signal)
        if (confirmed) this.workflows.get(root)?.applied.resolve()
        return saved
      },
    }
  }

  /**
   * Admit the exact caller, then execute under root ownership and live lease renewal.
   * @param execution - original tool caller and cancellation.
   * @param operation - actual native or MCP effect.
   * @returns the result only if cancellation and current authority still permit delivery.
   */
  async run<T>(execution: ToolExecution, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.stopped || execution.agent === undefined) throw new Error('Desktop execution policy is unavailable.')
    execution.signal.throwIfAborted()
    const actor = execution.agent, root = this.host.root(actor)
    const binding = this.bind(actor, 'caller')
    let workflow = this.workflows.get(root)
    if (workflow?.closing !== undefined) {
      await workflow.closing
      return binding(() => this.run(execution, operation))
    }
    if (workflow === undefined) {
      if (this.lost.has(root)) {
        const error = this.lost.get(root)
        this.lost.delete(root)
        throw error
      }
      workflow = { root, actor, binding, actorGeneration: 0, requestId: randomUUID(),
        controller: new AbortController(), watch: new AbortController(), applied: Promise.withResolvers(), viewers: new Map(),
        tail: Promise.resolve(), monitor: Promise.resolve(), pending: 0, insideDriver: false, uncertain: false, requested: false }
      this.workflows.set(root, workflow)
    }
    const current = workflow
    clearTimeout(current.idleTimer)
    current.pending++
    const work = current.tail.then(async () => {
      const signal = AbortSignal.any([execution.signal, current.controller.signal])
      signal.throwIfAborted()
      current.actor = actor
      current.binding = binding
      current.actorGeneration++
      await this.admit(current, signal)
      if (this.host.root(actor) !== root) throw new Error('Desktop runtime ownership changed.')
      if (current.grant === undefined) await this.acquire(current, signal)
      await binding(() => this.checkLease(current, actor, signal, true))
      signal.throwIfAborted()
      if (this.host.root(actor) !== root) throw new Error('Desktop runtime ownership changed.')
      current.insideDriver = true
      try {
        const result = await operation(signal)
        signal.throwIfAborted()
        await binding(() => this.host.authorize(actor, signal))
        await binding(() => this.checkLease(current, actor, signal, true))
        signal.throwIfAborted()
        return result
      } catch (error) {
        current.uncertain = true
        current.controller.abort(error)
        throw error
      } finally {
        current.insideDriver = false
        current.actor = root
        current.binding = this.bind(root, 'root')
        current.actorGeneration++
      }
    }).catch((error: unknown) => { current.controller.abort(error); throw error })
    current.tail = work.then(() => undefined, () => undefined)
    try { return await work } finally {
      current.pending--
      if (current.pending === 0) {
        if (current.controller.signal.aborted || this.host.idle(root)) await this.close(current)
        else current.idleTimer = setTimeout(() => { this.host.background(this.close(current)) }, this.timing.idleMs)
      }
    }
  }

  async preview<T>(agent: Agent, viewer: number, signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T | undefined>): Promise<T | undefined> {
    signal.throwIfAborted()
    const workflow = this.workflows.get(this.host.root(agent)), grantId = workflow?.grant?.grantId
    if (workflow === undefined || grantId === undefined || workflow.closing !== undefined) return undefined
    const lease = AbortSignal.any([workflow.controller.signal, workflow.watch.signal])
    const active = AbortSignal.any([signal, lease])
    try {
      active.throwIfAborted()
      const frame = await operation(active)
      active.throwIfAborted()
      if (frame === undefined) return undefined
      let entry = workflow.viewers.get(viewer)
      if (entry === undefined) {
        entry = { admitted: this.host.request(workflow.root, 'view-start', { grantId }, active), frames: 0 }
        workflow.viewers.set(viewer, entry)
      }
      try { await entry.admitted } catch (error) {
        if (workflow.viewers.get(viewer) === entry) workflow.viewers.delete(viewer)
        throw error
      }
      active.throwIfAborted()
      entry.frames++
      return frame
    } catch (error) {
      signal.throwIfAborted()
      if (lease.aborted) return undefined
      throw error
    }
  }

  root(agent: Agent): Agent { return this.host.root(agent) }

  activity(agent: Agent, userId: number): DesktopActivity | undefined {
    const workflow = this.workflows.get(this.host.root(agent))
    return workflow?.activity?.phase === 'applying' && !this.host.participates(workflow.actor, userId) ? undefined : workflow?.activity
  }

  /**
   * Release an idle root after every driver call and owned job has settled.
   * @param root - exact root from the live registry, or its disposal event.
   */
  async settled(root: Agent): Promise<void> {
    if (this.host.idle(root)) this.lost.delete(root)
    const workflow = this.workflows.get(root)
    if (workflow !== undefined && workflow.pending === 0 && this.host.idle(root)) await this.close(workflow)
  }

  /**
   * Stop new calls, cancel admitted work and await every owned cleanup operation.
   * Unknown driver drainage remains stopping at the coordinator.
   */
  async dispose(): Promise<void> {
    this.stopped = true
    const workflows = [...this.workflows.values()]
    for (const workflow of workflows) workflow.controller.abort(new Error('Desktop execution policy stopped.'))
    await Promise.all(workflows.map(async (workflow) => { await workflow.tail; await this.close(workflow) }))
  }

  /** Refuse a request that has not reached the desktop; a held lease follows ordinary revocation. */
  private async decline(workflow: Workflow): Promise<void> {
    if (workflow.grant !== undefined) return
    workflow.controller.abort(new Error('The user declined this desktop request. Continue without the desktop or ask before requesting it again.'))
    await workflow.tail
    await this.close(workflow)
  }

  private bind(agent: Agent, source: 'caller' | 'root'): <T>(operation: () => Promise<T>) => Promise<T> {
    return this.host.bind?.(agent, source) ?? (operation => operation())
  }

  private enter(workflow: Workflow, activity: DesktopActivity | undefined): void {
    const previous = workflow.activity
    if (previous?.phase === activity?.phase
      && (previous?.phase !== 'waiting' || activity?.phase !== 'waiting' || previous.position === activity.position)) return
    if (activity === undefined) delete workflow.activity
    else workflow.activity = activity
    this.host.changed(workflow.root)
  }

  /** Authorize the caller, waiting only for an application that a participant can still submit. */
  private async admit(workflow: Workflow, signal: AbortSignal): Promise<void> {
    const deadline = AbortSignal.timeout(this.timing.applicationWaitMs)
    for (;;) {
      const applied = workflow.applied = Promise.withResolvers()
      try {
        await workflow.binding(() => this.host.authorize(workflow.actor, signal))
        return
      } catch (error) {
        if (!(error instanceof DesktopApplicationRequiredError) || workflow.grant !== undefined || deadline.aborted) throw error
        this.enter(workflow, { phase: 'applying' })
        try { await until(applied.promise, AbortSignal.any([signal, deadline])) } catch {
          // Either signal ended the wait: caller cancellation keeps its own reason, and expiry reports the missing application.
          signal.throwIfAborted()
          throw error
        }
      }
    }
  }

  private async acquire(workflow: Workflow, signal: AbortSignal): Promise<void> {
    workflow.requested = true
    let response = admission.parse(await workflow.binding(() => this.host.request(workflow.actor, 'acquire', { requestId: workflow.requestId }, signal)))
    while (response.status === 'queued') {
      this.enter(workflow, { phase: 'waiting', position: response.position })
      // The timer rejects only on cancellation; report the caller's or participant's own reason.
      await delay(this.timing.pollMs, undefined, { signal }).catch(() => { signal.throwIfAborted() })
      await workflow.binding(() => this.host.authorize(workflow.actor, signal))
      response = admission.parse(await workflow.binding(() => this.host.request(workflow.actor, 'status', { requestId: workflow.requestId }, signal)))
    }
    if (!('grantId' in response)) {
      throw new Error(response.status === 'expired'
        ? 'The desktop stayed in use by another conversation until this request expired. Try again later.'
        : 'The desktop request ended before it was granted. Try again.')
    }
    workflow.grant = response
    workflow.monitor = this.renew(workflow)
    this.enter(workflow, { phase: 'held' })
  }

  private async renew(workflow: Workflow): Promise<void> {
    const held = workflow.grant
    /* v8 ignore next -- acquire() assigns workflow.grant synchronously before starting this monitor. */
    if (held === undefined) throw new Error('Desktop lease is not held.')
    const interval = Math.min(this.timing.pollMs, Math.floor(held.grantTtlMs / 3))
    const signal = AbortSignal.any([workflow.controller.signal, workflow.watch.signal])
    try {
      while (!signal.aborted) {
        await delay(interval, undefined, { signal })
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(interval)])
        const generation = workflow.actorGeneration, actor = workflow.actor, binding = workflow.binding
        try {
          await binding(() => this.host.authorize(actor, deadline))
          if (generation !== workflow.actorGeneration) continue
          await binding(() => this.checkLease(workflow, actor, deadline, workflow.insideDriver))
        } catch (error) {
          if (generation !== workflow.actorGeneration && !(error instanceof DesktopLeaseLostError)) continue
          throw error
        }
      }
    } catch (error) {
      if (workflow.watch.signal.aborted) return
      if (workflow.insideDriver) workflow.uncertain = true
      workflow.controller.abort(error)
      if (workflow.pending > 0) return
      // No driver call is in flight, so release now instead of letting the lease time out as uncertain.
      if (!(error instanceof DesktopApplicationRequiredError)) this.lost.set(workflow.root, error)
      this.host.background(this.close(workflow))
    }
  }

  /** `active` postpones expiry of the participants' applications; an unused lease does not. */
  private async checkLease(workflow: Workflow, actor: Agent, signal: AbortSignal, active: boolean): Promise<void> {
    const grantId = workflow.grant?.grantId
    /* v8 ignore next -- run() and renew() invoke this only while workflow.grant is assigned. */
    if (grantId === undefined) throw new Error('Desktop lease is not held.')
    const result = heartbeat.parse(await this.host.request(actor, 'heartbeat', { grantId, active }, signal))
    signal.throwIfAborted()
    if (result.status !== 'held') throw new DesktopLeaseLostError('Desktop lease is stopping or lost.')
  }

  private close(workflow: Workflow): Promise<void> {
    return workflow.closing ??= (async () => {
      clearTimeout(workflow.idleTimer)
      workflow.watch.abort()
      await workflow.monitor
      await workflow.tail
      const signal = AbortSignal.timeout(this.timing.cleanupMs)
      try {
        if (workflow.grant === undefined) {
          if (workflow.requested) await this.host.request(workflow.root, 'cancel', { requestId: workflow.requestId }, signal)
        } else {
          const { grantId } = workflow.grant
          // An unrecorded viewing end must not keep the desktop from the next conversation.
          for (const [userId, { frames }] of workflow.viewers) if (frames > 0) {
            this.host.background(this.host.request(workflow.root, 'view-end', { grantId, userId, frames }, signal))
          }
          await this.host.request(workflow.root, workflow.uncertain ? 'stop' : 'release', { grantId }, signal)
        }
      } finally {
        this.workflows.delete(workflow.root)
        this.enter(workflow, undefined)
        this.host.released(workflow.root)
      }
    })()
  }
}
