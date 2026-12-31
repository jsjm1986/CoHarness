import { Context } from '@deepseek-ai/cordis'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { consultationCutoff, initializeConsultation, protectConsultations } from '../src/consultation.ts'

async function consultation(seed: 'closed' | 'pending' | 'trailing' = 'closed') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  const ran = vi.fn()
  const tool = (name: string) => defineContentToolFixture({
    name, description: name, parameters: {},
    execute: async () => {
      ran(name)
      return [{ type: 'text', text: name }]
    },
  })
  ctx.tools.register(tool('send_thread_message'))
  ctx.tools.register(tool('edit'))
  protectConsultations(ctx)
  const { agent: owner } = await ctx.agents.create({ sessionId: SessionId('original') })
  const parent = owner.session
  parent.append('turn/start', { turn: 1 })
  if (seed === 'pending') parent.append('todo/write', { todos: [{ content: 'finish draft', status: 'pending' }] })
  const end = parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  if (seed === 'trailing') parent.append('todo/write', { todos: [] })
  const events = parent.snapshotEvents()
  const { agent } = await ctx.agents.create({
    sessionId: SessionId('consult-' + 'b'.repeat(64)),
    seed: events, inheritedEventCount: SessionLogOffset(events.length),
    meta: { parentSession: parent.id, isSeeded: true },
    setup: (_scope, branch) => { initializeConsultation(branch) },
  })
  return { ctx, agent, owner, end, tool, ran }
}

it('clears unfinished work only in the consultation and keeps the original turn as the cutoff', async () => {
  const { agent, owner, end } = await consultation('pending')
  const writes = agent.session.snapshotEvents().filter(event => event.type === 'todo/write')
  expect(writes.map(event => event.data.todos)).toEqual([[{ content: 'finish draft', status: 'pending' }], []])
  expect(owner.session.snapshotEvents().at(-1)).toEqual(end)
  agent.session.append('turn/start', { turn: 2 })
  agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  expect(consultationCutoff(agent)).toBe(new Date(end.time).toISOString())
})

it('rejects a seed that extends beyond the source turn', async () => {
  const { agent } = await consultation('trailing')
  expect(() => consultationCutoff(agent)).toThrow('No closed source turn')
})

it('permits a reply, hides inherited tools and denies tools registered later on the consultation', async () => {
  const { ctx, agent, owner, tool, ran } = await consultation()
  expect(ctx.tools.schemas(agent).map(item => item.name)).toEqual(['send_thread_message'])
  expect(ctx.tools.schemas(owner).map(item => item.name)).toContain('edit')
  agent.ctx.tools.register(tool('local_edit'))
  const { results } = await ctx.tools.execute({
    agent, signal: new AbortController().signal,
    calls: ['send_thread_message', 'local_edit'].map(name => ({
      type: 'tool-call', name, id: ToolCallId(name), arguments: '{}',
    })),
  })
  expect(results[0]?.result.isError).toBe(false)
  const text: unknown = expect.stringContaining('Read-only consultation')
  expect(results[1]?.result).toMatchObject({ isError: true, content: [{ text }] })
  expect(ran).toHaveBeenCalledExactlyOnceWith('send_thread_message')
})

it('archives only a drained, idle consultation and reports a failed archive', async () => {
  const { ctx, agent, owner } = await consultation()
  const error = new Error('archive unavailable')
  const archiveSession = vi.fn<Context['workspaceRegistry']['archiveSession']>().mockRejectedValueOnce(error)
  ctx.provide('workspaceRegistry', { archiveSession })
  const warn = vi.spyOn(ctx.logger, 'warn')
  onTestFinished(() => { warn.mockRestore() })
  const events = agentEvents(ctx, agent)
  agentEvents(ctx, owner).emit('agent/status', { status: 'idle' })
  events.emit('agent/status', { status: 'running' })
  for (const target of ['next-turn', 'next-step'] as const) {
    agent.send(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Progress?' }] }), target, false)
    events.emit('agent/status', { status: 'idle' })
    agent.inbox.clear()
  }
  expect(archiveSession).not.toHaveBeenCalled()
  events.emit('agent/status', { status: 'idle' })
  await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith('Could not archive an idle consultation.', error) })
  expect(archiveSession).toHaveBeenCalledExactlyOnceWith(agent.id)
})
