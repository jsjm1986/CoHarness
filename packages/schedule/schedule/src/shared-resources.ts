/** Turn-scoped reservations for inputs that declare shared resources. */
import { Context, type Plugin } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JobId } from '@deepseek-ai/dsh-jobs'
import { createUserMessage, type MessageId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { resourceBudgetOf, type SharedResourceLease } from '@deepseek-ai/dsh-resource-budget'
import { normalizeResources } from './resource-names.ts'
import type { ScheduleCatalogEntry } from './types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * The message text records the grant or contention. This label only identifies the producer.
     * @persistenceAttribution
     */
    'shared-resources': { kind: 'shared-resources'; form: 'notice'; summary: string }
  }
}

function notice(summary: string, text: string) {
  return createUserMessage({
    source: { kind: 'shared-resources', form: 'notice', summary },
    content: [{ type: 'text', text }],
  })
}

function waitingNotice() {
  return notice('Shared resource requested',
    'Another task is waiting for a shared resource. Finish safely. Handoff is automatic.')
}

interface Resource {
  readonly key: string
  readonly queue: Set<Reservation>
}

interface Reservation {
  readonly agent: Agent
  readonly turn: number
  readonly message: MessageId
  readonly resources: readonly string[]
  readonly targets: readonly Resource[]
  readonly ready: PromiseWithResolvers<void>
  readonly jobs: Set<JobId>
  state: 'waiting' | 'held'
  notified: boolean
  ended: boolean
  lease?: SharedResourceLease
}

interface ResourceCoordinator {
  readonly plugin: Plugin.Object<unknown>
  /** @returns whether a scheduled turn or its jobs still hold or await resources. */
  busy(): boolean
  /**
   * @param sessionId - Original Session bound to the task.
   * @param message - Latest delivery receipt's inbox message, if acknowledged.
   * @returns Live catalog fields for that delivery only.
   */
  activity(sessionId: SessionId, message: MessageId | undefined): Pick<ScheduleCatalogEntry, 'resourceActivity'>
}

/**
 * Bind one coordinator to the Host plugin lifetime. Each execution target has its own resource namespace.
 * @param changed - Publish invalidation after admission, cancellation or release.
 * @returns A Cordis plugin and a read-only lookup for the delivery catalog.
 */
