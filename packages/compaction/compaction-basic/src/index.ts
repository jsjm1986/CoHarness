/**
 * Basic replay-aware compaction backend.
 *
 * @module @deepseek-ai/dsh-compaction-basic
 */

import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { CompactionEngine, ManualCompactionError, ToolPairingIndex } from '@deepseek-ai/dsh-compaction'
import type { CompactionResult, CompactionTrigger } from '@deepseek-ai/dsh-compaction'
import { SessionSeq, type EpochHeader, type Session } from '@deepseek-ai/dsh-session'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands/brand'
// Type-only: makes the optional sibling services available to `ctx.get()`.
import type {} from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import type { CompactionFacts } from '@deepseek-ai/dsh-compaction-threshold'
import {
  resolveCompactSpec,
  resolveConfig,
  resolveTargetPolicy,
  retainedTokens,
  TargetPressureConfigError,
} from './config.ts'
import {
  assertNoActiveCompaction,
  type CompactionEntryIndex,
  compactSurfaceRegion,
  selectCompactableRange,
} from './region.ts'
import { summarizeWithLlm } from './summarizer.ts'
import type { SummarizationInput, SummaryResult } from './summarizer.ts'
import type {
  BasicCompactionConfig,
  ModelCompactPolicyConfig,
  ResolvedConfig,
  ResolvedTargetPolicy,
} from './types.ts'

export type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedTargetPolicy,
} from './types.ts'

type SummaryRoute = Pick<LlmCallConfig, 'provider' | 'model'>

/** Detach a route that names both provider and model; any other value is no route. */
function completeRoute(route: { provider?: string; model?: string } | undefined): SummaryRoute | undefined {
  if (route?.provider === undefined || route.provider.length === 0
    || route.model === undefined || route.model.length === 0) return undefined
  return { provider: route.provider, model: route.model }
}

/**
 * The header a step on a newly selected route will request under, or undefined
 * when the selection keeps the latest durable route. The previous reasoning
 * effort never carries over; a previous output cap carries over only when the
 * caller set it, so the destination adapter materializes its own defaults.
 */
function switchedHeader(previous: EpochHeader | undefined, selection: Readonly<ModelSelection>): EpochHeader | undefined {
  if (previous === undefined || completeRoute(previous.config) === undefined || completeRoute(selection) === undefined) return undefined
  if (previous.config.provider === selection.provider && previous.config.model === selection.model) return undefined
  const config: LlmCallConfig = { ...previous.config, ...selection }
  if (selection.reasoningEffort === undefined) delete config.reasoningEffort
  if (previous.adapterDefaults?.maxTokens === true) delete config.maxTokens
  const header: EpochHeader = { ...previous, config }
  delete header.adapterDefaults
  return header
}

/** Resolve the exact provider/model durably routed for the latest request. */
function routedTarget(
  session: Session,
): Pick<LlmCallConfig, 'provider' | 'model'> | undefined {
  const config = session.requestHeader()?.config
  if (config === undefined || config.provider.length === 0 || config.model.length === 0) {
    return undefined
  }
  return { provider: config.provider, model: config.model }
}

/**
 * Output tokens the routed request reserves, which the provider charges to the
 * same window as the prompt. The effective envelope's own cap wins; otherwise
 * the adapter's per-request default, which the adapter materializes when that
 * envelope omits one. No declared cap means no reservation.
 */
function reservedCompletionTokens(header: EpochHeader, defaultMaxTokens: number | undefined): number {
  return header.config.maxTokens ?? defaultMaxTokens ?? 0
}

/** A newer request header may identify a destination that rejected the entire prompt. */
function conversationTarget(agent: Agent, answered: SummaryRoute | undefined): SummaryRoute | undefined {
  const request = completeRoute(answered)
  if (request !== undefined) return request
  // Older imported transcripts can record an assistant source without a matching request header.
  const view = agent.session.readonlyView()
  for (let seq = view.seq - 1; seq >= 0; seq--) {
    const event = view.eventAt(SessionSeq(seq))
    if (event?.type === 'assistant/message') {
      return completeRoute(event.data.message.source) ?? routedTarget(agent.session) ?? completeRoute(agent.options)
    }
  }
  return routedTarget(agent.session) ?? completeRoute(agent.options)
}

