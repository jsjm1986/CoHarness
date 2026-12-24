/** Selection, turn deferral, personal defaults, and project attribution over a real Session log. */
import { Context } from '@deepseek-ai/cordis'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import Collaboration, { CollaborationError } from '@deepseek-ai/dsh-collaboration'
import type { CollaborationAuthority, CollaborationParticipant } from '@deepseek-ai/dsh-collaboration/types'
import { createMessage, createSystemMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { SettingsProvider } from '@deepseek-ai/dsh-settings'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import CompactionThresholdPolicy from '../src/index.ts'
import type { CompactionFacts } from '../src/index.ts'

const FACTS: CompactionFacts = {
  contextWindow: 262_144, outputTokens: 131_072, outputFitsContext: true,
  ruleTokens: 65_536, retainTokens: 20_971, paused: false,
}

class MemorySettings extends SettingsProvider {
  readonly doc: Record<string, unknown> = {}
  readonly writable = true

  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(structuredClone(this.doc))
  }

  protected persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    this.doc[ns] = structuredClone(section)
    return Promise.resolve()
  }
}

const MEMBER: CollaborationParticipant = {
  userId: 7, username: 'lin', displayName: '小林', role: 'user',
  scope: { kind: 'project', projectId: 3, projectName: 'Atlas', mode: 'rw' },
}

/** Mount a provider answering every request as `participant`. */
async function signIn(
  ctx: Context, participant: CollaborationParticipant, authorize: CollaborationAuthority['authorize'],
): Promise<void> {
  await ctx.plugin(class extends Collaboration {
    capture(): CollaborationAuthority {
      return {
        participant, authorize, expiresAt: Number.MAX_SAFE_INTEGER, signal: new AbortController().signal,
        capabilities: () => { throw new Error('the policy authorizes per session') },
        readableSessionIds: () => { throw new Error('the policy lists no sessions') },
        claimInteraction: () => { throw new Error('the policy claims no interaction') },
      }
    }
    currentCreation(): undefined { return undefined }
    withSessionCreation<T>(_creation: unknown, operation: () => Promise<T>): Promise<T> { return operation() }
  })
}

const grant = (canWrite: boolean): CollaborationAuthority['authorize'] => sessionId => Promise.resolve({
  sessionId, rootSessionId: sessionId, mode: canWrite ? 'rw' : 'ro', canRead: true, canWrite, canManage: false,
})

interface Bench {
  ctx: Context
  agent: Agent
  session: Session
  policy: CompactionThresholdPolicy
  facts: { current: CompactionFacts | undefined }
  create: (id: string) => Promise<Agent>
}

async function bench(options: { settings?: boolean; meter?: boolean } = {}): Promise<Bench> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  if (options.meter !== false) await ctx.plugin(TokenMeter)
  if (options.settings !== false) await ctx.plugin(MemorySettings)
  const loop = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(CompactionThresholdPolicy)
  const facts: Bench['facts'] = { current: FACTS }
  ctx.on('compaction/facts', (_payload, next) => facts.current === undefined ? next() : Promise.resolve(facts.current))
  const create = (id: string): Promise<Agent> => loop.create(SessionId(id), { provider: 'relay', model: 'flash' })
  const agent = await create('position')
  return { ctx, agent, session: agent.session, policy: ctx.compactionThreshold, facts, create }
}

function selections(session: Session): SessionEvent<'compaction/threshold'>['data'][] {
  return session.snapshotEvents()
    .filter((event): event is SessionEvent<'compaction/threshold'> => event.type === 'compaction/threshold')
    .map(event => event.data)
}

/** Run the pre-step chain that opens one step. */
async function preStep(ctx: Context, agent: Agent, turn: number, step = 1): Promise<void> {
  await agentEvents(ctx, agent).waterfall('agent/pre-step', {
    turn, step, messages: [], signal: new AbortController().signal,
  }, () => Promise.resolve({ kind: 'enter', messages: [] }))
}

