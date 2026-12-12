/**
 * Service Definition for the subagent capability seam (`ctx.subagents`): a named-provider registry plus a
 * capability-validating asynchronous start API. Providers establish a
 * child before returning its run, so fulfillment is the single publication and
 * ownership-transfer boundary.
 *
 * Unlike the bash seam (one executor per context, second load throws), MULTIPLE
 * providers coexist here: each registers under a unique name and a caller picks
 * one by name. The shape mirrors the LLM adapter registry
 * (`LlmRuntime.registerAdapter`), not the single-service bash executor.
 *
 * This package owns the Service Definition role of the capability seam. Service Providers
 * (`@deepseek-ai/dsh-subagent-spawn-in-process`, `-fork`, `-acp`) and the model-facing
 * consumer (`@deepseek-ai/dsh-tool-subagent`) are separate packages.
 *
 * Public operations express caller intent: `start` returns one published owned
 * one-shot run, `startContinuable` establishes a durable continuable child, and
 * `sendMessage` steers between members of one subagent tree without exposing
 * whether the target is resident. Continuable children never become a {@link SubagentRun}: the
 * continuation manager holds their `AgentHandle` directly and orders every turn
 * through the child's own inbox, so providers contribute only the detached
 * creation spec and see no handle, turn, or teardown. Child and descendant
 * discovery read the live session store and optional session persistence
 * directly and do not require that continuation runtime.
 *
 * Same-process providers are trusted typed collaborators. Requests, provider
 * descriptors, results, and lifecycle payloads are borrowed immutable values;
 * serialization and hostile-input validation belong at real process, worker,
 * persistence, and model boundaries.
 *
 * @module @deepseek-ai/dsh-subagent
 */

import { Context, FiberState } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-working-directory'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { Scoped } from '@deepseek-ai/dsh-scope'
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { ContentBlock, MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { AdmittedPromptContentPart } from '@deepseek-ai/dsh-attachment'
import { collaborationOf, collaborationRemoteRefusal } from '@deepseek-ai/dsh-collaboration'
import type { CollaborationAuthority, CollaborationParticipant } from '@deepseek-ai/dsh-collaboration'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { retainSubagentRun, retryFailedSubagentRuns } from './run-lease.ts'
import type { SubagentRunLease } from './run-lease.ts'
import { createSubagentCleanupRecovery, retryRetainedSubagentCleanup } from './retained-cleanup.ts'
import {
  assertControlAuthority, catalogView, controlAuthorityFailure, controlAuthoritySignal,
  rejectCatalogRead, rejectPrompt, validateControlRequest,
} from './control.ts'
import type {
  SubagentCatalog,
  SubagentInterruptReceipt,
  SubagentPromptContentPart,
  SubagentPromptRequest,
  SubagentPromptReceipt,
  SubagentPromptRequestId,
} from './control-types.ts'
import type {
  ContinuableCreateRequest,
  ContinuableCreateSpec,
  ContinuableStart,
  ContinuableStartSpec,
  ResolvedSubagentStartRequest,
  SubagentCapabilities,
  SubagentInterruptAuthority,
  SubagentMemberNames,
  SubagentProvider,
  SubagentRun,
  SubagentRunEndInfo,
  SubagentRunInfo,
  SubagentSendMessageOptions,
  SubagentStartRequest,
} from './types.ts'
import type { SubagentDelivery } from './inbox.ts'
import { SubagentError, renderSubagentFailure } from './error.ts'
import { assertSubagentMaxDepth } from './depth.ts'
import { createActivationObserver, createLifecycleEmitter, observeRun } from './lifecycle.ts'
import type { ActivationObserver, LifecycleEmitter } from './lifecycle.ts'
import SubagentContinuationManager from './continuation.ts'
import { listChildren as listSubagentChildren, listDescendants as listSubagentDescendants } from './list-children.ts'
import type { SubagentDescendantListEntry, SubagentListEntry } from './list-children.ts'
import { snapshotSubagentDescriptor } from './descriptor.ts'
import { establishCatalogChild, establishExternalCatalogChild, subagentCatalogProjectionDefinition } from './catalog.ts'
import { subagentIdentityProjectionDefinition, subagentTimingProjectionDefinition } from './projection.ts'
import { deliverSubagentPrompt, subagentForegroundOperation, subagentPendingDirectChildren } from './internal.ts'
import { installSubagentArchiveAdmission } from './archive-admission.ts'

export * from './out-of-process.ts'
export { AssistantOutputFold, finalAssistantOutput } from './assistant-output.ts'
export { SubagentRunId } from './types.ts'
export type {
  ContinuableCreateRequest,
  ContinuableCreateSpec,
  ResolvedSubagentStartRequest,
  SubagentCapabilities,
  SubagentProvider,
  SubagentResult,
  SubagentRun,
  SubagentStartRequest,
  SubagentStopReason,
  SubagentStopReasonMap,
} from './types.ts'
export {
  foldSubagentDescriptor,
  snapshotSubagentDescriptor,
  SUBAGENT_DESCRIPTOR_VERSION,
} from './descriptor.ts'
export type {
  ContinuableSubagentDescriptorData,
  ContinuableSubagentDescriptorInput,
  OneShotSubagentDescriptorData,
  OneShotSubagentDescriptorInput,
  SubagentDescriptorData,
  SubagentDescriptorInput,
} from './descriptor.ts'
export { seedDescriptorTurn } from './descriptor-seed.ts'
export { SubagentError, renderSubagentFailure } from './error.ts'
export { settleRun } from './run-settlement.ts'
export { assertSubagentMaxDepth, delegationDepthOf } from './depth.ts'
export {
  appendDelegatedPolicyOverrides,
  applyChildComposition,
  captureDelegatedPolicyOverrides,
  childSessionMeta,
  resolveChildAgentOptions,
  parentAgentOptionsForDelegation,
  resolveChildDepth,
  SubagentDepthError,
} from './child-agent.ts'
export type { ChildComposition, DelegatedPolicyOverrides } from './child-agent.ts'
export type { AgentMessageSource, SubagentSettledMessageSource } from './continuation-messages.ts'
export type {
  ContinuableStart,
  ContinuableStartSpec,
  SubagentInterruptAuthority,
  SubagentMemberNames,
  SubagentSendMessageOptions,
} from './types.ts'
export type { SubagentDescendantListEntry } from './list-children.ts'
export {
  ROOT_AGENT_NAME,
  agentAddress,
  isAgentName,
  joinAgentPath,
  parentAgentPath,
} from './names.ts'
export type {} from './catalog.ts'
export type * from './control-types.ts'
export type { SubagentRunEndInfo, SubagentRunInfo } from './types.ts'
export type {
  KnownSubagentCatalogFields,
  SubagentCatalogEntry,
  SubagentIdentityProjection,
  SubagentTimingProjection,
} from './projection-types.ts'
export {
  attachStructuredRuntime,
  STRUCTURED_OUTPUT_INSTRUCTION,
  STRUCTURED_OUTPUT_TOOL,
} from './structured.ts'
export type { StructuredAttachment } from './structured.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    subagents: SubagentRuntime
  }

  interface Events {
    /**
     * Collect retry operations owned by the exact parent's retained cleanup.
     * Listeners register operations synchronously without starting them; the
     * admitting runtime joins every attempt before refusing new work.
     * Run handles and cleanup authority remain with their original owners.
     * @param parent - exact Agent requesting new allocation.
     * @param register - collect one recovery operation for this admission.
     * @mode emit
     */
    'subagent/cleanup-retry'(parent: Agent, register: (retry: () => Promise<void>) => void): void
    /**
     * Offer failed cleanup to an existing exact-parent recovery, including one
     * already draining. Accepting recovery keeps the original owner's operation
     * reachable without registering effects in a departing parent.
     * @param parent - exact Agent that owns the failed child.
     * @param retry - original owner's coalescing cleanup operation.
     * @param released - non-rejecting confirmation of physical release.
     * @param claim - atomically accept this offer once; false leaves it to the accepting listener.
     * @mode emit
     */
    'subagent/cleanup-retain'(parent: Agent, retry: () => Promise<void>, released: Promise<void>, claim: () => boolean): void
    /**
     * A provider became resolvable in the registry.
     * @param provider - the registered provider.
     * @mode emit
     */
    'subagent/provider-added'(provider: SubagentProvider): void
    /**
     * A provider left the registry. Accepted runs remain holder-owned.
     * @param name - the provider name that no longer resolves.
     * @mode emit
     */
    'subagent/provider-removed'(name: string): void
    /**
     * A provider established a published child. For in-process providers,
     * `ctx.agents.get(info.id)` resolves during this notification.
     * Scope-filtered dispatch keys the carrier by the delegating parent, so a
     * parent-scoped listener observes only its own delegations. Paired with
     * `subagent/end`.
     * @param info - the provider and published child identity.
     * @mode emit
     */
    'subagent/start'(this: Scoped<SubagentRuntime>, info: SubagentRunInfo): void
    /**
     * A published child settled. Scope-filtered dispatch uses the same delegating
     * parent carrier as `subagent/start`, so the lifecycle pair reaches the
     * same scoped audience.
     * @param info - the run identity and terminal outcome.
     * @mode emit
     */
    'subagent/end'(this: Scoped<SubagentRuntime>, info: SubagentRunEndInfo): void
    /**
     * Admit one continuable prompt's uploaded content before the child inbox
     * accepts it. The first listener returning blocks owns admission; returning
     * `undefined` defers to the next listener, then to the attachment store.
     * @param parent - live Agent of the prompting parent Session.
     * @param content - ordered wire prompt parts awaiting durable admission.
     * @mode serial
     */
    'subagent/prompt-admission'(
      parent: Agent,
      content: readonly SubagentPromptContentPart[],
    ): Promise<AdmittedPromptContentPart[] | undefined> | AdmittedPromptContentPart[] | undefined
  }
}

