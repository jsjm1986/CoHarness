/**
 * Concrete agent-loop plugin: creates scoped ReactLoopAgents, publishes them
 * through the agent/session registries, and owns their ordered teardown.
 *
 * @module @deepseek-ai/dsh-agent-loop
 */

import { agentCarrier, assertAgentExecutionAllowed } from '@deepseek-ai/dsh-agent'
import { Context, FiberState, Service } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type {
  Agent,
  AgentFactory,
  AgentHandle,
  AgentOptions,
  AgentSetup,
  CreateAgentOptions,
  ResumeAgentOptions,
  SessionStartSource,
  TurnBoundaryProjection,
  TurnTiming,
} from '@deepseek-ai/dsh-agent'
import { inboxProjectionDefinition, restoreUnenteredClaim, type InboxLimits } from './inbox.ts'
import { errorChain } from '@deepseek-ai/dsh-llm'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import { interruptedTurnClosers, isAppendSurfaceEvent, SessionId, SessionLogOffset, SessionPreparation, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionData, SessionHeader } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-session-projection'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import type { SessionHandle, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { ReactLoopAgent } from './agent.ts'
import {
  DEFAULT_MAX_INBOX_BYTES,
  DEFAULT_MAX_INBOX_MESSAGES,
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
} from './constants.ts'

/** Exact sessions in teardown, shared by overlapping factory mounts and scoped by object identity. */
const drainingSessions = new WeakSet<Session>()

/** Fiber states that cannot own or serve a new lifecycle. */
const INACTIVE_STATES: ReadonlySet<FiberState> = new Set([
  FiberState.UNLOADING,
  FiberState.DISPOSED,
  FiberState.FAILED,
])

const turnTimingSchema: zod.ZodType<TurnTiming | null> = zod.object({
  turn: zod.number().int().nonnegative(),
  startSeq: zod.number().int().nonnegative().transform(SessionSeq),
  startedAt: zod.number().nonnegative(),
  endedAt: zod.number().nonnegative().optional(),
  totalMs: zod.number().nonnegative(),
}).nullable()

const messageSeq = zod.number().int().nonnegative().transform(SessionSeq)
const turnBoundaryProjectionSchema: zod.ZodType<TurnBoundaryProjection> = zod.object({
  timing: turnTimingSchema,
  promptSeq: messageSeq.nullable(),
  responseSeq: messageSeq.nullable(),
  closedTurn: zod.object({
    turn: zod.number().int().nonnegative(),
    startSeq: messageSeq,
    endSeq: messageSeq,
    promptSeq: messageSeq.nullable(),
    responseSeq: messageSeq.nullable(),
  }).nullable(),
  openTurnStartSeq: zod.number().int().nonnegative().transform(SessionSeq).nullable(),
  lastStepStartSeq: zod.number().int().nonnegative().transform(SessionSeq).nullable(),
  lastStepBoundary: zod.object({
    kind: zod.union([zod.literal('start'), zod.literal('end')]),
    seq: zod.number().int().nonnegative().transform(SessionSeq),
  }).nullable(),
  lastTurn: zod.number().int().nonnegative(),
})

/** Host projection of agent turn and step boundaries. */
export const turnBoundaryProjectionDefinition = {
  key: 'turnBoundary',
  stateVersion: 4,
  stateSchema: turnBoundaryProjectionSchema,
  init: (): TurnBoundaryProjection => ({
    timing: null,
    promptSeq: null,
    responseSeq: null,
    closedTurn: null,
    openTurnStartSeq: null,
    lastStepStartSeq: null,
    lastStepBoundary: null,
    lastTurn: 0,
  }),
  apply: (state, event): TurnBoundaryProjection => {
    switch (event.type) {
      case 'turn/start':
        return {
          ...state,
          openTurnStartSeq: event.seq,
          promptSeq: null,
          responseSeq: null,
          lastTurn: event.data.turn,
          timing: { turn: event.data.turn, startSeq: event.seq, startedAt: event.time, totalMs: state.timing?.totalMs ?? 0 },
        }
      case 'turn/end': {
        const { timing } = state
        if (timing === null || timing.endedAt !== undefined || timing.turn !== event.data.turn) return state
        return {
          ...state,
          openTurnStartSeq: null,
          closedTurn: {
            turn: timing.turn, startSeq: timing.startSeq, endSeq: event.seq,
            promptSeq: state.promptSeq, responseSeq: state.responseSeq,
          },
          timing: { ...timing, endedAt: event.time, totalMs: timing.totalMs + Math.max(0, event.time - timing.startedAt) },
        }
      }
      case 'user/message':
        return state.openTurnStartSeq !== null && state.promptSeq === null
          && isAppendSurfaceEvent(event) && event.data.source.kind === 'user'
          ? { ...state, promptSeq: event.seq }
          : state
      case 'assistant/message':
        return state.openTurnStartSeq !== null && event.data.turn === state.lastTurn && isAppendSurfaceEvent(event)
          ? { ...state, responseSeq: event.seq }
          : state
      case 'step/start':
        return { ...state, lastStepStartSeq: event.seq, lastStepBoundary: { kind: 'start', seq: event.seq } }
      case 'step/end':
        return { ...state, lastStepBoundary: { kind: 'end', seq: event.seq } }
      default:
        return state
    }
  },
  wire: {
    viewSchema: turnTimingSchema,
    view: state => state.timing,
  },
} satisfies ProjectionDefinition<'turnBoundary', TurnBoundaryProjection>

/** Re-throw one collected failure as itself, or several as one `AggregateError`. */
function throwCollectedFailures(failures: readonly unknown[], message: string): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, message)
}

/** Factory-level ownership: live agent teardowns plus config startup work. */
class FactoryOwnership {
  private accepting = true
  private readonly teardown = new AbortController()
  private readonly inactive = Promise.withResolvers<undefined>()
  private readonly liveAgents = new Map<() => Promise<void>, () => void>()
  private readonly preparing = new Set<SessionId>()
  private startupTasks = new Set<Promise<void>>()
  private shutdown = false
  private disposal: Promise<void> | undefined

  constructor(private readonly fiber: Context['fiber']) {}

  /** Aborts (reason: `agent loop is not active` error) when factory teardown begins. */
  get signal(): AbortSignal {
    return this.teardown.signal
  }

  isActive(): boolean {
    return this.accepting && !INACTIVE_STATES.has(this.fiber.state)
  }

  get plannedShutdown(): boolean { return this.shutdown }