/** Identify one exact provider/model route. */
function routeKey(target: SummaryRoute): string {
  return `${target.provider}/${target.model}`
}

const thresholdRatioSchema = z.number()
const headroomTokensSchema = z.number().step(1).min(0)
const retainRatioSchema = z.number()
const retainTokensSchema = z.number().step(1).min(0)
const summarizationProviderSchema = z.string()
const summarizationModelSchema = z.string()
const maxTokensSchema = z.number().step(1).min(1)
const compactionRetriesSchema = z.number().step(1).min(0)
const maxOverflowRetriesSchema = z.number().step(1).min(0)
const maxPressureFailuresSchema = z.number().step(1).min(1)

const modelPolicy: z<ModelCompactPolicyConfig> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  thresholdRatio: thresholdRatioSchema,
  headroomTokens: headroomTokensSchema,
  retainRatio: retainRatioSchema,
  retainTokens: retainTokensSchema,
  summarizationProvider: summarizationProviderSchema,
  summarizationModel: summarizationModelSchema,
  maxTokens: maxTokensSchema,
  compactionRetries: compactionRetriesSchema,
  maxOverflowRetries: maxOverflowRetriesSchema,
  maxPressureFailures: maxPressureFailuresSchema,
})

/**
 * Dependency-light compaction backend using `ctx.tokenMeter` for pressure,
 * retention, cited source events, and summary-convergence pricing.
 *
 * `summarize()` is the sole subclass customization hook; the replay and durable
 * mutation strategy stays fixed so every pricing decision uses the singleton
 * token meter.
 */
