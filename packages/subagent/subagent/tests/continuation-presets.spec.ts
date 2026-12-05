/** Independent spawn presets and compatibility of persisted child compositions. */
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry, { standingMountFor, UnknownPresetError } from '@deepseek-ai/dsh-agent-preset-registry'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { queueHostSubagentPrompt } from '@deepseek-ai/dsh-subagent/internal'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime, { SUBAGENT_DESCRIPTOR_VERSION, snapshotSubagentDescriptor } from '../src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { loadStoredSession } from './persistence-helpers.ts'

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/activation-presets')
const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  try {
    for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  } finally {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

const presetTool = pathToFileURL(join(fixtures, 'plugins/preset-tool.js')).href

/** Write one preset composition into the test's root. */
function writePreset(root: string, id: string, specifier: string, tool?: string): void {
  const dir = join(root, 'presets', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent.cordis.yml'),
    `- id: only\n  name: ${specifier}\n  config:\n    tool: ${tool ?? 'preset_only'}\n`)
}

/** Real preset mounts, Agent lifecycle, and persistence with a scripted model. */
async function setup(realm?: string) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-continuation-presets-'))
  roots.push(root)
  writePreset(root, 'coding', presetTool, 'preset_only')
  writePreset(root, 'reviewing', presetTool, 'reviewing_only')
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(fixtures).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TestSessionQuery)
  const presets = await ctx.plugin(AgentPresetRegistry, {
    default: 'coding',
    roots: [{ path: join(root, 'presets'), trust: 'system' }],
    includeUserRoot: false,
  })
  const removePreset = (id: string): void => {
    rmSync(join(root, 'presets', id), { recursive: true, force: true })
  }
  mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  const spawn = await ctx.plugin(SubagentSpawn, { providerName: 'separate' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  const adapter = new MockAdapter([textResponse('done'), textResponse('continued'), textResponse('done again')])
  ctx.llm.registerAdapter(['mock'], adapter)
  if (realm !== undefined) ctx.agentPresets.registerRealm(realm, () => undefined)
  const handle = await ctx.agents.create({
    sessionId: SessionId('parent'),
    meta: { agentPreset: 'coding', ...(realm === undefined ? {} : { sshTarget: 7 }) },
    agentOptions: { provider: 'mock', model: 'mock' },
    setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, 'coding', realm) },
  })
  return { ctx, parent: handle.agent, adapter, spawn, presets, removePreset, root }
}

/** Settlement messages must not consume responses scripted for the child. */
function parkParent(ctx: Context, parent: Agent): void {
  ctx.on('agent/pre-step', async ({ agent }, next) => agent === parent ? { kind: 'reject' } : next())
}

function startSpec(parent: Agent, agentPreset?: string, provider = 'separate') {
  return {
    provider,
    label: 'preset work',
    request: {
      parent,
      prompt: [{ type: 'text' as const, text: 'work' }],
      ...(agentPreset === undefined ? {} : { agentPreset }),
    },
    signal: new AbortController().signal,
  }
}

async function settled(ctx: Context, childId: SessionId) {
  await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() })
  return loadStoredSession(ctx.sessionPersistence, childId)
}

function continueChild(ctx: Context, parent: Agent, childId: SessionId) {
  return queueHostSubagentPrompt(
    ctx.subagents, parent, childId,
    [{ type: 'text', text: 'continue' }], { kind: 'user' }, new AbortController().signal,
  )
}