  hasPendingStartup(): boolean {
    return this.startupTasks.size > 0
  }

  /** Reserve an identity for private setup until publication or rollback. */
  reserve(session: Session): SessionPreparation {
    const { id } = session
    if (this.preparing.has(id)) throw new Error(`session "${id}" already exists`)
    this.preparing.add(id)
    return SessionPreparation.create(session, { release: () => { this.preparing.delete(id) } })
  }

  /** Track one live agent's shared teardown until it has run. */
  track(dispose: () => Promise<void>, closeAdmission: () => void): () => void {
    this.liveAgents.set(dispose, closeAdmission)
    return () => { this.liveAgents.delete(dispose) }
  }

  /** Join config startup work that begins before an agent exists. */
  trackStartup(job: Promise<void>): void {
    this.startupTasks.add(job)
    const forget = () => { this.startupTasks.delete(job) }
    void job.then(forget, forget)
  }

  /** Join one public create/resume continuation; factory dispose awaits its settlement. */
  trackWrapper(job: Promise<unknown>): void {
    this.trackStartup(job.then(() => undefined, () => undefined))
  }

  /** Resolve `task`, or stop waiting when factory teardown begins. */
  async waitWhileActive(job: Promise<void>): Promise<void> {
    await Promise.race([job, this.inactive.promise])
  }

  async stopForShutdown(): Promise<void> {
    if (!this.shutdown && !this.isActive()) throw new Error('agent loop teardown already started')
    await this.dispose(true)
  }

  dispose(planned = false): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    const completion = Promise.withResolvers<void>()
    this.disposal = completion.promise
    this.shutdown = planned
    this.accepting = false
    const live = [...this.liveAgents]
    if (planned) for (const [, closeAdmission] of live) closeAdmission()
    this.teardown.abort(new Error('agent loop is not active'))
    this.inactive.resolve(undefined)
    void Promise.allSettled([
      ...live.map(([dispose]) => dispose()),
      ...this.startupTasks,
    ]).then((settlements) => {
      const failures: unknown[] = []
      for (const result of settlements) {
        if (result.status === 'rejected') failures.push(result.reason)
      }
      throwCollectedFailures(failures, 'agent loop disposal failed')
    }).then(completion.resolve, completion.reject)
    return completion.promise
  }
}

/** Await `operation`, or throw the signal's reason as soon as it aborts. */
async function raceAbort<T>(operation: PromiseLike<T> | T, signal: AbortSignal, id: SessionId): Promise<T> {
  const toAbortError = (): Error => signal.reason instanceof Error
    ? signal.reason
    : new Error(`agent "${id}" creation aborted`, { cause: signal.reason })
  if (signal.aborted) throw toAbortError()
  const aborted = Promise.withResolvers<never>()
  const listener = (): void => { aborted.reject(toAbortError()) }
  signal.addEventListener('abort', listener, { once: true })
  try {
    return await Promise.race([Promise.resolve(operation), aborted.promise])
  } finally {
    signal.removeEventListener('abort', listener)
  }
}

/** Start an abortable operation and release a value that arrives after cancellation. */
async function raceAbortCall<T>(
  operation: () => PromiseLike<T> | T,
  signal: AbortSignal,
  id: SessionId,
  releaseAbandoned: (value: T) => Promise<void> | undefined,
  onReleaseFailure: (error: unknown) => void,
): Promise<T> {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(`agent "${id}" creation aborted`, { cause: signal.reason })
  }
  const pending = Promise.resolve().then(operation)
  try {
    return await raceAbort(pending, signal, id)
  } catch (error: unknown) {
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- the awaited operation can abort the signal after the pre-check.
    if (signal.aborted) {
      void pending.then(releaseAbandoned, () => undefined).catch(onReleaseFailure)
    }
    throw error
  }
}

/** Resolve the deployment-wide scheduler cap at the owning config boundary. */
function resolveMaxParallelToolCalls(value: number | undefined): number {
  const maxParallelToolCalls = value ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS
  if (!Number.isInteger(maxParallelToolCalls) || maxParallelToolCalls < 1) {
    throw new Error('maxParallelToolCalls must be a positive integer')
  }
  return maxParallelToolCalls
}

/** Reject an output-token cap that cannot be represented exactly on the request wire. */
function assertAgentOptions(options: AgentOptions): void {
  if (options.reasoningEffort !== undefined
    && (typeof options.reasoningEffort !== 'string' || options.reasoningEffort.length === 0)) {
    throw new TypeError('agent reasoningEffort must be a non-empty string')
  }
  if (options.maxTokens !== undefined
    && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)) {
    throw new TypeError('agent maxTokens must be a positive safe integer')
  }
}

/** One session's owned write handle plus the count of events already stored through it. */
interface StoredSession {
  readonly handle: SessionHandle
  storedCount: number
}

/** Prepared-but-unpublished agent resources sharing one memoized teardown. */
interface PreparedAgent {
  agent: ReactLoopAgent
  /** Aborts when the factory unloads, the caller cancels, or teardown begins — ends any setup await. */
  signal: AbortSignal
  /** Complete setup and persist its history before announcing the Session and Agent. */
  initializeAndPublish(source: SessionStartSource, setup?: AgentSetup): Promise<AgentHandle>
  /** Reverse teardown: stop the machine, unregister, unwind the scope. Memoized. */
  dispose(): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentLoop: AgentLoop
    /**
     * Launcher-owned exact session identities for configured agents, keyed by
     * the agent's config `id` and set with `ctx.provide()` before any Loader
     * entry mounts (see {@link CONFIGURED_AGENT_IDENTITIES_KEY}). A launcher
     * owns identity because only it knows whether the session already exists,
     * while the `cordis.yml` row keeps the model route as ordinary patchable
     * config. An entry with no matching key keeps its configured identity.
     */
    configuredAgentIdentities?: ConfiguredAgentIdentities
  }
  interface Events {
    /**
     * A declarative agent entry failed before it could publish a live agent.
     * Consumers that buffer work for the configured identity use this
     * transient signal to reject that work instead of waiting forever. Normal
     * factory teardown suppresses failures from the cancelled startup attempt.
     * @param payload.sessionId - exact shared agent/session identity that failed startup.
     * @param payload.error - persistence, setup, or publication failure.
     * @mode emit
     */
    'agent-loop/config-start-failed'(payload: { sessionId: SessionId; error: unknown }): void
  }
}

export {
  DEFAULT_MAX_INBOX_BYTES,
  DEFAULT_MAX_INBOX_MESSAGES,
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
}

