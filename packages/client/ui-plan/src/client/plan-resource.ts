/**
 * Read immutable plan arguments through the Session-owned call-history
 * channel: the Server resolves the exact invocation by callId and the
 * registered Conversation definitions re-assemble it, so the preview never
 * touches the visible history window. Reads ride `sessions.retain`, which
 * owns generation lifetime and direct-subagent addressing.
 */
import type { ISessions, SessionTarget } from '@deepseek-ai/dsh-client-runtime/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionReference } from '@deepseek-ai/dsh-client-runtime/client'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { parsePlanAddress, type PlanAddress, type SubmittedPlan } from './plan.ts'

declare module '@deepseek-ai/dsh-client-runtime/client' {
  interface SessionReferenceSourceMap {
    /** Plan-preview history reads retaining the addressed Session. */
    planPreview: true
  }
}

/** A failed plan read's stable diagnostic. */
export interface PlanFailure {
  readonly code: string
  readonly message: string
}

/** One address's read state: nothing publishes until a load is requested. */
export type PlanRead =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly plan: SubmittedPlan }
  | { readonly status: 'failed'; readonly failure: PlanFailure }

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Cache successful reads by resource address. A failed read can be retried
 * explicitly. Concurrent callers share one read, cleared on connection replacement,
 * cancelled on disposal.
 */
export class PlanReadStore {
  /** Published per-address plan reads for the current connection generation. */
  readonly state = createSnapshotStore<Record<string, PlanRead | undefined>>({})
  private readonly lifetime = new AbortController()
  /** The connection generation the current states belong to; a reset aborts it so no older read publishes. */
  private generation = new AbortController()
  private readonly reads = new Map<string, Promise<void>>()
  private readonly pending = new Set<Promise<void>>()

  constructor(private readonly sessions: ISessions) {}

  /**
   * Read one address, reusing a successful or pending read.
   * @param address - the plan resource address a Sidebar body is showing.
   * @returns after the read settles; the state it publishes carries the outcome.
   */
  load(address: string): Promise<void> {
    if (this.lifetime.signal.aborted) return Promise.resolve()
    const existing = this.reads.get(address)
    if (existing !== undefined) return existing
    if (this.state.getSnapshot()[address]?.status === 'ready') return Promise.resolve()
    const { promise, resolve } = Promise.withResolvers<void>()
    const task = promise.finally(() => {
      this.pending.delete(task)
      if (this.reads.get(address) === task) this.reads.delete(address)
    })
    this.reads.set(address, task)
    this.pending.add(task)
    resolve(this.read(address, AbortSignal.any([this.lifetime.signal, this.generation.signal])))
    return task
  }

  /** Forget every state and abandon in-flight reads; a replaced connection may reach a Host that no longer serves them. */
  reset(): void {
    this.generation.abort()
    this.generation = new AbortController()
    this.reads.clear()
    this.state.set({})
  }

  /** Cancel outstanding reads and wait until none can publish state. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    this.state.set({})
    await Promise.all(this.pending)
  }

  private async read(address: string, signal: AbortSignal): Promise<void> {
    this.state.update((state) => { state[address] = { status: 'loading' } })
    let next: PlanRead
    const target = parsePlanAddress(address)
    if (target === undefined) {
      next = { status: 'failed', failure: { code: 'plan/invalid-address', message: 'The plan address is malformed.' } }
    } else {
      try {
        const found = await this.readPlan(target, signal)
        next = 'plan' in found
          ? { status: 'ready', plan: found.plan }
          : { status: 'failed', failure: found }
      } catch (error) {
        // An aborted read publishes nothing; the stale generation must not overwrite a newer state.
        if (signal.aborted) return
        next = { status: 'failed', failure: { code: 'plan/read-failed', message: messageOf(error) } }
      }
    }
    if (!signal.aborted) this.state.update((state) => { state[address] = next })
  }

  private async readPlan(target: PlanAddress, signal: AbortSignal): Promise<{ plan: SubmittedPlan } | PlanFailure> {
    signal.throwIfAborted()
    const session = target.session
    const resolved: SessionTarget | undefined = session.kind === 'session'
      ? session.sessionId
      : session.mode === 'unknown' ? undefined
        : { parentSessionId: session.parentSessionId, childSessionId: session.childSessionId, mode: session.mode }
    if (resolved === undefined) return { code: 'plan/unavailable', message: 'The Session this plan belongs to cannot be resolved.' }
    let reference: SessionReference | undefined
    let failureCode = 'plan/unavailable'
    const cancelled = Promise.withResolvers<never>()
    const cancel = () => { cancelled.reject(signal.reason) }
    const history = async (held: SessionReference) => {
      await held.ready
      signal.throwIfAborted()
      failureCode = 'plan/read-failed'
      return held.binding.session.readCallHistory(target.callId, signal)
    }
    try {
      reference = this.sessions.retain(resolved, { source: 'planPreview', signal })
      signal.throwIfAborted()
      signal.addEventListener('abort', cancel, { once: true })
      const snapshot = await Promise.race([history(reference), cancelled.promise])
      signal.throwIfAborted()
      for (const node of snapshot.nodes.values()) {
        if (node.kind !== 'submitted-plan') continue
        const plan = (node as ChatNode<'submitted-plan'>).data
        if (plan.callId === target.callId) return { plan }
      }
      return { code: 'plan/not-found', message: 'The submitted plan was not found in this Session.' }
    } catch (error) {
      if (signal.aborted) throw error
      return { code: failureCode, message: messageOf(error) }
    } finally {
      signal.removeEventListener('abort', cancel)
      reference?.release()
    }
  }
}