describe('child preset start validation', () => {
  it('joins the parent SSH realm before assigning a one-shot child directory', async () => {
    const { ctx, parent, adapter, root } = await setup('ssh-one-shot')
    const mountAtDirectorySet: ReturnType<typeof standingMountFor>[] = []
    const directory = ctx.workingDirectory
    const set = directory.set.bind(directory)
    const directorySet = vi.spyOn(directory, 'set').mockImplementation((agent, cwd, signal) => {
      if (agent.session.header.parentSession === parent.id) mountAtDirectorySet.push(standingMountFor(agent.ctx))
      return set(agent, cwd, signal)
    })
    const cwd = join(root, 'task')
    const spec = startSpec(parent)
    try {
      const run = await ctx.subagents.start(spec.provider, { ...spec.request, cwd, signal: spec.signal })
      try {
        await expect(run.result).resolves.toMatchObject({ stopReason: 'completed' })
        const child = run.localAgent
        if (child === undefined) throw new Error('Expected an in-process child')
        expect(child.session.header.sshTarget).toBe(7)
        expect(directory.get(child.session)).toBe(cwd)
        expect(mountAtDirectorySet).toEqual([standingMountFor(parent.ctx)])
        expect(adapter.requests[0]?.tools?.map(tool => tool.name)).toEqual(['preset_only'])
      } finally { await run.dispose() }
    } finally { directorySet.mockRestore() }
  })

  it('rejects an explicit same-as-parent preset before starting a fork', async () => {
    const { ctx, parent, adapter } = await setup()
    const beforeSessions = ctx.sessions.list().length
    const beforeEvents = parent.session.snapshotEvents()
    const published: string[] = []
    ctx.on('session/created', () => void published.push('session/created'))
    ctx.on('agent/created', () => void published.push('agent/created'))
    ctx.on('subagent/start', () => void published.push('subagent/start'))
    const spec = startSpec(parent, 'coding', 'fork')

    const starting = ctx.subagents.startContinuable(spec)

    await expect(starting).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'subagent provider "fork" does not support independent agent preset selection',
    })
    expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
    expect(ctx.sessions.list()).toHaveLength(beforeSessions)
    expect(parent.session.snapshotEvents()).toEqual(beforeEvents)
    expect(published).toEqual([])
    expect(adapter.requests).toEqual([])
  })

  it('rolls back an independent spawn when the preset service has unloaded', async () => {
    const { ctx, parent, adapter, presets } = await setup()
    await presets.dispose()
    expect(ctx.get('agentPresets')).toBeUndefined()
    const beforeSessions = ctx.sessions.list().length
    const beforeEvents = parent.session.snapshotEvents()
    const published: string[] = []
    ctx.on('session/created', () => void published.push('session/created'))
    ctx.on('agent/created', () => void published.push('agent/created'))
    ctx.on('subagent/start', () => void published.push('subagent/start'))
    const spec = startSpec(parent, 'reviewing')

    await expect(ctx.subagents.startContinuable(spec)).rejects.toMatchObject({
      code: 'PRESET_UNAVAILABLE',
      message: 'selecting a child agent preset requires the agent-presets service',
    })
    expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
    expect(ctx.sessions.list()).toHaveLength(beforeSessions)
    expect(parent.session.snapshotEvents()).toEqual(beforeEvents)
    // Session publication precedes setup under the revised lifecycle; the failed
    // spawn still must not reach agent/created or subagent/start.
    expect(published).toEqual(['session/created'])
    expect(adapter.requests).toEqual([])
  })
})