/**
 * One launcher-selected session identity for a configured agent. `resume`
 * distinguishes rehydrating existing persisted history from creating the
 * session fresh under that exact id, which the two config keys express as
 * `resumeSessionId` and `sessionId`.
 */
export interface LauncherAgentIdentity {
  /** Exact session id to create fresh or resume. */
  id: SessionId
  /** Resume existing persisted history instead of creating the session fresh. */
  resume: boolean
}

/** Launcher-selected identities keyed by the configured agent's `id`. */
export interface ConfiguredAgentIdentities extends Readonly<Record<string, LauncherAgentIdentity>> {}

/**
 * Context key a launcher sets before any Loader entry mounts
 * (`ctx.provide(CONFIGURED_AGENT_IDENTITIES_KEY, identities)`) to fix
 * configured agents' session identities without a config key, so an overlay
 * repointing the row's model route cannot drop them.
 */
export const CONFIGURED_AGENT_IDENTITIES_KEY = 'configuredAgentIdentities'

/**
 * Apply launcher-owned identities over the configured agents, replacing both
 * identity keys for every entry the launcher named so a config-supplied
 * identity can never survive alongside a launcher-supplied one.
 * @param agents - the configured agent entries.
 * @param identities - launcher identities keyed by configured agent `id`, or `undefined`.
 * @returns the entries with launcher-owned identities applied.
 */
function applyLauncherIdentities(
  agents: NonNullable<Config['agents']>,
  identities: ConfiguredAgentIdentities | undefined,
): NonNullable<Config['agents']> {
  if (identities === undefined) return agents
  return agents.map((agent) => {
    const identity = identities[agent.id]
    if (identity === undefined) return agent
    const { sessionId: _sessionId, resumeSessionId: _resumeSessionId, ...rest } = agent
    return identity.resume
      ? { ...rest, resumeSessionId: identity.id }
      : { ...rest, sessionId: identity.id }
  })
}

/** Settings namespace carrying the tool-call parallelism a user owns. */
export const AGENT_LOOP_SETTINGS_NAMESPACE = settingsNamespace('agent-loop')

/**
 * The agent-loop fields a user owns. Deliberately a strict subset of
 * {@link Config}: `agents` is a boot-time composition array consumed once when
 * the service starts, so a stored change could only look like it had an effect.
 */
export interface AgentLoopSettings {
  /** Maximum parallel-safe calls in flight per agent step. */
  maxParallelToolCalls: number
}

/** Per-agent pending-input quota applied to both inbox targets. */
export interface InboxConfig extends InboxLimits {}

/** Schema of the agent-loop settings section. */
export const AGENT_LOOP_SETTINGS_SCHEMA: z<AgentLoopSettings> = z.object({
  maxParallelToolCalls: z.number().step(1).min(1).default(DEFAULT_MAX_PARALLEL_TOOL_CALLS),
})

/** Agent-loop plugin configuration. */
export interface Config {
  /**
   * Maximum parallel-safe calls in flight per agent step. `1` is serial;
   * omission defaults to {@link DEFAULT_MAX_PARALLEL_TOOL_CALLS}.
   */
  maxParallelToolCalls?: number
  /** Pending-input quota; defaults prevent unbounded per-agent memory growth. */
  inbox?: InboxConfig
  /** Compatibility startup entries. New applications create through the Agent registry. */
  agents?: (AgentOptions & {
    /** Stable config label used in logs and as the fresh combined-id prefix. */
    id: string
    /** Optional stable identity; remounts resume its materialized history, while first use creates it fresh. */
    sessionId?: SessionId
    /** Optional workspace for a fresh session. */
    cwd?: string
    /** Persisted session to resume instead of creating a fresh session. */
    resumeSessionId?: SessionId
  })[]
}

/** Agent-loop configuration after defaults and load-time validation. */
type ResolvedConfig = Config & {
  agents: NonNullable<Config['agents']>
  maxParallelToolCalls: number
  inbox: { maxMessages: number; maxBytes: number }
}

/** Reject self-contained identity conflicts before any configured agent starts. */
function validateConfiguredAgents(agents: NonNullable<Config['agents']>): void {
  const exactIdentities = new Map<SessionId, string>()
  for (const { id, sessionId, resumeSessionId } of agents) {
    const hasResumeId = resumeSessionId !== undefined && resumeSessionId !== ''
    if (sessionId !== undefined && hasResumeId) {
      throw new Error(`agent "${id}": sessionId and resumeSessionId are mutually exclusive`)
    }
    const exactIdentity = hasResumeId ? resumeSessionId : sessionId
    if (exactIdentity === undefined) continue
    const firstId = exactIdentities.get(exactIdentity)
    if (firstId !== undefined) {
      throw new Error(`agents "${firstId}" and "${id}" use duplicate exact session identity "${exactIdentity}"`)
    }
    exactIdentities.set(exactIdentity, id)
  }
}

/** Concrete agent factory and driver service. */
export class AgentLoop extends Service {
  static inject = ['agents', 'sessions', 'sessionData', 'llm', 'tools', 'systemPrompt', 'sessionProjections']