export function sharedResources(changed: () => void): ResourceCoordinator {
  const requests = new Map<MessageId, Reservation>()
  const running = new Map<Session, Reservation>()
  const jobs = new Map<JobId, Reservation>()
  const targets = new Map<string, Resource>()
  let drained: (() => void) | undefined

  function targetFor(session: Session, name: string) {
    const key = JSON.stringify([session.header.sshTarget, name])
    const target = targets.get(key) ?? { key, queue: new Set<Reservation>() }
    targets.set(key, target)
    return target
  }

  function first(target: Resource) {
    return target.queue.values().next().value
  }

  // An earlier waiter keeps its place on every requested key. No partial grant can create a cycle.
  function admit(request: Reservation) {
    if (!request.targets.every(target => first(target) === request)) return
    request.state = 'held'
    running.set(request.agent.session, request)
    request.ready.resolve()
  }

  function remove(request: Reservation) {
    requests.delete(request.message)
    request.lease?.release()
    if (!requests.size) drained?.()
    const candidates = new Set<Reservation>()
    for (const target of request.targets) {
      target.queue.delete(request)
      const head = first(target)
      if (!head) targets.delete(target.key)
      else if (head.state === 'waiting') candidates.add(head)
    }
    for (const candidate of candidates) admit(candidate)
    if (!drained) changed()
  }

  function end(session: Session, turn?: number) {
    const current = running.get(session)
    if (!current || (turn !== undefined && current.turn !== turn)) return
    running.delete(session)
    current.ended = true
    if (!current.jobs.size) remove(current)
  }

  function apply(ctx: Context) {
    const lifetime = new AbortController()
    // During a plugin reload the old owner can still be executing tools.
    // Keep only its settlement listeners alive on the Host until physical work ends.
    const root = ctx[Context.root]
    const offSession = root.on('session/event', (session, event) => {
      if (event.type === 'turn/end') end(session, event.data.turn)
    }, { global: true })
    // A failed turn/end write still leaves the driver idle after its tools settle.
    const offStatus = root.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') end(agent.session)
    }, { global: true })
    const binding = root.inject(['jobs', 'agents'], (scope) => {
      scope.jobs.events.subscribe({ owners: 'all' }, (event) => {
        if (event.type === 'registered' && event.job.owner !== undefined) {
          const owner = scope.agents.get(event.job.owner)
          const request = owner && running.get(owner.session)
          if (request) {
            request.jobs.add(event.job.id)
            jobs.set(event.job.id, request)
          }
        } else if (event.type === 'settled') {
          const request = jobs.get(event.job.id)
          if (!request) return
          jobs.delete(event.job.id)
          request.jobs.delete(event.job.id)
          if (request.ended && !request.jobs.size) remove(request)
        }
      })
    })
    ctx.effect(() => () => {
      drained = () => {
        offSession()
        offStatus()
        void binding.dispose()
      }
      lifetime.abort(new Error('Shared resource coordination stopped'))
      if (!requests.size) drained()
    })
    function notify(owner: Reservation) {
      if (owner.ended || owner.notified || lifetime.signal.aborted) return
      owner.notified = true
      try {
        owner.agent.inject(waitingNotice())
      } catch (error) {
        ctx.logger.warn('Could not deliver the shared resource notice: %s', String(error))
      }
    }
    ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal }, next) => {
      if (step !== 1) return next()
      // The inbox claims at most one next-turn message, after any next-step inputs.
      const message = messages.at(-1)
      if (message?.source.kind !== 'schedule' || message.source.sharedResources === undefined) return next()
      const resources = normalizeResources(message.source.sharedResources, true)
      if (!resources?.length) throw new Error('Invalid shared resource declaration in the inbox')
      const active = AbortSignal.any([signal, lifetime.signal])
      active.throwIfAborted()
      const budget = resourceBudgetOf(ctx)
      if (!budget?.reserveShared && (ctx.get('executionAuthorityRequired') || ctx.get('resourceBudgetRequired'))) throw new Error('Shared resources require the managed Gateway')
      const request: Reservation = {
        agent, turn, message: message.id, resources, ready: Promise.withResolvers(),
        targets: budget?.reserveShared ? [] : resources.map(name => targetFor(agent.session, name)),
        jobs: new Set(), state: 'waiting', notified: false, ended: false,
      }
      requests.set(message.id, request)
      let waited: boolean
      if (budget?.reserveShared) {
        const scope = message.source.gatewayExecutionScope
        try {
          if (!scope?.scopeId || scope.parentSessionId !== agent.id) throw new Error('Missing scheduled resource authority')
          changed()
          request.lease = await budget.reserveShared({
            sessionId: agent.id, scopeId: scope.scopeId, resources, signal: active,
            ...(agent.session.header.sshTarget !== undefined && { sshTarget: agent.session.header.sshTarget }),
          })
          active.throwIfAborted()
        } catch (error) {
          remove(request)
          throw error
        }
        waited = request.lease.waited
        admit(request)
        if (!request.lease.contended) void request.lease.watch(() => { notify(request) })
        changed()
      } else {
        for (const target of request.targets) target.queue.add(request)
        admit(request)
        waited = request.state === 'waiting'
        const cancel = () => {
          if (request.state === 'waiting') {
            remove(request)
            request.ready.reject(active.reason)
          }
        }
        active.addEventListener('abort', cancel, { once: true })
        try {
          changed()
          if (waited) for (const target of request.targets) {
            const owner = first(target)
            if (owner && owner !== request && owner.state === 'held') notify(owner)
          }
          await request.ready.promise
        } finally {
          active.removeEventListener('abort', cancel)
        }
      }
      active.throwIfAborted()
      const decision = await next()
      if (decision.kind === 'reject') return decision
      const summary = waited ? 'Shared resources acquired after waiting' : 'Shared resources acquired'
      const text = summary + ': ' + JSON.stringify(resources) + '. Check device state before acting. Finish device work in this turn. Do not leave detached processes.'
      const messagesWithGrant = [...decision.messages, notice(summary, text)]
      // A third task can already be queued behind the new owner at handoff.
      if (!request.notified && (request.lease?.contended || request.targets.some(target => target.queue.size > 1))) {
        request.notified = true
        messagesWithGrant.push(waitingNotice())
      }
      return { ...decision, messages: messagesWithGrant }
    }, { prepend: true })
  }

  return {
    plugin: { name: 'shared-resources', inject: ['agents'], apply },
    busy: () => requests.size > 0,
    activity(sessionId, message) {
      const request = message === undefined ? undefined : requests.get(message)
      return request?.agent.id === sessionId
        ? { resourceActivity: { state: request.state, resources: request.resources } } : {}
    },
  }
}