describe('continuable child presets', () => {
  it('refuses to restore a cold child through the still-live parent’s invalidated SSH realm', async () => {
    const { ctx, parent, adapter } = await setup('ssh-child-realm')
    parkParent(ctx, parent)
    const child = await ctx.subagents.startContinuable(startSpec(parent))
    const stored = await settled(ctx, child.childId)
    expect(stored.meta.sshTarget).toBe(7)
    ctx.agentPresets.invalidateRealm('ssh-child-realm')

    await expect(ctx.subagents.sendMessage(parent, child.childId, [{ type: 'text', text: 'Continue' }], {
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'NOT_RESUMABLE' })
    expect(ctx.agents.get(child.childId)).toBeUndefined()
    expect(adapter.requests).toHaveLength(1)
    const after = await settled(ctx, child.childId)
    const work = (events: typeof stored.events) => events.filter(event => event.type !== 'session/end-seed')
    expect(work(after.events)).toEqual(work(stored.events))
  })

  it('keeps independent preset selection in the authorized remote realm across cold delivery', async () => {
    const realm = 'ssh-independent-preset'
    const { ctx, parent, adapter } = await setup(realm)
    parkParent(ctx, parent)
    const local = await ctx.agents.create({ sessionId: SessionId('local-reviewing'),
      setup: async (scope) => { await ctx.agentPresets.mount(scope, 'reviewing') } })
    await expect(ctx.subagents.startContinuable(startSpec(parent, 'reviewing')))
      .rejects.toThrow('unavailable in the parent Agent’s remote realm')
    expect(adapter.requests).toHaveLength(0)

    const remote = await ctx.agents.create({ sessionId: SessionId('ssh-reviewing'), meta: { sshTarget: 7 },
      setup: async (scope) => { await ctx.agentPresets.mount(scope, 'reviewing', realm) } })
    const remoteMount = standingMountFor(remote.agent.ctx)
    expect(remoteMount).not.toBe(standingMountFor(local.agent.ctx))
    const seen: ReturnType<typeof standingMountFor>[] = []
    ctx.on('agent/created', ({ agent }) => {
      if (agent.session.header.parentSession === parent.id) seen.push(standingMountFor(agent.ctx))
    })
    const child = await ctx.subagents.startContinuable(startSpec(parent, 'reviewing'))
    await settled(ctx, child.childId)
    await ctx.subagents.sendMessage(parent, child.childId, [{ type: 'text', text: 'Continue' }], {
      signal: new AbortController().signal,
    })
    const restored = await settled(ctx, child.childId)
    expect(restored.meta.sshTarget).toBe(7)
    expect(restored.meta.agentPreset).toBe('reviewing')
    expect(seen).toEqual([remoteMount, remoteMount])
    expect(adapter.requests.map(request => request.tools?.map(tool => tool.name)))
      .toEqual([['reviewing_only'], ['reviewing_only']])
  })

  it('restores a cold tree delivery through the live creator’s standing preset', async () => {
    const { ctx, parent, adapter } = await setup()
    parkParent(ctx, parent)
    const started = await ctx.subagents.startContinuable(startSpec(parent))
    await settled(ctx, started.childId)
    await ctx.agentPresets.recompose(parent.ctx, 'reviewing')

    await ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], {
      signal: new AbortController().signal,
    })
    const stored = await settled(ctx, started.childId)

    expect(adapter.requests.map(request => request.tools?.map(tool => tool.name)))
      .toEqual([['preset_only'], ['reviewing_only']])
    expect(stored.meta.parentSession).toBe(parent.id)
    expect(stored.events.some(event => event.type === 'agent-preset/selected')).toBe(false)
  })

  it('records an independent selection before its descriptor and sends only the selected preset tools', async () => {
    const { ctx, parent, adapter } = await setup()
    parkParent(ctx, parent)
    const started = await ctx.subagents.startContinuable(startSpec(parent, 'reviewing'))
    const stored = await settled(ctx, started.childId)

    expect(stored.meta.agentPreset).toBe('reviewing')
    const own = stored.events.slice(stored.inheritedEventCount)
    const selected = own.findIndex(event => event.type === 'agent-preset/selected')
    const descriptor = own.findIndex(event => event.type === 'subagent/descriptor')
    expect(selected).toBeGreaterThanOrEqual(0)
    expect(selected).toBeLessThan(descriptor)
    expect(descriptor).toBeLessThan(own.findIndex(event => event.type === 'turn/start'))
    expect(own[descriptor]?.data).toEqual({
      version: SUBAGENT_DESCRIPTOR_VERSION,
      mode: 'continuable',
      provider: 'separate',
      label: 'preset work',
      agentProvider: 'mock',
      agentModel: 'mock',
    })
    expect(adapter.requests[0]?.tools?.map(tool => tool.name)).toEqual(['reviewing_only'])
    expect(ctx.tools.schemas(parent).map(tool => tool.name)).toEqual(['preset_only'])
  })

  it('restores an explicit same-as-parent selection after the parent switches and the provider unloads', async () => {
    const { ctx, parent, adapter, spawn } = await setup()
    parkParent(ctx, parent)
    const started = await ctx.subagents.startContinuable(startSpec(parent, 'coding'))
    await settled(ctx, started.childId)
    await ctx.agentPresets.recompose(parent.ctx, 'reviewing')
    await spawn.dispose()
    expect(ctx.subagents.getProvider('separate')).toBeUndefined()

    await continueChild(ctx, parent, started.childId)
    const stored = await settled(ctx, started.childId)
    expect(adapter.requests.map(request => request.tools?.map(tool => tool.name)))
      .toEqual([['preset_only'], ['preset_only']])
    expect(stored.events.filter(event => event.type === 'agent-preset/selected')).toHaveLength(1)
    expect(stored.events.filter(event => event.type === 'subagent/descriptor')).toHaveLength(1)
    expect(ctx.tools.schemas(parent).map(tool => tool.name)).toEqual(['reviewing_only'])
  })

  it('restores the latest projected selection when it differs from the creation header', async () => {
    const { ctx, parent, adapter } = await setup()
    parkParent(ctx, parent)
    const stopSelecting = ctx.on('agent/created', async ({ agent, source }) => {
      if (source === 'startup' && agent.session.header.parentSession === parent.id) {
        await ctx.agentPresets.select(agent, 'reviewing')
      }
    })
    const started = await ctx.subagents.startContinuable(startSpec(parent, 'coding'))
    const created = await settled(ctx, started.childId)
    stopSelecting()
    expect(created.meta.agentPreset).toBe('coding')
    expect(created.events.flatMap(event => event.type === 'agent-preset/selected' ? [event.data.agentPreset] : []))
      .toEqual(['coding', 'reviewing'])

    await continueChild(ctx, parent, started.childId)
    await settled(ctx, started.childId)
    expect(adapter.requests.map(request => request.tools?.map(tool => tool.name)))
      .toEqual([['reviewing_only'], ['reviewing_only']])
  })

  it.each([undefined, 'coding'])('restores historical children with header preset %s through the current parent', async (agentPreset) => {
    const { ctx, parent, adapter } = await setup()
    parkParent(ctx, parent)
    const childId = SessionId('historical-child')
    const historical = await ctx.agents.create({
      sessionId: childId,
      parentAgent: parent,
      meta: {
        parentSession: parent.id,
        origin: 'subagent',
        delegationDepth: 1,
        ...(agentPreset === undefined ? {} : { agentPreset }),
      },
      setup: (childCtx, child) => {
        child.session.append('subagent/descriptor', snapshotSubagentDescriptor({
          mode: 'continuable', provider: 'separate', label: 'historical',
          agentProvider: 'mock', agentModel: 'mock', persona: 'Historical child persona.',
          toolFilter: { deny: ['reviewing_only'] },
        }))
        ctx.agentPresets.composeFrom(childCtx, parent.ctx)
      },
    })
    await historical.dispose()
    await ctx.agentPresets.recompose(parent.ctx, 'reviewing')

    await continueChild(ctx, parent, childId)
    const stored = await settled(ctx, childId)
    expect(stored.meta.agentPreset).toBe(agentPreset)
    expect(stored.events.some(event => event.type === 'agent-preset/selected')).toBe(false)
    expect((adapter.requests[0]?.tools ?? []).map(tool => tool.name)).toEqual([])
    expect(JSON.stringify(adapter.requests[0]?.messages.filter(message => message.role === 'system')))
      .toContain('Historical child persona.')
  })

  it('keeps an empty-history fork on the parent composition when its own selection follows the descriptor', async () => {
    const { ctx, parent, adapter } = await setup()
    parkParent(ctx, parent)
    const stopSelecting = ctx.on('agent/created', async ({ agent, source }) => {
      if (source === 'startup' && agent.session.header.parentSession === parent.id) {
        await ctx.agentPresets.select(agent, 'reviewing')
      }
    })
    const started = await ctx.subagents.startContinuable(startSpec(parent, undefined, 'fork'))
    const created = await settled(ctx, started.childId)
    stopSelecting()
    expect(created.meta.isSeeded).toBe(false)
    expect(created.inheritedEventCount).toBe(0)
    expect(created.events.findIndex(event => event.type === 'agent-preset/selected'))
      .toBeGreaterThan(created.events.findIndex(event => event.type === 'subagent/descriptor'))

    await continueChild(ctx, parent, started.childId)
    await settled(ctx, started.childId)
    expect(adapter.requests.map(request => request.tools?.map(tool => tool.name)))
      .toEqual([['reviewing_only'], ['preset_only']])
  })

  it('ignores inherited selections when resuming a fork whose parent still owns a retired preset generation', async () => {
    const { ctx, parent, adapter, removePreset } = await setup()
    await ctx.agentPresets.select(parent, 'reviewing')
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'parent work' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    parkParent(ctx, parent)
    const started = await ctx.subagents.startContinuable(startSpec(parent, undefined, 'fork'))
    const created = await settled(ctx, started.childId)
    expect(created.events.slice(0, created.inheritedEventCount).some(event => event.type === 'agent-preset/selected')).toBe(true)
    expect(created.events.slice(created.inheritedEventCount).some(event => event.type === 'agent-preset/selected')).toBe(false)
    removePreset('reviewing')

    await continueChild(ctx, parent, started.childId)
    await settled(ctx, started.childId)
    expect(adapter.requests.map(request => request.tools?.map(tool => tool.name)))
      .toEqual([['reviewing_only'], ['reviewing_only'], ['reviewing_only']])
  })

  it.each(['missing', 'broken'] as const)('refuses an independent cold resume when its preset is %s', async (failure) => {
    const { ctx, parent, adapter, removePreset, root } = await setup()
    parkParent(ctx, parent)
    const started = await ctx.subagents.startContinuable(startSpec(parent, 'reviewing'))
    const created = await settled(ctx, started.childId)
    removePreset('reviewing')
    if (failure === 'broken') {
      writePreset(root, 'reviewing', 'cordis:missing-plugin')
    }

    await expect(continueChild(ctx, parent, started.childId)).rejects.toMatchObject({
      code: 'NOT_RESUMABLE',
      cause: (failure === 'missing' ? expect.any(UnknownPresetError) : expect.any(Error)) as Error,
    })
    const stored = await settled(ctx, started.childId)
    expect(adapter.requests).toHaveLength(1)
    expect(stored.events.slice(0, created.events.length)).toEqual(created.events)
    expect(stored.events.slice(created.events.length)).toMatchObject([{ type: 'session/end-seed', data: {} }])
    expect(ctx.tools.schemas(parent).map(tool => tool.name)).toEqual(['preset_only'])
  })

  it('refuses independent restoration when the preset projection is unavailable', async () => {
    const { ctx, parent, adapter, presets } = await setup()
    parkParent(ctx, parent)
    const started = await ctx.subagents.startContinuable(startSpec(parent, 'reviewing'))
    await settled(ctx, started.childId)
    await presets.dispose()

    await expect(continueChild(ctx, parent, started.childId)).rejects.toMatchObject({
      code: 'NOT_RESUMABLE',
      message: `subagent "${started.childId}" has no agent preset projection for restoration`,
    })
    expect(ctx.agents.get(started.childId)).toBeUndefined()
    expect(adapter.requests).toHaveLength(1)
  })
})