export class BasicCompactionEngine extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions']

  static Config: z<BasicCompactionConfig> = z.object({
    thresholdRatio: thresholdRatioSchema,
    headroomTokens: headroomTokensSchema,
    retainRatio: retainRatioSchema,
    retainTokens: retainTokensSchema,
    summarizationProvider: summarizationProviderSchema,
    summarizationModel: summarizationModelSchema,
    maxTokens: maxTokensSchema,
    compactionRetries: compactionRetriesSchema,
    maxOverflowRetries: maxOverflowRetriesSchema,
    maxPressureFailures: maxPressureFailuresSchema,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
  })

  /** Resolved and validated compaction configuration. */
  readonly config: ResolvedConfig

  private readonly warnedPressureConfigTargets = new Set<string>()
  /** Consecutive failed step-boundary compactions on one route. */
  private readonly pressureFailures = new WeakMap<Session, { route: string; count: number }>()
  private readonly overflowRetries = new WeakMap<Agent, number>()
  private readonly overflowAgents = new WeakMap<Session, Agent>()
  private readonly pairing = new ToolPairingIndex()
  private readonly entries: CompactionEntryIndex = new WeakMap()
  private readonly lifetime = new AbortController()
  private readonly operations = new Set<Promise<void>>()

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx)
    this.config = resolveConfig(config)
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('Compaction provider withdrawn.'))
      await Promise.all(this.operations)
    }, 'Drain compaction operations')
    if (this.config.auto) this._registerAutomaticCompaction()
  }

  /** Join accepted work through its Session close and optional durability checkpoint. */
  private async runOwned<T>(signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const active = signal === undefined ? this.lifetime.signal : AbortSignal.any([signal, this.lifetime.signal])
    active.throwIfAborted()
    const done = Promise.withResolvers<void>()
    this.operations.add(done.promise)
    try { return await run(active) } finally {
      this.operations.delete(done.promise)
      done.resolve()
    }
  }

  /**
   * Register automatic between-step pressure and model-request overflow
   * recovery. `compactIfNeeded` stays dynamically dispatched so subclass
   * overrides are honored at event time.
   */
  private _registerAutomaticCompaction(): void {
    const { ctx } = this
    const logResult = (result: CompactionResult, trigger: string): void => {
      ctx.logger.info(
        `compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes `
        + `(seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, `
        + `~${result.shadowedTokenCount} tokens)`,
      )
    }

    const selected = new WeakMap<Agent, Readonly<ModelSelection>>()
    const overridden = new WeakMap<Agent, Readonly<ModelSelection>>()
    const preflight = new WeakMap<Agent, { turn: number; step: number; header: EpochHeader }>()
    const compactSwitch = async (agent: Agent, header: EpochHeader, signal: AbortSignal): Promise<void> => {
      try {
        const result = await this.runOwned(signal, active => this.compactPressure(agent, header, active, null))
        if (result !== null) logResult(result, 'model switch')
      } catch (error: unknown) {
        signal.throwIfAborted()
        const message = error instanceof Error ? error.message : String(error)
        throw new LlmError(
          `Cannot switch to ${header.config.provider}/${header.config.model}: context compaction failed: ${message}. `
          + 'The previous request model is preserved; retry or select a model with a larger context window.',
          'MODEL_SWITCH_COMPACTION_FAILED',
          { cause: error },
        )
      }
    }
    ctx.on('agent/pre-step', async (
      { agent, signal, modelSelection, turn, step },
      next,
    ): Promise<PreStepDecision> => {
      preflight.delete(agent)
      if (!signal.aborted) {
        // A stable local request override wins over the same declared fallback on later steps.
        if (modelSelection !== undefined) selected.set(agent, modelSelection)
        const prior = overridden.get(agent)
        const switched = modelSelection === undefined
          || (prior?.provider === modelSelection.provider && prior.model === modelSelection.model)
          ? undefined : switchedHeader(agent.session.requestHeader(), modelSelection)
        if (switched !== undefined) {
          await compactSwitch(agent, switched, signal)
          preflight.set(agent, { turn, step, header: switched })
          return next()
        }
        try {
          const result = await this.compactIfNeeded(agent, 'pressure', signal)
          if (result !== null) logResult(result, 'step pressure')
        } catch (error: unknown) {
          if (error instanceof TargetPressureConfigError) {
            if (this.warnedPressureConfigTargets.has(error.targetKey)) return next()
            this.warnedPressureConfigTargets.add(error.targetKey)
          }
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`step compaction failed: ${message}; continuing the turn`)
        }
      }
      return next()
    })

    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetries.delete(agent)
    })

    // A local request waterfall may override the pre-step selection or its output budget.
    ctx.on('agent/request', async ({ agent, signal, turn, step }, next) => {
      const config = await next()
      const previous = agent.session.requestHeader()
      const proposal = selected.get(agent)
      if (proposal !== undefined && (proposal.provider !== config.provider || proposal.model !== config.model)) {
        overridden.set(agent, proposal)
      } else {
        overridden.delete(agent)
      }
      if (signal.aborted || previous === undefined || config.provider === '' || config.model === ''
        || (previous.config.provider === config.provider && previous.config.model === config.model)) return config
      const checked = preflight.get(agent)
      if (checked?.turn === turn && checked.step === step
        && checked.header.config.provider === config.provider && checked.header.config.model === config.model
        && checked.header.config.maxTokens === config.maxTokens) return config
      await compactSwitch(agent, { ...previous, config }, signal)
      return config
    }, { prepend: true })

    // A successful response starts a fresh overflow-recovery sequence even
    // when tool calls continue the same turn into another request.
    ctx.on('session/event', (session, event) => {
      if (event.type === 'compaction/threshold') this.pressureFailures.delete(session)
      if (event.type !== 'assistant/message') return
      const agent = this.overflowAgents.get(session)
      if (agent !== undefined) this.overflowRetries.delete(agent)
    })

    ctx.on('compaction/facts', async ({ agent }, next) => await this.latestFacts(agent) ?? next())

    ctx.on('agent/request-error', async (
      { agent, failure, signal },
      next,
    ) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      this.overflowAgents.set(agent.session, agent)
      const target = routedTarget(agent.session)
      if (target === undefined) return next()
      const policy = resolveTargetPolicy(this.config, target)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= policy.maxOverflowRetries) return next()

      const generation = agent.session.surface.replaceGeneration
      let result: CompactionResult | null
      try {
        result = await this.compactIfNeeded(agent, 'context-overflow', signal)
      } catch (recoveryError: unknown) {
        const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
        // A model-free prune can land before later summary work fails. That
        // durable reduction is sufficient retry proof; do not discard it just
        // because the optional second phase threw. Cancellation still wins.
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          ctx.logger.warn(
            `context-overflow compaction failed after durable surface progress: ${message}; `
            + 'retrying from the replacement surface',
          )
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        ctx.logger.warn(
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
          `context-overflow compaction failed: ${message}; ${signal.aborted
            ? 'cancellation prevents retry'
            : 'preserving the original request error'}`,
        )
        return next()
      }
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while compaction is awaited.
      if (signal.aborted
        || agent.session.surface.replaceGeneration <= generation) return next()
      if (result !== null) logResult(result, 'context overflow recovery')
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
  }

  /**
   * Summarize the replayed conversation region through a direct one-shot
   * `ctx.llm.stream()` call whose prefix reuses the conversation's own system
   * prompt, tools, and messages so the provider's KV cache is not invalidated.
   * Override this sole hook for a template or remote summarizer.
   * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
   * @param agent - supplies routed-model history, fallback model, and session id.
   * @param signal - optional cancellation forwarded to the adapter.
   * @returns safe text summary blocks and the exact auxiliary call envelope and output.
   */
  protected async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const target = conversationTarget(agent, this.ctx.tokenMeter.answeredRoute(agent.session))
    const config = target === undefined
      ? this.config
      : resolveTargetPolicy(this.config, target)
    return summarizeWithLlm(this.ctx, config, input, agent, target, signal)
  }

  /**
   * Compact for replayed step-boundary pressure or one provider-confirmed context
   * overflow. Both triggers price the latest durable routed request envelope;
   * overflow bypasses the normal threshold and retained-tail policy so it can
   * force one useful balanced reduction.
   * @param agent - agent whose latest durable routed request is measured.
   * @param trigger - normal step-boundary pressure or context-overflow recovery.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  override compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    return this.runOwned(signal, active => this.compactFromHeader(agent, trigger, active))
  }

  private async compactFromHeader(agent: Agent, trigger: CompactionTrigger, signal: AbortSignal): Promise<CompactionResult | null> {
    const header = agent.session.requestHeader()
    if (header === undefined || routedTarget(agent.session) === undefined) return null
    switch (trigger) {
      case 'pressure':
        return this.compactStepPressure(agent, header, signal)
      case 'context-overflow': {
        this.ctx.get('toolResultPruner')?.pruneSession(agent.session)
        const measurement = this.ctx.tokenMeter.measure(agent.session)
        const range = selectCompactableRange(agent.session, measurement, 0, this.pairing)
        if (range === null) return null
        return this.compactRegion(range.start, range.end, agent, signal)
      }
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(trigger, 'compaction trigger')
    }
  }

  /** Describe the latest request route; absent before a request and for a route without a known capacity. */
  private async latestFacts(agent: Agent): Promise<CompactionFacts | undefined> {
    const header = agent.session.requestHeader()
    const target = routedTarget(agent.session)
    if (header === undefined || target === undefined) return undefined
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model)
    return this.routeFacts(agent.session, resolveTargetPolicy(this.config, target), header, info)
  }

  /** Collect what a selected position depends on; absent when the output reservation fills the window. */
  private routeFacts(
    session: Session,
    policy: ResolvedTargetPolicy,
    header: EpochHeader,
    info: LlmResolvedModelInfo,
  ): CompactionFacts | undefined {
    const contextWindow = info.context?.contextWindow ?? 0
    const outputTokens = reservedCompletionTokens(header, info.defaultMaxTokens)
    if (outputTokens >= contextWindow) return undefined
    let ruleTokens: number | undefined
    try {
      ruleTokens = resolveCompactSpec(policy, contextWindow, outputTokens).thresholdTokens
    } catch {
      // TargetPressureConfigError, this call's only failure: the policy's own
      // reservations exceed the window, so its rule names no position.
    }
    return {
      contextWindow,
      outputTokens,
      outputFitsContext: info.outputFitsContext === true,
      ruleTokens,
      retainTokens: retainedTokens(policy, contextWindow - outputTokens),
      paused: this.failuresOn(session, policy) >= policy.maxPressureFailures,
    }
  }

  /** Count consecutive step-boundary failures recorded for the current route. */
  private failuresOn(session: Session, { target }: ResolvedTargetPolicy): number {
    const recorded = this.pressureFailures.get(session)
    return recorded?.route === routeKey(target) ? recorded.count : 0
  }

  /**
   * Run step-boundary pressure on the routed model. After `maxPressureFailures`
   * consecutive failures on one route, only the model-free pass runs until a
   * compaction commits, the route changes, or the session selects another
   * position. A cancelled attempt and a pressure configuration error do not
   * count; an attempt whose checkpoint still leaves the request above its
   * threshold does.
   */
  private async compactStepPressure(
    agent: Agent,
    header: EpochHeader,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    const { session } = agent
    const policy = resolveTargetPolicy(this.config, header.config)
    const failures = this.failuresOn(session, policy)
    const pauses = failures + 1 >= policy.maxPressureFailures
    try {
      return await this.compactPressure(agent, header, signal, {
        paused: failures >= policy.maxPressureFailures,
        failureOutcome: pauses ? 'paused' : 'retry',
      })
    } catch (error: unknown) {
      if (!(error instanceof TargetPressureConfigError) && !signal.aborted) {
        this.pressureFailures.set(session, { route: routeKey(policy.target), count: failures + 1 })
        if (pauses) {
          this.ctx.logger.warn(
            `step compaction is paused after ${failures + 1} consecutive failures `
            + 'until a compaction succeeds, the model changes, or the session selects another position',
          )
        }
      }
      throw error
    }
  }

  /**
   * Price a proposed envelope while summaries retain the last committed route.
   * A model switch passes a null `step`: its history must fit below the
   * threshold, and its summaries are priced for the destination.
   */
  private async compactPressure(
    agent: Agent,
    header: EpochHeader,
    signal: AbortSignal,
    step: { readonly paused: boolean; readonly failureOutcome: 'retry' | 'paused' } | null,
  ): Promise<CompactionResult | null> {
    const target = header.config
    const policy = resolveTargetPolicy(this.config, target)
    const meter = this.ctx.tokenMeter
    let measurement = meter.measure(agent.session, header)
    const prune = this.ctx.get('toolResultPruner')
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    signal.throwIfAborted()
    assertNoActiveCompaction(agent.session, 'automatic pressure compaction', this.entries)
    const targetKey = routeKey(target)
    if (info.context === undefined) {
      throw new TargetPressureConfigError(
        targetKey,
        `compaction-basic: no context capacity for ${targetKey}; `
        + 'configure contextWindow on that adapter model',
      )
    }
    const thresholds = this.ctx.get('compactionThreshold')
    const facts = thresholds === undefined ? undefined : this.routeFacts(agent.session, policy, header, info)
    const spec = resolveCompactSpec(
      policy,
      info.context.contextWindow,
      reservedCompletionTokens(header, info.defaultMaxTokens),
      facts === undefined ? undefined : thresholds?.thresholdTokens(agent.session, facts),
    )
    if (measurement.totalTokens < spec.thresholdTokens) return null

    // Once pressure qualifies, land the model-free pass before choosing a
    // summary range, then remeasure through the singleton replay fold.
    if (prune !== undefined) {
      prune.pruneSession(agent.session)
      measurement = meter.measure(agent.session, header)
    }
    if (step?.paused === true) return null
    let result: CompactionResult | null = null
    for (let attempt = 0; ; attempt += 1) {
      if (measurement.totalTokens < spec.thresholdTokens) return result
      if (attempt > spec.compactionRetries) {
        throw new Error(
          `compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts `
          + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
        )
      }
      const range = selectCompactableRange(agent.session, measurement, spec.retainTokens, this.pairing)
      if (range === null) {
        if (result === null && step !== null) return null
        throw new Error(
          'no safe compaction range can reduce context below threshold '
          + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
        )
      }
      // A selected position can lie far below the context it replaces. Estimates taken before the provider
      // counts the shorter context may still read above it while only the new summary is left to shorten,
      // so the next request's usage decides whether more is needed.
      if (facts !== undefined && step !== null && result !== null && range.start === range.end) return result
      result = await this.compactCurrentTurn(range.start, range.end, agent, signal, step === null
        ? { pricingHeader: header }
        : { failureOutcome: step.failureOutcome })
      signal.throwIfAborted()
      measurement = meter.measure(agent.session, header)
    }
  }

  /**
   * Compact one inclusive positional range from the agent-owned surface using
   * the effective token meter for all retention and shrink pricing.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session, used by the summarizer.
   * @param signal - optional summarization cancellation signal.
   * @returns the successful durable compaction result.
   */
  override compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    return this.runOwned(signal, active => this.compactCurrentTurn(start, end, agent, active))
  }

  /** Run one open-turn transaction; a committed checkpoint ends a pause of step-boundary summaries. */
  private async compactCurrentTurn(
    start: SessionSeq,
    end: SessionSeq,
    agent: Agent,
    signal: AbortSignal,
    { pricingHeader, failureOutcome }: { pricingHeader?: EpochHeader; failureOutcome?: 'retry' | 'paused' } = {},
  ): Promise<CompactionResult> {
    const result = await compactSurfaceRegion(
      this.regionDependencies(pricingHeader),
      agent.session,
      start,
      end,
      agent,
      { owner: 'current-turn', stability: 'whole-surface', ...failureOutcome === undefined ? {} : { failureOutcome } },
      signal,
    )
    this.pressureFailures.delete(agent.session)
    return result
  }

  /**
   * Force one useful idle-session compaction below the pressure threshold, and
   * resolve only after its standalone marker pair is durably checkpointed.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - cancellation scoped to this compaction request.
   * @param sourceCommandId - initiating command identity for presentation correlation.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  override compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    return this.runOwned(signal, active => this.compactIdle(agent, active, sourceCommandId))
  }

  private compactIdle(agent: Agent, signal: AbortSignal, sourceCommandId?: CommandId): Promise<CompactionResult | null> {
    const sessions = this.ctx.sessions
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const range = selectCompactableRange(
            agent.session,
            this.ctx.tokenMeter.measure(agent.session),
            0,
            this.pairing,
          )
          if (range === null) return null
          const result = await compactSurfaceRegion(
            this.regionDependencies(),
            agent.session,
            range.start,
            range.end,
            agent,
            {
              owner: null,
              stability: 'selected-span',
              ...sourceCommandId === undefined ? {} : { sourceCommandId },
              flush: async () => {
                await sessions.flush(agent.session)
              },
            },
            operationSignal,
          )
          this.pressureFailures.delete(agent.session)
          return result
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError(
              'cancelled',
              'manual compaction was cancelled',
              { cause: error },
            )
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /** Bind the effective token meter and dynamically dispatched summarizer hook. */
  private regionDependencies(pricingHeader?: EpochHeader): Parameters<typeof compactSurfaceRegion>[0] {
    return {
      meter: this.ctx.tokenMeter,
      pricingHeader,
      pairing: this.pairing,
      entries: this.entries,
      summarize: (input, owner, abort) => this.summarize(input, owner, abort),
      recover: (error, agent, sourceEventSeqs, signal) => this.ctx.waterfall('compaction/summary-error', {
        session: agent.session,
        sourceEventSeqs,
        error,
        signal,
      }, () => false),
    }
  }
}

export default BasicCompactionEngine