describe('session selection', () => {
  it('reports the automatic position, then the selected one', async () => {
    const { agent, policy, session, ctx } = await bench()
    const initial = await policy.budget(agent)
    // Without a request the system prompt and tools are not priced yet.
    expect(initial).toMatchObject({
      contextWindow: 262_144, afterTokens: 25_067, current: { percent: 70 }, automatic: { percent: 70 },
      paused: false, writable: true, personalDefault: { percent: null },
    })
    await expect(policy.select(agent, 60)).resolves.toBe('now')
    expect(selections(session)).toEqual([{ percent: 60, applies: 'now' }])
    expect(ctx.sessionProjections.snapshot(session).values.compactionThreshold).toEqual({ percent: 60, next: null })
    expect((await policy.budget(agent))?.current?.percent).toBe(60)
    expect(policy.thresholdTokens(session, FACTS)).toBe(157_286)
  })

  it('records nothing when the latest selection is repeated', async () => {
    const { agent, policy, session } = await bench()
    await expect(policy.select(agent, null)).resolves.toBe('now')
    await policy.select(agent, 60)
    await expect(policy.select(agent, 60)).resolves.toBe('now')
    expect(selections(session)).toHaveLength(1)
  })

  it('returns to the automatic position', async () => {
    const { agent, policy, session } = await bench()
    await policy.select(agent, 60)
    await policy.select(agent, null)
    expect(policy.thresholdTokens(session, FACTS)).toBe(183_500)
  })

  it('counts the system prompt and tools as space a compaction cannot free', async () => {
    const { agent, policy, session } = await bench()
    session.append('request/header', {
      header: {
        config: { provider: 'relay', model: 'flash' },
        tools: [{ name: 'bulk', description: 'x'.repeat(40_000), parameters: { type: 'object' } }],
      },
      reason: 'initial',
    })
    const withTools = (await policy.budget(agent))?.afterTokens ?? 0
    expect(withTools).toBeGreaterThan(25_067 + 9_000)
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('rule '.repeat(8_000)) }, { surfaceOp: 'append' })
    expect((await policy.budget(agent))?.afterTokens).toBeGreaterThan(withTools + 5_000)
    const { agent: other, policy: unmetered } = await bench({ meter: false })
    expect((await unmetered.budget(other))?.afterTokens).toBe(25_067)
  })

  it('scales its estimates by what the provider counted for the same request', async () => {
    const { ctx, agent, policy, session } = await bench()
    session.append('step/start', { turn: 1, step: 1 })
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('规则'.repeat(8_000)) }, { surfaceOp: 'append' })
    const estimated = (await policy.budget(agent))?.afterTokens ?? 0
    const surfaceTokens = ctx.sessionProjections.stateOf(session, 'contextPressure')?.surfaceTokens ?? 0
    const answer = (inputTokens: number): void => {
      session.append('assistant/message', {
        turn: 1, step: 1, stream: [], usage: { inputTokens, outputTokens: 0 },
        message: createMessage({ role: 'assistant', content: [], source: { kind: 'model', provider: 'relay', model: 'flash' } }),
      }, { surfaceOp: 'append' })
    }
    answer(surfaceTokens * 2)
    expect((await policy.budget(agent))?.afterTokens).toBe((estimated - 4_096) * 2 + 4_096)
    // A count below the estimate never moves the position earlier.
    answer(1)
    expect((await policy.budget(agent))?.afterTokens).toBe(estimated)
  })

  it.each([0, 101, 55.5])('rejects %s as a window share', async (percent) => {
    const { agent, policy } = await bench()
    await expect(policy.select(agent, percent)).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await expect(policy.saveDefault(percent)).rejects.toMatchObject({ code: 'gateway/bad-request' })
  })

  it('has no budget and refuses a selection without an answering backend', async () => {
    const { agent, policy, facts, session } = await bench()
    facts.current = undefined
    await expect(policy.budget(agent)).resolves.toBeNull()
    await expect(policy.select(agent, 60)).rejects.toMatchObject({ code: 'compaction-threshold/unavailable' })
    facts.current = { ...FACTS, contextWindow: 60_000, ruleTokens: undefined, outputTokens: 0, retainTokens: 9_600 }
    await expect(policy.budget(agent)).resolves.toMatchObject({ current: null, positions: [] })
    await expect(policy.select(agent, 60)).rejects.toMatchObject({ code: 'compaction-threshold/unavailable' })
    expect(policy.thresholdTokens(session, facts.current)).toBeUndefined()
  })
})

it('refuses a selection for an agent that ended while its route was read', async () => {
  const { ctx, agent, policy, session } = await bench()
  ctx.on('compaction/facts', async (_payload, next) => {
    const facts = await next()
    vi.spyOn(ctx.agents, 'get').mockReturnValue(undefined)
    return facts
  }, { prepend: true })
  await expect(policy.select(agent, 60)).rejects.toMatchObject({ code: 'compaction-threshold/unavailable' })
  expect(selections(session)).toEqual([])
})

