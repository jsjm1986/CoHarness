/**
 * User-selected automatic-compaction position: the logged per-session choice,
 * the personal default for new sessions, and the limits applied to both.
 * @module @deepseek-ai/dsh-compaction-threshold
 */

import type { Context } from '@deepseek-ai/cordis'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { collaborationOf, CollaborationError } from '@deepseek-ai/dsh-collaboration'
import type { CollaborationAuthority } from '@deepseek-ai/dsh-collaboration/types'
import type { Scoped } from '@deepseek-ai/dsh-scope'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
// Type-only: resolves the `contextBreakdown` and `contextPressure` projection states.
import type {} from '@deepseek-ai/dsh-token-meter'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { resolvePositions } from './budget.ts'
import type { CompactionFacts, PositionLimits, ResolvedPositions } from './budget.ts'
import { compactionThresholdProjectionDefinition } from './projection.ts'
import type { CompactionThresholdState } from './projection.ts'
import type { CompactionBudget, CompactionThresholdActor, CompactionThresholdApplies } from './types.ts'

export type * from './types.ts'
export type { CompactionFacts } from './budget.ts'
export { compactionThresholdProjectionDefinition } from './projection.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    compactionThreshold: CompactionThresholdPolicy
  }
  interface Events {
    /**
     * Ask the compaction backend mounted for one agent about its latest request
     * route. A backend answers for the agents it compacts; `next()` delegates
     * when it has no route to report.
     * @param payload.agent - agent whose route is described.
     * @param next - delegate to the next backend.
     * @mode waterfall
     */
    'compaction/facts'(
      this: Scoped<Agent>,
      payload: { agent: Agent },
      next: () => Promise<CompactionFacts | undefined>,
    ): Promise<CompactionFacts | undefined>
  }
}

/** Settings namespace carrying the personal position for new sessions. */
const SETTINGS_NAMESPACE = settingsNamespace('compaction-threshold')

/** Stored personal position. */
export interface CompactionThresholdSettings {
  /** Window share selected for new sessions; absent follows the automatic position. */
  percent?: number
}

const settingsSchema: z<CompactionThresholdSettings> = z.object({
  percent: z.number().step(1).min(1).max(100),
})

/** Deployment limits for selectable positions. */
export interface Config {
  /** Window share used when the backend's own rule leaves too little conversation. Defaults to `0.7`. */
  fallbackRatio?: number
  /** Largest selectable window share. Defaults to `0.85`. */
  maxRatio?: number
  /** Conversation tokens that must fit between two compactions. Defaults to `48000`. */
  minConversationTokens?: number
  /** Reply tokens that must fit once the position is reached. Defaults to `32000`. */
  minReplyTokens?: number
  /** Assumed summary size when estimating the context left by a compaction. Defaults to `4096`. */
  summaryTokens?: number
}

/** Owns each session's automatic-compaction position and the personal default behind new sessions. */
export class CompactionThresholdPolicy extends TypertRemoteService {
  static inject = ['agents', 'sessionProjections']

  static Config: z<Config> = z.object({
    fallbackRatio: z.number().min(0.01).max(1).default(0.7),
    maxRatio: z.number().min(0.01).max(1).default(0.85),
    minConversationTokens: z.number().step(1).min(1).default(48_000),
    minReplyTokens: z.number().step(1).min(1).default(32_000),
    summaryTokens: z.number().step(1).min(0).default(4_096),
  })

  private readonly limits: PositionLimits
  private readonly noDefault: CompactionThresholdSettings = {}
  private defaults: () => CompactionThresholdSettings = () => this.noDefault

  constructor(ctx: Context, config: Config) {
    super(ctx, 'compactionThreshold')
    // The schema materialized every default; the cast records that runtime fact.
    this.limits = config as PositionLimits
    ctx.sessionProjections.register(compactionThresholdProjectionDefinition)
    ctx.inject(['settings'], (owner) => {
      owner.settings.installSection(ctx, SETTINGS_NAMESPACE, settingsSchema, this.noDefault, {
        setSource: (current) => { this.defaults = current },
        // Read once per new session, so a changed value needs no notification.
        onChange: () => {},
      })
    })
    // The first step of a session's first turn is the last point where it is still new.
    ctx.on('agent/pre-step', ({ agent, turn, step }, next) => {
      if (turn === 1 && step === 1) this.adoptDefault(agent.session)
      return next()
    }, { prepend: true })
  }

  /**
   * Resolve where automatic compaction runs for one session.
   * @param session - session whose logged selection applies.
   * @param facts - route and policy facts of the request being checked.
   * @returns the position in tokens, or undefined when neither the selection nor the backend rule has one.
   */
  thresholdTokens(session: Session, facts: CompactionFacts): number | undefined {
    return this.resolve(session, facts, this.state(session).percent).current?.tokens
  }

  /**
   * Describe the position and its limits for the latest request route.
   * @param agent - live agent owning the session.
   * @returns the current budget, or null before the first request and without a compaction backend.
   */
  @Remote('budget')
  async budget(agent: Agent): Promise<CompactionBudget | null> {
    const authority = collaborationOf(this.ctx)?.capture()
    const facts = await this.facts(agent)
    if (facts === undefined) return null
    const { session } = agent
    const writable = await this.canWrite(authority, session)
    return {
      contextWindow: facts.contextWindow,
      ...this.resolve(session, facts, this.state(session).percent),
      paused: facts.paused,
      writable,
      personalDefault: projectActor(authority) !== undefined || this.ctx.get('settings') === undefined
        ? null
        : { percent: this.defaults().percent ?? null },
    }
  }