/** Host configuration for continuable subagent capacity. */
export interface Config {
  /** Maximum live children sharing uninterrupted continuable parent links; defaults to 8. */
  maxActiveSubagents?: number
  /** Default delegation depth for tools without an explicit limit; defaults to 1. */
  maxDepth?: number
  /** Maximum resident or materializing continuable Activations in this runtime. */
  maxContinuableActivations?: number
  /** Maximum resident or materializing continuable Activations with one direct parent. */
  maxContinuableActivationsPerParent?: number
}

/** Settings namespace holding the editable continuable-capacity section. */
export const SUBAGENT_SETTINGS_NAMESPACE = brandString<SettingsNamespace>('subagent')

/** Default process-wide continuable Activation retention. */
export const DEFAULT_MAX_CONTINUABLE_ACTIVATIONS = 128
/** Default continuable Activation retention per direct parent Session. */
export const DEFAULT_MAX_CONTINUABLE_ACTIVATIONS_PER_PARENT = 32

function positiveLimit(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new RangeError(`subagent ${label} must be a positive safe integer`)
  }
  return resolved
}

/**
 * Source descriptor attached to one browser prompt's durable user message. The Host
 * declares the `user-rpc` message source and depends on this package, so the
 * exact accepted record is described here and the correlation id rides the
 * durable message the Client reconciles its optimistic prompt against.
 */
interface BrowserPromptSource {
  readonly kind: 'user'
  readonly rpcId: SubagentPromptRequestId
  readonly clientTimeZone?: string
  /** Authenticated project participant permanently attributed to this prompt. */
  readonly participant?: CollaborationParticipant
}

