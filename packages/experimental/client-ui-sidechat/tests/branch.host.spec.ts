/** Exercise the real child lifecycle and projection using local JSONL only. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { GoalId, goalProjectionDefinition } from '@deepseek-ai/dsh-goal'
import { planProjectionDefinition } from '@deepseek-ai/dsh-plan-mode'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { expect, it } from 'vitest'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as Sidechat from '../src/index.ts'
import { identifiesSide } from '../src/projection.ts'

it('isolates the side policy and pending tasks without changing the source or later ordinary descendants', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sidechat-'))
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Jsonl, { root, compression: 'none' })
    ctx.llm.registerAdapter(['mock'], new MockAdapter([]))
    const plugin = await ctx.plugin(Sidechat)
    await mountAgentLoopTestHarness(ctx)
    ctx.sessionProjections.register(planProjectionDefinition)
    ctx.sessionProjections.register(goalProjectionDefinition)
    const agentOptions = { provider: 'mock', model: 'mock' }
    const source = (await ctx.agents.create({ sessionId: SessionId('main'), agentOptions })).agent.session
    const initialize = ctx.bail('session/fork-setup', 'sidechat')
    if (!initialize) throw new Error('Missing sidechat setup')
    const branch = (id: string) => {
      const seed = [...source.snapshotEvents()]
      return ctx.agents.create({
        sessionId: SessionId(id), agentOptions, seed, inheritedEventCount: SessionLogOffset(seed.length),
        meta: { parentSession: source.id, isSeeded: true }, setup: (_owner, child) => { initialize(child) },
      })
    }
    source.append('turn/start', { turn: 1 })
    source.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Start' }] }),
      { surfaceOp: 'append' })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const { agent: clean } = await branch('clean')
    expect(clean.session.snapshotEvents().filter(event =>
      event.type === 'todo/write' || event.type === 'plan/mode' || event.type === 'goal/change')).toEqual([])
    source.append('plan/mode', { active: true })
    source.append('goal/change', {
      kind: 'goal/change', version: 1, operation: 'create',
      goal: { id: GoalId('primary'), revision: 1, objective: 'Review', phase: 'active', maxGoalRounds: 4 },
      roundsStarted: 0, createdAt: 1, updatedAt: 1,
    })
    source.append('turn/start', { turn: 2 })
    source.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Review' }] }),
      { surfaceOp: 'append' })
    source.append('todo/write', { todos: [{ content: 'Keep in the source', status: 'pending' }] })
    source.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const original = [...source.snapshotEvents()]
    const { agent } = await branch('side')
    expect(source.snapshotEvents()).toEqual(original)
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'todo/write')?.data.todos).toEqual([])
    expect(agent.session.snapshotEvents().filter(event => identifiesSide(event, agent.session.id))).toHaveLength(1)
    expect(ctx.sessionProjections.getProjections(agent.session).values).toMatchObject({ sideConversation: true })
    expect(ctx.sessionProjections.getProjections(source).values).toMatchObject({
      plan: { active: true }, goal: { goal: { id: 'primary', revision: 1 } },
    })
    expect(ctx.sessionProjections.getProjections(agent.session).values).toMatchObject({ plan: { active: false }, goal: null })
    expect(agent.session.snapshotEvents().findLast(event => event.type === 'goal/change')?.data).toMatchObject({
      operation: 'clear', cleared: { id: 'primary', revision: 2 },
    })
    const prompt = await ctx.systemPrompt.assemble({ agent, scope: agent })
    expect(prompt.sections.find(section => section.name === 'sidechat:policy')?.text).toMatchInlineSnapshot(`
      "This is a side conversation forked from the main conversation at the point above.
      Messages and tool calls here do not appear in the main conversation, though workspace edits affect the shared files.
      Answer the user's side question directly using read-only inspection by default; do not modify files or run mutating commands unless the user explicitly asks."
    `)
    const childOptions = {
      agentOptions, seed: [...agent.session.snapshotEvents()], inheritedEventCount: SessionLogOffset(agent.session.snapshotEvents().length),
      meta: { parentSession: agent.session.id, isSeeded: true },
    }
    await expect(ctx.agents.create({
      ...childOptions, sessionId: SessionId('nested'), setup: (_owner, child) => { initialize(child) },
    })).rejects.toThrow('ordinary source')
    const { agent: ordinary } = await ctx.agents.create({ ...childOptions, sessionId: SessionId('ordinary') })
    expect(ctx.sessionProjections.getProjections(ordinary.session).values).toMatchObject({ sideConversation: false })
    const next = await ctx.systemPrompt.assemble({ agent: ordinary, scope: ordinary })
    expect(next.sections.find(section => section.name === 'sidechat:policy')?.text).toBe('')
    await plugin.dispose()
    expect(ctx.bail('session/fork-setup', 'sidechat')).toBeUndefined()
    expect(() => { initialize(ordinary) }).toThrow('disabled')
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