describe('selection during an open turn', () => {
  it('holds an earlier position until the turn ends', async () => {
    const { agent, policy, session, ctx } = await bench()
    session.append('turn/start', { turn: 1 })
    await expect(policy.select(agent, 50)).resolves.toBe('after-turn')
    await expect(policy.select(agent, 50)).resolves.toBe('after-turn')
    expect(selections(session)).toEqual([{ percent: 50, applies: 'after-turn' }])
    expect(ctx.sessionProjections.snapshot(session).values.compactionThreshold)
      .toEqual({ percent: null, next: { percent: 50 } })
    expect(policy.thresholdTokens(session, FACTS)).toBe(183_500)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(policy.thresholdTokens(session, FACTS)).toBe(131_072)
  })

  it('applies a later position at once and drops the waiting one', async () => {
    const { agent, policy, session } = await bench()
    session.append('turn/start', { turn: 1 })
    await policy.select(agent, 50)
    await expect(policy.select(agent, 80)).resolves.toBe('now')
    expect(policy.thresholdTokens(session, FACTS)).toBe(209_715)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(policy.thresholdTokens(session, FACTS)).toBe(209_715)
  })
})

describe('personal default', () => {
  it('applies to sessions started later and leaves started ones alone', async () => {
    const { ctx, agent, session, policy, create } = await bench()
    session.append('turn/start', { turn: 1 })
    await preStep(ctx, agent, 1)
    await policy.saveDefault(60)
    await expect(policy.budget(agent)).resolves.toMatchObject({ personalDefault: { percent: 60 } })
    // The first session has started: later steps and turns keep the automatic position.
    await preStep(ctx, agent, 1, 2)
    await preStep(ctx, agent, 2)
    expect(selections(session)).toEqual([])

    const fresh = await create('fresh')
    await preStep(ctx, fresh, 1)
    await preStep(ctx, fresh, 1)
    expect(selections(fresh.session)).toEqual([{ percent: 60, applies: 'now' }])

    await policy.saveDefault(null)
    await expect(policy.budget(agent)).resolves.toMatchObject({ personalDefault: { percent: null } })
    const automatic = await create('automatic')
    await preStep(ctx, automatic, 1)
    expect(selections(automatic.session)).toEqual([])
  })

  it('is unavailable without a settings provider', async () => {
    const { ctx, agent, policy } = await bench({ settings: false })
    await expect(policy.budget(agent)).resolves.toMatchObject({ personalDefault: null })
    await expect(policy.saveDefault(60)).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await preStep(ctx, agent, 1)
    expect(selections(agent.session)).toEqual([])
  })
})

describe('project conversations', () => {
  it('names the member who changed the position and stores no personal default', async () => {
    const { ctx, agent, policy, session } = await bench()
    await signIn(ctx, MEMBER, grant(true))
    await policy.select(agent, 60)
    expect(selections(session)).toEqual([
      { percent: 60, applies: 'now', actor: { userId: 7, displayName: '小林' } },
    ])
    await expect(policy.budget(agent)).resolves.toMatchObject({ writable: true, personalDefault: null })
    await expect(policy.saveDefault(60)).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('records no actor for a personal account', async () => {
    const { ctx, agent, policy, session } = await bench()
    await signIn(ctx, { ...MEMBER, scope: { kind: 'personal' } }, grant(true))
    await policy.select(agent, 60)
    expect(selections(session)).toEqual([{ percent: 60, applies: 'now' }])
  })

  it('reports a read-only position to members who cannot write', async () => {
    const { ctx, agent, policy } = await bench()
    let failure: Error = new CollaborationError('forbidden')
    await signIn(ctx, MEMBER, () => Promise.reject(failure))
    await expect(policy.budget(agent)).resolves.toMatchObject({ writable: false })
    failure = new Error('gateway lost')
    await expect(policy.budget(agent)).rejects.toThrow('gateway lost')
  })
})

it('withdraws its projection with the plugin', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const loop = await mountAgentLoopTestHarness(ctx)
  const mounted = await ctx.plugin(CompactionThresholdPolicy)
  const { session } = await loop.create(SessionId('withdrawn'))
  expect(ctx.sessionProjections.snapshot(session).values).toHaveProperty('compactionThreshold')
  await mounted.dispose()
  expect(ctx.sessionProjections.snapshot(session).values).not.toHaveProperty('compactionThreshold')
})