/** Named provider registry with one-shot runs, durable discovery, and continuable-child operations. */
export class SubagentRuntime extends TypertRemoteService {
  static Config: z<Config> = z.object({
    maxDepth: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(1),
    maxActiveSubagents: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(8),
    maxContinuableActivations: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_MAX_CONTINUABLE_ACTIVATIONS),
    maxContinuableActivationsPerParent: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_MAX_CONTINUABLE_ACTIVATIONS_PER_PARENT),
  })
  static inject = ['workingDirectory']

  private settingsSource: () => Config

  private providers = new Map<string, { readonly provider: SubagentProvider }>()
  private readonly pendingParents = new WeakMap<Agent, number>()
  private readonly leasedRuns = new WeakMap<Agent, Set<SubagentRunLease>>()
  private readonly runLeases = new WeakMap<SubagentRun, { readonly parent: Agent; readonly lease: SubagentRunLease }>()
  private readonly adoptedRuns = new Set<SubagentRunLease>()
  private readonly admission = new AbortController()
  private readonly pendingOperations = new Map<Promise<void>, AbortController>()
  private continuations: SubagentContinuationManager | undefined
  /**
   * The contained lifecycle-edge publisher. Built here because scoped dispatch
   * keys its carrier by this exact service instance, whose own context filter
   * composes into the carrier.
   */
  private readonly emitLifecycle: LifecycleEmitter

  constructor(ctx: Context, config: Config) {
    super(ctx, 'subagents')
    ctx.effect(() => {
      const releaseCheck = ctx.on('agent/idle-release-check', ({ agent }) => (this.pendingParents.get(agent) ?? 0) > 0
        || (this.leasedRuns.get(agent)?.size ?? 0) > 0 ? 'busy' : undefined, { global: true })
      return [releaseCheck, async () => {
        this.admission.abort(new SubagentError('Subagent runtime is being withdrawn', 'DRAINING'))
        try {
          for (const controller of this.pendingOperations.values()) controller.abort(this.admission.signal.reason)
          await Promise.all(this.pendingOperations.keys())
          while (this.adoptedRuns.size > 0) await retryFailedSubagentRuns(this.adoptedRuns)
        } finally {
          releaseCheck()
        }
      }]
    }, 'subagent: admitted operations and retained cleanup')
    assertSubagentMaxDepth(config.maxDepth)
    positiveLimit(
      config.maxContinuableActivations,
      DEFAULT_MAX_CONTINUABLE_ACTIVATIONS,
      'maxContinuableActivations',
    )
    positiveLimit(
      config.maxContinuableActivationsPerParent,
      DEFAULT_MAX_CONTINUABLE_ACTIVATIONS_PER_PARENT,
      'maxContinuableActivationsPerParent',
    )
    this.settingsSource = () => config
    ctx.inject(['settings'], (settingsCtx) => {
      settingsCtx.settings.installSection(ctx, SUBAGENT_SETTINGS_NAMESPACE, SubagentRuntime.Config, config, {
        label: { en: 'Subagent', zh: '子智能体' },
        owner: 'project',
        projectWrite: 'manager',
        projectWritePaths: [['maxDepth'], ['maxActiveSubagents']],
        validate: (value) => { assertSubagentMaxDepth(value.maxDepth) },
        setSource: (source) => { this.settingsSource = source },
        onChange: () => {},
      })
    })
    this.emitLifecycle = createLifecycleEmitter(this.ctx, parent => scopeTarget(this, parent))
    ctx.inject(['agents'], (childCtx: Context) => {
      installSubagentArchiveAdmission(childCtx)
      const resolved = (): Required<Config> => this.settingsSource() as Required<Config>
      const manager = new SubagentContinuationManager(childCtx, {
        prepareContinuable: (name, request) => this.prepareContinuable(name, request),
        agentRouteDefaults: name => this.expectProvider(name).agentRouteDefaults,
        observeActivation: (provider, childId, carrier, parentSessionId) =>
          this.observeActivation(provider, childId, carrier, parentSessionId),
        identityOf: session => this.ctx.get('sessionProjections')?.snapshot(session).values.subagent,
        catalogOf: session => this.ctx.get('sessionProjections')?.snapshot(session).values.subagentCatalog,
      }, () => ({
        maxActivations: resolved().maxContinuableActivations,
        maxActivationsPerParent: resolved().maxContinuableActivationsPerParent,
      }), () => resolved().maxActiveSubagents)
      this.continuations = manager
      childCtx.effect(() => () => {
        /* v8 ignore else -- one injected binding owns the slot until its fiber disposes. */
        if (this.continuations === manager) this.continuations = undefined
      }, 'subagents.continuationBinding()')
    })
    ctx.inject(['sessionProjections'], (projectionCtx) => {
      projectionCtx.sessionProjections.register(subagentTimingProjectionDefinition)
      projectionCtx.sessionProjections.register(subagentIdentityProjectionDefinition)
      projectionCtx.sessionProjections.register(subagentCatalogProjectionDefinition)
    })
  }

  /**
   * Resolve a delegation tool's depth policy against the current user setting.
   * @param configured - Explicit tool limit, or provider-managed for external delegation.
   * @returns The numeric limit, or undefined when the provider owns depth enforcement.
   */
  resolveMaxDepth(configured?: number | 'provider-managed'): number | undefined {
    if (configured === 'provider-managed') return undefined
    return configured ?? (this.settingsSource() as Required<Config>).maxDepth
  }

  /**
   * Establish one durable continuable child and deliver its initial prompt.
   * Resolves when the child's inbox accepts that prompt, without waiting for the
   * turn to start or for the message to reach the Session log; any earlier
   * failure rejects with no ids and rolls back the child entirely.
   * @param spec - provider, delegation request, and caller cancellation.
   * @returns the durable child id, the committed model-facing member name,
   *   and the accepted prompt's message id.
   * @throws when continuation services are unavailable or materialization fails.
   */
  async startContinuable(spec: ContinuableStartSpec): Promise<ContinuableStart> {
    const continuations = this.requireContinuations()
    this.assertCapabilities(this.expectProvider(spec.provider), spec.request)
    if (spec.request.outputSchema !== undefined) assertObjectJsonSchema(spec.request.outputSchema)
    return this.withPendingParent(spec.request.parent, () => continuations.startContinuable(spec))
  }

  /**
   * Report unsettled direct continuable work for one live parent. Symbol-keyed
   * because sibling in-process providers need the synchronous probe for
   * structured-completion admission without another public Service operation.
   * @param parent - exact live Agent whose direct children are observed.
   * @returns whether direct continuable work remains unsettled.
   * @internal
   */
  [subagentPendingDirectChildren](parent: Agent): boolean {
    return this.continuations?.hasPendingDirectChildren(parent) ?? false
  }

  /**
   * Steer one model-authored message to another member of the sender's
   * subagent tree — the root, a sibling, a deeper descendant, or the sender's
   * direct parent. A running target admits it at the nearest step boundary;
   * an idle target starts a turn, and an absent member cold-resumes from
   * persistence under the shared tree root without requiring its own creator
   * live. The service derives durable sender attribution from the exact live
   * sender. Caller cancellation stops only pre-acceptance work.
   * @param sender - exact live Agent authorizing and originating the message.
   * @param targetId - durable session id of another member of the same tree.
   * @param content - model-authored content to deliver.
   * @param options - caller cancellation before inbox acceptance.
   * @returns the accepted message's inbox id.
   * @throws when continuation services are unavailable, the target is outside
   *   the sender's tree, or the message was not admitted.
   */
  async sendMessage(
    sender: Agent,
    targetId: SessionId,
    content: ContentBlock[],
    options: SubagentSendMessageOptions,
  ): Promise<MessageId> {
    return this.withPendingParent(sender, () => this.requireContinuations().sendMessage(sender, targetId, content, options))
  }

  /**
   * Resolve the exact live Agent at the root of the caller's subagent tree. A
   * root is the caller itself when it never became a subagent member; a
   * member's root stays reachable only while that exact root Agent is live.
   * @param caller - exact live Agent selecting the subagent tree.
   * @returns the live subagent tree root.
   * @throws {SubagentError} `UNAUTHORIZED` when the caller is stale or a member
   *   whose tree root is not live.
   */
  rootOf(caller: Agent): Agent {
    return this.requireContinuations().rootOf(caller)
  }

  /**
   * Report the model-facing names of a live member and its direct creator.
   * The root reports `lead` and no parent; a member reports its slash-separated
   * path — or its raw Session id where a historical catalog link was unnamed —
   * and its creator's name by the same rule.
   * @param agent - exact live root or resident tree member.
   * @returns the member's own name and, for a member, its creator's.
   * @throws {SubagentError} `UNAUTHORIZED` when the caller has no active runtime owner.
   */
  namesOf(agent: Agent): SubagentMemberNames {
    return this.requireContinuations().namesOf(agent)
  }

  /**
   * Resolve one model-facing name or Session id into the durable member id it
   * addresses. `lead` names the caller's tree root and a slash-separated path
   * walks committed catalog names from it; a simple name matching no committed
   * entry falls back to the raw Session id.
   * @param caller - exact live Agent selecting the subagent tree.
   * @param name - the target's name path or a raw Session id.
   * @param signal - caller cancellation forwarded to catalog reads.
   * @returns the durable Session id to address.
   * @throws {SubagentError} `AGENT_NAME_NOT_FOUND` for an unmatched slash path.
   */
  resolveName(caller: Agent, name: string, signal?: AbortSignal): Promise<SessionId> {
    return this.requireContinuations().resolveName(caller, name, signal)
  }

  /**
   * Deliver one host-protocol message to a direct continuable child.
   * Symbol-keyed so host adapters can preserve their own source descriptors without
   * widening the public Service Definition or impersonating an Agent sender.
   * @param parent - exact live direct parent authorizing delivery.
   * @param childId - durable direct-child session id.
   * @param content - host-authored content to deliver.
   * @param source - durable host-protocol source descriptor.
   * @param signal - caller cancellation before inbox acceptance.
   * @param delivery - Queue as a distinct turn or Steer at the nearest step.
   * @returns the accepted message's inbox id.
   * @internal
   */
  private [deliverSubagentPrompt](
    parent: Agent,
    childId: SessionId,
    content: ContentBlock[],
    source: MessageSource,
    signal: AbortSignal,
    delivery: SubagentDelivery,
  ): Promise<MessageId> {
    return delivery === 'steer'
      ? this.requireContinuations().steerPrompt(parent, childId, content, source, signal)
      : this.requireContinuations().queuePrompt(parent, childId, content, source, signal)
  }

  /**
   * Join a foreground Consumer through collection and cleanup hand-back during withdrawal.
   * @param parent - exact live parent retaining foreground occupation.
   * @param signal - caller cancellation.
   * @param operation - complete collection and cleanup transfer before settling.
   * @returns the Consumer result, preserving its independent failure.
   * @internal
   */
  [subagentForegroundOperation]<T>(
    parent: Agent, signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    return this.withPendingParent(parent, admissionSignal => operation(AbortSignal.any([signal, admissionSignal])))
  }

  /**
   * Interrupt one live continuable child's current turn under a human parent
   * address or an exact live ancestor Agent. Fire-and-return: the cancel
   * signal is issued before this returns, but the target may keep running
   * until it observes the signal. Unclaimed pending inbox work, the Activation,
   * and published descendants are preserved; claimed work is not requeued.
   * Once the interrupted driver is idle, a waking send resumes the parked FIFO
   * queue. An absent target — including a one-shot or unknown id —
   * is an accepted no-op, as is a manager-less composition, which cannot own a
   * live Activation.
   * @param targetSessionId - the durable child session id to interrupt.
   * @param authority - the human parent address or exact live ancestor Agent.
   * @throws {SubagentError} `UNAUTHORIZED` when the authority does not own the
   *   live target.
   */
  interrupt(targetSessionId: SessionId, authority: SubagentInterruptAuthority): void {
    this.continuations?.interrupt(targetSessionId, authority)
  }

  /**
   * Close continuable admission below exact live parent Agents, stop only their
   * visible descendant Activations synchronously, then await admitted scoped
   * materializations and release those forests child-first. The scoped cutoff
   * lasts until each exact parent leaves the registry; unrelated parent trees
   * remain live.
   * @param parents - exact host-owned parent Agents entering teardown.
   * @returns once every retained descendant Activation released its `AgentHandle`.
   * @throws an aggregate error after all branches settle when any failed.
   */
  async drainContinuableDescendants(parents: readonly Agent[]): Promise<void> {
    const manager = this.continuations
    // Absent continuation services means nothing was ever materialized.
    if (manager === undefined) return
    await manager.drainDescendants(parents)
  }

  /**
   * Join progressing descendants without cancelling them. Idle descendants whose
   * inboxes require a later wake stay resident and do not delay host completion.
   * @param parent - the exact parent whose descendant work is observed.
   * @returns whether work was joined; hosts recheck parent idle after true.
   */
  async waitForChildren(parent: Agent): Promise<boolean> {
    return this.continuations?.waitForChildren(parent) ?? false
  }

  /**
   * Release selected resident continuable direct children of one exact live
   * parent. Other children of the same parent remain admitted and resident.
   * Absent targets and a manager-less composition are accepted no-ops.
   * @param parent - exact live direct parent authorizing the selected release.
   * @param childIds - durable direct-child ids to release when resident.
   * @returns once every selected Activation released its `AgentHandle`.
   * @throws {SubagentError} `UNAUTHORIZED` when a resident target belongs to a
   *   different parent or the supplied parent identity is stale.
   */
  async drainContinuableChildren(parent: Agent, childIds: readonly SessionId[]): Promise<void> {
    const manager = this.continuations
    if (manager === undefined) return
    await manager.drainChildren(parent, childIds)
  }

  /**
   * Enumerate the parent's direct session-backed subagents without loading or
   * resuming an Agent and without any query service: the listing merges the live
   * session store with optional session persistence (live-preferred) and
   * serves each child's durable mode/label from the registered `subagent`
   * projection unit down a three-rung ladder — the registry's watermark
   * snapshot for a live child; for a cold one, a durable projection-cache
   * row when the optional cache serves an own-suffix identity (its `seq`
   * gate proves the value postdates the fork seed, where a child's own
   * descriptor is immutable once appended), else one persistence inspection
   * folded through the registry. The
   * projection fold is the single classification authority; per-child
   * diagnostics relay a fold that served no identity or a failed inspection,
   * never a list-time descriptor parse. Absent persistence, enumeration is
   * live-only (a cold child cannot be resumed then either, so its absence is
   * capability absence, not an error). This service consults no Agent
   * registrations, Activations, or providers.
   *
   * Every persistence read receives `signal`, and the listing rechecks
   * cancellation around each of those awaits. Read rejections that settle
   * after an abort become a stable `SubagentError` with code `CANCELLED`.
   * @param parentSessionId - parent session whose direct children are listed.
   * @param signal - caller-owned cancellation forwarded to persistence reads
   *   and observed around every read await.
   * @returns children and per-child diagnostics ordered by `createdAt`, then id.
   * @throws {@link SubagentError} when the projection registry or the session
   *   store is not mounted, or the caller cancels the listing.
   */
  listChildren(parentSessionId: SessionId, signal?: AbortSignal): Promise<SubagentListEntry[]> {
    return listSubagentChildren(this.ctx, parentSessionId, signal)
  }

  /**
   * Enumerate the root's complete session-backed subagent tree in stable
   * pre-order from one live-preferred corpus, without loading or resuming an
   * Agent. Ordinary sessions and one-shot children remain traversal nodes so
   * continuable descendants below them are discovered; each returned entry
   * adds its durable `parentId` and root-relative `depth`. Identity resolution,
   * diagnostics, optional persistence, and cancellation follow the same
   * projection-backed contract as {@link listChildren}.
   * @param rootSessionId - session whose complete descendant tree is listed.
   * @param signal - caller-owned cancellation forwarded to persistence reads
   *   and observed around every read await.
   * @returns children and per-candidate diagnostics with tree position, in
   *   stable pre-order.
   * @throws {@link SubagentError} under the same conditions as {@link listChildren}.
   */
  listDescendants(rootSessionId: SessionId, signal?: AbortSignal): Promise<SubagentDescendantListEntry[]> {
    return listSubagentDescendants(this.ctx, rootSessionId, signal)
  }

  /**
   * Remote face of {@link listChildren} for one browser: the durable listing
   * plus live Agent activity and the delivery-time parent availability hint.
   * Parent availability is a hint; {@link prompt} performs the authoritative
   * check. Named apart from the provider-name {@link list}, which owns the
   * member.
   * The captured collaboration provider cancels the read on withdrawal; data
   * is withheld even when a backing read finishes afterward.
   * @param parentSessionId - parent session whose direct children are listed.
   * @param signal - carrier cancellation forwarded to Session queries.
   * @returns the catalog view for that parent.
   * @throws {RemoteError} `gateway/bad-request` for an empty parent id,
   *   `collaboration-forbidden` for a refused Session authorization,
   *   `gateway/cancelled` for an aborted read,
   *   `subagent/projections-unavailable` when the deployment has no projection
   *   registry, otherwise `gateway/internal`.
   */
  @Remote('list')
  async remoteExportList(parentSessionId: SessionId, signal: AbortSignal): Promise<SubagentCatalog> {
    validateControlRequest('subagent.list', { parentSessionId })
    const authority = await this.authorizeControlTier(parentSessionId, 'read')
    const operationSignal = controlAuthoritySignal(signal, authority)
    try {
      assertControlAuthority(authority)
      const entries = await this.listChildren(parentSessionId, operationSignal)
      assertControlAuthority(authority)
      return catalogView(this.ctx, parentSessionId, entries)
    } catch (error: unknown) {
      return rejectCatalogRead(controlAuthorityFailure(error, authority), signal, parentSessionId)
    }
  }

  /**
   * Deliver one browser-authored message to a continuable child through the
   * exact live direct parent, retaining the caller-minted request identity,
   * validated browser zone, and authenticated project participant on the
   * accepted message. Success identifies the message the child's inbox
   * accepted. A retry by the same participant returns the existing message id.
   * Reusing an id for different content fails before delivery. The captured
   * collaboration provider cancels admission and delivery until that acceptance;
   * a replacement cannot authorize this request. Queue delivery
   * targets a later turn; steer delivery targets the nearest step and retains
   * the Agent loop's best-effort fallback semantics. Image parts are admitted
   * and persisted through the attachment store before delivery, and the
   * child's model must accept image input.
   * Cold resume at capacity rejects with `subagent/delivery-unavailable`.
   * @param request - durable address, delivery, minted identity, content, and optional browser zone.
   * @param signal - carrier cancellation, owning the call until inbox acceptance.
   * @returns the accepted message's inbox identity.
   * @throws {RemoteError} `gateway/bad-request`, `collaboration-forbidden`,
   *   `subagent/attachment-invalid`, `subagent/invalid-time-zone`,
   *   `subagent/parent-unavailable`, `subagent/not-resumable`,
   *   `subagent/unauthorized`, `subagent/delivery-unavailable`,
   *   `gateway/cancelled`, or `gateway/internal`.
   */
  @Remote('prompt')
  async prompt(request: SubagentPromptRequest, signal: AbortSignal): Promise<SubagentPromptReceipt> {
    const { parentSessionId, childSessionId, clientTimeZone, delivery } = request
    validateControlRequest('subagent.prompt', request)
    if (!request.content.some(part => part.type === 'image' || part.text.trim() !== '')) {
      throw new RemoteError(
        'gateway/bad-request',
        'prompt content must include non-whitespace text or an attachment',
        {},
      )
    }
    const canonicalTimeZone = clientTimeZone === undefined
      ? undefined
      : canonicalClientTimeZone(clientTimeZone)
    if (clientTimeZone !== undefined && canonicalTimeZone === undefined) {
      throw new RemoteError(
        'subagent/invalid-time-zone',
        'clientTimeZone must be UTC or a valid IANA Area/Location name',
        { value: clientTimeZone },
      )
    }
    const authority = await this.authorizeControlTier(parentSessionId, 'write')
    if (authority !== undefined) {
      try {
        await authority.authorize(childSessionId, 'write')
        assertControlAuthority(authority)
      } catch (error: unknown) {
        throw collaborationRemoteRefusal(error, 'write', childSessionId)
      }
    }
    const parent = this.ctx.get('agents')?.get(parentSessionId)
    if (parent === undefined) {
      throw new RemoteError(
        'subagent/parent-unavailable',
        `parent session "${parentSessionId}" is not live`,
        { parentSessionId },
      )
    }
    const participant = authority?.participant.scope.kind === 'project' ? authority.participant : undefined
    const source: BrowserPromptSource = {
      kind: 'user',
      rpcId: request.requestId,
      ...(canonicalTimeZone === undefined ? {} : { clientTimeZone: canonicalTimeZone }),
      ...(participant === undefined ? {} : { participant }),
    }
    const operationSignal = controlAuthoritySignal(signal, authority)
    try {
      assertControlAuthority(authority)
      operationSignal.throwIfAborted()
      // Admission precedes delivery: image parts become durable references
      // here, so the child inbox only ever accepts Host-persisted attachments.
      let content: ContentBlock[] | undefined = await this.ctx.serial(
        'subagent/prompt-admission',
        parent,
        request.content,
      )
      assertControlAuthority(authority)
      operationSignal.throwIfAborted()
      if (content === undefined) {
        if (request.content.every((part): part is Extract<SubagentPromptContentPart, { type: 'text' }> => part.type === 'text')) {
          content = request.content.map(part => ({ type: 'text', text: part.text }))
        } else {
          const attachments = this.ctx.get('attachments')
          if (attachments === undefined) throw new Error('subagent image prompt requires an attachment store')
          content = await attachments.admitPromptContent(request.content)
        }
      }
      assertControlAuthority(authority)
      operationSignal.throwIfAborted()
      return {
        messageId: await this[deliverSubagentPrompt](
          parent,
          childSessionId,
          content,
          source,
          operationSignal,
          delivery,
        ),
      }
    } catch (error: unknown) {
      return rejectPrompt(controlAuthorityFailure(error, authority), childSessionId, signal)
    }
  }

  /**
   * Remote face of {@link interrupt} under one durable parent address. No
   * catalog, history, persistence, or parent Agent lookup runs: the Session
   * authorization tiers and the core primitive's lineage check together
   * authorize the address, which is what keeps a live child interruptible
   * while its parent Agent is offline. Absent, idle, and already-completed
   * targets are accepted no-ops there. Withdrawal of the captured collaboration
   * provider before interrupt admission refuses the request.
   * @param childSessionId - durable child session id to interrupt.
   * @param parentSessionId - durable direct parent whose authority is claimed.
   * @param mode - required continuable-address discriminator.
   * @returns acknowledgement that the cancel signal was admitted, not that the target is quiescent.
   * @throws {RemoteError} `gateway/bad-request` for an empty id,
   *   `collaboration-forbidden` for a refused Session authorization,
   *   `subagent/unauthorized` when the address does not own the live target,
   *   otherwise `gateway/internal`.
   */
  @Remote('interruptByParent')
  async interruptByParent(
    childSessionId: SessionId,
    parentSessionId: SessionId,
    mode: 'continuable',
  ): Promise<SubagentInterruptReceipt> {
    validateControlRequest('subagent.interrupt', { childSessionId, parentSessionId, mode })
    const authority = await this.authorizeControlTier(parentSessionId, 'write')
    if (authority !== undefined) {
      try {
        await authority.authorize(childSessionId, 'write')
        assertControlAuthority(authority)
      } catch (error: unknown) {
        throw collaborationRemoteRefusal(error, 'write', childSessionId)
      }
    }
    try {
      this.interrupt(childSessionId, { kind: 'user', parentSessionId })
    } catch (error: unknown) {
      if (error instanceof SubagentError && error.code === 'UNAUTHORIZED') {
        throw new RemoteError(
          'subagent/unauthorized',
          'subagent does not belong to this parent',
          { childSessionId },
          { cause: error },
        )
      }
      throw new RemoteError('gateway/internal', 'subagent interrupt failed', {}, { cause: error })
    }
    return { accepted: true }
  }

  /**
   * Capture the request authority for one control operation. The Gateway
   * authorization matrix owns the project-scope Session check before dispatch;
   * a personal-scope principal performs the same per-Session check here.
   * @param sessionId - Session the caller addresses.
   * @param action - operation the caller attempts.
   * @returns the captured authority, or undefined without collaboration.
   * @throws {RemoteError} `collaboration-forbidden` for a refused authorization.
   */
  private async authorizeControlTier(
    sessionId: SessionId,
    action: 'read' | 'write',
  ): Promise<CollaborationAuthority | undefined> {
    try {
      const collaboration = collaborationOf(this.ctx)
      if (collaboration === undefined) return undefined
      const authority = collaboration.capture()
      assertControlAuthority(authority)
      if (authority.participant.scope.kind === 'personal') {
        await authority.authorize(sessionId, action)
        assertControlAuthority(authority)
      }
      return authority
    } catch (error: unknown) {
      throw collaborationRemoteRefusal(error, action, sessionId)
    }
  }

  /**
   * Register a provider under its name. Registration is effect-scoped and HMR
   * safe; removing a provider blocks new starts but does not revoke runs that
   * were already returned to their holders.
   * @param provider - the trusted provider implementation.
   * @returns the exact Cordis effect disposer.
   */
  registerProvider(provider: SubagentProvider): () => void {
    const name = provider.name
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous cleanup; preserve the Cordis disposer identity
    return this.ctx.effect(function* (this: SubagentRuntime) {
      if (this.providers.has(name)) {
        throw new SubagentError(`a subagent provider named "${name}" is already registered`, 'DUPLICATE_PROVIDER')
      }
      this.providers.set(name, { provider })
      yield () => {
        this.providers.delete(name)
        this.emitLifecycle('subagent/provider-removed', name)
      }
      // A throwing added-listener unwinds the yielded rollback, matching the
      // repository's fail-loud registration semantics.
      this.ctx.emit('subagent/provider-added', provider)
    }.bind(this), 'subagents.registerProvider()')
  }

  /**
   * Look up a provider by name.
   * @param name - the provider name.
   * @returns the provider, or undefined when absent.
   */
  getProvider(name: string): SubagentProvider | undefined {
    return this.providers.get(name)?.provider
  }

  /**
   * List registered provider names in insertion order.
   * @returns the registered names.
   */
  list(): string[] {
    return [...this.providers.keys()]
  }

  /**
   * Establish a published child on the named provider. Capability and semantic
   * checks run before delegation. Provider ownership lasts until its promise
   * fulfills; a rejection therefore has no run for the caller to dispose and
   * emits no run lifecycle events. Post-publication turn and infrastructure
   * failures settle through the returned run.
   * A catalog append failure disposes the run and handles its result rejection;
   * the caller receives the catalog error even if disposal also fails.
   * Another start for the same exact parent retries handed-back failed cleanup before
   * provider admission. Unconfirmed cleanup refuses the new start; unrelated
   * parents and holder-owned, successful or pending-only leases are not retried.
   * Runtime withdrawal stops admission, cancels and joins pending starts, and
   * disposes a provider publication received after cancellation. Published
   * holder-owned runs retain caller cancellation and are not revoked by withdrawal.
   * @param name - the provider to use.
   * @param request - child label, prompt, parent, signal, and optional capabilities.
   * @returns the published holder-owned run.
   */
  async start(name: string, request: SubagentStartRequest): Promise<SubagentRun> {
    return this.withPendingParent(request.parent, async (admissionSignal, publish) => {
      const signal = AbortSignal.any([request.signal, admissionSignal])
      const registration = this.expectProviderRegistration(name)
      const provider = registration.provider
      this.assertCapabilities(provider, request)
      assertSubagentMaxDepth(request.maxDepth)
      if (request.outputSchema !== undefined) assertObjectJsonSchema(request.outputSchema)
      const descriptor = snapshotSubagentDescriptor({
        mode: 'one-shot',
        provider: name,
        ...request.label !== undefined ? { label: request.label } : {},
      })
      const cwd = request.cwd === undefined
        ? await this.ctx.workingDirectory.ensure(request.parent, signal)
        : await this.ctx.workingDirectory.resolve(request.parent, request.cwd, signal)
      signal.throwIfAborted()
      await retryRetainedSubagentCleanup(this.ctx, request.parent)
      let cleanup = this.leasedRuns.get(request.parent)
      while (cleanup !== undefined && [...cleanup].some(lease => lease.cleanupFailed && lease.retryOnAdmission)) {
        await retryFailedSubagentRuns(cleanup)
        cleanup = this.leasedRuns.get(request.parent)
      }
      signal.throwIfAborted()
      if (this.providers.get(name) !== registration) {
        throw new SubagentError(`subagent provider "${name}" changed while preparing the child; retry delegation`, 'PROVIDER_CHANGED')
      }
      const resolved: ResolvedSubagentStartRequest = { ...request, signal, cwd, descriptor }
      const run = await provider.start(resolved)
      const owned = this.leasedRuns.get(request.parent) ?? new Set<SubagentRunLease>()
      this.leasedRuns.set(request.parent, owned)
      const lease = retainSubagentRun(owned, this.adoptedRuns, run)
      const child = run.localAgent?.session
      try {
        signal.throwIfAborted()
        if (child !== undefined) establishCatalogChild(request.parent.session, child.header, descriptor)
        else establishExternalCatalogChild(request.parent.session, run.id, request.label ?? name)
      } catch (error: unknown) {
        // No caller receives a run refused after provider publication.
        const stage = signal.aborted ? 'start refusal' : 'catalog append failure'
        void run.result.catch(() => undefined)
        try {
          await lease.dispose()
        } catch (cleanupError: unknown) {
          this.adoptFailedCleanup(request.parent, lease)
          this.ctx.logger.warn(
            `subagent: disposal after ${stage} also failed: ${renderSubagentFailure(cleanupError)}`,
          )
        }
        throw error
      }
      publish()
      const observed = observeRun(this.emitLifecycle, name, request.parent, run)
      const handle = { ...observed, dispose: lease.dispose }
      this.runLeases.set(handle, { parent: request.parent, lease })
      return handle
    })
  }

  /**
   * Retain failed cleanup after a foreground caller gives up its one-shot handle.
   * Another start for the exact parent retries it before allocation; service
   * disposal also joins retained cleanup. Holder-owned background work keeps
   * its existing completion and cancellation controls.
   * A live parent's recovery outlives this runtime's registration.
   * Parent teardown retries retained cleanup and joins late transfers. A
   * departing parent adds no effects; an unaccepted transfer retries its original lease.
   * @param parent - exact Agent that originally started the run.
   * @param run - handle returned by this service for that parent.
   * @returns fulfillment after confirmed release; failed attempts keep it pending.
   * @throws {SubagentError} `UNAUTHORIZED` for another runtime's or parent's handle.
   */
  retainFailedCleanup(parent: Agent, run: SubagentRun): Promise<void> {
    const retained = this.runLeases.get(run)
    if (retained === undefined || retained.parent !== parent) {
      throw new SubagentError('failed subagent cleanup belongs to another runtime or parent', 'UNAUTHORIZED')
    }
    this.adoptFailedCleanup(parent, retained.lease)
    return retained.lease.whenReleased()
  }

  /** Retain exact-parent retry access independently of this service's registration. */
  private adoptFailedCleanup(parent: Agent, lease: SubagentRunLease): void {
    lease.adopt()
    if (!lease.retryOnAdmission) return
    const released = lease.whenReleased()
    const offer = { accepted: false }
    this.ctx.emit('subagent/cleanup-retain', parent, lease.dispose, released, () => {
      if (offer.accepted) return false
      offer.accepted = true
      return true
    })
    if (offer.accepted) return
    // A departing parent cannot accept new effects. The adopted lease owns this
    // attempt; its holder's confirmation and runtime drainage join the same disposal.
    if (parent.ctx.fiber.uid === null || parent.ctx.fiber.state === FiberState.UNLOADING) {
      void lease.dispose().catch((error: unknown) => {
        this.ctx.logger.warn(`subagent: late parent cleanup failed: ${renderSubagentFailure(error)}`)
      })
      return
    }
    createSubagentCleanupRecovery(parent).retain(lease.dispose, released)
  }

  private async withPendingParent<T>(
    parent: Agent, operation: (signal: AbortSignal, publish: () => void) => Promise<T>,
  ): Promise<T> {
    this.admission.signal.throwIfAborted()
    if (this.ctx.get('agents')?.isRemoving(parent.id) === true) throw new SubagentError('Parent Session is being removed', 'DRAINING')
    const pending = this.pendingParents
    const completion = Promise.withResolvers<undefined>()
    const controller = new AbortController()
    this.pendingOperations.set(completion.promise, controller)
    pending.set(parent, (pending.get(parent) ?? 0) + 1)
    try {
      return await operation(controller.signal, () => { this.pendingOperations.delete(completion.promise) })
    } finally {
      const count = pending.get(parent) as number
      if (count === 1) pending.delete(parent)
      else pending.set(parent, count - 1)
      this.pendingOperations.delete(completion.promise)
      completion.resolve(undefined)
    }
  }

  /**
   * Resolve one provider's detached continuable-creation contribution. Method
   * presence on the provider IS the capability, so a provider without it is
   * rejected before the manager reserves any child resources.
   */
  private async prepareContinuable(
    name: string,
    request: ContinuableCreateRequest,
  ): Promise<ContinuableCreateSpec> {
    const provider = this.expectProvider(name)
    if (provider.prepareContinuable === undefined) {
      throw new SubagentError(
        `subagent provider "${provider.name}" does not support continuable children `
        + '(no prepareContinuable capability)',
        'UNSUPPORTED_CAPABILITY',
      )
    }
    return provider.prepareContinuable(request)
  }

  /** Look up a provider for dispatch or fail loud. */
  private expectProvider(name: string): SubagentProvider {
    return this.expectProviderRegistration(name).provider
  }

  /** Capture the exact effect-scoped registration used by an asynchronous admission. */
  private expectProviderRegistration(name: string): { readonly provider: SubagentProvider } {
    const registration = this.providers.get(name)
    if (registration === undefined) {
      throw new SubagentError(`no subagent provider registered for "${name}"`, 'NO_PROVIDER')
    }
    return registration
  }

  /** Resolve the optional continuable-subagent manager or fail loud. */
  private requireContinuations(): SubagentContinuationManager {
    if (this.continuations === undefined) {
      throw new SubagentError(
        'continuable subagents require the agents service',
        'CONTINUATION_UNAVAILABLE',
      )
    }
    return this.continuations
  }

  /**
   * Build the lifecycle observer for one continuable Activation's residency
   * epoch, so the manager publishes its edges without owning event dispatch.
   */
  private observeActivation(
    provider: string,
    childId: SessionId,
    carrier: Agent,
    parentSessionId: SessionId,
  ): ActivationObserver {
    return createActivationObserver(this.emitLifecycle, provider, childId, carrier, parentSessionId)
  }

  /** Reject the first requested capability that the provider lacks. */
  private assertCapabilities(provider: SubagentProvider, request: Omit<SubagentStartRequest, 'label' | 'signal'>): void {
    if (request.agentPreset !== undefined && (!provider.capabilities.agentPreset || provider.inheritsParentContext)) {
      throw new SubagentError(
        `subagent provider "${provider.name}" does not support independent agent preset selection`,
        'UNSUPPORTED_CAPABILITY',
      )
    }
    const needs: { when: boolean; cap: keyof SubagentCapabilities }[] = [
      { when: request.agentOptions !== undefined, cap: 'agentOptions' },
      { when: request.outputSchema !== undefined, cap: 'outputSchema' },
      { when: request.maxDepth !== undefined, cap: 'depthLimit' },
    ]
    for (const { when, cap } of needs) {
      if (when && !provider.capabilities[cap]) {
        throw new SubagentError(
          `subagent provider "${provider.name}" does not support the "${cap}" capability`,
          'UNSUPPORTED_CAPABILITY',
        )
      }
    }
  }

}

export default SubagentRuntime
