import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import TeamService from '../src/index.ts'

const SIGNAL = new AbortController().signal
const roots: string[] = []
const contexts: Context[] = []

async function disposeContexts() {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
}

afterEach(async () => {
  await disposeContexts()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup(storageRoot: string) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentService)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(TeamService)
  const adapter = new MockAdapter([textResponse('done')])
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

async function readStored(root: string, id: SessionId) {
  const reader = new Context()
  contexts.push(reader)
  await reader.plugin(JsonlSessionPersistence, { root })
  await using handle = await reader.sessionPersistence.open(id, 'read')
  return (await handle.read()).events
}

describe('Team persistence confirmation', () => {
  it('publishes version-2 task revisions to a live reader and restores the board after restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-team-persist-'))
    roots.push(root)
    const ctx = await setup(root)
    const lead = await ctx.agentLoop.create(SessionId('lead'), { provider: 'mock', model: 'mock' })
    await ctx.agentTeams.setEnabled(lead, true)
    const task = await ctx.agentTeams.createTask(lead, {
      subject: 'durable', description: 'written through',
    }, SIGNAL)
    const dependent = await ctx.agentTeams.createTask(lead, {
      subject: 'follow-up', description: 'wait for completion', blockedBy: [task.id],
    }, SIGNAL)
    expect(dependent.ready).toBe(false)
    await ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: 1, action: 'claim' }, SIGNAL)
    await ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: 2, action: 'complete' }, SIGNAL)

    const rows = await readStored(root, lead.id)
    expect(rows.some(row => row.type === 'team/mode' && row.data.enabled)).toBe(true)
    const completed = { id: task.id, revision: 3, status: 'completed', ownerId: lead.id }
    const pending = { id: dependent.id, revision: 1, status: 'pending', blockedBy: [task.id] }
    expect(rows.filter(row => row.type === 'team/task').map(row => row.data)).toMatchObject([
      { version: 2, task: { id: task.id, revision: 1, status: 'pending' } },
      { version: 2, task: pending },
      { version: 2, task: { id: task.id, revision: 2, status: 'in_progress', ownerId: lead.id } },
      { version: 2, task: completed },
    ])

    await disposeContexts()
    const restored = await setup(root)
    const { agent } = await restored.agentLoop.resume(restored, { resumeSessionId: lead.id })
    expect(agent.session).not.toBe(lead.session)
    expect(restored.agentTeams.isEnabled(agent)).toBe(true)
    expect(restored.agentTeams.getTask(agent, task.id)).toMatchObject(completed)
    expect(restored.agentTeams.getTask(agent, dependent.id)).toMatchObject({ ...pending, ready: true })
  })
})
