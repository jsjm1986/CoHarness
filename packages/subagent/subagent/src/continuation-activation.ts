/**
 * Process-local Activation ownership for continuable subagents: admission,
 * parent-child residency, serialized delivery, settlement, and disposal.
 *
 * The continuation manager owns durable request orchestration and delegates
 * every mutable residency decision to this registry, so delivery and teardown
 * share one child lock and one Activation map.
 *
 * @module @deepseek-ai/dsh-subagent/continuation-activation
 */

import { executionAuthorityOf, type ExecutionInheritance } from '@deepseek-ai/dsh-execution-authority'
import { FiberState, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {
  Agent,
  AgentHandle,
  AgentOptions,
  CreateAgentOptions,
} from '@deepseek-ai/dsh-agent'
import { errorChain } from '@deepseek-ai/dsh-llm'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type {
  SessionEvent,
  SessionId,
  SessionLogOffset as SessionLogOffsetType,
  UserMessage,
} from '@deepseek-ai/dsh-session'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { attachStructuredRuntime } from './structured.ts'
import type { StructuredAttachment } from './structured.ts'
import {
  appendDelegatedPolicyOverrides,
  applyChildComposition,
} from './child-agent.ts'
import type { ChildComposition, DelegatedPolicyOverrides } from './child-agent.ts'
import { createSettlementMessage } from './continuation-messages.ts'
import type { SubagentDescriptorData } from './descriptor.ts'
import { SubagentError } from './error.ts'
import { agentAddress } from './names.ts'
import { SubagentInbox } from './inbox.ts'
import type { SubagentDelivery } from './inbox.ts'
import type { ActivationObserver, ActivationTerminal } from './lifecycle.ts'

/** Process-local slots shared through uninterrupted continuable parent links. */
class ActivationPool {
  private readonly slots = new Set<symbol>()

  get running(): number { return this.slots.size }

  /** Reserve before reconstruction; the returned release also tolerates unpublished rollback. */
  reserve(capacity: number): () => void {
    if (this.slots.size >= capacity) {
      throw new SubagentError(
        `subagent limit reached (active child limit: ${capacity}); wait for an existing child to finish `
        + 'or complete this work with the current agents',
        'ACTIVATION_LIMIT_REACHED',
      )
    }
    const slot = Symbol()
    this.slots.add(slot)
    return () => { this.slots.delete(slot) }
  }
}

/**
 * One residency epoch for a reconstructed continuable child Agent. It directly
 * owns the published `AgentHandle`; the registry's private activation-owner
 * scope is its structural Cordis owner.
 */
export interface Activation {
  /** Shared capacity for this Activation and all its continuable descendants. */
  readonly pool: ActivationPool
  /** Return this epoch's slot after its handle has finished disposal. */
  readonly releaseSlot: () => void
  /** The durable child this Activation is an epoch of. */
  readonly childId: SessionId
  /** Exact live subagent tree root owning this epoch and its shared capacity. */
  readonly root: Agent
  /** Verified durable creation ancestors, from subagent tree root to direct creator. */
  readonly ancestors: readonly SessionId[]
  /** Slash-separated names from the root; undefined when this child or a creator below the root has no name. */
  readonly path: string | undefined
  /**
   * The durable direct parent, stored because settlement delivery must resolve
   * that parent after the child handle is gone. {@link ancestry} cannot answer
   * it: a `WeakSet` is not enumerable, and the child's own header is only
   * reachable through a handle disposal has already released.
   */
  readonly parentSession: SessionId
  /** The provider name recorded in the durable descriptor. */
  readonly provider: string
  /** The retained live Agent handle, disposed exactly once at settlement. */
  readonly handle: AgentHandle
  /** The Activation-local admission and close wrapper around the handle's Agent inbox. */
  readonly inbox: SubagentInbox
  /**
   * Whether this member's settlement notice omits its closing text: set when
   * the child's last accepted action was a message to its direct parent.
   */
  omitClosingText: boolean
  /**
   * Exact live Agent ancestry observed when this Activation materialized.
   * Weak membership preserves host-scope identity across an intermediate
   * ancestor leaving the registry without retaining that ancestor's runtime.
   */
  readonly ancestry: WeakSet<Agent>
  /**
   * Session ids of the child Activations this one owns. Because one Session has
   * at most one live Activation, the id identifies the live child without
   * another runtime-incarnation reference. Non-empty blocks settlement.
   */
  readonly ownedChildren: Set<SessionId>
  /** The lifecycle observer that emits this epoch's start and terminal edges. */
  readonly observer: ActivationObserver
  /**
   * Scoped structured-output attachment when this epoch's child carried an
   * `outputSchema`; its committed value joins the terminal the observer
   * captures, and its admission state closes child-bound input once a result
   * stages.
   */
  readonly structured: StructuredAttachment | undefined
  /**
   * Whether any delivery to this child was ever accepted. A materialization
   * rolled back before its first acceptance is a child the caller was told does
   * not exist, so its teardown owes the parent no settlement account.
   */
  announced: boolean
  /** Renewed whenever a settlement watcher must re-check residency state. */
  poke: PromiseWithResolvers<undefined>
}

/** Inputs shared by fresh and resumed Activation materialization. */
export interface MaterializeInputs {
  childId: SessionId
  provider: string
  /**
   * The exact live direct parent, present only for a fresh creation or a
   * delivery that holds live direct-parent authority; a member resumed under
   * its tree root has none.
   */
  parent?: Agent
  /** Live composition owner for a member restored through tree membership. */
  compositionParent?: Agent
  /** Exact live subagent tree root owning this residency epoch and its pool. */
  root: Agent
  /** Verified durable creation ancestors, from subagent tree root to direct creator. */
  ancestors: readonly SessionId[]
  /** Slash-separated names from the root; undefined when any link is unnamed. */
  path: string | undefined
  /**
   * Creation inputs; absent for a cold resume, which loads the persisted
   * session — including the delegation policy events a fresh creation seeded,
   * so a resume never re-captures the parent's policy.
   */
  create?: {
    /** Absolute directory captured from the initial request. */
    cwd: string
    seed: readonly SessionEvent[] | undefined
    meta: NonNullable<CreateAgentOptions['meta']>
    /** Exact parent-log prefix length inside {@link seed}. */
    inheritedEventCount: SessionLogOffsetType
    /** Policy captured at delegation: the parent's sandbox override plus the approval pin. */
    delegatedPolicies: DelegatedPolicyOverrides
    /** Child-owned composition record appended after the inherited marker. */
    descriptor: SubagentDescriptorData
  }
  agentOptions: AgentOptions
  composition: ChildComposition
  /**
   * Per-activation structured-output schema a fresh creation attaches to the
   * child; cold resume restores none — the descriptor keeps it out of durable
   * composition because it budgets one activation's result contract.
   */
  outputSchema?: ObjectJsonSchema
  signal: AbortSignal
}

/**
 * One admitted materialization and the exact live ancestry observed at its
 * synchronous admission point. Retaining identities lets a scoped teardown
 * keep waiting even if an intermediate Agent leaves the registry meanwhile.
 */
interface Materialization {
  readonly lineage: readonly Agent[]
  readonly settled: Promise<void>
}

/** Residency state observed by the natural-settlement watcher. */
type SettlementState = 'closed' | 'retry' | 'wait' | 'ready'

interface ActivationQuotaReservation {
  transfer(): void
  release(): void
}

/** Result of the final child-lock settlement decision. */
type SettlementAttempt =
  | Exclude<SettlementState, 'ready'>
  | { readonly done: Promise<void> }

/** Serialize each durable child's delivery, release, and disposal. */
export class ChildLock {
  private tails = new Map<SessionId, Promise<unknown>>()

  /**
   * Run `operation` after every previously queued operation for `childId`.
   * @param childId - the durable child whose operations are linearized.
   * @param operation - the critical section to run in order.
   * @returns the operation's own settlement.
   */
  run<T>(childId: SessionId, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(childId) ?? Promise.resolve()
    const result = previous.then(operation, operation)
    // Absorb rejections in the chaining tail so one failed critical section
    // cannot reject an unrelated later caller.
    const tail = result.then(() => undefined, () => undefined)
    this.tails.set(childId, tail)
    void tail.then(() => {
      if (this.tails.get(childId) === tail) this.tails.delete(childId)
    })
    return result
  }
}

/** Own the complete process-local lifetime of continuable child Activations. */
export class ContinuableActivationRegistry {
  /** Child session id → its live Activation. Process-local, never durable. */
  private readonly resident = new Map<SessionId, Activation>()
  /** Child session id → the exact live Activation that owns it. */
  private readonly childOwners = new Map<SessionId, Activation>()
  /** Materializations admitted before drain, tracked through publication or rollback. */
  private readonly materializations = new Set<Materialization>()
  private pendingActivations = 0
  private readonly pendingActivationsByParent = new Map<SessionId, number>()
  private readonly activationsByParent = new Map<SessionId, number>()
  /** Root identities retain their pool across child settlement without retaining dead roots. */
  private readonly rootPools = new WeakMap<Agent, ActivationPool>()
  /** Per-child serializer shared by delivery, release, and disposal. */
  readonly locks = new ChildLock()
  /** Structural Cordis owner of every Activation handle. */
  readonly ownerCtx: Context
  /**
   * Exact roots whose host teardown has begun, with the live lineage members
   * observed under each root. Entries remain until that exact root leaves the
   * Agent registry, closing admission throughout its host's teardown without
   * poisoning a later same-id replacement.
   */
  private readonly closingScopes = new Map<Agent, Set<Agent>>()
  private draining = false

  /**
   * Build one registry inside the service's Agent-injected context.
   * @param ctx - context providing Agents, Sessions, and teardown ownership.
   * @param observeActivation - build the lifecycle observer for one residency epoch.
   * @param limits - read the current residency quotas at each admission.
   * @param maxActiveSubagents - read the current shared-pool capacity at each admission.
   */
  constructor(
    private readonly ctx: Context,
    private readonly observeActivation: (
      provider: string,
      childId: SessionId,
      carrier: Agent,
      parentSessionId: SessionId,
    ) => ActivationObserver,
    private readonly limits: () => { maxActivations: number; maxActivationsPerParent: number },
    private readonly maxActiveSubagents: () => number,
  ) {
    // Ordinary Cordis owner effects unwind in reverse registration order, which
    // cannot express the dynamic child graph. The drain runs while the idle
    // veto and the private scope are live, so structural handle disposal
    // cannot bypass child-first ordering.
    const scope = ctx.plugin(function activationOwner() {})
    this.ownerCtx = scope.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.closingScopes.delete(agent)
    })
    ctx.effect(function* (this: ContinuableActivationRegistry) {
      yield scope.dispose
      yield ctx.on('agent/idle-release-check', ({ agent }) => (this.pendingActivationsByParent.get(agent.id) ?? 0) > 0
        || (this.activationsByParent.get(agent.id) ?? 0) > 0
        || [...this.materializations].some(operation => operation.lineage.includes(agent)) ? 'busy' : undefined, { global: true })
      yield () => this.drain()
    }.bind(this), 'subagents.continuations()')
  }

  /**
   * Return the live Activation for a durable child id, if resident.
   * @param childId - durable child session id to look up.
   * @returns the process-local Activation, or `undefined` when it is not resident.
   */
  get(childId: SessionId): Activation | undefined {
    return this.resident.get(childId)
  }

  /**
   * Reject one child identity already owned by a live Agent or Session.
   * @param childId - proposed durable child session id.
   */
  assertChildIdAvailable(childId: SessionId): void {
    if (this.ctx.agents.get(childId) !== undefined || this.ctx.get('sessions')?.get(childId) !== undefined) {
      throw new SubagentError(`subagent "${childId}" already exists`, 'DUPLICATE_CHILD')
    }
  }

  /**
   * Pre-register `childId` in a continuation-managed parent's owned set so the
   * parent cannot settle while a caller is still establishing or resuming that
   * child. Returns a releaser for the failure path; it removes only a hold
   * this call added, and leaves ownership in place once a live Activation for
   * the child exists.
   * @param parent - the live direct parent the operation is admitted under.
   * @param childId - the durable child the operation addresses.
   * @returns the failure-path releaser; a no-op when nothing was added.
   */
  holdOwnership(parent: Agent, childId: SessionId): () => void {
    const parentActivation = this.resident.get(parent.id)
    if (parentActivation === undefined || parentActivation.handle.agent !== parent) return () => {}
    if (parentActivation.inbox.closing !== undefined) {
      throw new SubagentError(
        `subagent parent "${parent.id}" is being disposed; the child was not established`,
        'ACTIVATION_CLOSING',
      )
    }
    if (parentActivation.ownedChildren.has(childId)) return () => {}
    parentActivation.ownedChildren.add(childId)
    return () => {
      const live = this.resident.get(childId)
      /* v8 ignore next 4 -- reaching this arm needs another delivery to establish the child
       * between this operation's failure and its releaser running, which no test can schedule
       * deterministically: the ownership edge then belongs to that live Activation, so the
       * conservative keep leaves it for finishDisposal's releaseOwnership. */
      if (live !== undefined && live.inbox.closing === undefined) return
      if (parentActivation.ownedChildren.delete(childId)) this.wake(parentActivation)
    }
  }

  /**
   * Interrupt one live continuable child's current turn under the supplied authority.
   * @param targetSessionId - the durable child session id to interrupt.
   * @param authority - the human parent address or exact live ancestor Agent.
   */
  interrupt(
    targetSessionId: SessionId,
    authority:
      | { readonly kind: 'user'; readonly parentSessionId: SessionId }
      | { readonly kind: 'ancestor'; readonly agent: Agent },
  ): void {
    if (authority.kind === 'ancestor') {
      const caller = authority.agent
      if (this.ctx.agents.get(caller.id) !== caller) {
        throw new SubagentError(
          `interrupting "${targetSessionId}" requires the exact live ancestor agent`,
          'UNAUTHORIZED',
        )
      }
      if (caller.id === targetSessionId) {
        throw new SubagentError(
          `agent "${caller.id}" cannot interrupt itself`,
          'UNAUTHORIZED',
        )
      }
    }
    const activation = this.resident.get(targetSessionId)
    if (activation === undefined) return
    if (authority.kind === 'user') {
      if (activation.handle.agent.session.header.parentSession !== authority.parentSessionId) {
        throw new SubagentError(
          `subagent "${targetSessionId}" belongs to another parent session`,
          'UNAUTHORIZED',
        )
      }
    } else if (!activation.ancestry.has(authority.agent)) {
      throw new SubagentError(
        `subagent "${targetSessionId}" is not a live descendant of agent "${authority.agent.id}"`,
        'UNAUTHORIZED',
      )
    }
    // Disposal already stopped the target with a whole-Activation teardown;
    // a second cancel would be a redundant signal on a closing handle.
    if (activation.inbox.closing !== undefined) return
    activation.handle.agent.cancel(
      authority.kind === 'user' ? { kind: 'user' } : { kind: 'parent' },
      { keepInbox: true },
    )
  }

  /**
   * Send through a receiving parent's Activation inbox when it has one.
   * @param parent - exact live Agent receiving the message.
   * @param message - durable user message to deliver.
   * @param delivery - receiving inbox destination.
   */
  sendWaking(parent: Agent, message: UserMessage, delivery: SubagentDelivery): void {
    const parentActivation = this.resident.get(parent.id)
    if (parentActivation !== undefined && parentActivation.handle.agent === parent) {
      try {
        parentActivation.inbox.deliver(message, delivery)
      } finally {
        this.wake(parentActivation)
      }
      return
    }
    if (delivery === 'steer') parent.steer(message)
    else parent.followup(message)
  }

  /**
   * Close admission, await every already-admitted materialization through
   * publication or rollback, then dispose the stable live Activation graph
   * child-first.
   */
  async drain(): Promise<void> {
    this.draining = true
    await Promise.all([...this.materializations].map(materialization => materialization.settled))
    await this.disposeRoots([...this.resident.values()], 'activation(s)')
  }

  /**
   * Stop only the continuable descendants of exact live host-owned parents.
   * @param parents - exact live roots whose continuable descendants must stop.
   */
  async drainDescendants(parents: readonly Agent[]): Promise<void> {
    const roots = new Set(parents.filter(parent => this.ctx.agents.get(parent.id) === parent))
    if (roots.size === 0) return

    for (const root of roots) {
      this.closingMembers(root).add(root)
    }

    const targets: Activation[] = []
    for (const activation of this.resident.values()) {
      const lineage = this.liveLineage(activation.handle.agent)
      const owners = [...roots].filter(root => activation.handle.agent !== root
        && activation.ancestry.has(root))
      if (owners.length === 0) continue
      targets.push(activation)
      for (const owner of owners) {
        const members = this.closingMembers(owner)
        members.add(activation.handle.agent)
        for (const agent of lineage) members.add(agent)
      }
    }
    const materializations = [...this.materializations].filter((materialization) => {
      const owners = [...roots].filter(root => materialization.lineage.includes(root))
      for (const owner of owners) {
        const members = this.closingMembers(owner)
        for (const agent of materialization.lineage) members.add(agent)
      }
      return owners.length > 0
    })

    for (const activation of targets) {
      const disposal = this.dispose(activation)
      void disposal.catch(() => undefined)
    }

    await Promise.all(materializations.map(materialization => materialization.settled))
    await this.disposeRoots(targets, 'scoped activation(s)')
  }

  /**
   * Join progressing descendant work without cancelling it. Idle descendants
   * whose inboxes require a later wake stay resident and do not delay host
   * completion.
   * @param parent - exact live parent whose descendants are observed.
   * @returns whether work was joined and the host must recheck parent completion.
   */
  async waitForChildren(parent: Agent): Promise<boolean> {
    let observed = false
    while (true) {
      const pending = [...this.materializations].filter(item => item.lineage.includes(parent))
      const children = [...this.resident.values()].filter(item => item.handle.agent !== parent && item.ancestry.has(parent))
      observed ||= children.some(item => item.handle.agent.status !== 'idle')
      await Promise.all(children.map(item => item.handle.agent.whenIdle()))
      const waits: Promise<unknown>[] = pending.map(item => item.settled)
      for (const item of children) {
        if (item.inbox.closing !== undefined) {
          waits.push(item.inbox.closing.catch(() => undefined))
          continue
        }
        if (item.handle.agent.status !== 'idle') {
          waits.push(item.handle.agent.whenIdle())
          continue
        }
        if (item.ownedChildren.size > 0) {
          // Published descendants are observed separately; preparation holds
          // keep the owner pending until publication or rollback wakes it.
          if ([...item.ownedChildren].some(id => !this.resident.has(id))) waits.push(item.poke.promise)
          continue
        }
        if (item.inbox.hasPending) continue
        waits.push(item.poke.promise)
      }
      if (waits.length > 0) {
        observed = true
        await Promise.all(waits)
        continue
      }
      // A descendant can be published while whenIdle follows another child.
      if ([...this.materializations].some(item => item.lineage.includes(parent) && !pending.includes(item))
        || [...this.resident.values()].some(item => item.handle.agent !== parent
          && item.ancestry.has(parent) && !children.includes(item))) continue
      return observed
    }
  }

  /**
   * Report whether one live parent still owns unsettled direct work: a resident
   * child Activation naming it as parent, or an in-flight materialization whose
   * recorded lineage contains it. The structured-completion admission needs the
   * synchronous answer `waitForChildren` cannot give inside a tool boundary.
   * @param parent - exact live Agent whose direct children are observed.
   * @returns whether direct continuable work remains unsettled.
   */
  hasPendingDirectChildren(parent: Agent): boolean {
    return [...this.materializations].some(item => item.lineage.includes(parent))
      || [...this.resident.values()].some(item => item.parentSession === parent.id)
  }

  /**
   * Release selected resident direct children of one exact live parent.
   * @param parent - exact live direct parent authorizing the selected release.
   * @param childIds - durable direct-child ids to release when resident.
   */
  async drainChildren(parent: Agent, childIds: readonly SessionId[]): Promise<void> {
    if (this.ctx.agents.get(parent.id) !== parent) {
      throw new SubagentError('selected child teardown requires the exact live parent agent', 'UNAUTHORIZED')
    }
    const targets: Activation[] = []
    for (const childId of new Set(childIds)) {
      const activation = this.resident.get(childId)
      if (activation === undefined) continue
      if (activation.parentSession !== parent.id || !activation.ancestry.has(parent)) {
        throw new SubagentError(
          `subagent "${childId}" is not a direct child of agent "${parent.id}"`,
          'UNAUTHORIZED',
        )
      }
      targets.push(activation)
    }

    for (const activation of targets) {
      const disposal = this.dispose(activation)
      void disposal.catch(() => undefined)
    }
    await this.disposeRoots(targets, 'selected activation(s)')
  }

  /**
   * Reject new admission once the registry or this exact parent tree began draining.
   * @param agent - exact live Agent whose lineage determines admission.
   */
  assertAdmitting(agent: Agent): void {
    if (this.ctx.agents.isRemoving(agent.id)) throw new SubagentError('Parent Session is being removed', 'DRAINING')
    const closing = this.closingTeardownFor(agent)
    if (closing === undefined) return
    throw new SubagentError(
      closing === 'manager'
        ? 'continuable subagents are draining; the operation was not admitted'
        : `continuable subagents below parent "${closing.id}" are draining; the operation was not admitted`,
      'DRAINING',
    )
  }

  /**
   * Authorize one operation against the durable direct-parent lineage.
   * @param parent - exact live Agent claiming direct-parent authority.
   * @param childId - durable child session id addressed by the operation.
   * @param parentSession - durable direct-parent id recorded by the child.
   */
  authorizeLineage(
    parent: Agent,
    childId: SessionId,
    parentSession: SessionId | undefined,
  ): void {
    if (this.ctx.agents.get(parent.id) !== parent) {
      throw new SubagentError(
        `subagent "${childId}" delivery requires the exact live parent agent`,
        'UNAUTHORIZED',
      )
    }
    if (parentSession !== parent.id) {
      throw new SubagentError(`subagent "${childId}" belongs to another parent session`, 'UNAUTHORIZED')
    }
  }

  /**
   * Create or resume one child Agent and publish its Activation.
   * @param inputs - reconstruction and admission inputs for the residency epoch.
   * @returns the published process-local Activation.
   */
  materialize(inputs: MaterializeInputs): Promise<Activation> {
    this.assertAdmitting(inputs.parent ?? inputs.root)
    inputs.signal.throwIfAborted()
    const lineage = this.liveLineage(inputs.parent ?? inputs.compositionParent ?? inputs.root)
    // The tree root is never itself a resident Activation, so its identity
    // keys one shared capacity pool for the whole subagent tree.
    const pool = this.rootPool(inputs.root)
    const releaseSlot = pool.reserve(this.maxActiveSubagents())
    const parentSession = inputs.parent?.id ?? inputs.ancestors.at(-1)
    if (parentSession === undefined) {
      releaseSlot()
      throw new SubagentError(`subagent "${inputs.childId}" has no direct parent session`, 'UNAUTHORIZED')
    }
    let quota: ActivationQuotaReservation
    try {
      quota = this.reserveActivation(parentSession)
    } catch (error: unknown) {
      releaseSlot()
      throw error
    }
    const settled = Promise.withResolvers<undefined>()
    const materialization: Materialization = {
      lineage,
      settled: settled.promise,
    }
    this.materializations.add(materialization)
    return this.materializeTracked(inputs, parentSession, lineage, quota, pool, releaseSlot).catch((error: unknown) => {
      releaseSlot()
      throw error
    }).finally(() => {
      this.materializations.delete(materialization)
      quota.release()
      settled.resolve(undefined)
    })
  }

  /**
   * Cross the final admission cutoff and submit without yielding.
   * @param activation - the exact resident child receiving the message.
   * @param message - the already-built durable user message.
   * @param delivery - the Agent inbox destination.
   * @param parent - exact live direct parent authorizing admission.
   * @param signal - caller cancellation before inbox acceptance.
   * @returns the accepted durable message id.
   */
  submitAdmitted(
    activation: Activation,
    message: UserMessage,
    delivery: SubagentDelivery,
    parent: Agent,
    signal: AbortSignal,
  ): MessageId {
    signal.throwIfAborted()
    this.assertAdmitting(parent)
    this.authorizeLineage(
      parent,
      activation.childId,
      activation.handle.agent.session.header.parentSession,
    )
    this.acquireOwnership(parent, activation.childId)
    try {
      activation.inbox.deliver(message, delivery)
    } finally {
      this.wake(activation)
    }
    return message.id
  }

  /**
   * Cross the final admission cutoff for a tree-member delivery: the caller's
   * authority is its membership in the activation's own tree, checked by the
   * manager before this synchronous submit, so no direct-parent lineage runs here.
   * @param activation - the exact resident member receiving the message.
   * @param message - the already-built durable user message.
   * @param delivery - the Agent inbox destination.
   * @param root - exact live tree root whose admission owns the cutoff.
   * @param signal - caller cancellation before inbox acceptance.
   * @returns the accepted durable message id.
   */
  submitMember(
    activation: Activation,
    message: UserMessage,
    delivery: SubagentDelivery,
    root: Agent,
    signal: AbortSignal,
  ): MessageId {
    signal.throwIfAborted()
    this.assertAdmitting(root)
    try {
      activation.inbox.deliver(message, delivery)
    } finally {
      this.wake(activation)
    }
    return message.id
  }

  /**
   * Stop and release one Activation through its memoized close transaction.
   * @param activation - exact residency epoch to close.
   * @param finalStateFlushed - whether natural settlement already flushed final state.
   * @returns the shared close transaction.
   */
  dispose(activation: Activation, finalStateFlushed = false): Promise<void> {
    return activation.inbox.close(() => this.finishDisposal(activation, finalStateFlushed))
  }

  /** Dispose independent roots and report every branch failure after all settle. */
  private async disposeRoots(
    roots: readonly Activation[],
    failureSubject: 'activation(s)' | 'scoped activation(s)' | 'selected activation(s)',
  ): Promise<void> {
    const results = await Promise.allSettled(roots.map(async activation => this.dispose(activation)))
    const reasons: unknown[] = []
    for (const result of results) {
      if (result.status === 'rejected') reasons.push(result.reason)
    }
    if (reasons.length > 0) {
      throw new SubagentError(
        `continuable subagent teardown failed for ${reasons.length} ${failureSubject}: `
        + reasons.map(reason => errorChain(reason)).join('; '),
        'ACTIVATION_TEARDOWN_FAILED',
      )
    }
  }

  /** Return the retained member set for one exact scoped-teardown root. */
  private closingMembers(root: Agent): Set<Agent> {
    const existing = this.closingScopes.get(root)
    if (existing !== undefined) return existing
    const members = new Set<Agent>()
    this.closingScopes.set(root, members)
    return members
  }

  /** Return the exact currently resolvable ancestry from `agent` upward. */
  private liveLineage(agent: Agent): Agent[] {
    const lineage = [agent]
    const seen = new Set<SessionId>([agent.id])
    let parentSession = agent.session.header.parentSession
    while (parentSession !== undefined) {
      const parent = this.ctx.agents.get(parentSession)
      if (parent === undefined || seen.has(parent.id)) break
      lineage.push(parent)
      seen.add(parent.id)
      parentSession = parent.session.header.parentSession
    }
    return lineage
  }

  /** Return the teardown that closed continuable admission for this agent's lineage. */
  private closingTeardownFor(agent: Agent): Agent | 'manager' | undefined {
    if (this.draining) return 'manager'
    const lineage = this.liveLineage(agent)
    for (const [root, members] of this.closingScopes) {
      if (members.has(agent) || lineage.includes(root)) return root
    }
    return undefined
  }

  /**
   * Read occupancy without creating a pool for an idle root.
   * @param root - exact live root owning all held slots.
   * @returns current occupancy and configured admission limit.
   */
  capacityOf(root: Agent): { running: number; limit: number } {
    return { running: this.rootPools.get(root)?.running ?? 0, limit: this.maxActiveSubagents() }
  }

  /** Resolve a root's pool once; descendants inherit their resident parent's pool directly. */
  private rootPool(parent: Agent): ActivationPool {
    let pool = this.rootPools.get(parent)
    if (pool === undefined) {
      pool = new ActivationPool()
      this.rootPools.set(parent, pool)
    }
    return pool
  }

  /** Reserve one global and direct-parent Activation slot across asynchronous materialization. */
  private reserveActivation(parentSession: SessionId): ActivationQuotaReservation {
    const limits = this.limits()
    if (this.resident.size + this.pendingActivations >= limits.maxActivations) {
      throw new SubagentError(
        `continuable subagent Activation limit reached (limit: ${String(limits.maxActivations)})`,
        'ACTIVATION_CAPACITY_EXCEEDED',
      )
    }
    const parentCount = (this.activationsByParent.get(parentSession) ?? 0)
      + (this.pendingActivationsByParent.get(parentSession) ?? 0)
    if (parentCount >= limits.maxActivationsPerParent) {
      throw new SubagentError(
        `continuable subagent Activation limit for parent "${parentSession}" reached `
        + `(limit: ${String(limits.maxActivationsPerParent)})`,
        'ACTIVATION_CAPACITY_EXCEEDED',
      )
    }

    this.pendingActivations++
    this.pendingActivationsByParent.set(parentSession, (this.pendingActivationsByParent.get(parentSession) ?? 0) + 1)
    let state: 'pending' | 'live' | 'released' = 'pending'
    const releasePending = (): void => {
      this.pendingActivations--
      this.decrementCount(this.pendingActivationsByParent, parentSession)
    }
    return {
      transfer: () => {
        if (state !== 'pending') throw new Error('subagent Activation quota reservation is not pending')
        releasePending()
        this.activationsByParent.set(parentSession, (this.activationsByParent.get(parentSession) ?? 0) + 1)
        state = 'live'
      },
      release: () => {
        if (state !== 'pending') return
        releasePending()
        state = 'released'
      },
    }
  }

  private decrementCount(counts: Map<SessionId, number>, sessionId: SessionId): void {
    const next = (counts.get(sessionId) ?? 0) - 1
    if (next > 0) counts.set(sessionId, next)
    else counts.delete(sessionId)
  }

  private removeActivation(activation: Activation): void {
    if (this.resident.get(activation.childId) !== activation) return
    this.resident.delete(activation.childId)
    activation.releaseSlot()
    this.decrementCount(this.activationsByParent, activation.parentSession)
    // Creation descendants keep their residency under the tree root, so this
    // epoch's ownership edges retire with it.
    for (const [child, owner] of this.childOwners) {
      if (owner === activation) this.childOwners.delete(child)
    }
  }

  /** Perform one tracked materialization through publication or rollback. */
  private async materializeTracked(
    inputs: MaterializeInputs,
    parentSession: SessionId,
    parentLineage: readonly Agent[],
    quota: ActivationQuotaReservation,
    pool: ActivationPool,
    releaseSlot: () => void,
  ): Promise<Activation> {
    const { childId, provider, parent, create } = inputs
    const compositionParent = inputs.compositionParent ?? parent
    inputs.signal.throwIfAborted()
    let structured: StructuredAttachment | undefined
    const setup = async (childCtx: Context, child: Agent): Promise<void> => {
      const target = child.session.header.sshTarget
      const compose = () => applyChildComposition(childCtx, compositionParent, inputs.composition, target)
      if (inputs.compositionParent !== undefined) {
        this.assertAdmitting(inputs.compositionParent)
        if (this.ctx.agents.get(inputs.compositionParent.id) !== inputs.compositionParent) {
          throw new SubagentError(`subagent "${childId}" lost its live composition owner`, 'NOT_RESUMABLE')
        }
      }
      // An SSH child's working-directory admission needs its realm filesystem.
      const composeBeforeDirectory = target !== undefined || inputs.composition.agentPreset !== undefined
      if (composeBeforeDirectory) await compose()
      // Only fresh creation appends the descriptor and delegated policy after
      // the inherited marker; a cold resume replays those persisted events.
      if (create !== undefined) {
        if (inputs.composition.agentPreset !== undefined) {
          child.session.append('agent-preset/selected', { agentPreset: inputs.composition.agentPreset })
        }
        child.session.append('subagent/descriptor', create.descriptor)
        appendDelegatedPolicyOverrides(childCtx, child.session, create.delegatedPolicies)
        const workingDirectory = childCtx.get('workingDirectory')
        if (workingDirectory === undefined) {
          throw new Error('continuable subagents require the working-directory service')
        }
        await workingDirectory.set(child, create.cwd, inputs.signal)
      }
      if (!composeBeforeDirectory) await compose()
      if (inputs.outputSchema !== undefined) {
        structured = attachStructuredRuntime(childCtx, inputs.outputSchema, () =>
          this.resident.get(childId)?.ownedChildren.size === 0
          && child.inbox.nextStep.length === 0
          && child.inbox.nextTurn.length === 0,
        )
      }
    }
    // The durable parent keys lifecycle payloads; the live tree owner keys
    // scoped dispatch — the direct parent for a fresh child, the root for a
    // member resumed without its live creator.
    const observer = this.observeActivation(provider, childId, parent ?? inputs.root, parentSession)
    const handle: AgentHandle = create === undefined
      ? await this.ownerCtx.agents.resume({
        resumeSessionId: childId,
        ...parent === undefined ? {} : { parentAgent: parent },
        agentOptions: inputs.agentOptions,
        signal: inputs.signal,
        setup,
      })
      : await this.ownerCtx.agents.create({
        sessionId: childId,
        ...parent === undefined ? {} : { parentAgent: parent },
        meta: create.meta,
        ...(create.seed === undefined ? {} : {
          seed: create.seed,
          parentSource: { sessionId: parentSession, endSeq: create.inheritedEventCount },
        }),
        inheritedEventCount: create.inheritedEventCount,
        agentOptions: inputs.agentOptions,
        signal: inputs.signal,
        setup,
      })

    const activation: Activation = {
      pool,
      releaseSlot,
      childId,
      root: inputs.root,
      ancestors: inputs.ancestors,
      path: inputs.path,
      parentSession,
      provider,
      handle,
      inbox: new SubagentInbox(handle.agent, structured),
      omitClosingText: false,
      // The lineage span plus every live durable ancestor the resumed child can
      // still reach through its own parent chain.
      ancestry: new WeakSet([handle.agent, ...parentLineage, ...this.liveLineage(handle.agent)]),
      ownedChildren: new Set(),
      observer,
      structured,
      announced: false,
      poke: Promise.withResolvers<undefined>(),
    }
    // After transfer, any failure must dispose the created handle, remove the
    // Activation, and roll back parent ownership before rejecting.
    quota.transfer()
    this.resident.set(childId, activation)
    try {
      inputs.signal.throwIfAborted()
      this.assertAdmitting(parent ?? inputs.root)
      // A member resumed under its tree root re-joins its durable creator's
      // owned set only while that exact creator is still live.
      const owner = parent ?? this.ctx.agents.get(parentSession)
      if (owner !== undefined) this.acquireOwnership(owner, childId)
      const wakeOnInboxRemoval = (): void => { this.wake(activation) }
      // A settled delegated prompt cannot run again under a later activation.
      // Withdraw only this interval's returned claims. Unclaimed work stays queued.
      const claimed = new Set<MessageId>()
      handle.agent.ctx.on('agent/inbox/claimed', ({ message }) => {
        claimed.add(message.id)
        wakeOnInboxRemoval()
      })
      handle.agent.ctx.on('agent/status', ({ agent, status }) => {
        if (status !== 'idle') return
        const returned = [...agent.inbox.nextStep, ...agent.inbox.nextTurn].filter(message => claimed.has(message.id))
        claimed.clear()
        for (const message of returned) agent.inbox.remove(message.id)
      })
      handle.agent.ctx.on('agent/inbox/discarded', wakeOnInboxRemoval)
      observer.start(handle.agent)
    } catch (error: unknown) {
      /* v8 ignore next -- rollback failure must not mask the admission failure
       * that prevented this operation from returning an accepted message id. */
      await this.rollbackUnpublished(activation).catch(() => undefined)
      throw error
    }
    this.watchSettlement(activation)
    return activation
  }

  /** Release an Activation whose start edge was not published. */
  private rollbackUnpublished(activation: Activation): Promise<void> {
    return activation.inbox.close(async () => {
      try {
        await activation.handle.dispose()
      } finally {
        this.removeActivation(activation)
        this.releaseOwnership(activation.childId)
      }
    })
  }

  /** Register the child in a continuation-managed parent's owned set. */
  private acquireOwnership(parent: Agent, childId: SessionId): void {
    const parentActivation = this.resident.get(parent.id)
    if (parentActivation === undefined) return
    if (parentActivation.inbox.closing !== undefined) {
      throw new SubagentError(
        `subagent parent "${parent.id}" is being disposed; the child was not established`,
        'ACTIVATION_CLOSING',
      )
    }
    const existingOwner = this.childOwners.get(childId)
    if (existingOwner !== undefined && existingOwner !== parentActivation) {
      throw new SubagentError(
        `subagent "${childId}" is already owned by another activation`,
        'ACTIVATION_OWNERSHIP_CONFLICT',
      )
    }
    parentActivation.ownedChildren.add(childId)
    this.childOwners.set(childId, parentActivation)
  }

  /** Remove one child from its live owner's set and let that owner re-check settlement. */
  private releaseOwnership(childId: SessionId): void {
    const owner = this.childOwners.get(childId)
    if (owner === undefined) return
    this.childOwners.delete(childId)
    if (owner.ownedChildren.delete(childId)) this.wake(owner)
  }

  /** Let a settlement watcher re-check residency after relevant state changes. */
  private wake(activation: Activation): void {
    activation.poke.resolve(undefined)
    activation.poke = Promise.withResolvers<undefined>()
  }

  /** Follow one Activation to natural settlement. */
  private watchSettlement(activation: Activation): void {
    void (async () => {
      while (true) {
        const idleObservation = activation.poke
        await activation.handle.agent.whenIdle()
        if (activation.inbox.closing !== undefined) return
        const readiness = await this.locks.run(activation.childId, () => Promise.resolve(
          this.settlementState(activation, idleObservation),
        ))
        if (readiness === 'closed') return
        if (readiness === 'retry') continue
        if (readiness === 'wait') {
          await idleObservation.promise
          continue
        }

        const finalSeq = activation.handle.agent.session.seq
        await this.flushFinalState(activation)
        const attempt = await this.locks.run<SettlementAttempt>(activation.childId, () => {
          const state = this.settlementState(activation, idleObservation)
          if (state !== 'ready') return Promise.resolve(state)
          if (activation.handle.agent.session.seq !== finalSeq) {
            return Promise.resolve('retry')
          }
          // The task starts synchronously, so idle ownership and Inbox closure share one turn.
          let done!: Promise<void>
          try {
            void activation.handle.agent.runMaintenance(() => {
              done = this.dispose(activation, true)
              return Promise.resolve()
            })
          } catch {
            // Another activity won the idle phase after the preceding observation.
            return Promise.resolve('retry')
          }
          return Promise.resolve({ done })
        })

        if (attempt === 'closed') return
        if (attempt === 'retry') continue
        /* v8 ignore start -- the 'wait' return needs a pending inbox inside the lock window; a scheduler that misses it settles directly */
        if (attempt === 'wait') {
          await idleObservation.promise
          continue
        }
        /* v8 ignore stop */
        try {
          await attempt.done
        } catch (error: unknown) {
          this.ctx.logger.warn(
            `subagent "${activation.childId}" activation teardown failed: ${errorChain(error)}`,
          )
        }
        return
      }
    })()
  }

  /** Classify one Inbox and owned-child observation without reading Agent execution state. */
  private settlementState(
    activation: Activation,
    observation: PromiseWithResolvers<undefined>,
  ): SettlementState {
    if (activation.inbox.closing !== undefined) return 'closed'
    if (activation.poke !== observation) return 'retry'
    if (activation.inbox.hasPending || activation.ownedChildren.size > 0) return 'wait'
    return 'ready'
  }

  /** Propagate stop synchronously, then finish the child-first release. */
  private async finishDisposal(activation: Activation, finalStateFlushed: boolean): Promise<void> {
    this.wake(activation)
    const { childId } = activation
    const failures: SubagentError[] = []
    if (finalStateFlushed) {
      try {
        activation.observer.capture(activation.handle.agent, activation.structured)
      } catch (error: unknown) {
        failures.push(new SubagentError(
          `subagent "${childId}" activation teardown failed: ${errorChain(error)}`,
          'ACTIVATION_TEARDOWN_FAILED',
          { cause: error },
        ))
      }
    } else {
      // Descendants keep their residency under the tree root; only this
      // epoch's ownership edges retire with the disposed member.
      activation.handle.agent.cancel({ kind: 'parent' })
      try {
        await activation.handle.agent.whenIdle()
        await this.flushFinalState(activation)
        activation.observer.capture(activation.handle.agent, activation.structured)
      } catch (error: unknown) {
        failures.push(new SubagentError(
          `subagent "${childId}" activation teardown failed: ${errorChain(error)}`,
          'ACTIVATION_TEARDOWN_FAILED',
          { cause: error },
        ))
      }
    }
    // Child-first completion: await resident descendants whose close already
    // opened, so each settlement notice reaches a still-live parent. A resident
    // descendant that is not closing keeps its epoch under the tree root, and
    // closing descendants report their own failures through disposeRoots.
    const closing = [...this.resident.values()].flatMap((member) => {
      if (member === activation || !member.ancestors.includes(childId)) return []
      return member.inbox.closing === undefined ? [] : [member.inbox.closing]
    })
    await Promise.allSettled(closing)
    let executionScope: ExecutionInheritance | undefined
    try {
      executionScope = executionAuthorityOf(this.ctx)?.capture(activation.handle.agent)
    } catch (error: unknown) {
      failures.push(new SubagentError('Child execution identity could not be captured.', 'ACTIVATION_TEARDOWN_FAILED', { cause: error }))
    }
    try {
      await activation.handle.dispose()
    } catch (error: unknown) {
      failures.push(new SubagentError(
        `subagent "${childId}" activation handle disposal failed: ${errorChain(error)}`,
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: error },
      ))
    }

    let failure: SubagentError | undefined
    if (failures.length === 1) {
      failure = failures[0]
    } else if (failures.length > 1) {
      failure = new SubagentError(
        `subagent "${childId}" activation teardown failed at ${failures.length} boundaries: `
        + failures.map(item => errorChain(item)).join('; '),
        'ACTIVATION_TEARDOWN_FAILED',
        { cause: new AggregateError(failures) },
      )
    }
    this.removeActivation(activation)
    this.notifySettlement(activation, activation.observer.terminal(failure), executionScope)
    this.releaseOwnership(childId)
    activation.observer.settle(failure)
    if (failure !== undefined) throw failure
  }

  /** Tell the durable direct parent how this Activation ended. */
  private notifySettlement(activation: Activation, terminal: ActivationTerminal, executionScope?: ExecutionInheritance): void {
    if (!activation.announced) return
    try {
      const parent = this.ctx.agents.get(activation.parentSession)
      if (parent === undefined || parent.ctx.fiber.state !== FiberState.ACTIVE
        || this.ctx.agents.get(activation.root.id) !== activation.root) return
      const message = createSettlementMessage(
        activation.childId,
        agentAddress(activation.path, activation.childId),
        terminal,
        activation.omitClosingText,
        executionScope,
      )
      if (this.closingTeardownFor(parent) !== undefined) {
        parent.inject(message)
        return
      }
      this.sendWaking(parent, message, parent.status === 'idle' ? 'queue' : 'steer')
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `subagent "${activation.childId}" settlement notice was not delivered to its parent: `
        + errorChain(error),
      )
    }
  }

  /** Request a best-effort final session flush before closing natural-settlement admission. */
  private async flushFinalState(activation: Activation): Promise<void> {
    const child = activation.handle.agent
    try {
      await child.ctx.sessions.flush(child.session)
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `subagent "${activation.childId}" best-effort final session flush failed; `
        + `the persisted state may be unavailable or stale on resume: ${errorChain(error)}`,
      )
    }
  }
}