  /** Runtime schema for declarative agents. */
  static Config = z.object({
    maxParallelToolCalls: z.number().step(1).min(1).default(DEFAULT_MAX_PARALLEL_TOOL_CALLS),
    inbox: z.object({
      maxMessages: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_INBOX_MESSAGES),
      maxBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_INBOX_BYTES),
    }).default({
      maxMessages: DEFAULT_MAX_INBOX_MESSAGES,
      maxBytes: DEFAULT_MAX_INBOX_BYTES,
    }),
    agents: z.array(z.object({
      id: z.string().required(),
      sessionId: z.string().min(1),
      provider: z.string(),
      model: z.string(),
      maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
      cwd: z.string(),
      resumeSessionId: z.string(),
    })).default([]),
  }) as z<Config>

  /** Validated configuration owned by the agent-loop service. */
  readonly config: ResolvedConfig
  private readonly ownership: FactoryOwnership
  private readonly idleChecks = new Map<Agent, () => boolean>()
  /** Plain holder prevents Cordis from re-tracing the factory's dependency context through a caller shadow. */
  private readonly runtime: { ctx: Context }

  private readonly factory: AgentFactory = {
    createAgent: (ownerCtx, options) => this.createAgent(ownerCtx, options),
    resume: (ownerCtx, options) => this.resume(ownerCtx, options),
    createFromData: (ownerCtx, data, options) => data.mode === 'create'
      ? this.createAgent(ownerCtx, { ...options, sessionId: data.header.id }, data)
      : this.resume(ownerCtx, { ...options, resumeSessionId: data.header.id }, data),
  }

  constructor(ctx: Context, config: Config) {
    super(ctx, 'agentLoop')
    const entry: AgentLoopSettings = {
      maxParallelToolCalls: resolveMaxParallelToolCalls(config.maxParallelToolCalls),
    }
    let source: () => AgentLoopSettings = () => entry
    const inbox = {
      maxMessages: config.inbox?.maxMessages ?? DEFAULT_MAX_INBOX_MESSAGES,
      maxBytes: config.inbox?.maxBytes ?? DEFAULT_MAX_INBOX_BYTES,
    }
    if (!Number.isSafeInteger(inbox.maxMessages) || inbox.maxMessages < 1) {
      throw new Error('inbox.maxMessages must be a positive safe integer')
    }
    if (!Number.isSafeInteger(inbox.maxBytes) || inbox.maxBytes < 1) {
      throw new Error('inbox.maxBytes must be a positive safe integer')
    }
    this.config = {
      ...config,
      inbox,
      agents: applyLauncherIdentities(config.agents ?? [], ctx.get(CONFIGURED_AGENT_IDENTITIES_KEY)),
      // A committed change caps the next tool group without disturbing the one in flight.
      get maxParallelToolCalls() {
        return source().maxParallelToolCalls
      },
    }
    installSettingsSection(ctx, AGENT_LOOP_SETTINGS_NAMESPACE, AGENT_LOOP_SETTINGS_SCHEMA, entry, {
      label: { en: 'Agent loop', zh: 'Agent 循环' },
      // The schema admits any integer above zero; `resolveMaxParallelToolCalls`
      // owns the whole rule, so refusing here keeps the running scheduler on
      // its last good cap instead of failing at the next tool group.
      validate: value => void resolveMaxParallelToolCalls(value.maxParallelToolCalls),
      owner: 'project',
      projectWrite: 'manager',
      projectWritePaths: [['maxParallelToolCalls']],
      setSource: (current) => {
        source = current
      },
      // Nothing is derived from the cap: the getter above is the only reader.
      onChange: () => {},
    })
    validateConfiguredAgents(this.config.agents)
    // Register only after every config validation above has passed, so a
    // rejected constructor leaves no projection unit behind.
    const ownership = this.ownership = new FactoryOwnership(ctx.fiber)
    const idleChecks = this.idleChecks
    this.runtime = { ctx }
    ctx.effect(function* () {
      const unregisterTurnBoundary = ctx.sessionProjections.register(turnBoundaryProjectionDefinition)
      yield unregisterTurnBoundary
      const unregisterInbox = ctx.sessionProjections.register(inboxProjectionDefinition)
      yield unregisterInbox
      const releaseRuntimeIdle = ctx[Context.root].on('runtime/idle-release-check', () =>
        ownership.hasPendingStartup() || [...idleChecks.values()].some(check => check()) ? 'busy' : undefined, { global: true })
      const releaseAgentIdle = ctx[Context.root].on('agent/idle-release-check', ({ agent }) =>
        idleChecks.get(agent)?.() === true ? 'busy' : undefined, { global: true })
      // Cordis skips later disposers after a rejection; finally still releases projections.
      yield () => ownership.dispose().finally(() => {
        unregisterInbox()
        unregisterTurnBoundary()
        releaseAgentIdle()
        releaseRuntimeIdle()
      })
    }, 'agentLoop.transactions()')
    ctx.effect(() => ctx.agents.setFactory(this.factory), 'agentLoop.setFactory()')
    ctx.systemPrompt.variable('provider', context => context.agent?.options.provider)
    ctx.systemPrompt.variable('model', context => context.agent?.options.model)
    // `{{cwd}}` names the Session's original project directory; the effective
    // directory is the `working-directory:current` runtime context.
    ctx.systemPrompt.variable('cwd', context => context.agent?.session.header.cwd)

    for (const { id, sessionId, cwd, resumeSessionId, ...options } of this.config.agents) {
      const meta = cwd === undefined ? {} : { cwd }
      if (resumeSessionId === undefined || resumeSessionId === '') {
        const configuredId = sessionId ?? SessionId(`${id}-session-${randomUUID()}`)
        const startup = this.startConfigured(ctx, configuredId, sessionId, options, meta).catch((error: unknown) => {
          this.reportConfiguredStartupFailure(id, 'restore', configuredId, error)
        })
        this.ownership.trackStartup(startup)
        continue
      }
      ctx.effect(() => {
        const fiber = ctx.inject(['sessionPersistence'], (childCtx: Context) => {
          const resumed = childCtx.agents.resume({
            resumeSessionId,
            agentOptions: options,
          }).catch((error: unknown) => {
            this.reportConfiguredStartupFailure(id, 'resume', resumeSessionId, error)
          })
          childCtx.effect(() => async () => { await resumed }, 'Drain configured Agent resume')
        })
        return fiber.dispose
      }, `agentLoop.resume(${id})`)
    }
  }

  /**
   * Stop Agent work while Session persistence is still mounted. Close every
   * inbox and factory entry point, abort active activities, and retain accepted
   * pending input. A failed durability checkpoint rejects the stop.
   * @returns the completion of all Agent teardowns and Session checkpoints.
   */
  stopForShutdown(): Promise<void> {
    return this.ownership.stopForShutdown()
  }

  /** Seal the final event prefix and verify its durable tail before releasing the write handle. */
  private async checkpointShutdownSession(agent: ReactLoopAgent): Promise<void> {
    const { ctx } = this.runtime
    const { session } = agent
    const count = ctx.sessions.sealForShutdown(session)
    if (count === 0) return
    const persistence = this.resolveSessionPersistence()
    if (persistence === undefined || !await ctx.sessions.flush(session)) {
      throw new Error(`session "${session.id}": no persistence checkpoint during planned shutdown`)
    }
    const boundary = ctx.sessionProjections.stateOf(session, 'turnBoundary')
    if (boundary === undefined || boundary.openTurnStartSeq !== null || boundary.lastStepBoundary?.kind === 'start') {
      throw new Error(`session "${session.id}": a turn or step is still open after planned shutdown`)
    }
    // An unused browser draft may have only in-memory policy and context events.
    if (session.header.draft === true && boundary.lastTurn === 0 && !agent.inbox.hasPending) return
    const tail = SessionSeq(count - 1)
    const stored = await persistence.readFrom(session.id, SessionLogOffset(tail))
    if (stored.meta.id !== session.id || stored.events.length !== 1 || stored.events[0]?.seq !== tail) {
      throw new Error(`session "${session.id}": final event prefix could not be verified during planned shutdown`)
    }
  }

  /** Report a contained declarative-start failure to identity-bound consumers. */
  private reportConfiguredStartupFailure(
    configId: string,
    action: 'restore' | 'resume',
    sessionId: SessionId,
    error: unknown,
  ): void {
    if (!this.ownership.isActive()) return
    this.ctx.logger.warn(`agent "${configId}": config-driven ${action} of "${sessionId}" failed: ${errorChain(error)}`)
    const args: unknown[] = ['agent-loop/config-start-failed', { sessionId, error }]
    for (const callback of this.ctx.events.dispatch('emit', args)) {
      try {
        const returned: unknown = callback(...args)
        void Promise.resolve(returned).catch((listenerError: unknown) => {
          this.ctx.logger.warn(`agent "${configId}": config-start-failed listener rejected: ${errorChain(listenerError)}`)
        })
      } catch (listenerError: unknown) {
        this.ctx.logger.warn(`agent "${configId}": config-start-failed listener threw: ${errorChain(listenerError)}`)
      }
    }
  }

  /** Restore a materialized exact config identity on remount, or create it on first use. */
  private async restoreOrCreateConfigured(
    ownerCtx: Context,
    sessionId: SessionId,
    agentOptions: AgentOptions,
    meta: Pick<SessionHeader, 'cwd'>,
  ): Promise<void> {
    await this.waitForDrainingConfiguredIdentity(ownerCtx, sessionId)
    if (!this.ownership.isActive()) return
    try {
      await ownerCtx.agents.resume({ resumeSessionId: sessionId, agentOptions })
      return
    } catch (error: unknown) {
      if (!this.ownership.isActive()) return
      // Only a genuinely absent stored session falls back to first creation;
      // corruption, ownership conflicts, and backend failures stay loud.
      if (!(error instanceof SessionPersistenceNotFoundError)) throw error
    }
    await this.create(sessionId, agentOptions, meta)
  }

  /** Wait for a draining same-id lifecycle to finish registry teardown. */
  private async waitForDrainingConfiguredIdentity(ownerCtx: Context, sessionId: SessionId): Promise<void> {
    const occupant = ownerCtx.sessions.get(sessionId) ?? ownerCtx.agents.get(sessionId)?.session
    if (occupant === undefined) return
    if (!drainingSessions.has(occupant)) throw new Error(`session "${sessionId}" already exists`)

    const released = Promise.withResolvers<undefined>()
    const checkReleased = (): void => {
      if (ownerCtx.agents.get(sessionId)?.session !== occupant && ownerCtx.sessions.get(sessionId) !== occupant) {
        released.resolve(undefined)
      }
    }
    const disposeAgentListener = ownerCtx.on('agent/disposed', () => { checkReleased() })
    const disposeSessionListener = ownerCtx.on('session/disposed', checkReleased)
    try {
      checkReleased()
      await this.ownership.waitWhileActive(released.promise)
    } finally {
      disposeAgentListener()
      disposeSessionListener()
    }
  }

  /**
   * Construct the driver, scope, and one memoized reverse teardown for a new
   * agent. The teardown is registered with the factory and the owner fiber
   * BEFORE publication, so a mid-setup unload rolls everything back; `signal`
   * fuses caller cancellation with lifecycle teardown for setup awaits.
   */
  private prepare(
    ownerCtx: Context,
    id: SessionId,
    options: AgentOptions,
    session: Session,
    callerSignal?: AbortSignal,
    stored?: StoredSession,
    parentAgent?: Agent,
  ): PreparedAgent {
    assertAgentOptions(options)
    ownerCtx.fiber.assertActive()
    // Every caller reaches prepare() synchronously from a service method
    // whose Cordis dispatch already requires the live factory fiber, or
    // re-checks ownership itself after its awaits (resume's load barrier).
    /* v8 ignore next -- unreachable backstop, see above */
    if (!this.ownership.isActive()) throw new Error('agent loop is not active')
    if (callerSignal?.aborted) {
      throw callerSignal.reason instanceof Error
        ? callerSignal.reason
        : new Error(`agent "${id}" creation aborted`, { cause: callerSignal.reason })
    }
    const loopCtx = this.runtime.ctx

    // Deactivation fuses three owners, each with its own reason: the caller's
    // cancellation signal, the owner fiber's unload, and factory teardown.
    // It is registered BEFORE any resource exists, over mutable slots, so an
    // unload arriving while the scope is still minting finds a working
    // disposer instead of a leak.
    const abort = new AbortController()
    const onCallerAbort = (): void => {
      abort.abort(callerSignal?.reason instanceof Error
        ? callerSignal.reason
        : new Error(`agent "${id}" creation aborted`, { cause: callerSignal?.reason }))
    }
    const onFactoryTeardown = (): void => { abort.abort(this.ownership.signal.reason) }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    this.ownership.signal.addEventListener('abort', onFactoryTeardown, { once: true })

    let machine: ReactLoopAgent | undefined
    let detachSession: (() => Promise<void> | void) | undefined
    let detachAgent: (() => void) | undefined
    let disposing: Promise<void> | undefined
    let publication: ReturnType<typeof Promise.withResolvers<undefined>> | undefined
    let ready = false
    const machineReady = Promise.withResolvers<undefined>()
    // Reverse teardown, memoized so every racing owner awaits one quiescence:
    // stop the machine, unwind the scope, drain and close the session's write
    // path, leave the registries, release bookkeeping.
    const teardown = (): Promise<void> => (disposing ??= (async () => {
      drainingSessions.add(session)
      abort.abort(new Error(this.ownership.isActive()
        ? `agent "${id}" lifecycle disposed`
        : 'agent loop is not active'))
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.ownership.signal.removeEventListener('abort', onFactoryTeardown)
      // Teardown failures are collected, never swallowed: registry, scope,
      // and ownership cleanup always run to quiescence, then the memoized
      // disposal rejects with what failed so every racing owner observes it.
      const failures: unknown[] = []
      try {
        // Creation listeners retain the session and scope through their awaits.
        if (publication !== undefined) await publication.promise
        // Disposal IS a disposed-cause cancel followed by quiescence. New work
        // sent after this point is the sender's bug — the registries are about
        // to drop the agent, so nothing should still hold it.
        /* v8 ignore next -- Cordis effect teardown waits for synchronous setup before observing the machine slot. */
        if (machine === undefined) await machineReady.promise
        /* v8 ignore next -- setup failure untracks this disposer before resolving without a machine. */
        if (machine !== undefined) {
          machine.closeActivityAdmission()
          let pendingWrite = session.writeBarrier
          if (pendingWrite !== undefined) {
            // A confirmation can be waiting for the activity's cancellation.
            // Its Session accepts inbox mutations again after the write settles.
            machine.cancel({ kind: 'disposed' }, { keepInbox: true })
            do {
              await pendingWrite
              pendingWrite = session.writeBarrier
            } while (pendingWrite !== undefined)
          }
          try {
            machine.cancel({ kind: 'disposed' }, { keepInbox: !ready })
          } catch (error: unknown) {
            failures.push(error)
          }
          await machine.whenIdle()
        }
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        await machine?.scope.dispose()
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        while (session.writeBarrier !== undefined) await session.writeBarrier
        if (this.ownership.plannedShutdown && machine !== undefined && detachSession !== undefined) {
          await this.checkpointShutdownSession(machine)
        }
      } catch (error: unknown) {
        failures.push(error)
      }
      // Close drains events already routed into the handle. The backend's
      // live-event listeners must stay mounted through driver shutdown to
      // receive all closing events. A failed final drain is retained here
      // rather than logged away.
      try {
        await stored?.handle.close()
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        detachAgent?.()
        const detached = detachSession?.()
        if (detached !== undefined) await detached
      } finally {
        drainingSessions.delete(session)
        if (machine !== undefined) this.idleChecks.delete(machine)
        untrack()
      }
      throwCollectedFailures(failures, `agent "${id}" disposal failed`)
    })())
    let unfollowScope: (() => Promise<void> | void) | undefined
    let unfollowOwner: () => Promise<void> | void
    const dispose = async (): Promise<void> => {
      try {
        await teardown()
      } finally {
        await Promise.all([unfollowOwner(), unfollowScope?.()])
      }
    }
    const untrack = this.ownership.track(dispose, () => { machine?.closeAdmission(true) })
    const idleChecks = this.idleChecks
    const factoryOwnership = this.ownership
    const inbox = this.config.inbox
    try {
      unfollowOwner = ownerCtx.effect(function* () {
        const created = machine = new ReactLoopAgent(loopCtx, id, options, session, inbox)
        if (factoryOwnership.plannedShutdown) created.closeAdmission(true)
        idleChecks.set(created, () => disposing !== undefined || !factoryOwnership.isActive() || !created.canReleaseIdle())
        machineReady.resolve(undefined)
        // Adopt the scope on its original fiber so it cannot unload before teardown.
        // A loop already unloading during minting owns the provisional scope itself.
        if (!INACTIVE_STATES.has(loopCtx.fiber.state)) {
          unfollowScope = loopCtx.effect(function* () {
            yield created.scope.rawDispose
            yield () => teardown()
          }, `agentLoop.scope(${id})`)
        }
        yield async () => {
          abort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`))
          try {
            await teardown()
          } finally {
            await unfollowScope?.()
          }
        }
      }, `agentLoop.lifecycle(${id})`)
      /* v8 ignore start -- ctx.effect throws only on an inactive fiber, which assertActive() above already rejected */
    } catch (error: unknown) {
      machineReady.resolve(undefined)
      untrack()
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.ownership.signal.removeEventListener('abort', onFactoryTeardown)
      throw error
    }
    /* v8 ignore stop */

    const assertLive = (): void => {
      if (!this.ownership.isActive()) throw new Error('agent loop is not active')
      if (!abort.signal.aborted) return
      // Every fused abort source carries an Error reason: onCallerAbort and
      // raceAbort wrap non-Error caller reasons, and the factory/lifecycle
      // owners abort with constructed Errors.
      /* v8 ignore next -- unreachable String() arm, see above */
      throw abort.signal.reason instanceof Error ? abort.signal.reason : new Error(String(abort.signal.reason))
    }
    try {
      /* v8 ignore next -- a synchronous effect exhausts the generator before returning */
      if (machine === undefined) throw new Error(`agent "${id}" lifecycle did not construct its driver`)
      const agent = machine
      assertLive()

      return {
        agent,
        signal: abort.signal,
        initializeAndPublish: async (source, setup) => {
          publication = Promise.withResolvers<undefined>()
          try {
            assertLive()
            const setupStart = session.seq
            const setupCommit = await raceAbort(setup?.(agent.ctx, agent), abort.signal, id)
            assertLive()
            setupCommit?.commit()
            assertLive()
            while (stored !== undefined && stored.storedCount < session.seq) {
              await this.appendUnstoredSuffix(stored, session)
              assertLive()
            }
            detachSession = agent.ctx.sessions.enter(session)
            agent.ctx.sessions.announce(session, setupStart)
            assertLive()
            // The mounted backend routes announced live events into the active
            // write handle by session id; the loop only owns the handle itself.
            detachAgent = loopCtx.agents.enter(agent, parentAgent)
            await loopCtx.agents.announce(agent, source, abort.signal)
            assertLive()
            ready = true
            return { agent, dispose, tryDisposeIdle: () => {
              if (disposing !== undefined) return disposing.then(() => true)
              if (loopCtx.agents.list().some(child => loopCtx.agents.isOwnedBy(child.id, agent))
                || loopCtx.bail(agentCarrier(agent), 'agent/idle-release-check', { agent }) === 'busy'
                || !agent.closeIdleAdmission()) return Promise.resolve(false)
              return dispose().then(() => true)
            } }
          } finally {
            publication.resolve(undefined)
            publication = undefined
          }
        },
        dispose,
      }
    } catch (error: unknown) {
      machineReady.resolve(undefined)
      // Rollback swallows a disposal rejection: the setup failure is primary.
      void dispose().catch(() => {})
      throw error
    }
  }

  /**
   * Create an agent and session under one caller-supplied identity, owned by
   * the accessing fiber from the initial write request. Unloading that fiber
   * cancels acquisition and closes any late writer. With persistence mounted,
   * the session's durable identity and any seed are stored before publication.
   * @param id - shared agent/session identity.
   * @param options - concrete loop options.
   * @param meta - optional fresh-session workspace metadata.
   * @returns the published running agent.
   */
  async create(id: SessionId, options: AgentOptions = {}, meta: Pick<SessionHeader, 'cwd'> = {}): Promise<Agent> {
    const handle = await this.ctx.agents.create({ sessionId: id, agentOptions: options, meta })
    return handle.agent
  }

  /**
   * Start one fresh-or-restored configured agent. Persistence is resolved
   * through the service graph — a sibling entry mounted later in the tree
   * cannot race the startup-time service read into an unpersisted session or
   * a false create.
   */
  private async startConfigured(
    ownerCtx: Context,
    configuredId: SessionId,
    sessionId: SessionId | undefined,
    options: AgentOptions,
    meta: Pick<SessionHeader, 'cwd'>,
  ): Promise<void> {
    const persistence = sessionId === undefined ? undefined : await this.awaitStartupPersistence()
    if (!this.ownership.isActive()) return
    if (persistence === undefined) {
      await this.create(configuredId, options, meta)
      return
    }
    await this.restoreOrCreateConfigured(ownerCtx, configuredId, options, meta)
  }

  /**
   * Read the optional persistence backend. A `create()` issued while a sibling
   * entry is still mounting sees the composition as it stands: waiting here
   * would have to observe Loader settle state, which includes the caller's own
   * in-flight entry and deadlocks plugin-time callers. Configured agents take
   * the service-scoped wait in {@link awaitStartupPersistence} instead.
   * @returns the registered backend, or `undefined` when none is mounted.
   */
  private resolveSessionPersistence(): SessionPersistence | undefined {
    return this.runtime.ctx.get('sessionPersistence')
  }

  /**
   * Resolve the startup persistence backend for a configured agent. Two
   * service-graph waits race: a `sessionPersistence` inject fires when a
   * sibling mounts one, and a `loader` inject with `await` fires once pending
   * mounts drain without one — whichever comes first. The configured-agent
   * entry has already completed `apply`, so no part of the wait includes this
   * fiber's own Loader task.
   * @returns the registered backend, or `undefined` when the settled
   *   composition has none.
   */
  private async awaitStartupPersistence(): Promise<SessionPersistence | undefined> {
    const ctx = this.runtime.ctx
    const existing = ctx.get('sessionPersistence')
    if (existing !== undefined) return existing
    const signal = this.ownership.signal
    if (signal.aborted || ctx.get('loader') === undefined) return undefined
    const { promise, resolve } = Promise.withResolvers<SessionPersistence | undefined>()
    const abort = (): void => { resolve(undefined) }
    const fibers: { dispose(): Promise<void> }[] = []
    signal.addEventListener('abort', abort, { once: true })
    try {
      fibers.push(ctx.inject(['sessionPersistence'], (childCtx: Context) => {
        resolve(childCtx.get('sessionPersistence'))
      }))
      fibers.push(ctx.inject({ loader: { await: true } }, () => {
        resolve(ctx.get('sessionPersistence'))
      }))
      return await promise
    } finally {
      signal.removeEventListener('abort', abort)
      await Promise.all(fibers.map(fiber => fiber.dispose()))
    }
  }

  /**
   * Take a fresh session's write ownership when persistence is mounted.
   * The first append waits for setup and validation to succeed. Closing the
   * handle before that append leaves the session id available for retry.
   * @param session - the unpublished session to store.
   * @param data - validated source and inherited history for fork verification.
   * @param signal - optional cancellation forwarded to the backend create.
   * @returns the owned handle and stored cursor, or `undefined` without a backend.
   */
  private async createStoredSession(session: Session, data: SessionData, signal?: AbortSignal): Promise<StoredSession | undefined> {
    const persistence = this.resolveSessionPersistence()
    if (persistence === undefined) return undefined
    const handle = await persistence.create(session.header, {
      inheritedEventCount: session.inheritedEventCount,
      ...data.parentSource === undefined ? {} : { parentSource: data.parentSource, seed: data.seed },
      ...signal === undefined ? {} : { signal },
    })
    return { handle, storedCount: 0 }
  }

  /**
   * Durably store the session events appended since the last stored cursor.
   * Pre-publication appends (constructor seed markers, setup-window events
   * such as delegation policy records) never re-emit through `session/event`,
   * so publication must flush them through the handle before live events
   * start routing into it.
   * @param stored - the session's owned handle and stored cursor.
   * @param session - the unpublished session whose suffix is stored.
   */
  private async appendUnstoredSuffix(stored: StoredSession, session: Session): Promise<void> {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const suffix = session.snapshotEvents(SessionLogOffset(stored.storedCount))
    if (suffix.length > 0) await stored.handle.append(suffix)
    // Advance by what was stored, not to `session.seq`: an event appended
    // during the await must stay unstored for the next flush.
    stored.storedCount += suffix.length
  }

  private async initializeAgent(prepared: PreparedAgent, initialize: () => Promise<AgentHandle>): Promise<AgentHandle> {
    try {
      return await prepared.agent.runMaintenance(async () => {
        try {
          return await initialize()
        } catch (error: unknown) {
          // Teardown owns inbox cleanup and may already have removed its projection.
          prepared.agent.cancel({ kind: 'disposed' }, { keepInbox: true })
          throw error
        }
      })
    } catch (error: unknown) {
      // Rollback swallows a disposal rejection (a failing final handle close):
      // the setup failure is the primary error the caller must see.
      await prepared.dispose().catch(() => {})
      throw error
    }
  }

  /**
   * Create an owned agent on a caller-supplied session id.
   * @param ownerCtx - caller context that structurally owns the lifecycle.
   * @param options - identities, session seed/metadata, loop options, setup, and cancellation.
   * @param prepared - validated input, or omitted to snapshot the caller's options.
   * @returns the published handle.
   */
  private async createAgent(ownerCtx: Context, options: CreateAgentOptions, prepared?: SessionData): Promise<AgentHandle> {
    assertAgentExecutionAllowed(ownerCtx, [options.sessionId, options.parentAgent?.id, options.meta?.parentSession])
    if (!this.ownership.isActive()) throw new Error('agent loop is not active')
    const callerSignal = options.signal
    const data = prepared ?? this.runtime.ctx.sessionData.create(options.sessionId, options)
    const preparation = this.ownership.reserve(this.runtime.ctx.sessions.prepare(data))
    const published = (async () => {
      let stored: StoredSession | undefined
      try {
        const ownerAbort = new AbortController()
        let acquiring = true
        const unfollowOwner = ownerCtx.effect(() => () => {
          if (acquiring) ownerAbort.abort(new Error(`agent "${options.sessionId}" setup aborted: owner disposed during setup`))
        }, `agentLoop.create-load(${options.sessionId})`)
        const fused = AbortSignal.any([
          ...callerSignal === undefined ? [] : [callerSignal],
          ownerAbort.signal,
          this.ownership.signal,
        ])
        try {
          stored = await raceAbortCall(
            () => this.createStoredSession(preparation.session, data, fused),
            fused,
            options.sessionId,
            abandoned => abandoned?.handle.close(),
            (error) => { this.runtime.ctx.logger.warn('Could not close an abandoned Session create handle: %o', error) },
          )
        } finally {
          acquiring = false
          await unfollowOwner()
        }
        ownerCtx.fiber.assertActive()
        if (!this.ownership.isActive()) throw new Error('agent loop is not active')
      } catch (error: unknown) {
        preparation[Symbol.dispose]()
        await stored?.handle.close().catch((reason: unknown) => {
          this.runtime.ctx.logger.warn('Could not close an unpublished Session create handle: %o', reason)
        })
        throw error
      }
      return this.setupAndPublish(
        ownerCtx,
        options.sessionId,
        preparation,
        options.agentOptions ?? {},
        options.setup,
        options.signal,
        'startup',
        stored,
        options.parentAgent,
      )
    })()
    this.ownership.trackWrapper(published)
    return published
  }

  /** Prepare one Agent around an acquired Session, run setup, and publish it. */
  private async setupAndPublish(
    ownerCtx: Context,
    id: SessionId,
    preparation: SessionPreparation,
    agentOptions: AgentOptions,
    setup: AgentSetup | undefined,
    signal: AbortSignal | undefined,
    source: SessionStartSource,
    stored?: StoredSession,
    parentAgent?: Agent,
  ): Promise<AgentHandle> {
    using ownedPreparation = preparation
    const session = ownedPreparation.session
    let prepared: PreparedAgent
    try {
      prepared = this.prepare(ownerCtx, id, agentOptions, session, signal, stored, parentAgent)
    } catch (error: unknown) {
      await stored?.handle.close().catch(() => {})
      throw error
    }
    return await this.initializeAgent(prepared, () => prepared.initializeAndPublish(source, setup))
  }

  /**
   * Resume an owned agent from the configured persistence service.
   * @param ownerCtx - caller context that owns load, setup, and the live lifecycle.
   * @param options - persisted identity, loop options, setup, and cancellation.
   * @param expected - optional revision to match after acquiring the writer and before appending.
   * @returns the published handle.
   */
  private async resume(ownerCtx: Context, options: ResumeAgentOptions, expected?: SessionData): Promise<AgentHandle> {
    assertAgentExecutionAllowed(ownerCtx, [options.resumeSessionId, options.parentAgent?.id])
    const persistence = this.runtime.ctx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error('cannot resume: session persistence is not configured (load a dsh-session-persistence backend)')
    }
    if (expected !== undefined) this.runtime.ctx.sessionData.assertOwned(expected)
    const id = options.resumeSessionId
    const published = (async () => {
      assertAgentExecutionAllowed(ownerCtx, [id, options.parentAgent?.id])
      if (!this.ownership.isActive()) throw new Error('agent loop is not active')
      // The load may outlive its owner: race it against caller cancellation,
      // owner-fiber unload, and factory teardown so a never-settling backend
      // cannot pin the identity.
      const ownerAbort = new AbortController()
      const unfollowOwner = ownerCtx.effect(() => () => {
        ownerAbort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`))
      }, `agentLoop.resume-load(${id})`)
      const fused = AbortSignal.any([
        ...options.signal === undefined ? [] : [options.signal],
        ownerAbort.signal,
        this.ownership.signal,
      ])
      let handle: SessionHandle | undefined
      let stored: StoredSession | undefined
      let preparation: SessionPreparation | undefined
      try {
        try {
          // Taking write ownership FIRST excludes a concurrent resume of the
          // same id (in this process, a live agent's handle holds the claim).
          handle = await raceAbortCall(
            () => persistence.open(id, 'write', { signal: fused }),
            fused,
            id,
            abandoned => abandoned.close(),
            (error) => { this.runtime.ctx.logger.warn('Could not close an abandoned Session resume handle: %o', error) },
          )
          // Commit cold recovery through the load contract first: coordinator
          // backends durably repair an interrupted tail during load, so the
          // handle read below observes the repaired log and no closer append
          // follows. Backends whose load only views the log still hand back
          // the raw events, and the synthetic closers append as before.
          await raceAbort(persistence.load(id), fused, id)
          // Semantic crash repair is the agent layer's job: persistence hands
          // back the physically valid log; an interrupted final turn receives
          // synthetic closers (missing tool errors, step/end, turn/end) that
          // are appended through the same handle as an ordinary batch.
          const coldRead = await handle.read(0, undefined, { signal: fused })
          fused.throwIfAborted()
          const persisted = coldRead.events
          if (expected !== undefined && (!isDeepStrictEqual(expected.header, handle.header)
            || expected.inheritedEventCount !== handle.inheritedEventCount || !isDeepStrictEqual(expected.seed, persisted))) {
            throw new Error(`Session "${id}" changed after its restore data was prepared`)
          }
          const closers = interruptedTurnClosers(persisted)
          if (closers.length > 0) await handle.append(closers)
          const seed = [...persisted, ...closers]
          const data = this.runtime.ctx.sessionData.restore(id, {
            seed,
            meta: structuredClone(handle.header),
            inheritedEventCount: handle.inheritedEventCount,
            eventState: coldRead.eventState,
          })
          preparation = this.ownership.reserve(this.runtime.ctx.sessions.prepare(data))
          const last = seed.at(-1)
          if (last?.type === 'turn/end' && last.data.reason.kind === 'interrupted') {
            restoreUnenteredClaim(preparation.session, seed.slice(0, -1))
          }
          stored = { handle, storedCount: persisted.length + closers.length }
          await this.appendUnstoredSuffix(stored, preparation.session)
        } finally {
          await unfollowOwner()
        }
        ownerCtx.fiber.assertActive()
        if (!this.ownership.isActive()) throw new Error('agent loop is not active')
        const owned = stored
        handle = undefined // ownership passes to setupAndPublish/prepare
        return await this.setupAndPublish(
          ownerCtx,
          id,
          preparation,
          options.agentOptions ?? {},
          options.setup,
          options.signal,
          'resume',
          owned,
          options.parentAgent,
        )
      } finally {
        preparation?.[Symbol.dispose]()
        await handle?.close().catch(() => {})
      }
    })()
    this.ownership.trackWrapper(published)
    return published
  }
}

export default AgentLoop