  /**
   * Select the position for one session. A position that compacts later applies
   * to the next request; one that compacts earlier waits until an open turn ends.
   * Repeating the latest selection records nothing.
   * @param agent - live agent owning the session.
   * @param percent - window share from 1 to 100, or null for the automatic position. Values outside
   * the route's selectable range are kept and clamped wherever they are applied.
   * @returns when the selection takes effect.
   * @throws {RemoteError} `gateway/bad-request` for an invalid share, or
   * `compaction-threshold/unavailable` when the current route offers no selection.
   */
  @Remote('select')
  async select(agent: Agent, percent: number | null): Promise<CompactionThresholdApplies> {
    assertPercent(percent)
    const actor = projectActor(collaborationOf(this.ctx)?.capture())
    const facts = await this.facts(agent)
    const { session } = agent
    if (facts === undefined || this.ctx.agents.get(agent.id) !== agent
      || this.resolve(session, facts, null).positions.length === 0) {
      throw new RemoteError(
        'compaction-threshold/unavailable',
        'This conversation has no adjustable compaction position.',
        { sessionId: session.id },
      )
    }
    const state = this.state(session)
    const latest = state.next ?? state
    if (latest.percent === percent) return state.next === null ? 'now' : 'after-turn'
    const target = this.resolve(session, facts, percent).current
    const active = this.resolve(session, facts, state.percent).current
    const earlier = target !== null && active !== null && target.tokens < active.tokens
    const applies = state.turnOpen && earlier ? 'after-turn' : 'now'
    session.append('compaction/threshold', { percent, applies, ...actor === undefined ? {} : { actor } })
    return applies
  }

  /**
   * Save the requesting user's position for sessions started later. Existing
   * sessions keep their own selection.
   * @param percent - window share from 1 to 100, or null for the automatic position.
   * @returns completion once the setting is stored.
   * @throws {RemoteError} `gateway/bad-request` for an invalid share or without a settings provider.
   */
  @Remote('saveDefault')
  async saveDefault(percent: number | null): Promise<void> {
    assertPercent(percent)
    if (projectActor(collaborationOf(this.ctx)?.capture()) !== undefined) throw new CollaborationError('forbidden')
    const settings = this.ctx.get('settings')
    if (settings === undefined) {
      throw new RemoteError('gateway/bad-request', 'This deployment does not store personal settings.', {})
    }
    await settings.replace(SETTINGS_NAMESPACE, percent === null ? {} : { percent })
  }

  /** Ask the agent's own compaction backend for its latest route. */
  private facts(agent: Agent): Promise<CompactionFacts | undefined> {
    return agentEvents(this.ctx, agent).waterfall('compaction/facts', {}, () => Promise.resolve(undefined))
  }

  private state(session: Session): CompactionThresholdState {
    const state = this.ctx.sessionProjections.stateOf(session, 'compactionThreshold')
    /* v8 ignore next -- the constructor registers this unit for the service's whole life. */
    if (state === undefined) throw new Error('compaction-threshold: its session projection is not registered')
    return state
  }

  /** Price the request parts compaction cannot shrink in the provider's own tokens, then resolve one selection. */
  private resolve(session: Session, facts: CompactionFacts, percent: number | null): ResolvedPositions {
    const breakdown = this.ctx.sessionProjections.stateOf(session, 'contextBreakdown')
    const toolsTokens = breakdown?.toolsTokens ?? 0
    const fixedTokens = breakdown?.systems.reduce((total, system) => total + system.tokens, toolsTokens) ?? 0
    const sample = this.ctx.sessionProjections.stateOf(session, 'contextPressure')
    // The sampled request carried the surface of that moment plus the tools; the estimator prices both.
    const estimated = (sample?.sampledSurfaceTokens ?? 0) + toolsTokens
    const density = estimated === 0 ? 1 : Math.max(1, (sample?.pressureTokens ?? 0) / estimated)
    return resolvePositions(facts, { fixedTokens, density }, percent, this.limits)
  }

  private async canWrite(authority: CollaborationAuthority | undefined, session: Session): Promise<boolean> {
    if (authority === undefined) return true
    try {
      return (await authority.authorize(session.id, 'write')).canWrite
    } catch (error: unknown) {
      if (error instanceof CollaborationError) return false
      throw error
    }
  }

  /** Record the personal default once, unless the new session already carries its own selection. */
  private adoptDefault(session: Session): void {
    const { percent } = this.defaults()
    if (percent === undefined || this.state(session).recorded) return
    session.append('compaction/threshold', { percent, applies: 'now' })
  }
}

/** Reject shares outside the wire contract's integer range. */
function assertPercent(percent: number | null): void {
  if (percent !== null && (!Number.isInteger(percent) || percent < 1 || percent > 100)) {
    throw new RemoteError('gateway/bad-request', 'percent must be an integer from 1 to 100, or null', {})
  }
}

/** Name the project member behind a request; personal requests have no actor to show. */
function projectActor(authority: CollaborationAuthority | undefined): CompactionThresholdActor | undefined {
  const participant = authority?.participant
  if (participant?.scope.kind !== 'project') return undefined
  return { userId: participant.userId, displayName: participant.displayName }
}

export default CompactionThresholdPolicy
